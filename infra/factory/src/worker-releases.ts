// Cloudflare Workers releases (ADR-0035 decisions 3 and 4; packages/adapters/cloudflare-workers). Per product in
// `workerReleases`, all in the factory project, so a Workers-only product needs no GCP project of its own:
//   - `<product>-worker-release`, a service account that only the default branch's `globalhost-release.yml`, on a
//     push, in the `release` environment, on a GitHub-hosted runner, can impersonate (its own WIF provider, keyed on
//     the immutable repository ID);
//   - the secret `<product>-worker-deploy`, whose value is `{accountId, token}`. That account is its only reader.
// The token is a Cloudflare account API token the owner creates by hand, holding "Individual Workers Editor" on that
// product's one Worker and nothing else: no other script, no routes or custom domains, no DNS, Access or KV (checked
// live, ADR-0035 decision 3). The owner sets it once as secret config (`workerDeployTokens`), like the other Cloudflare
// credentials; this stack doesn't mint it, because a token that can create tokens can create any. No workflow holds it
// as a GitHub secret, and nothing here is reachable from a pull request.
import * as gcp from "@pulumi/gcp";
import * as pulumi from "@pulumi/pulumi";
import type { CloudflareConfig, FactoryConfig, WorkerRelease } from "./config.js";
import { RELEASE_WORKFLOW } from "./releases.js";

/** The GitHub environment the deploy job runs in (the adapter's RELEASE_ENVIRONMENT). */
export const WORKER_RELEASE_ENVIRONMENT = "release";
/** A Cloudflare API token, as the adapter's deploy job accepts it. */
export const DEPLOY_TOKEN_PATTERN = /^[A-Za-z0-9_-]{20,300}$/;

export const workerReleaseProviderId = (w: WorkerRelease) => `${w.product}-worker-release`;
export const workerReleaseAccountId = (w: WorkerRelease) => `${w.product}-worker-release`;
export const workerDeploySecretId = (w: WorkerRelease) => `${w.product}-worker-deploy`;

/**
 * Only the default branch's release workflow, pushed, in the `release` environment, on a GitHub-hosted runner. A PR
 * (its own ref), another workflow, a manual dispatch or a job outside the environment can't mint this identity.
 */
export function workerReleaseProviderCondition(config: FactoryConfig, w: WorkerRelease): string {
  const ref = `refs/heads/${w.repo.defaultBranch}`;
  return [
    `assertion.repository_owner_id == '${config.githubOwnerId}'`,
    `assertion.repository_id == '${w.repo.id}'`,
    `assertion.event_name == 'push'`,
    `assertion.ref == '${ref}'`,
    `assertion.job_workflow_ref == '${w.repo.name}/${RELEASE_WORKFLOW}@${ref}'`,
    `assertion.workflow_ref == '${w.repo.name}/${RELEASE_WORKFLOW}@${ref}'`,
    `assertion.environment == '${WORKER_RELEASE_ENVIRONMENT}'`,
    `assertion.runner_environment == 'github-hosted'`,
  ].join(" && ");
}

/** The product's token from the owner's secret config. Throws (without echoing anything) when it's missing or malformed. */
export function deployTokenFor(tokens: Record<string, string>, w: WorkerRelease): string {
  const token = Object.hasOwn(tokens, w.product) ? tokens[w.product] : undefined;
  if (typeof token !== "string" || !DEPLOY_TOKEN_PATTERN.test(token)) throw new Error(`workerDeployTokens has no usable token for ${w.product}`);
  return token;
}

export interface WorkerReleaseInputs {
  config: FactoryConfig;
  pool: gcp.iam.WorkloadIdentityPool;
  afterApis: pulumi.CustomResourceOptions;
  cloudflare?: pulumi.Output<CloudflareConfig>;
  /** Secret config `workerDeployTokens`: product → that product's Worker-scoped token, created by the owner. */
  workerDeployTokens?: pulumi.Input<Record<string, string>>;
}

export function createWorkerReleases({ config, pool, afterApis, cloudflare: cf, workerDeployTokens }: WorkerReleaseInputs) {
  const { project } = config;
  if (config.workerReleases.length > 0 && !cf) throw new Error("workerReleases needs the cloudflare config (the account the Workers are in)");
  if (config.workerReleases.length > 0 && workerDeployTokens === undefined) throw new Error("workerReleases needs the secret config workerDeployTokens");
  const tokens = pulumi.secret(pulumi.output(workerDeployTokens ?? {}));
  const labels = { system: "globalhost", "managed-by": "pulumi" };

  const out = config.workerReleases.map((w) => {
    const n = (s: string) => `${w.product}-${s}`;
    const accountId = cf!.apply((c) => c.accountId);

    const provider = new gcp.iam.WorkloadIdentityPoolProvider(
      n("worker-release-provider"),
      {
        project,
        workloadIdentityPoolId: pool.workloadIdentityPoolId,
        workloadIdentityPoolProviderId: workerReleaseProviderId(w),
        displayName: `${w.product} Worker release`,
        description: `${w.repo.name} ${RELEASE_WORKFLOW} on push to ${w.repo.defaultBranch}, environment ${WORKER_RELEASE_ENVIRONMENT} -> deploy the Worker ${w.worker}`,
        oidc: { issuerUri: "https://token.actions.githubusercontent.com" },
        attributeMapping: {
          "google.subject": "assertion.sub",
          "attribute.repository_id": "assertion.repository_id",
          // Only this provider maps it, so a binding on it can't be reached through any other provider in the pool.
          "attribute.worker_release": "assertion.repository_id",
        },
        attributeCondition: workerReleaseProviderCondition(config, w),
      },
      afterApis,
    );
    const sa = new gcp.serviceaccount.Account(
      n("worker-release"),
      {
        project,
        accountId: workerReleaseAccountId(w),
        displayName: `${w.product} Worker release`,
        description: `Reads the deploy token of the Cloudflare Worker ${w.worker} (${w.repo.name}). Nothing else.`,
      },
      afterApis,
    );
    new gcp.serviceaccount.IAMMember(n("worker-release-wif"), {
      serviceAccountId: sa.name,
      role: "roles/iam.workloadIdentityUser",
      member: pulumi.interpolate`principalSet://iam.googleapis.com/${pool.name}/attribute.worker_release/${w.repo.id}`,
    });

    const secret = new gcp.secretmanager.Secret(n("worker-deploy"), { project, secretId: workerDeploySecretId(w), replication: { auto: {} }, labels }, afterApis);
    new gcp.secretmanager.SecretVersion(n("worker-deploy-version"), {
      secret: secret.id,
      secretData: pulumi.secret(pulumi.jsonStringify({ accountId, token: tokens.apply((t) => deployTokenFor(t, w)) })),
    });
    // Authoritative: this account is the secret's only reader, whatever was granted before.
    new gcp.secretmanager.SecretIamPolicy(n("worker-deploy-policy"), {
      project,
      secretId: secret.secretId,
      policyData: pulumi.jsonStringify({ bindings: [{ role: "roles/secretmanager.secretAccessor", members: [pulumi.interpolate`serviceAccount:${sa.email}`] }] }),
    });

    return pulumi.output({
      product: w.product,
      worker: w.worker,
      workloadIdentityProvider: provider.name,
      serviceAccount: sa.email,
      // What `deploySecret` is in the product's factory.yaml.
      deploySecret: pulumi.interpolate`projects/${project}/secrets/${secret.secretId}`,
    });
  });
  return { workerReleases: pulumi.all(out) };
}
