import { OwnerPasskeySchema } from "@globalhost/core";
import { z } from "zod";
import { GhostConfigSchema } from "./ghost.js";

/** Immutable numeric IDs only: names can be renamed and re-registered (ADR-0013). */
const numericId = z.string().regex(/^[1-9][0-9]{0,19}$/, "expected a numeric GitHub ID");

export const DispatchRepoSchema = z
  .object({
    /** `owner/name`, for readability and the README; access is pinned by `id`. */
    name: z.string().regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/),
    id: numericId,
    defaultBranch: z.string().regex(/^[A-Za-z0-9._/-]+$/),
  })
  .strict();
export type DispatchRepo = z.infer<typeof DispatchRepoSchema>;

const projectId = z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/);

/**
 * A write method's name anywhere in the rules, comments and strings included: dev buckets are written by the seeder
 * only (ADR-0036). Matching the bare word, rather than parsing `allow` statements, leaves nothing for a comment or a
 * string to hide.
 */
const CLIENT_WRITE_RULE = /\b(write|create|update|delete)\b/i;

/**
 * The dev project's default Firebase Storage bucket, kept in Pulumi (ADR-0036 amendment, `src/dev-storage.ts`). The
 * bucket itself is made by Firebase (console, Storage) and always imported; Pulumi owns its rules and the preview
 * runtime's read grant on it. Committed to a public repo: rules only, never secrets.
 */
export const DevStorageSchema = z
  .object({
    /**
     * The bucket's Firebase Storage rules, verbatim. Clients may read at most: the words write, create, update and
     * delete may not appear at all. What they may read is not checked here; review that in the PR.
     */
    rules: z
      .string()
      .max(10_000)
      .refine((r) => r.startsWith("rules_version = '2';\nservice firebase.storage {\n"), "rules must start with rules_version '2' and service firebase.storage")
      .refine((r) => !CLIENT_WRITE_RULE.test(r), "rules must not mention write, create, update or delete (clients never write)"),
    /**
     * Set when the rules, their release and the runtime's grant were made by hand: the live ruleset's ID. The first
     * `pulumi up` then imports all three instead of creating them, and fails (changing nothing) unless the live ruleset's
     * source equals `rules` exactly. Ignored once they're in state.
     */
    importRulesetId: z
      .string()
      .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
      .optional(),
  })
  .strict();
export type DevStorage = z.infer<typeof DevStorageSchema>;

/** A product whose PRs get hosted previews in its own dev project (PLAN P1-11, ARCHITECTURE §2.6). */
export const PreviewProductSchema = z
  .object({
    /** factory.yaml `product`; also the prefix of preview hosts and resource names. */
    product: z.string().regex(/^[a-z][a-z0-9-]{0,18}[a-z0-9]$/),
    /** Never the prod project: previews only ever touch dev data (ADR-0007). */
    devProject: projectId.refine((p) => p.endsWith("-dev"), "a preview project id must end in -dev"),
    repo: DispatchRepoSchema,
    /** Hosted parts (factory.yaml part names, no hyphens); one `<product>-<part>-preview` service each. */
    parts: z.array(z.string().regex(/^[a-z][a-z0-9]{0,19}$/)).min(1),
    /**
     * Opt-in (ADR-0036, `src/dev-seeders.ts`): the `<product>-dev-seeder` identity, which only the default branch's
     * `globalhost-seed.yml` can mint, writes the product's fixtures to the dev project's Firestore and default bucket.
     */
    seed: z.boolean().default(false),
    /** Opt-in: the default Storage bucket, its rules, and `preview-runtime` reading its objects (`src/dev-storage.ts`). */
    storage: DevStorageSchema.optional(),
  })
  .strict()
  // `<product>-dev-seeder` is a service account ID, which stops at 30 characters.
  .refine((p) => !p.seed || p.product.length <= 19, "a product with seed on must be at most 19 characters");
export type PreviewProduct = z.infer<typeof PreviewProductSchema>;

/**
 * An existing Cloud Build trigger in the product's prod project, imported and kept in Pulumi so its intended config is
 * reviewed in PRs and `pulumi preview --refresh` shows live drift (ADR-0019: the pilot's trigger ran an inline `echo`
 * for weeks). It always builds from a config file in
 * the repo: there is deliberately no field for inline steps. These values are committed to a public repo; never put
 * secrets in substitutions.
 */
export const ReleaseTriggerSchema = z
  .object({
    /** Pulumi resource name suffix: `<product>-trigger-<key>`. */
    key: z.string().regex(/^[a-z][a-z0-9-]{0,30}$/),
    /** The existing trigger's UUID, for the import. */
    id: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
    name: z.string().regex(/^[A-Za-z][A-Za-z0-9-]{0,63}$/),
    description: z.string().max(500).optional(),
    /** Push branch regex on the product repo, anchored and literal (no `.` or other regex metacharacters), e.g. `^main$`. */
    branch: z.string().regex(/^\^[A-Za-z0-9_/-]+\$$/),
    /** Build config file in the repo; no `..` or hidden path segments. */
    filename: z.string().regex(/^[A-Za-z0-9_-][A-Za-z0-9._-]*(\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*\.ya?ml$/),
    /** The Cloud Run service it deploys, rendered as the `_SERVICE_NAME` substitution. */
    service: z.string().regex(/^[a-z][a-z0-9-]{0,47}[a-z0-9]$/),
    /** Other substitutions; `_SERVICE_NAME` comes from `service`. */
    substitutions: z.record(z.string().regex(/^_[A-Z0-9_]+$/), z.string().max(200)).default({}),
    tags: z.array(z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/)).default([]),
    disabled: z.boolean().default(false),
  })
  .strict()
  .refine((t) => !("_SERVICE_NAME" in t.substitutions), "set _SERVICE_NAME with `service`, not in substitutions");
export type ReleaseTrigger = z.infer<typeof ReleaseTriggerSchema>;

/**
 * A product whose merges the factory watches deploy (PLAN P1-12): read-only access to Cloud Build builds in its
 * prod project, for the default branch's `globalhost-release.yml` only (ADR-0017). Its prod Cloud Build triggers
 * (`triggers`) are imported and managed here too, changed only by the owner's `pulumi up` (ADR-0019).
 */
export const ReleaseObserverSchema = z
  .object({
    product: z.string().regex(/^[a-z][a-z0-9-]{0,18}[a-z0-9]$/),
    prodProject: projectId.refine((p) => !p.endsWith("-dev"), "the release observer watches the prod project"),
    repo: DispatchRepoSchema,
    triggers: z.array(ReleaseTriggerSchema).default([]),
  })
  .strict();
export type ReleaseObserver = z.infer<typeof ReleaseObserverSchema>;

/**
 * A product released by the `gce-vm-pull` adapter (ADR-0022 §8-12, `src/vm-releases.ts`): its release bucket and KMS
 * signing key in the prod project, the `<product>-release` identity that signs and publishes, the VM's read access, and
 * a daily snapshot schedule for the VM's disk.
 */
export const VmReleaseSchema = z
  .object({
    product: z.string().regex(/^[a-z][a-z0-9-]{0,18}[a-z0-9]$/),
    /** Where the VM, the bucket and the key live. */
    prodProject: projectId.refine((p) => !p.endsWith("-dev"), "a VM release targets the prod project"),
    repo: DispatchRepoSchema,
    /** The VM's region: the bucket and key ring live here (no egress charge for the VM's pulls), and the snapshots. */
    region: z.string().regex(/^[a-z]+-[a-z]+[0-9]$/),
    /** Defaults to `<prodProject>-<product>-releases`. */
    bucket: z
      .string()
      .regex(/^[a-z0-9][a-z0-9_-]{1,61}[a-z0-9]$/)
      .optional(),
    /**
     * The VM's service account: it gets read-only access to the bucket. Its own account, not the default compute one,
     * which usually holds Editor on the project.
     */
    vmServiceAccount: z
      .email()
      .refine((e) => !e.endsWith("-compute@developer.gserviceaccount.com"), "vmServiceAccount must not be the default compute service account"),
    /** The VM's boot disk. When set, the snapshot schedule is attached to it; otherwise the owner attaches it. */
    disk: z
      .object({
        name: z.string().regex(/^[a-z][a-z0-9-]{0,61}[a-z0-9]$/),
        zone: z.string().regex(/^[a-z]+-[a-z]+[0-9]-[a-z]$/),
      })
      .strict()
      .optional(),
    /** Daily snapshot start time (UTC, on the hour). */
    snapshotStartTime: z
      .string()
      .regex(/^(?:[01][0-9]|2[0-3]):00$/)
      .default("04:00"),
  })
  .strict()
  .refine((v) => (v.bucket ?? `${v.prodProject}-${v.product}-releases`).length <= 63, "bucket name is longer than 63 characters; set `bucket`")
  .refine((v) => v.disk === undefined || v.disk.zone.startsWith(`${v.region}-`), "disk.zone must be in `region`");
export type VmRelease = z.infer<typeof VmReleaseSchema>;

/**
 * A product released by the `cloudflare-workers` adapter (ADR-0035, `src/worker-releases.ts`): the
 * `<product>-worker-release` identity and the secret holding the owner-made Cloudflare token scoped to its one Worker.
 */
export const WorkerReleaseSchema = z
  .object({
    /** At most 15 characters: `<product>-worker-release` is a service account ID, which stops at 30. */
    product: z.string().regex(/^[a-z][a-z0-9-]{0,13}[a-z0-9]$/),
    repo: DispatchRepoSchema,
    /** The Worker's script name. It must already exist. */
    worker: z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,48}[a-z0-9])?$/),
  })
  .strict();
export type WorkerRelease = z.infer<typeof WorkerReleaseSchema>;

/**
 * A part whose previews are Worker Previews (ADR-0035 decision 5, `src/worker-previews.ts`): the preview-only Worker
 * `<worker>-preview`, the Access application in front of its previews, and the preview router's entry for
 * `<product>-<part>-pr-<n>.<zone>`.
 */
export const WorkerPreviewSchema = z
  .object({
    product: z
      .string()
      .regex(/^[a-z][a-z0-9-]{0,18}[a-z0-9]$/)
      .refine((p) => !p.includes("--"), "a product with `--` can't be a preview host"),
    repo: DispatchRepoSchema,
    /** The factory.yaml part name (no hyphens). */
    part: z.string().regex(/^[a-z][a-z0-9]{0,19}$/),
    /** The production Worker's script name. `pr-<n>-<worker>-preview` must fit one DNS label, so at most 44 characters. */
    worker: z
      .string()
      .regex(/^[a-z0-9](?:[a-z0-9-]{0,42}[a-z0-9])?$/)
      .refine((w) => !w.includes("--"), "a Worker name with `--` can't be a preview host"),
  })
  .strict();
export type WorkerPreview = z.infer<typeof WorkerPreviewSchema>;

/**
 * A product released by the `cloud-run` adapter (ADR-0033, `src/run-releases.ts`): the `<product>-deploy` identity,
 * its release image repository and its rights on the one service. Off unless listed.
 */
export const CloudRunReleaseSchema = z
  .object({
    product: z.string().regex(/^[a-z][a-z0-9-]{0,18}[a-z0-9]$/),
    prodProject: projectId.refine((p) => !p.endsWith("-dev"), "a Cloud Run release targets the prod project"),
    repo: DispatchRepoSchema,
    region: z.string().regex(/^[a-z]+-[a-z]+[0-9]$/),
    /** The Cloud Run service the rollout updates; nothing else in the project is reachable. */
    service: z.string().regex(/^[a-z](?:[a-z0-9-]{0,47}[a-z0-9])?$/),
    /** The service's runtime account: the only one the deployer may act as. */
    runtimeServiceAccount: z
      .email()
      .refine((e) => !e.endsWith("-compute@developer.gserviceaccount.com"), "runtimeServiceAccount must not be the default compute service account"),
    /** The Artifact Registry repository id; defaults to `<product>-releases`. */
    repository: z
      .string()
      .regex(/^[a-z][a-z0-9-]{0,62}$/)
      .optional(),
  })
  .strict();
export type CloudRunRelease = z.infer<typeof CloudRunReleaseSchema>;

/** Not committed: identifiers are kept out of the public repo (`pulumi config set --secret cloudflare`). */
export const CloudflareConfigSchema = z
  .object({
    accountId: z.string().regex(/^[a-f0-9]{32}$/),
    zoneId: z.string().regex(/^[a-f0-9]{32}$/),
    zone: z.string().regex(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/),
    /** Access team domain; the `iss` access-guard checks is `https://<teamDomain>`. */
    teamDomain: z.string().regex(/^[a-z0-9-]+\.cloudflareaccess\.com$/),
    /** Who may open previews. */
    ownerEmails: z.array(z.email()).min(1),
    /**
     * The account's one-time PIN identity provider (ADR-0026 §2): the only login method on the guests' application.
     * Read from the dashboard or API once; the Pulumi token isn't given identity-provider read access for it.
     */
    otpIdentityProviderId: z.uuid(),
  })
  .strict();
export type CloudflareConfig = z.infer<typeof CloudflareConfigSchema>;

/** The token broker (ADR-0022 §2, `src/broker.ts`). Its service is created once this is set. */
export const TokenBrokerConfigSchema = z
  .object({
    /** Published by token-broker-image.yml on main; change only by PR. */
    image: z
      .string()
      .regex(/^[a-z0-9-]+-docker\.pkg\.dev\/[a-z0-9-]+\/[a-z0-9-]+\/token-broker@sha256:[a-f0-9]{64}$/, "expected a token-broker image pinned by digest"),
    /** The factory GitHub App's ID (not a secret: product repos hold it as the variable GLOBALHOST_APP_ID). */
    appId: numericId,
    /**
     * The `globalhost-merge` App's ID (ADR-0015 §10, ADR-0025), once the owner has created it. Setting it creates the
     * `github-merge-app-key` secret (the owner adds its value); `mergeRepos` then lists the ship jobs.
     */
    mergeAppId: numericId.optional(),
  })
  .strict()
  .refine((t) => t.mergeAppId === undefined || t.mergeAppId !== t.appId, "the merge App must be a separate App");
export type TokenBrokerConfig = z.infer<typeof TokenBrokerConfigSchema>;

export const FactoryConfigSchema = z
  .object({
    project: projectId,
    region: z.string().regex(/^[a-z]+-[a-z]+[0-9]$/),
    githubOwnerId: numericId,
    dispatchRepos: z.array(DispatchRepoSchema).min(1),
    /** GitHub environment a product repo's dispatcher job must run in to get sa:gh-dispatch. */
    dispatchEnvironment: z.string().regex(/^[A-Za-z0-9_-]+$/).default("globalhost"),
    /** Existing WIF pool (created by infra/bootstrap/security-audit.sh); imported, not duplicated. */
    wifPoolId: z.string().default("github"),
    wifPoolDisplayName: z.string().default("GitHub Actions"),
    monthlyBudgetUsd: z.number().positive().default(25),
    budgetThresholds: z.array(z.number().positive().max(2)).min(1).default([0.4, 0.8, 1.0]),
    /** The factory repo's numeric ID: only its main-branch image workflow may publish images. */
    factoryRepoId: numericId,
    previews: z.array(PreviewProductSchema).default([]),
    releaseObservers: z.array(ReleaseObserverSchema).default([]),
    vmReleases: z.array(VmReleaseSchema).default([]),
    /** ADR-0033: products deployed by the `cloud-run` adapter. Empty (the default) creates nothing. */
    cloudRunReleases: z.array(CloudRunReleaseSchema).default([]),
    /** ADR-0035: products deployed by the `cloudflare-workers` adapter. Empty (the default) creates nothing. */
    workerReleases: z.array(WorkerReleaseSchema).default([]),
    workerPreviews: z.array(WorkerPreviewSchema).default([]),
    /**
     * Product repos whose `globalhost-review.yml` may act as the review identity (PLAN P2-01, ADR-0018). Each must
     * also be in `dispatchRepos`, with the same name and default branch. `name` must be GitHub's canonical casing
     * (as GITHUB_REPOSITORY reports it): the spend-record IAM condition matches it case-sensitively.
     */
    reviewRepos: z.array(DispatchRepoSchema).default([]),
    /** GitHub environment the review job must run in to get the review identity. Never the dispatch environment. */
    reviewEnvironment: z.string().regex(/^[A-Za-z0-9_-]+$/).default("globalhost-review"),
    /**
     * Product repos whose `globalhost-ship.yml` may get a merge App token from the broker (P2-04, ADR-0025). Each must
     * be in `dispatchRepos` (same name and default branch), and should be one whose ruleset requires
     * `globalhost/merge-policy` from the merge App: on a repo without enforced rulesets (a free private repo) the check
     * isn't enforced, and its releases require an owner's merge (ADR-0022 §1), which the merge App isn't.
     */
    mergeRepos: z.array(DispatchRepoSchema).default([]),
    /** GitHub environment the ship job must run in to get a merge token. Never the dispatch or review environment. */
    mergeEnvironment: z.string().regex(/^[A-Za-z0-9_-]+$/).default("globalhost-merge"),
    /**
     * Private repos the on-demand security audit may read (ADR-0012 amendment 2026-12-11): the factory repo's
     * `security-audit.yml` `audit` job, on main in environment `security-audit`, gets a contents: read token for one of
     * them from the broker (job `audit-<id>`). Each must also be in `.github/security-audit-targets.txt`, and the factory
     * App must be installed on it. Public targets need no entry.
     */
    auditRepos: z.array(z.object({ name: DispatchRepoSchema.shape.name, id: numericId }).strict()).default([]),
    /**
     * GitHub user IDs whose PR events may deploy previews: the owner and the factory App's bot user.
     * Enforced in the WIF provider condition, so a PR from anyone else gets no GCP credentials at all.
     */
    previewActorIds: z.array(numericId).default([]),
    tokenBroker: TokenBrokerConfigSchema.optional(),
    /**
     * Rollout flag (ADR-0022 §2): when true, sa:gh-dispatch and the reviewer lose `secretAccessor` on `github-app-key`
     * and the broker is its only reader. Flip it only after both jobs have been seen minting through the broker
     * (README, "Token broker").
     */
    removeDirectAppKeyAccess: z.boolean().default(false),
    /**
     * Rollout flag (ADR-0022 §3, `src/principals.ts`): how the dispatcher and reviewer jobs reach the buckets.
     * `service-account`: the shared sa:gh-dispatch / sa:globalhost-gh-review (today). `both`: also one principal set per
     * repository, conditioned on that repo's objects, while product repos drop the service-account variables.
     * `per-repo`: only the per-repo principals; the shared accounts are deleted. Needs removeDirectAppKeyAccess.
     */
    bucketPrincipals: z.enum(["service-account", "both", "per-repo"]).default("service-account"),
    /** `<region>-docker.pkg.dev/...@sha256:<digest>`; preview services are created once it is set. */
    accessGuardImage: z
      .string()
      .regex(/^[a-z0-9-]+-docker\.pkg\.dev\/[a-z0-9-]+\/[a-z0-9-]+\/[a-z0-9-]+@sha256:[a-f0-9]{64}$/)
      .optional(),
    /**
     * Rollout flag (ADR-0026 stage 2, README "Preview sharing"). `off`: nothing below is used. `router`: the keys, the
     * KV namespace, the evaluator's bypass, every router binding, the cron and the guards' guest settings, while the
     * guests' policy stays owner-only. `on`: also the guests' policy admits a guest only through External Evaluation.
     * Two steps because the policy can't wait on the router script (a cycle through the guest application's AUD), so
     * `router` must be applied, and `https://share-eval.<zone>/keys` seen serving a JWKS, before `on`.
     */
    previewSharing: z.enum(["off", "router", "on"]).default("off"),
    /** The router's share epoch (ADR-0026 §4): raising it ends every share at once. */
    shareEpoch: z.number().int().nonnegative().max(1_000_000).default(1),
    /**
     * The ship passkey public keys the router verifies share records against: the same JSON array as the MCP Worker's
     * `SHIP_PASSKEYS` (packages/mcp/wrangler.jsonc). Public keys, so not secret. Required unless previewSharing is off.
     */
    shipPasskeys: z.array(OwnerPasskeySchema).min(1).max(5).optional(),
    /** Seat cleanup (ADR-0026 §9): `dry-run` logs what it would free; `apply` frees. Record cleanup always runs. */
    previewSeatCleanup: z.enum(["dry-run", "apply"]).default("dry-run"),
    /**
     * The G.Host app (ADR-0030, `src/ghost-app.ts`). `on`: the app.<zone> Access application for the owner, whose AUD
     * the app Worker checks. Needs the `cloudflare` config. The Worker itself is deployed with Wrangler (packages/app).
     */
    ghostApp: z.enum(["off", "on"]).default("off"),
    /**
     * The public landing page (packages/site, `src/site.ts`). `on`: an Access bypass application for www.<zone>, so
     * the site Worker can redirect it to the apex. Needs the `cloudflare` config. The Worker itself, with its custom
     * domains and route, is deployed with Wrangler.
     */
    site: z.enum(["off", "on"]).default("off"),
    /**
     * G.Host's chat backend (ADR-0024, `src/ghost.ts`). `enabled: off` (the default) creates nothing. On needs
     * `ghostApp: on`, the `cloudflare` config and the `ghostPrivate` secret config; the service itself waits for `image`.
     */
    ghost: GhostConfigSchema.default({ enabled: "off", limits: { ghostDailyUsd: 2 }, connectors: { cloudflare: "off", gcp: "off", sentry: "off", posthog: "off" } }),
  })
  .strict();
export type FactoryConfig = z.infer<typeof FactoryConfigSchema>;

/** `previewSeatKeepEmails` (secret config): other people seat cleanup must never free. */
export const SeatKeepEmailsSchema = z.array(z.email()).max(50);

/** The router's `PREVIEW_REPOS` accepts only lowercase `owner/name` (packages/preview-router, parseRepoMap). */
const ROUTER_REPO = /^[a-z0-9-]{1,39}\/[a-z0-9._-]{1,100}$/;
export type FactoryConfigInput = z.input<typeof FactoryConfigSchema>;

export function parseFactoryConfig(input: unknown): FactoryConfig {
  const config = FactoryConfigSchema.parse(input);
  const ids = config.dispatchRepos.map((r) => r.id);
  if (new Set(ids).size !== ids.length) throw new Error("dispatchRepos: duplicate repository id");
  const observed = config.releaseObservers.map((r) => r.product);
  if (new Set(observed).size !== observed.length) throw new Error("releaseObservers: duplicate product");
  // One provider and one role per repo and prod project: a shared repo id would let each product's token reach both
  // identities, and the role id is fixed per project.
  const observedRepos = config.releaseObservers.map((r) => r.repo.id);
  if (new Set(observedRepos).size !== observedRepos.length) throw new Error("releaseObservers: duplicate repo id");
  const prodProjects = config.releaseObservers.map((r) => r.prodProject);
  if (new Set(prodProjects).size !== prodProjects.length) throw new Error("releaseObservers: duplicate prodProject");
  for (const r of config.releaseObservers) {
    for (const field of ["key", "id", "name"] as const) {
      const values = r.triggers.map((t) => t[field]);
      if (new Set(values).size !== values.length) throw new Error(`releaseObservers: ${r.product} has a duplicate trigger ${field}`);
    }
    // Prod is reached only by merging: the one enabled trigger builds the default branch; any other is disabled.
    const enabled = r.triggers.filter((t) => !t.disabled);
    // A product deployed by the cloud-run adapter has one deploy path: its staged rollout. An enabled Cloud Build
    // trigger would also deploy, straight to 100%, around the health checks and rollback (ADR-0033 §6).
    if (config.cloudRunReleases.some((c) => c.product === r.product)) {
      if (enabled.length > 0) throw new Error(`releaseObservers: ${r.product} is in cloudRunReleases, so its Cloud Build triggers must all be disabled`);
      continue;
    }
    if (r.triggers.length > 0 && (enabled.length !== 1 || enabled[0]!.branch !== `^${r.repo.defaultBranch}$`)) {
      throw new Error(`releaseObservers: ${r.product} needs exactly one enabled trigger, on ^${r.repo.defaultBranch}$`);
    }
  }
  // One provider and one service account per product, and per repo: a shared repo id would let one workflow's token
  // reach two products' signing identities.
  for (const field of ["product", "repo"] as const) {
    const values = config.vmReleases.map((v) => (field === "repo" ? v.repo.id : v.product));
    if (new Set(values).size !== values.length) throw new Error(`vmReleases: duplicate ${field}`);
  }
  // One identity and one token per product, per repo and per Worker: a shared one would let one repo's release
  // workflow deploy another product's Worker.
  for (const field of ["product", "repo", "worker"] as const) {
    const values = config.workerReleases.map((w) => (field === "repo" ? w.repo.id : w[field]));
    if (new Set(values).size !== values.length) throw new Error(`workerReleases: duplicate ${field}`);
  }
  // One preview Worker, one Access application and one service token per part. A part can't be both a Cloud Run
  // preview and a Worker preview (the router would have two origins for one host), and a product has one repo.
  const previewKeys = [...config.previews.flatMap((p) => p.parts.map((part) => `${p.product}-${part}`)), ...config.workerPreviews.map((w) => `${w.product}-${w.part}`)];
  if (new Set(previewKeys).size !== previewKeys.length) throw new Error("workerPreviews: a part is listed twice, or is also a `previews` part");
  const previewWorkers = config.workerPreviews.map((w) => w.worker);
  if (new Set(previewWorkers).size !== previewWorkers.length) throw new Error("workerPreviews: duplicate worker");
  // `<worker>-preview` is created with no address of its own and an Access application over its previews. It must
  // not be a Worker that serves anything else.
  const otherWorkers = new Set([...previewWorkers, ...config.workerReleases.map((w) => w.worker), "globalhost-preview-router"]);
  for (const w of previewWorkers) {
    if (otherWorkers.has(`${w}-preview`)) throw new Error(`workerPreviews: ${w}-preview is another Worker's name`);
  }
  // The two preview workflows share a file name in the product repo, so a product has one kind of preview.
  const cloudRunPreviewed = new Set(config.previews.map((p) => p.product));
  for (const w of config.workerPreviews) {
    if (cloudRunPreviewed.has(w.product)) throw new Error(`workerPreviews: ${w.product} already has Cloud Run previews; a product has one preview workflow`);
  }
  const previewRepos = new Map<string, string>();
  for (const p of [...config.previews, ...config.workerPreviews]) {
    const seen = previewRepos.get(p.product);
    if (seen !== undefined && seen !== p.repo.id) throw new Error(`workerPreviews: ${p.product} is listed with two repos`);
    previewRepos.set(p.product, p.repo.id);
  }
  for (const field of ["product", "repo"] as const) {
    const values = config.cloudRunReleases.map((c) => (field === "repo" ? c.repo.id : c.product));
    if (new Set(values).size !== values.length) throw new Error(`cloudRunReleases: duplicate ${field}`);
  }
  for (const c of config.cloudRunReleases) {
    // The observe job confirms the rollout with the read-only observer identity, so the product needs one.
    const o = config.releaseObservers.find((r) => r.product === c.product);
    if (!o || o.repo.id !== c.repo.id || o.prodProject !== c.prodProject) {
      throw new Error(`cloudRunReleases: ${c.product} needs a releaseObservers entry with the same repo and prodProject`);
    }
  }
  const reviewIds = config.reviewRepos.map((r) => r.id);
  if (new Set(reviewIds).size !== reviewIds.length) throw new Error("reviewRepos: duplicate repo id");
  for (const r of config.reviewRepos) {
    const d = config.dispatchRepos.find((x) => x.id === r.id);
    if (!d || d.name !== r.name || d.defaultBranch !== r.defaultBranch) {
      throw new Error(`reviewRepos: ${r.name} must match a dispatchRepos entry (name, id and default branch)`);
    }
  }
  const mergeIds = config.mergeRepos.map((r) => r.id);
  if (new Set(mergeIds).size !== mergeIds.length) throw new Error("mergeRepos: duplicate repo id");
  for (const r of config.mergeRepos) {
    const d = config.dispatchRepos.find((x) => x.id === r.id);
    if (!d || d.name !== r.name || d.defaultBranch !== r.defaultBranch) {
      throw new Error(`mergeRepos: ${r.name} must match a dispatchRepos entry (name, id and default branch)`);
    }
  }
  if (config.mergeRepos.length > 0 && !config.tokenBroker?.mergeAppId) {
    throw new Error("mergeRepos needs tokenBroker.mergeAppId: merge tokens come only from the broker");
  }
  if (config.mergeEnvironment === config.dispatchEnvironment || config.mergeEnvironment === config.reviewEnvironment) {
    throw new Error("mergeEnvironment must differ from dispatchEnvironment and reviewEnvironment");
  }
  const auditIds = config.auditRepos.map((r) => r.id);
  if (new Set(auditIds).size !== auditIds.length) throw new Error("auditRepos: duplicate repo id");
  if (config.auditRepos.some((r) => r.id === config.factoryRepoId)) throw new Error("auditRepos: the factory repo is public and needs no token");
  if (config.auditRepos.length > 0 && !config.tokenBroker) throw new Error("auditRepos needs tokenBroker: audit read tokens come only from the broker");
  if (config.removeDirectAppKeyAccess && !config.tokenBroker) {
    throw new Error("removeDirectAppKeyAccess needs tokenBroker: without it nothing could mint App tokens");
  }
  // The per-repo principals can't read the App key, and `per-repo` deletes the accounts that can.
  if (config.bucketPrincipals === "per-repo" && !config.removeDirectAppKeyAccess) {
    throw new Error("bucketPrincipals per-repo needs removeDirectAppKeyAccess (App tokens come only from the broker then)");
  }
  // A separate environment is the point (ADR-0018): sharing one would let either job's token reach both identities.
  if (config.reviewEnvironment === config.dispatchEnvironment) throw new Error("reviewEnvironment must differ from dispatchEnvironment");
  const products = config.previews.map((p) => p.product);
  if (new Set(products).size !== products.length) throw new Error("previews: duplicate product");
  for (const p of config.previews) {
    for (const part of p.parts) {
      // Cloud Run's limit and the DNS label `pr-<n>---<service>-<project number>` must fit in 63 characters.
      if (`${p.product}-${part}-preview`.length > 37) throw new Error(`previews: ${p.product}-${part}-preview is longer than 37 characters`);
    }
  }
  if ((config.previews.length > 0 || config.workerPreviews.length > 0) && config.previewActorIds.length === 0) {
    throw new Error("previews need previewActorIds (the owner and the factory bot)");
  }
  if (config.previewSharing !== "off") {
    // Each of these would deploy a guest path that can never admit anyone, or (the guard) one that ignores it.
    if (!config.shipPasskeys) {
      throw new Error("previewSharing needs shipPasskeys: the same JSON array as SHIP_PASSKEYS in packages/mcp/wrangler.jsonc");
    }
    if (!config.shipPasskeys.some((k) => k.jwk.kty === "EC")) {
      throw new Error("previewSharing needs an EC P-256 key in shipPasskeys: the router verifies only those");
    }
    if (!config.accessGuardImage) {
      throw new Error("previewSharing needs accessGuardImage: a guard image built from main after #95 (README, Preview sharing)");
    }
    if (config.previews.length === 0) throw new Error("previewSharing needs at least one entry in previews");
    for (const p of config.previews) {
      if (!ROUTER_REPO.test(p.repo.name)) {
        throw new Error(`previewSharing: ${p.product}'s repo ${p.repo.name} must be lowercase for the router's PREVIEW_REPOS`);
      }
    }
  }
  return config;
}
