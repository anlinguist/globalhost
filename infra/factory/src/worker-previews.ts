// Worker previews at the edge (ADR-0035 decision 5; packages/preview-router, "Worker previews"). Per `workerPreviews`
// entry:
//   - the preview-only Worker `<worker>-preview`: no code, no routes, no custom domain, none of production's secrets
//     or bindings. Its own `workers.dev` address is off and its preview addresses are on, which is the Worker's own
//     setting, not something a preview upload can change (checked live, 2026-12-11);
//   - an Access application over that Worker's previews, whose only policy admits one service token made for it. So a
//     preview's `workers.dev` address answers nobody but the preview router, which holds the token as a secret and
//     checks the visitor first. One application and one token per Worker: a preview's code can see the session Access
//     issues for it, and that session opens nothing but this Worker's other previews.
//
// And in the factory project, for the preview workflow's deploy and teardown jobs (`createWorkerPreviewDeployers`):
//   - per product, `<product>-wpreview`: a service account that only the default branch's `globalhost-preview.yml` can
//     impersonate, in the `preview-deploy` environment, on a GitHub-hosted runner, for a build the owner or the factory
//     bot caused (or a pull request's close);
//   - per part, the secret `<product>-<part>-worker-preview`, `{accountId, token}`, which only that account reads. The
//     token is one the owner creates after the first apply (the Worker must exist to scope a token to it), holding
//     "Individual Workers Editor" on `<worker>-preview` alone, set as secret config `workerPreviewTokens`. It can't touch
//     the production Worker (checked live), so the job that handles a pull request's build can't deploy production.
import * as cloudflare from "@pulumi/cloudflare";
import * as gcp from "@pulumi/gcp";
import * as pulumi from "@pulumi/pulumi";
import type { CloudflareConfig, FactoryConfig, WorkerPreview } from "./config.js";
import { DEPLOY_TOKEN_PATTERN } from "./worker-releases.js";

/** The preview workflow in a product repo, and the environment its deploy and teardown jobs run in. */
export const WORKER_PREVIEW_WORKFLOW = ".github/workflows/globalhost-preview.yml";
export const WORKER_PREVIEW_ENVIRONMENT = "preview-deploy";

export const previewWorkerName = (w: WorkerPreview) => `${w.worker}-preview`;
/** `<product>-<part>`: the prefix of the part's preview hosts, and the router's key for it. */
export const workerPreviewKey = (w: WorkerPreview) => `${w.product}-${w.part}`;

export interface WorkerPreviewOrigin {
  key: string;
  /** `<worker>-preview.<account subdomain>.workers.dev`; a preview is at `pr-<n>-` + this. */
  host: pulumi.Output<string>;
  clientId: pulumi.Output<string>;
  clientSecret: pulumi.Output<string>;
}

export function createWorkerPreview(c: pulumi.Output<CloudflareConfig>, w: WorkerPreview): WorkerPreviewOrigin {
  const key = workerPreviewKey(w);
  const n = (s: string) => `${key}-${s}`;
  const worker = new cloudflare.Worker(n("preview-worker"), {
    accountId: c.accountId,
    name: previewWorkerName(w),
    subdomain: { enabled: false, previewsEnabled: true },
    tags: ["globalhost", "preview-only"],
  });
  const token = new cloudflare.ZeroTrustAccessServiceToken(n("preview-origin"), {
    accountId: c.accountId,
    name: `globalhost preview router -> ${previewWorkerName(w)}`,
    duration: "8760h",
  });
  const policy = new cloudflare.ZeroTrustAccessPolicy(n("preview-origin"), {
    accountId: c.accountId,
    name: `globalhost ${previewWorkerName(w)}: the preview router only`,
    decision: "non_identity",
    includes: [{ serviceToken: { tokenId: token.id } }],
  });
  new cloudflare.ZeroTrustAccessApplication(n("preview-origin"), {
    accountId: c.accountId,
    name: `globalhost ${previewWorkerName(w)} previews`,
    type: "self_hosted",
    // The Worker's ID, not its name: Access accepts a name here and then matches nothing (checked live).
    destinations: [{ type: "preview_worker", workerId: worker.id }],
    // The router sends the token on every request, so a session only matters to a preview that copies its own.
    sessionDuration: "30m",
    appLauncherVisible: false,
    policies: [{ id: policy.id, precedence: 1 }],
  });
  return {
    key,
    // Cloudflare gives the suffix as `-<worker>.<subdomain>.workers.dev`.
    host: worker.subdomain.apply((s) => String(s.previewUrlSuffix ?? "").replace(/^-/, "")),
    clientId: token.clientId,
    clientSecret: pulumi.secret(token.clientSecret),
  };
}

/** The router's bindings for Worker previews. `teamDomain` only when the guest bindings don't already carry it. */
export function routerWorkerBindings(a: { origins: WorkerPreviewOrigin[]; ownerAud: pulumi.Input<string>; teamDomain?: pulumi.Input<string> }) {
  const map = pulumi.all(a.origins.map((o) => pulumi.all([o.host, o.clientId]).apply(([host, clientId]) => [o.key, { host, clientId }] as const)));
  const secrets = pulumi.all(a.origins.map((o) => o.clientSecret.apply((s) => [o.key, s] as const)));
  return [
    { type: "plain_text", name: "PREVIEW_WORKERS", text: map.apply((e) => JSON.stringify(Object.fromEntries(e))) },
    { type: "secret_text", name: "PREVIEW_WORKER_SECRETS", text: pulumi.secret(secrets.apply((e) => JSON.stringify(Object.fromEntries(e)))) },
    { type: "plain_text", name: "OWNER_ACCESS_AUD", text: a.ownerAud },
    ...(a.teamDomain !== undefined ? [{ type: "plain_text", name: "ACCESS_TEAM_DOMAIN", text: a.teamDomain }] : []),
  ];
}

// ── The preview job's identity and token (factory project) ──

/** At most 29 characters: a service account ID stops at 30. */
export const workerPreviewAccountId = (product: string) => `${product}-wpreview`;
/** At most 29 characters: a workload identity provider ID stops at 32. */
export const workerPreviewProviderId = (product: string) => `${product}-wpreview`;
export const workerPreviewSecretId = (w: WorkerPreview) => `${workerPreviewKey(w)}-worker-preview`;

const celList = (ids: readonly string[]) => `[${ids.map((id) => `'${id}'`).join(", ")}]`;

/**
 * Only the default branch's copy of the preview workflow, in the deploy environment, on a GitHub-hosted runner: after
 * a pull request's build that the owner or the factory bot caused, or on a pull request's close (teardown only
 * removes a preview). A pull request's own workflow runs on its own ref and can't mint this.
 */
export function workerPreviewProviderCondition(config: FactoryConfig, w: Pick<WorkerPreview, "repo">): string {
  const ref = `refs/heads/${w.repo.defaultBranch}`;
  return [
    `assertion.repository_owner_id == '${config.githubOwnerId}'`,
    `assertion.repository_id == '${w.repo.id}'`,
    `assertion.ref == '${ref}'`,
    `assertion.job_workflow_ref == '${w.repo.name}/${WORKER_PREVIEW_WORKFLOW}@${ref}'`,
    `assertion.workflow_ref == '${w.repo.name}/${WORKER_PREVIEW_WORKFLOW}@${ref}'`,
    `assertion.environment == '${WORKER_PREVIEW_ENVIRONMENT}'`,
    `assertion.runner_environment == 'github-hosted'`,
    `(assertion.event_name == 'pull_request_target' || (assertion.event_name == 'workflow_run' && assertion.actor_id in ${celList(config.previewActorIds)}))`,
  ].join(" && ");
}

/** The part's token from the owner's secret config, or undefined before the owner has made it. Throws on a malformed one, without echoing it. */
export function previewTokenFor(tokens: Record<string, string>, w: WorkerPreview): string | undefined {
  const key = workerPreviewKey(w);
  if (!Object.hasOwn(tokens, key)) return undefined;
  const token = tokens[key];
  if (typeof token !== "string" || !DEPLOY_TOKEN_PATTERN.test(token)) throw new Error(`workerPreviewTokens has no usable token for ${key}`);
  return token;
}

/**
 * The plain list of parts that have a token and the secret map must agree: a listed part without a token would store
 * an empty one, and a token for an unlisted part would never be stored. Names only in the message.
 */
export function checkPreviewTokenKeys(keys: ReadonlySet<string>, tokens: Record<string, string>): void {
  for (const key of keys) if (!Object.hasOwn(tokens, key)) throw new Error(`workerPreviewTokenKeys lists ${key}, but workerPreviewTokens has no token for it`);
  for (const key of Object.keys(tokens)) if (!keys.has(key)) throw new Error("workerPreviewTokens has a token for a part workerPreviewTokenKeys doesn't list");
}

export interface WorkerPreviewDeployerInputs {
  config: FactoryConfig;
  pool: gcp.iam.WorkloadIdentityPool;
  afterApis: pulumi.CustomResourceOptions;
  cloudflare?: pulumi.Output<CloudflareConfig>;
  /**
   * Which parts have a token in the secret config `workerPreviewTokens` (`<product>-<part>` keys). Plain, so the
   * resource graph doesn't depend on a secret; the values come from `workerPreviewTokens`.
   */
  workerPreviewTokenKeys?: readonly string[];
  workerPreviewTokens?: pulumi.Input<Record<string, string>>;
}

export function createWorkerPreviewDeployers({ config, pool, afterApis, cloudflare: cf, workerPreviewTokenKeys, workerPreviewTokens }: WorkerPreviewDeployerInputs) {
  const { project } = config;
  if (config.workerPreviews.length === 0 || !cf) return { workerPreviews: pulumi.output([]) };
  const tokens = pulumi.secret(pulumi.output(workerPreviewTokens ?? {}));
  const withToken = new Set(workerPreviewTokenKeys ?? []);
  const parts = config.workerPreviews.map(workerPreviewKey);
  for (const key of withToken) if (!parts.includes(key)) throw new Error("workerPreviewTokenKeys names a part that isn't in workerPreviews");
  tokens.apply((t) => checkPreviewTokenKeys(withToken, t));
  const labels = { system: "globalhost", "managed-by": "pulumi" };
  const accountId = cf.apply((c) => c.accountId);

  // One identity per product (one repo, one workflow file); one secret per part.
  const identities = new Map<string, { provider: gcp.iam.WorkloadIdentityPoolProvider; sa: gcp.serviceaccount.Account }>();
  const out = config.workerPreviews.map((w) => {
    let identity = identities.get(w.product);
    if (identity === undefined) {
      const provider = new gcp.iam.WorkloadIdentityPoolProvider(
        `${w.product}-worker-preview-provider`,
        {
          project,
          workloadIdentityPoolId: pool.workloadIdentityPoolId,
          workloadIdentityPoolProviderId: workerPreviewProviderId(w.product),
          displayName: `${w.product} Worker preview`,
          description: `${w.repo.name} ${WORKER_PREVIEW_WORKFLOW} on ${w.repo.defaultBranch} only, environment ${WORKER_PREVIEW_ENVIRONMENT} -> upload and delete Worker previews`,
          oidc: { issuerUri: "https://token.actions.githubusercontent.com" },
          attributeMapping: {
            "google.subject": "assertion.sub",
            "attribute.repository_id": "assertion.repository_id",
            // Only this provider maps it, so a binding on it can't be reached through any other provider in the pool.
            "attribute.worker_preview": "assertion.repository_id",
          },
          attributeCondition: workerPreviewProviderCondition(config, w),
        },
        afterApis,
      );
      const sa = new gcp.serviceaccount.Account(
        `${w.product}-worker-preview`,
        {
          project,
          accountId: workerPreviewAccountId(w.product),
          displayName: `${w.product} Worker preview`,
          description: `Reads the preview tokens of ${w.repo.name}'s preview-only Workers. Nothing else.`,
        },
        afterApis,
      );
      new gcp.serviceaccount.IAMMember(`${w.product}-worker-preview-wif`, {
        serviceAccountId: sa.name,
        role: "roles/iam.workloadIdentityUser",
        member: pulumi.interpolate`principalSet://iam.googleapis.com/${pool.name}/attribute.worker_preview/${w.repo.id}`,
      });
      identity = { provider, sa };
      identities.set(w.product, identity);
    }
    const key = workerPreviewKey(w);
    const secret = new gcp.secretmanager.Secret(`${key}-worker-preview`, { project, secretId: workerPreviewSecretId(w), replication: { auto: {} }, labels }, afterApis);
    if (withToken.has(key)) {
      new gcp.secretmanager.SecretVersion(`${key}-worker-preview-version`, {
        secret: secret.id,
        secretData: pulumi.secret(
          pulumi.jsonStringify({
            accountId,
            token: tokens.apply((t) => {
              checkPreviewTokenKeys(withToken, t);
              return previewTokenFor(t, w) ?? "";
            }),
          }),
        ),
      });
    }
    // Authoritative: this account is the secret's only reader, whatever was granted before.
    new gcp.secretmanager.SecretIamPolicy(`${key}-worker-preview-policy`, {
      project,
      secretId: secret.secretId,
      policyData: pulumi.jsonStringify({ bindings: [{ role: "roles/secretmanager.secretAccessor", members: [pulumi.interpolate`serviceAccount:${identity.sa.email}`] }] }),
    });
    return pulumi.output({
      product: w.product,
      part: w.part,
      previewWorker: previewWorkerName(w),
      workloadIdentityProvider: identity.provider.name,
      serviceAccount: identity.sa.email,
      // What the preview workflow is rendered with.
      previewSecret: pulumi.interpolate`projects/${project}/secrets/${secret.secretId}`,
      hasToken: withToken.has(key),
    });
  });
  return { workerPreviews: pulumi.all(out) };
}
