// Factory GCP infrastructure in `globalhost-factory` (PLAN P1-04, ARCHITECTURE §5).
//
// Not managed here (chicken-and-egg, see infra/bootstrap/pulumi-state.sh): the state bucket
// gs://globalhost-pulumi-state and the KMS key that encrypts this stack's secrets.
// Not built (ADR-0011, ADR-0014): runner Cloud Run Job, runner image registry, sa:runner, any
// Anthropic key. The dispatcher talks to Anthropic with its own GitHub OIDC token.
import * as gcp from "@pulumi/gcp";
import * as pulumi from "@pulumi/pulumi";
import type { CloudflareConfig, DispatchRepo, FactoryConfig } from "./config.js";
import { AUDIT_ONCE_PREFIX, createTokenBrokerIdentity, createTokenBrokerService } from "./broker.js";
import { createCleanup, SPEND_PREFIX } from "./cleanup.js";
import { createDevSeeders } from "./dev-seeders.js";
import { createNightly, METRICS_PREFIX } from "./nightly.js";
import { createGhost, exceptGhostCondition, ghostLifecycleRules, ghostOn, ghostShotBuckets, type GhostPrivateConfig } from "./ghost.js";
import { createPreviews } from "./previews.js";
import { GLOBAL_DAYS_PREFIX, createRepoBucketGrants } from "./principals.js";
import { createReleaseObservers } from "./releases.js";
import { createRunReleases } from "./run-releases.js";
import { createVmReleases } from "./vm-releases.js";
import { createWorkerPreviewDeployers } from "./worker-previews.js";
import { createWorkerReleases } from "./worker-releases.js";
import { createReviewer } from "./reviews.js";

export const RUNS_BUCKET = "globalhost-runs";
export const CONTROL_BUCKET = "globalhost-control";
/** World-readable; holds only the pause mirror (ADR-0021 §7). */
export const PUBLIC_BUCKET = "globalhost-public";
export const PAUSE_MIRROR_OBJECT = "pause.json";
export const CONTROL_STATE_OBJECT = "state.json";
export const GITHUB_APP_KEY_SECRET = "github-app-key";
export const GITHUB_MERGE_APP_KEY_SECRET = "github-merge-app-key";
export const BUDGET_DISPLAY_NAME = "globalhost-factory-monthly";
export const DISPATCH_PROVIDER_ID = "globalhost-dispatch";
/** Daily metrics reports are small but would otherwise pile up forever (ADR-0020). */
export const METRICS_RETENTION_DAYS = 400;
/** Spend records outlast any report (a cycle plus the drift window) by far, and let a year be compared with the last. */
export const SPEND_RETENTION_DAYS = 400;

export const REQUIRED_APIS = [
  "artifactregistry.googleapis.com", // image store for the budget function's build (Cloud Functions 2nd gen)
  "billingbudgets.googleapis.com",
  "cloudbuild.googleapis.com",
  "cloudfunctions.googleapis.com",
  "cloudkms.googleapis.com",
  "cloudresourcemanager.googleapis.com",
  "eventarc.googleapis.com",
  "iam.googleapis.com",
  "iamcredentials.googleapis.com",
  "logging.googleapis.com",
  "pubsub.googleapis.com",
  "run.googleapis.com",
  "secretmanager.googleapis.com",
  "storage.googleapis.com",
  "sts.googleapis.com",
] as const;

export interface FunctionSource {
  archive: pulumi.asset.Archive;
  /** Content hash; part of the object name so a code change redeploys the function. */
  hash: string;
}

export interface FactoryInputs {
  config: FactoryConfig;
  billingAccount: pulumi.Input<string>;
  budgetPauseSource: FunctionSource;
  /** `owner/name` of this repo, for the image workflow's `job_workflow_ref` pin. */
  factoryRepoName: string;
  /** The built preview-router Worker (one ES module). */
  routerScript: string;
  /** Owner-set secret config; previews' edge, services and secrets are created once it exists. */
  cloudflare?: pulumi.Output<CloudflareConfig>;
  /** Secret config `previewSeatKeepEmails` (ADR-0026 §9). */
  previewSeatKeepEmails?: pulumi.Input<string[]>;
  /** Secret config `previewSeatToken`: Access: Users Read + Zero Trust: Seats Write, created by the owner. */
  previewSeatToken?: pulumi.Input<string>;
  /** Secret config `workerDeployTokens` (ADR-0035): product → a token scoped to that product's one Worker, created by the owner. */
  workerDeployTokens?: pulumi.Input<Record<string, string>>;
  /** Secret config `workerPreviewTokens` (ADR-0035 decision 5): `<product>-<part>` → a token scoped to that part's preview-only Worker. */
  workerPreviewTokens?: pulumi.Input<Record<string, string>>;
  /** The keys of `workerPreviewTokens` (not secret): which parts have a token yet. */
  workerPreviewTokenKeys?: readonly string[];
  /** Secret config `ghostPrivate` (ADR-0024): G.Host's products and Anthropic federation IDs. */
  ghostPrivate?: pulumi.Output<GhostPrivateConfig>;
}

/** The G.Host app and the MCP server (ADR-0021, ADR-0030): fixed hosts on the factory's public zone. */
export const APP_ORIGIN = "https://app.globalhost.ai";
export const MCP_ORIGIN = "https://mcp.globalhost.ai";

/** The single attribute sa:gh-dispatch is bound on. Only the dispatch provider maps it. */
export function dispatchAttributeValue(repo: DispatchRepo, environment: string): string {
  return `${repo.id}@${environment}`;
}

/**
 * Provider condition: tokens from repos owned by the pinned owner ID, from one of the listed repo IDs
 * on that repo's default branch, in the dispatch environment. Everything else is rejected at the STS
 * exchange, before any IAM binding is consulted.
 */
export function dispatchProviderCondition(config: FactoryConfig): string {
  const repoClauses = config.dispatchRepos
    .map((r) => `(assertion.repository_id == '${r.id}' && assertion.ref == 'refs/heads/${r.defaultBranch}')`)
    .join(" || ");
  return [
    `assertion.repository_owner_id == '${config.githubOwnerId}'`,
    `assertion.environment == '${config.dispatchEnvironment}'`,
    `(${repoClauses})`,
  ].join(" && ");
}

export function createFactory({
  config,
  billingAccount,
  budgetPauseSource,
  factoryRepoName,
  routerScript,
  cloudflare,
  previewSeatKeepEmails,
  previewSeatToken,
  workerDeployTokens,
  workerPreviewTokens,
  workerPreviewTokenKeys,
  ghostPrivate,
}: FactoryInputs) {
  const { project, region } = config;
  // ADR-0030: the app's Access application lives on the Cloudflare zone; without it the flag would silently do nothing.
  if (config.ghostApp === "on" && !cloudflare) throw new Error("ghostApp on needs the cloudflare config (the app.<zone> Access application)");
  if (config.site === "on" && !cloudflare) throw new Error("site on needs the cloudflare config (the www.<zone> Access bypass)");
  const projectInfo = gcp.organizations.getProjectOutput({ projectId: project });
  const projectNumber = projectInfo.number;

  // ── APIs ────────────────────────────────────────────────────────────────────────────────────────
  const apis = REQUIRED_APIS.map(
    (service) =>
      new gcp.projects.Service(`api-${service.split(".")[0]}`, { project, service, disableOnDestroy: false }),
  );
  const afterApis: pulumi.CustomResourceOptions = { dependsOn: apis };

  // ── Buckets ─────────────────────────────────────────────────────────────────────────────────────
  const labels = { system: "globalhost", "managed-by": "pulumi" };
  const runs = new gcp.storage.Bucket(
    "runs",
    {
      name: RUNS_BUCKET,
      project,
      location: region,
      uniformBucketLevelAccess: true,
      publicAccessPrevention: "enforced",
      // Run artifacts are transient: archived bundles and run.json age out after 30 days.
      lifecycleRules: [{ action: { type: "Delete" }, condition: { age: 30 } }],
      softDeletePolicy: { retentionDurationSeconds: 0 },
      labels,
    },
    afterApis,
  );

  const control = new gcp.storage.Bucket(
    "control",
    {
      name: CONTROL_BUCKET,
      project,
      location: region,
      uniformBucketLevelAccess: true,
      publicAccessPrevention: "enforced",
      // state.json and locks change often; versions give an audit trail of pause/resume and spend.
      versioning: { enabled: true },
      lifecycleRules: [
        { action: { type: "Delete" }, condition: { withState: "ARCHIVED", daysSinceNoncurrentTime: 30 } },
        { action: { type: "Delete" }, condition: { withState: "ARCHIVED", numNewerVersions: 100 } },
        // The only rules that touch live objects, each limited to its prefix: never state.json, locks or review
        // state. Versioning turns the delete into a noncurrent version, which the first rule removes 30 days later.
        { action: { type: "Delete" }, condition: { age: METRICS_RETENTION_DAYS, withState: "LIVE", matchesPrefixes: [METRICS_PREFIX] } },
        { action: { type: "Delete" }, condition: { age: SPEND_RETENTION_DAYS, withState: "LIVE", matchesPrefixes: [SPEND_PREFIX] } },
        // The global ledger (ADR-0032) is spend too, kept as long.
        { action: { type: "Delete" }, condition: { age: SPEND_RETENTION_DAYS, withState: "LIVE", matchesPrefixes: [GLOBAL_DAYS_PREFIX] } },
        // G.Host's memory and usage records (ADR-0024), only while it is on.
        ...ghostLifecycleRules(ghostOn(config)),
      ],
      softDeletePolicy: { retentionDurationSeconds: 0 },
      labels,
    },
    afterApis,
  );

  // Public pause mirror (ADR-0021 §7): `{ "paused": <bool> }`, read without credentials by the MCP Worker.
  // Public read is object get only (legacyObjectReader: no listing). The bucket can hold nothing else: its only
  // writer is the budget-pause identity, conditioned to this one object name.
  const publicBucket = new gcp.storage.Bucket(
    "public",
    {
      name: PUBLIC_BUCKET,
      project,
      location: region,
      uniformBucketLevelAccess: true,
      publicAccessPrevention: "inherited",
      // No versioning and no soft delete: one object of a few bytes, overwritten in place. No lifecycle rule
      // either, because nothing else can be written here and the one object must never age out.
      versioning: { enabled: false },
      softDeletePolicy: { retentionDurationSeconds: 0 },
      labels,
    },
    afterApis,
  );
  new gcp.storage.BucketIAMMember("public-read-objects", {
    bucket: publicBucket.name,
    role: "roles/storage.legacyObjectReader",
    member: "allUsers",
  });
  // Created paused, so write tools fail closed until the owner resumes (README, "Pause mirror"). Later changes are
  // made by the pause and resume paths, never by Pulumi.
  new gcp.storage.BucketObject(
    "pause-mirror",
    {
      bucket: publicBucket.name,
      name: PAUSE_MIRROR_OBJECT,
      content: `${JSON.stringify({ paused: true })}\n`,
      contentType: "application/json",
      cacheControl: "no-store",
    },
    { ignoreChanges: ["content", "source", "detectMd5hash", "md5hash", "crc32c"] },
  );

  // ── Workload Identity Federation ────────────────────────────────────────────────────────────────
  // The pool `github` already exists (infra/bootstrap/security-audit.sh). Import it rather than
  // creating a second pool; its `github-actions` provider stays owned by that script for now.
  const pool = new gcp.iam.WorkloadIdentityPool(
    "github-pool",
    { project, workloadIdentityPoolId: config.wifPoolId, displayName: config.wifPoolDisplayName },
    {
      ...afterApis,
      import: `projects/${project}/locations/global/workloadIdentityPools/${config.wifPoolId}`,
      protect: true,
    },
  );

  // A separate provider in the same pool: the audit provider is pinned to the factory repo's main
  // branch, this one to product repos' dispatcher jobs. Bindings use `attribute.dispatch`, which only
  // this provider maps, so audit-provider tokens can never match a dispatch binding (and vice versa).
  const dispatchProvider = new gcp.iam.WorkloadIdentityPoolProvider(
    "dispatch-provider",
    {
      project,
      workloadIdentityPoolId: pool.workloadIdentityPoolId,
      workloadIdentityPoolProviderId: DISPATCH_PROVIDER_ID,
      displayName: "globalhost dispatcher",
      description: "Product-repo dispatcher jobs (environment-scoped) -> sa:globalhost-gh-dispatch",
      oidc: { issuerUri: "https://token.actions.githubusercontent.com" },
      attributeMapping: {
        "google.subject": "assertion.sub",
        "attribute.repository": "assertion.repository",
        "attribute.repository_id": "assertion.repository_id",
        "attribute.environment": "assertion.environment",
        "attribute.dispatch": "assertion.repository_id + '@' + assertion.environment",
      },
      attributeCondition: dispatchProviderCondition(config),
    },
    afterApis,
  );

  // ── Dispatcher's bucket identity ────────────────────────────────────────────────────────────────
  // ADR-0022 §3 moves it from one shared service account to one principal set per repository, in steps the owner
  // takes (`bucketPrincipals`, README "Per-repository principals"): `service-account` (today), `both` (the per-repo
  // grants exist next to the shared ones while jobs switch), then `per-repo` (the shared account is gone).
  const dispatchPrincipal = (repo: DispatchRepo) =>
    pulumi.interpolate`principalSet://iam.googleapis.com/${pool.name}/attribute.dispatch/${dispatchAttributeValue(repo, config.dispatchEnvironment)}`;
  let ghDispatch: gcp.serviceaccount.Account | undefined;
  if (config.bucketPrincipals !== "per-repo") {
    const sa = new gcp.serviceaccount.Account(
      "gh-dispatch",
      {
        project,
        accountId: "globalhost-gh-dispatch",
        displayName: "globalhost dispatcher (product repos' globalhost.yml)",
        description: `Kill switch/spend/locks in globalhost-control, run artifacts in globalhost-runs${config.removeDirectAppKeyAccess ? "; App tokens come from the token broker" : ", the App key"}.`,
      },
      afterApis,
    );
    const member = pulumi.interpolate`serviceAccount:${sa.email}`;

    config.dispatchRepos.forEach((repo) => {
      new gcp.serviceaccount.IAMMember(`gh-dispatch-wif-${repo.id}`, {
        serviceAccountId: sa.name,
        role: "roles/iam.workloadIdentityUser",
        member: dispatchPrincipal(repo),
      });
    });

    // gh-dispatch: bucket- and secret-level only. No project-level role.
    new gcp.storage.BucketIAMMember("gh-dispatch-control-rw", {
      bucket: control.name,
      role: "roles/storage.objectUser", // read/write/delete: state.json, spend, lock objects (CAS via generation match)
      member,
      // Never G.Host's objects (ADR-0024). createGhost also refuses unless this account doesn't exist (per-repo).
      ...(ghostOn(config) ? { condition: { title: "not-ghost", expression: control.name.apply(exceptGhostCondition) } } : {}),
    });
    new gcp.storage.BucketIAMMember("gh-dispatch-runs-create", {
      bucket: runs.name,
      role: "roles/storage.objectCreator", // archive bundle + run.json; no overwrite or delete
      member,
    });
    new gcp.storage.BucketIAMMember("gh-dispatch-runs-read", {
      bucket: runs.name,
      role: "roles/storage.objectViewer",
      member,
    });
    ghDispatch = sa;
  }
  const ghDispatchMember = ghDispatch ? pulumi.interpolate`serviceAccount:${ghDispatch.email}` : undefined;
  // One principal set per repository, each conditioned on that repo's own objects only (src/principals.ts).
  if (config.bucketPrincipals !== "service-account") {
    for (const repo of config.dispatchRepos) {
      createRepoBucketGrants({ kind: "dispatch", repo, member: dispatchPrincipal(repo), control, runs, controlStateObject: CONTROL_STATE_OBJECT });
    }
  }

  // ── Reviewer (PLAN P2-01, ADR-0018): its own provider and identity; review objects only ─────────────
  const reviewer = createReviewer({ config, pool, control, runs, controlStateObject: CONTROL_STATE_OBJECT, afterApis });

  // ── Nightly (PLAN P1-13, ADR-0020): reads both buckets, writes only metrics/ ───────────────────────
  const nightly = createNightly({ config, factoryRepoName, pool, control, runs, afterApis });

  // ── Cleanup (PLAN P1-13 slice 2, ADR-0020): its own workflow and identity; its dev-project grants are in previews.ts ──
  const cleanup = createCleanup({ config, factoryRepoName, pool, control, afterApis });

  // ── Secret: GitHub App private key (value added by the owner via infra/github-app) ─────────────
  const appKey = new gcp.secretmanager.Secret(
    "github-app-key",
    {
      project,
      secretId: GITHUB_APP_KEY_SECRET,
      replication: { auto: {} },
      deletionProtection: true,
      labels,
    },
    afterApis,
  );
  // ── Token broker (ADR-0022 §2): mints per-repository, per-job tokens; the key's only reader once the flag is on ──
  const brokerIdentity = createTokenBrokerIdentity(config, afterApis);
  // The direct readers, until the owner flips removeDirectAppKeyAccess after verifying the broker. The reviewer mints
  // only REVIEW_PERMISSIONS tokens with it, but the key itself can mint any of the App's permissions: that scoping is
  // self-restraint in trusted code (ADR-0018), which is what the broker replaces.
  const directReaders = config.removeDirectAppKeyAccess
    ? []
    : [ghDispatchMember, reviewer?.member].filter((m): m is pulumi.Output<string> => m !== undefined);
  const appKeyReaders = brokerIdentity ? [brokerIdentity.member, ...directReaders] : directReaders;
  // Authoritative: this is the secret's entire IAM policy, so nothing else can be granted on it
  // out of band without showing up as drift.
  const appKeyPolicy = new gcp.secretmanager.SecretIamPolicy("github-app-key-policy", {
    project,
    secretId: appKey.secretId,
    policyData: pulumi.jsonStringify({
      bindings: [{ role: "roles/secretmanager.secretAccessor", members: appKeyReaders }],
    }),
  });
  // ── Secret: the merge App's private key (ADR-0015 §10, ADR-0025). Created once tokenBroker.mergeAppId is set; the
  // owner adds its value. Its only reader is the broker: no workflow, job or person's identity is granted it. ──
  let mergeAppKey: gcp.secretmanager.Secret | undefined;
  let mergeAppKeyPolicy: gcp.secretmanager.SecretIamPolicy | undefined;
  if (config.tokenBroker?.mergeAppId && brokerIdentity) {
    mergeAppKey = new gcp.secretmanager.Secret(
      "github-merge-app-key",
      { project, secretId: GITHUB_MERGE_APP_KEY_SECRET, replication: { auto: {} }, deletionProtection: true, labels },
      afterApis,
    );
    mergeAppKeyPolicy = new gcp.secretmanager.SecretIamPolicy("github-merge-app-key-policy", {
      project,
      secretId: mergeAppKey.secretId,
      policyData: pulumi.jsonStringify({ bindings: [{ role: "roles/secretmanager.secretAccessor", members: [brokerIdentity.member] }] }),
    });
  }
  const broker = brokerIdentity
    ? createTokenBrokerService({
        config,
        identity: brokerIdentity,
        appKeySecretId: appKey.secretId,
        ...(mergeAppKey ? { mergeAppKeySecretId: mergeAppKey.secretId } : {}),
        factoryRepoName,
        dependsOn: [appKeyPolicy, ...(mergeAppKeyPolicy ? [mergeAppKeyPolicy] : [])],
      })
    : undefined;
  // One audit target token per workflow run (ADR-0012 amendment 2026-12-11): the broker creates one object per run
  // under this prefix, create-only (no read, overwrite or delete), and the bucket's 30-day rule removes it.
  if (brokerIdentity && config.auditRepos.length > 0) {
    new gcp.storage.BucketIAMMember("token-broker-audit-runs-create", {
      bucket: runs.name,
      role: "roles/storage.objectCreator",
      member: brokerIdentity.member,
      condition: {
        title: "audit-run-records-only",
        expression: pulumi.interpolate`resource.name.startsWith("projects/_/buckets/${runs.name}/objects/${AUDIT_ONCE_PREFIX}")`,
      },
    });
  }

  // ── Budget → Pub/Sub → budget-pause function ───────────────────────────────────────────────────
  const budgetTopic = new gcp.pubsub.Topic(
    "budget-alerts",
    { project, name: "globalhost-budget-alerts", messageRetentionDuration: "86400s", labels },
    afterApis,
  );
  // Cloud Billing publishes as this Google-managed account.
  new gcp.pubsub.TopicIAMMember("budget-alerts-billing-publisher", {
    project,
    topic: budgetTopic.name,
    role: "roles/pubsub.publisher",
    member: "serviceAccount:billing-budget-alert@system.gserviceaccount.com",
  });

  // Runtime identity of the function, also used as the Eventarc trigger identity.
  const pauseSa = new gcp.serviceaccount.Account(
    "budget-pause",
    {
      project,
      accountId: "globalhost-budget-pause",
      displayName: "globalhost budget-pause function",
      description: "Sets paused=true in gs://globalhost-control/state.json at 100% of the factory budget.",
    },
    afterApis,
  );
  const pauseMember = pulumi.interpolate`serviceAccount:${pauseSa.email}`;
  new gcp.storage.BucketIAMMember("budget-pause-control-state", {
    bucket: control.name,
    role: "roles/storage.objectUser",
    member: pauseMember,
    condition: {
      title: "state-object-only",
      expression: pulumi.interpolate`resource.name == "projects/_/buckets/${control.name}/objects/${CONTROL_STATE_OBJECT}"`,
    },
  });

  // The pause mirror is written first (ADR-0021 §7): this one object in the public bucket and nothing else.
  new gcp.storage.BucketIAMMember("budget-pause-public-mirror", {
    bucket: publicBucket.name,
    role: "roles/storage.objectUser",
    member: pauseMember,
    condition: {
      title: "pause-mirror-only",
      expression: pulumi.interpolate`resource.name == "projects/_/buckets/${publicBucket.name}/objects/${PAUSE_MIRROR_OBJECT}"`,
    },
  });

  // Build identity for the function (instead of the over-privileged default compute account).
  const buildSa = new gcp.serviceaccount.Account(
    "functions-build",
    { project, accountId: "globalhost-fn-build", displayName: "globalhost Cloud Functions builds" },
    afterApis,
  );
  const buildMember = pulumi.interpolate`serviceAccount:${buildSa.email}`;
  const buildLogs = new gcp.projects.IAMMember("functions-build-logs", {
    project,
    role: "roles/logging.logWriter",
    member: buildMember,
  });
  // Cloud Functions copies the source into its own staging bucket before building, and a custom build
  // identity must be able to read it. That bucket is Google-created (on first deploy), so the grant is
  // project-level but conditioned on that one bucket's name: no access to control, runs or anything else.
  const stagingBucket = pulumi.interpolate`gcf-v2-sources-${projectNumber}-${region}`;
  const buildStaging = new gcp.projects.IAMMember("functions-build-staging", {
    project,
    role: "roles/storage.objectViewer",
    member: buildMember,
    condition: {
      title: "gcf-v2-sources only",
      // The bucket itself or its objects; an exact prefix so a lookalike name doesn't match.
      expression: pulumi.interpolate`resource.name == "projects/_/buckets/${stagingBucket}" || resource.name.startsWith("projects/_/buckets/${stagingBucket}/")`,
    },
  });

  // Function images. Cloud Functions 2nd gen always builds a container; this repo replaces the
  // auto-created `gcf-artifacts` one so a cleanup policy applies (cheap by default).
  const functionImages = new gcp.artifactregistry.Repository(
    "function-images",
    {
      project,
      location: region,
      repositoryId: "globalhost-functions",
      format: "DOCKER",
      description: "Cloud Functions build output (budget-pause). Keeps the 2 newest versions.",
      cleanupPolicyDryRun: false,
      cleanupPolicies: [
        { id: "keep-newest-2", action: "KEEP", mostRecentVersions: { keepCount: 2 } },
        { id: "delete-older-than-7d", action: "DELETE", condition: { tagState: "ANY", olderThan: "604800s" } },
      ],
      labels,
    },
    afterApis,
  );
  const buildImages = new gcp.artifactregistry.RepositoryIamMember("functions-build-images", {
    project,
    location: region,
    repository: functionImages.name,
    role: "roles/artifactregistry.writer",
    member: buildMember,
  });

  // Function source. Pulumi owns the single object and deletes the previous one when the hash changes,
  // so there is nothing for a lifecycle rule to clean up.
  const sourceBucket = new gcp.storage.Bucket(
    "function-source",
    {
      name: "globalhost-functions-source",
      project,
      location: region,
      uniformBucketLevelAccess: true,
      publicAccessPrevention: "enforced",
      softDeletePolicy: { retentionDurationSeconds: 0 },
      labels,
    },
    afterApis,
  );
  const buildSource = new gcp.storage.BucketIAMMember("functions-build-source", {
    bucket: sourceBucket.name,
    role: "roles/storage.objectViewer",
    member: buildMember,
  });
  const sourceObject = new gcp.storage.BucketObject("budget-pause-source", {
    bucket: sourceBucket.name,
    name: `budget-pause-${budgetPauseSource.hash}.zip`,
    source: budgetPauseSource.archive,
  });

  const pauseFunction = new gcp.cloudfunctionsv2.Function(
    "budget-pause",
    {
      project,
      location: region,
      name: "globalhost-budget-pause",
      description: "Pauses the factory when the GCP budget reaches 100%",
      buildConfig: {
        runtime: "nodejs24",
        entryPoint: "budgetPause",
        serviceAccount: buildSa.id,
        dockerRepository: functionImages.id,
        source: { storageSource: { bucket: sourceBucket.name, object: sourceObject.name } },
      },
      serviceConfig: {
        serviceAccountEmail: pauseSa.email,
        minInstanceCount: 0,
        maxInstanceCount: 1,
        availableMemory: "256M",
        timeoutSeconds: 60,
        ingressSettings: "ALLOW_INTERNAL_ONLY",
        allTrafficOnLatestRevision: true,
        environmentVariables: {
          CONTROL_BUCKET: control.name,
          STATE_OBJECT: CONTROL_STATE_OBJECT,
          PUBLIC_BUCKET: publicBucket.name,
          PAUSE_MIRROR_OBJECT,
          BUDGET_DISPLAY_NAME,
        },
      },
      eventTrigger: {
        triggerRegion: region,
        eventType: "google.cloud.pubsub.topic.v1.messagePublished",
        pubsubTopic: budgetTopic.id,
        // A failed write must be retried, or a 100% notification could be lost.
        retryPolicy: "RETRY_POLICY_RETRY",
        serviceAccountEmail: pauseSa.email,
      },
    },
    // The build fails (and leaves a FAILED function behind) if it starts before its identity can act.
    { dependsOn: [...apis, buildLogs, buildStaging, buildImages, buildSource] },
  );
  // The trigger identity may invoke only this function's service.
  new gcp.cloudrunv2.ServiceIamMember("budget-pause-invoker", {
    project,
    location: region,
    // A function whose first build failed has no service; say so rather than bind to "".
    name: pauseFunction.serviceConfig.apply((s) => {
      if (!s?.service) throw new Error("globalhost-budget-pause has no Cloud Run service (failed build?); delete it, `pulumi refresh`, and re-run");
      return s.service;
    }),
    role: "roles/run.invoker",
    member: pauseMember,
  });

  // ── Previews (PLAN P1-11): image registry, edge, and each product's dev-project resources ─────────
  // ── Release observation (PLAN P1-12): read-only Cloud Build access on prod projects ───────────────
  const releases = createReleaseObservers({ config, pool, afterApis });
  // ── Dev seeding (ADR-0036): opt-in per preview product; writes fixtures to its dev project only ──
  const devSeeders = createDevSeeders({ config, pool, afterApis });
  // ── VM releases (ADR-0022 §8-12): signing key, release bucket, signer identity, VM snapshots ─────────
  const vmReleases = createVmReleases({ config, pool, afterApis });
  // ── Cloud Run releases (ADR-0033): deployer identity, release images, rights on one service. Off unless listed. ──
  const runReleases = createRunReleases({ config, pool, afterApis });
  // ── Workers releases (ADR-0035): deploy identity, a token scoped to one Worker, its secret. Off unless listed. ──
  const workerPreviews = createWorkerPreviewDeployers({
    config,
    pool,
    afterApis,
    ...(cloudflare ? { cloudflare } : {}),
    ...(workerPreviewTokens ? { workerPreviewTokens } : {}),
    ...(workerPreviewTokenKeys ? { workerPreviewTokenKeys } : {}),
  });
  const workerReleases = createWorkerReleases({ config, pool, afterApis, ...(cloudflare ? { cloudflare } : {}), ...(workerDeployTokens ? { workerDeployTokens } : {}) });

  const previews = createPreviews({
    config,
    factoryRepoName,
    pool,
    afterApis,
    routerScript,
    cleanupMember: cleanup.member,
    ...(cloudflare ? { cloudflare } : {}),
    ...(previewSeatKeepEmails ? { previewSeatKeepEmails } : {}),
    ...(previewSeatToken ? { previewSeatToken } : {}),
  });

  // Created after the function: Pub/Sub drops messages published before the trigger's subscription exists.
  // Dev projects count against the same budget (ARCHITECTURE §5.2), so a runaway preview pauses the factory too.
  new gcp.billing.Budget(
    "factory-budget",
    {
      billingAccount,
      displayName: BUDGET_DISPLAY_NAME,
      budgetFilter: {
        projects: pulumi
          .all([projectNumber, previews.previewProjectNumbers])
          .apply(([factory, dev]) => [factory, ...dev].map((n) => `projects/${n}`)),
        calendarPeriod: "MONTH",
        creditTypesTreatment: "INCLUDE_ALL_CREDITS",
      },
      amount: { specifiedAmount: { currencyCode: "USD", units: String(config.monthlyBudgetUsd) } },
      thresholdRules: config.budgetThresholds.map((thresholdPercent) => ({
        thresholdPercent,
        spendBasis: "CURRENT_SPEND",
      })),
      allUpdatesRule: { pubsubTopic: budgetTopic.id, schemaVersion: "1.0" },
    },
    { dependsOn: [...apis, pauseFunction] },
  );

  // ── G.Host chat backend (ADR-0024, src/ghost.ts): nothing unless ghost.enabled is on ──
  const ghost = createGhost({
    config,
    control,
    afterApis,
    ...(cloudflare ? { access: cloudflare.apply((c) => ({ teamDomain: c.teamDomain, ownerEmails: c.ownerEmails })) } : {}),
    ...(previews.ghostAppAccessAud ? { appAud: previews.ghostAppAccessAud } : {}),
    ...(ghostPrivate ? { ghostPrivate } : {}),
    appOrigin: APP_ORIGIN,
    mcpOrigin: MCP_ORIGIN,
  });

  return {
    projectNumber,
    runsBucket: runs.name,
    controlBucket: control.name,
    controlStateObject: CONTROL_STATE_OBJECT,
    publicBucket: publicBucket.name,
    pauseMirrorUrl: pulumi.interpolate`https://storage.googleapis.com/${publicBucket.name}/${PAUSE_MIRROR_OBJECT}`,
    ghDispatchServiceAccount: ghDispatch?.email,
    workloadIdentityProvider: dispatchProvider.name,
    githubAppKeySecret: appKey.id,
    githubMergeAppKeySecret: mergeAppKey?.id,
    budgetTopic: budgetTopic.id,
    budgetPauseFunction: pauseFunction.name,
    imagesRepository: previews.imagesRepository,
    imagePublisherServiceAccount: previews.imagePublisherServiceAccount,
    imagesWorkloadIdentityProvider: previews.imagesWorkloadIdentityProvider,
    previews: previews.previews,
    previewSharesKvNamespaceId: previews.previewSharesKvNamespaceId,
    ghostAppAccessAud: previews.ghostAppAccessAud,
    releaseObservers: releases.releaseObservers,
    devSeeders: devSeeders.devSeeders,
    vmReleases: vmReleases.vmReleases,
    cloudRunReleases: runReleases.cloudRunReleases,
    workerReleases: workerReleases.workerReleases,
    workerPreviews: workerPreviews.workerPreviews,
    reviewServiceAccount: reviewer?.serviceAccount,
    reviewWorkloadIdentityProvider: reviewer?.workloadIdentityProvider,
    nightlyServiceAccount: nightly.serviceAccount,
    nightlyWorkloadIdentityProvider: nightly.workloadIdentityProvider,
    cleanupServiceAccount: cleanup.serviceAccount,
    cleanupWorkloadIdentityProvider: cleanup.workloadIdentityProvider,
    tokenBrokerUrl: broker?.url,
    tokenBrokerServiceAccount: broker?.serviceAccount,
    ghostServiceUrl: ghost?.url,
    ghostServiceAccount: ghost?.serviceAccount,
    ghostServiceAccountUniqueId: ghost?.serviceAccountUniqueId,
    // The app Worker's GHOST_SHOT_BUCKETS (packages/app/wrangler.jsonc), as JSON.
    ghostShotBuckets: JSON.stringify(ghostShotBuckets(config.previews)),
  };
}
