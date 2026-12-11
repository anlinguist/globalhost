// Token broker (ADR-0022 §2, packages/token-broker): the only identity meant to read `github-app-key`. Product repos'
// dispatcher and reviewer jobs send it their GitHub OIDC token and get an installation token for their own repository
// with exactly their job's permissions.
//
// Ingress and invoker, decided here on purpose: the callers are GitHub-hosted runners, which have no Google identity
// of their own. Requiring Cloud Run IAM would mean giving each job a service account it can impersonate just to mint
// an ID token for this service, which is the shared-identity shape this ADR removes. So the service is public
// (`allUsers` may invoke) and is its own gate: it verifies the OIDC token's signature, issuer, audience and times and
// matches the claims against the allowlist below before it touches the key. It has no other endpoint. Under a flood,
// CPU time is bounded by two instances and a per-instance request cap, and 4xx logs are excluded from ingestion, but
// Cloud Run's per-request charge is not bounded (README "Token broker", cost; ADR-0022 §2 as built).
import * as gcp from "@pulumi/gcp";
import * as pulumi from "@pulumi/pulumi";
import { parseBrokerConfig, usesMergeApp, type BrokerConfig, type BrokerConfigInput, type Permissions } from "@globalhost/token-broker";
import type { FactoryConfig } from "./config.js";
import { REVIEW_WORKFLOW } from "./reviews.js";

/** globalhost-runs (factory.ts); repeated here so this module doesn't import the stack. */
const RUNS_BUCKET = "globalhost-runs";

export const BROKER_SERVICE = "globalhost-token-broker";
export const BROKER_ACCOUNT_ID = "globalhost-token-broker";
export const BROKER_MAX_INSTANCES = 2;
export const APP_KEY_MOUNT = "/secrets";
export const APP_KEY_FILE = "github-app-key.pem";
/** The merge App's key: its own secret, volume and mount (Cloud Run allows one volume per mount path). */
export const MERGE_APP_KEY_MOUNT = "/merge-secrets";
export const MERGE_APP_KEY_FILE = "github-merge-app-key.pem";

/** Cloud Logging filter for what the broker's exclusion drops (see createTokenBrokerService). */
export function brokerLogExclusionFilter(): string {
  return [
    `resource.type="cloud_run_revision"`,
    `resource.labels.service_name="${BROKER_SERVICE}"`,
    `((log_id("run.googleapis.com/requests") AND httpRequest.status>=400 AND httpRequest.status<500) OR severity=DEBUG)`,
  ].join(" AND ");
}

/** The installed dispatcher workflow (templates/.github/workflows/globalhost.yml): its `dispatch` job. */
export const DISPATCH_WORKFLOW = ".github/workflows/globalhost.yml";
/** `pull_request_target`: an owner's `factory:fix-review` label on a factory PR (ADR-0027). */
export const DISPATCH_EVENTS = ["issues", "issue_comment", "pull_request_target"] as const;
/** The installed review workflow's `review` job. Both events run the default branch's file over PR data. */
export const REVIEW_EVENTS = ["workflow_run", "pull_request_target"] as const;

/** packages/dispatch PUBLISH_PERMISSIONS: what the publisher needs (no workflows, no administration). */
export const DISPATCH_PERMISSIONS: Permissions = { contents: "write", issues: "write", pull_requests: "write", metadata: "read" };
/** packages/dispatch REVIEW_PERMISSIONS: post its review and labels; no contents, so it can't push. */
export const REVIEW_PERMISSIONS: Permissions = { issues: "write", pull_requests: "write", metadata: "read" };
/** The installed ship workflow's `merge` job (P2-04, ADR-0025), minted with the merge App. */
export const SHIP_WORKFLOW = ".github/workflows/globalhost-ship.yml";
export const SHIP_EVENTS = ["pull_request_target", "workflow_run", "workflow_dispatch"] as const;
/** The factory repo's on-demand security audit (ADR-0012): its `audit` job checks out a private target read-only. */
export const AUDIT_WORKFLOW = ".github/workflows/security-audit.yml";
export const AUDIT_ENVIRONMENT = "security-audit";
export const AUDIT_PERMISSIONS: Permissions = { contents: "read" };
/** Where the broker records each audit run's one target token (globalhost-runs, 30-day lifecycle). */
export const AUDIT_ONCE_PREFIX = "token-broker/audit-runs/";
/**
 * packages/dispatch MERGE_PERMISSIONS: post the merge-policy check, update and merge the PR, remove a stale ship label
 * and say why; read the PR's history, the factory issue, checks and statuses, and (actions read) the workflow run behind
 * a check run, so the ship workflow's own runs aren't counted as checks. No workflows, administration or secrets.
 */
export const MERGE_PERMISSIONS: Permissions = { contents: "write", pull_requests: "write", checks: "write", issues: "read", statuses: "read", metadata: "read", actions: "read" };

/**
 * The broker's allowlist, derived from the jobs that hold `id-token: write` and need an App token today: each
 * `dispatchRepos` entry's `dispatch` job, each `reviewRepos` entry's `review` job and, once `tokenBroker.mergeAppId`
 * is set, each `mergeRepos` entry's `merge` job (minted with the merge App), on the repo's default branch, in their own
 * environments. The gate jobs, `unlabel` and the release observer use the run's GITHUB_TOKEN and aren't
 * listed. Each `auditRepos` entry adds one `audit-<id>` job to the factory repo: its security audit's read token for
 * that private repo (ADR-0012 amendment 2026-12-11).
 */
export function brokerAllowlist(config: FactoryConfig, appId: string, factoryRepoName?: string): BrokerConfig {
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
    if (config.tokenBroker?.mergeAppId && config.mergeRepos.some((r) => r.id === repo.id)) {
      jobs.push({
        name: "merge",
        app: "merge",
        workflowRef: at(SHIP_WORKFLOW),
        jobWorkflowRef: at(SHIP_WORKFLOW),
        ref,
        events: [...SHIP_EVENTS],
        environment: config.mergeEnvironment,
        permissions: { ...MERGE_PERMISSIONS },
      });
    }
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
  if (config.auditRepos.length > 0) {
    if (!factoryRepoName) throw new Error("auditRepos needs the factory repo's name");
    const ref = "refs/heads/main";
    const wf = `${factoryRepoName}/${AUDIT_WORKFLOW}@${ref}`;
    repositories.push({
      id: config.factoryRepoId,
      name: factoryRepoName,
      ownerId: config.githubOwnerId,
      jobs: config.auditRepos.map((target) => ({
        name: `audit-${target.id}`,
        workflowRef: wf,
        jobWorkflowRef: wf,
        ref,
        events: ["workflow_dispatch"],
        environment: AUDIT_ENVIRONMENT,
        permissions: { ...AUDIT_PERMISSIONS },
        target: { id: target.id, name: target.name },
      })),
    });
  }
  // The broker's own schema, so a config it would refuse to start with fails at `pulumi preview` instead.
  const mergeAppId = config.tokenBroker?.mergeAppId;
  const once = config.auditRepos.length > 0 ? { oncePerRun: { bucket: RUNS_BUCKET, prefix: AUDIT_ONCE_PREFIX } } : {};
  return parseBrokerConfig({ appId, ...(mergeAppId ? { mergeAppId } : {}), ...once, repositories });
}

export interface BrokerIdentity {
  sa: gcp.serviceaccount.Account;
  member: pulumi.Output<string>;
}

/** The broker's runtime identity: the App key secret, and with `auditRepos` the audit run records (factory.ts). */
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
  /** The merge App's key secret; mounted only when a job uses the merge App (`mergeRepos`). */
  mergeAppKeySecretId?: pulumi.Input<string>;
  /** The factory repo (`owner/name`): the audit jobs' workflow refs name it. */
  factoryRepoName?: string;
  /** The secret's IAM policy: Cloud Run checks the runtime identity can read the secret when it deploys. */
  dependsOn: pulumi.Resource[];
}

export function createTokenBrokerService({ config, identity, appKeySecretId, mergeAppKeySecretId, factoryRepoName, dependsOn }: BrokerServiceInputs) {
  const broker = config.tokenBroker!;
  const { project, region } = config;
  const allowlist = brokerAllowlist(config, broker.appId, factoryRepoName);
  const mountMerge = usesMergeApp(allowlist);
  if (mountMerge && mergeAppKeySecretId === undefined) throw new Error("merge jobs need the github-merge-app-key secret");
  const mergeVolume = mountMerge
    ? [{ name: "merge-app-key", secret: { secret: mergeAppKeySecretId!, items: [{ version: "latest", path: MERGE_APP_KEY_FILE }] } }]
    : [];
  const mergeEnv = mountMerge ? [{ name: "GITHUB_MERGE_APP_PRIVATE_KEY_FILE", value: `${MERGE_APP_KEY_MOUNT}/${MERGE_APP_KEY_FILE}` }] : [];
  const mergeMount = mountMerge ? [{ name: "merge-app-key", mountPath: MERGE_APP_KEY_MOUNT }] : [];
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
        // The App key as a file, read once at startup (never an env var, so never in /proc/self/environ).
        volumes: [{ name: "app-key", secret: { secret: appKeySecretId, items: [{ version: "latest", path: APP_KEY_FILE }] } }, ...mergeVolume],
        containers: [
          {
            image: broker.image,
            ports: { containerPort: 8080 },
            envs: [
              { name: "TOKEN_BROKER_CONFIG", value: JSON.stringify(allowlist) },
              { name: "GITHUB_APP_PRIVATE_KEY_FILE", value: `${APP_KEY_MOUNT}/${APP_KEY_FILE}` },
              ...mergeEnv,
            ],
            volumeMounts: [{ name: "app-key", mountPath: APP_KEY_MOUNT }, ...mergeMount],
            resources: { limits: { cpu: "1", memory: "512Mi" }, cpuIdle: true },
          },
        ],
      },
    },
    { dependsOn },
  );
  // A flood of the public endpoint shouldn't become a logging bill: drop this service's 4xx request logs and its
  // DEBUG lines (per-request refusals of unauthenticated calls) before ingestion. Kept: 2xx/5xx request logs, the
  // broker's mint lines, 403 refusals (they need a GitHub-signed token) and its once-a-minute refusal counts.
  new gcp.logging.ProjectExclusion("token-broker-noise", {
    project,
    name: "globalhost-token-broker-noise",
    description: "Token broker: 4xx request logs and DEBUG refusals of unauthenticated calls (ADR-0022 §2)",
    filter: brokerLogExclusionFilter(),
  });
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
