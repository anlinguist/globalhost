// Token broker (ADR-0022 §2, packages/token-broker): the only identity meant to read `github-app-key`. Product repos'
// dispatcher and reviewer jobs send it their GitHub OIDC token and get an installation token for their own repository
// with exactly their job's permissions.
//
// Ingress and invoker, decided here on purpose: the callers are GitHub-hosted runners, which have no Google identity
// of their own. Requiring Cloud Run IAM would mean giving each job a service account it can impersonate just to mint
// an ID token for this service, which is the shared-identity shape this ADR removes. So the service is public
// (`allUsers` may invoke) and is its own gate: it verifies the OIDC token's signature, issuer, audience and times and
// matches the claims against the allowlist below before it touches the key. It has no other endpoint. Abuse is
// bounded by scale-to-zero, two instances and a per-instance request cap; a refused request costs a few ms.
import * as gcp from "@pulumi/gcp";
import * as pulumi from "@pulumi/pulumi";
import { parseBrokerConfig, type BrokerConfig, type BrokerConfigInput, type Permissions } from "@globalhost/token-broker";
import type { FactoryConfig } from "./config.js";
import { REVIEW_WORKFLOW } from "./reviews.js";

export const BROKER_SERVICE = "globalhost-token-broker";
export const BROKER_ACCOUNT_ID = "globalhost-token-broker";
export const BROKER_MAX_INSTANCES = 2;

/** The installed dispatcher workflow (templates/.github/workflows/globalhost.yml): its `dispatch` job. */
export const DISPATCH_WORKFLOW = ".github/workflows/globalhost.yml";
export const DISPATCH_EVENTS = ["issues", "issue_comment"] as const;
/** The installed review workflow's `review` job. Both events run the default branch's file over PR data. */
export const REVIEW_EVENTS = ["workflow_run", "pull_request_target"] as const;

/** packages/dispatch PUBLISH_PERMISSIONS: what the publisher needs (no workflows, no administration). */
export const DISPATCH_PERMISSIONS: Permissions = { contents: "write", issues: "write", pull_requests: "write", metadata: "read" };
/** packages/dispatch REVIEW_PERMISSIONS: post its review and labels; no contents, so it can't push. */
export const REVIEW_PERMISSIONS: Permissions = { issues: "write", pull_requests: "write", metadata: "read" };

/**
 * The broker's allowlist, derived from the jobs that hold `id-token: write` and need an App token today: each
 * `dispatchRepos` entry's `dispatch` job and each `reviewRepos` entry's `review` job, on the repo's default branch, in
 * their own environments. The gate jobs, `unlabel` and the release observer use the run's GITHUB_TOKEN and aren't
 * listed.
 */
export function brokerAllowlist(config: FactoryConfig, appId: string): BrokerConfig {
  const repositories = config.dispatchRepos.map((repo) => {
    const ref = `refs/heads/${repo.defaultBranch}`;
    const at = (file: string) => `${repo.name}/${file}@${ref}`;
    const jobs: BrokerConfigInput["repositories"][number]["jobs"] = [
      {
        name: "dispatch",
        workflowRef: at(DISPATCH_WORKFLOW),
        jobWorkflowRef: at(DISPATCH_WORKFLOW),
        ref,
        events: [...DISPATCH_EVENTS],
        environment: config.dispatchEnvironment,
        permissions: { ...DISPATCH_PERMISSIONS },
      },
    ];
    if (config.reviewRepos.some((r) => r.id === repo.id)) {
      jobs.push({
        name: "review",
        workflowRef: at(REVIEW_WORKFLOW),
        jobWorkflowRef: at(REVIEW_WORKFLOW),
        ref,
        events: [...REVIEW_EVENTS],
        environment: config.reviewEnvironment,
        permissions: { ...REVIEW_PERMISSIONS },
      });
    }
    return { id: repo.id, name: repo.name, ownerId: config.githubOwnerId, jobs };
  });
  // The broker's own schema, so a config it would refuse to start with fails at `pulumi preview` instead.
  return parseBrokerConfig({ appId, repositories });
}

export interface BrokerIdentity {
  sa: gcp.serviceaccount.Account;
  member: pulumi.Output<string>;
}

/** The broker's runtime identity. Its only grant is on the App key secret (factory.ts, the secret's policy). */
export function createTokenBrokerIdentity(config: FactoryConfig, afterApis: pulumi.CustomResourceOptions): BrokerIdentity | undefined {
  if (!config.tokenBroker) return undefined;
  const sa = new gcp.serviceaccount.Account(
    "token-broker",
    {
      project: config.project,
      accountId: BROKER_ACCOUNT_ID,
      displayName: "globalhost token broker (Cloud Run)",
      description: "Reads github-app-key to mint per-repository, per-job installation tokens. Nothing else.",
    },
    afterApis,
  );
  return { sa, member: pulumi.interpolate`serviceAccount:${sa.email}` };
}

export interface BrokerServiceInputs {
  config: FactoryConfig;
  identity: BrokerIdentity;
  appKeySecretId: pulumi.Input<string>;
  /** The secret's IAM policy: Cloud Run checks the runtime identity can read the secret when it deploys. */
  dependsOn: pulumi.Resource[];
}

export function createTokenBrokerService({ config, identity, appKeySecretId, dependsOn }: BrokerServiceInputs) {
  const broker = config.tokenBroker!;
  const { project, region } = config;
  const allowlist = brokerAllowlist(config, broker.appId);
  const service = new gcp.cloudrunv2.Service(
    "token-broker",
    {
      project,
      location: region,
      name: BROKER_SERVICE,
      description: "GitHub OIDC -> one repository's App installation token (ADR-0022)",
      ingress: "INGRESS_TRAFFIC_ALL",
      deletionProtection: false,
      labels: { system: "globalhost", "managed-by": "pulumi" },
      template: {
        serviceAccount: identity.sa.email,
        scaling: { minInstanceCount: 0, maxInstanceCount: BROKER_MAX_INSTANCES },
        maxInstanceRequestConcurrency: 16,
        timeout: "30s",
        containers: [
          {
            image: broker.image,
            ports: { containerPort: 8080 },
            envs: [
              { name: "TOKEN_BROKER_CONFIG", value: JSON.stringify(allowlist) },
              // Resolved when an instance starts; the broker drops it from its environment once read.
              { name: "GITHUB_APP_PRIVATE_KEY", valueSource: { secretKeyRef: { secret: appKeySecretId, version: "latest" } } },
            ],
            resources: { limits: { cpu: "1", memory: "512Mi" }, cpuIdle: true },
          },
        ],
      },
    },
    { dependsOn },
  );
  // Explicit and deliberate (see the top of this file): the broker authenticates every caller itself.
  new gcp.cloudrunv2.ServiceIamMember("token-broker-public", {
    project,
    location: region,
    name: service.name,
    role: "roles/run.invoker",
    member: "allUsers",
  });
  return { url: service.uri, serviceAccount: identity.sa.email, allowlist };
}
