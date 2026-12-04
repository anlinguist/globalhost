// G.Host's chat backend (ADR-0024, packages/ghost), behind `ghost.enabled`. Off (the default) creates nothing and changes
// nothing. On:
//   - sa:globalhost-ghost, the backend's runtime identity. Anthropic federates it (ADR-0014): a Console federation rule
//     matches its Google identity token, so no API key exists. Its only Google grants are below.
//   - A KMS key that only it may use, sealing the owner's MCP grant, and the Secret Manager secret that holds the
//     sealed grant (it adds versions and destroys old ones; nobody else is granted anything on it).
//   - Object access in globalhost-control limited to `ghost/` (memory summaries, chat transcripts and attachments, all
//     possibly private-product data) and `ghost-state/` (the usage ledger and the refresh lease), with lifecycle rules on both.
//   - Once `ghost.image` is set: the Cloud Run service, public like the token broker because the app Worker can't
//     mint Google ID tokens. It is its own gate: the owner's Access JWT, the app's Origin (packages/ghost access.ts).
//     One instance at most, scale to zero, 4xx request logs excluded from ingestion.
// The nightly and cleanup identities read the whole control bucket; while G.Host is on, their read grant gains a
// condition leaving `ghost/` out, so private products' summaries, chat transcripts and attachments are read by G.Host alone.
import * as gcp from "@pulumi/gcp";
import * as pulumi from "@pulumi/pulumi";
import { z } from "zod";

export const GHOST_SERVICE = "globalhost-ghost";
export const GHOST_ACCOUNT_ID = "globalhost-ghost";
export const GHOST_KEY_RING = "globalhost-ghost";
export const GHOST_KEY = "mcp-grant";
export const GHOST_GRANT_SECRET = "globalhost-ghost-mcp-grant";
export const GHOST_MEMORY_PREFIX = "ghost/";
export const GHOST_STATE_PREFIX = "ghost-state/";
export const GHOST_USAGE_PREFIX = "ghost-state/usage/";
/** Everything under `ghost/` (memory summaries, chat transcripts, attachments) goes this long after its last write. */
export const GHOST_MEMORY_RETENTION_DAYS = 90;
/** Usage records are spend, kept as long as the factory's (SPEND_RETENTION_DAYS). */
export const GHOST_USAGE_RETENTION_DAYS = 400;
export const GHOST_MAX_INSTANCES = 1;
/** The app's MCP client for G.Host's backend: an `MCP_CLIENTS` entry the owner adds (packages/ghost README). */
export const GHOST_OAUTH_CLIENT_ID = "globalhost-ghost";

const repoName = z.string().regex(/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/);
const connectorMode = z.enum(["off", "read"]).default("off");

/** `ghost` (public config). Nothing here may name a private repo: Pulumi.prod.yaml is in a public repo. */
export const GhostConfigSchema = z
  .object({
    enabled: z.enum(["off", "on"]).default("off"),
    /** Built from packages/ghost/Dockerfile and pinned by digest; the service is created once it is set. */
    image: z
      .string()
      .regex(/^[a-z0-9-]+-docker\.pkg\.dev\/[a-z0-9-]+\/[a-z0-9-]+\/ghost@sha256:[a-f0-9]{64}$/, "expected a ghost image pinned by digest")
      .optional(),
    limits: z
      .object({
        /** ADR-0024 §8: all G.Host sessions together, per UTC day. */
        ghostDailyUsd: z.number().positive().max(100).default(2),
      })
      .strict()
      .default({ ghostDailyUsd: 2 }),
    /** Connectors beyond GitHub (ADR-0024 §6): stubbed, read-only, each off by default. */
    connectors: z
      .object({ cloudflare: connectorMode, gcp: connectorMode, sentry: connectorMode, posthog: connectorMode })
      .strict()
      .default({ cloudflare: "off", gcp: "off", sentry: "off", posthog: "off" }),
  })
  .strict();
export type GhostConfig = z.infer<typeof GhostConfigSchema>;

/**
 * `ghostPrivate` (secret config): the products G.Host may act on, with GitHub's repository IDs and visibility (the taint
 * rule needs to know which are private), and the Anthropic federation IDs. Secret because private repo names and the
 * organization's IDs stay out of the public repo.
 */
export const GhostPrivateConfigSchema = z
  .object({
    repos: z
      .array(z.object({ name: repoName, id: z.string().regex(/^[1-9][0-9]{0,19}$/), visibility: z.enum(["public", "private"]) }).strict())
      .max(50),
    anthropic: z
      .object({
        organizationId: z.string().min(1).max(200),
        federationRuleId: z.string().min(1).max(200),
        serviceAccountId: z.string().min(1).max(200),
        workspaceId: z.string().min(1).max(200),
      })
      .strict(),
  })
  .strict();
export type GhostPrivateConfig = z.infer<typeof GhostPrivateConfigSchema>;

export const ghostOn = (c: { ghost: GhostConfig }) => c.ghost.enabled === "on";

/** The condition on sa:globalhost-ghost's object grant in globalhost-control. */
export function ghostObjectCondition(bucket: string): string {
  const at = (prefix: string) => `resource.name.startsWith("projects/_/buckets/${bucket}/objects/${prefix}")`;
  return `${at(GHOST_MEMORY_PREFIX)} || ${at(GHOST_STATE_PREFIX)}`;
}

/** The condition on a bucket-wide reader of globalhost-control while G.Host is on: everything but `ghost/`. */
export function exceptGhostMemoryCondition(bucket: string): string {
  return `!resource.name.startsWith("projects/_/buckets/${bucket}/objects/${GHOST_MEMORY_PREFIX}")`;
}

/**
 * The condition on a shared read-write grant of globalhost-control while G.Host is on: everything but `ghost/` and
 * `ghost-state/`, so it can neither read private summaries nor rewrite the usage ledger or the refresh lease.
 */
export function exceptGhostCondition(bucket: string): string {
  const at = (prefix: string) => `resource.name.startsWith("projects/_/buckets/${bucket}/objects/${prefix}")`;
  return `!(${at(GHOST_MEMORY_PREFIX)} || ${at(GHOST_STATE_PREFIX)})`;
}

/** Lifecycle rules the control bucket gains while G.Host is on. */
export function ghostLifecycleRules(on: boolean): gcp.types.input.storage.BucketLifecycleRule[] {
  if (!on) return [];
  return [
    { action: { type: "Delete" }, condition: { age: GHOST_MEMORY_RETENTION_DAYS, withState: "LIVE", matchesPrefixes: [GHOST_MEMORY_PREFIX] } },
    { action: { type: "Delete" }, condition: { age: GHOST_USAGE_RETENTION_DAYS, withState: "LIVE", matchesPrefixes: [GHOST_USAGE_PREFIX] } },
  ];
}

export function ghostLogExclusionFilter(): string {
  return [
    `resource.type="cloud_run_revision"`,
    `resource.labels.service_name="${GHOST_SERVICE}"`,
    `((log_id("run.googleapis.com/requests") AND httpRequest.status>=400 AND httpRequest.status<500) OR severity=DEBUG)`,
  ].join(" AND ");
}

/**
 * Repository ID → the product's preview-screenshot bucket (`<devProject>-previews`, previews.ts), for briefings' images
 * (ADR-0024, amendment 2026-12-04). Those buckets are public-read by object already (the PR comment shows the same
 * images), so this grants nothing: the backend (`GHOST_PREVIEW_BUCKETS`) and the app Worker (`GHOST_SHOT_BUCKETS`) read
 * them by URL with no credential.
 */
export function ghostShotBuckets(previews: readonly { devProject: string; repo: { id: string } }[]): Record<string, string> {
  return Object.fromEntries(previews.map((p) => [p.repo.id, `${p.devProject}-previews`]));
}

export interface GhostInputs {
  config: { project: string; region: string; ghost: GhostConfig; bucketPrincipals: "service-account" | "both" | "per-repo"; previews?: readonly { devProject: string; repo: { id: string } }[] };
  control: gcp.storage.Bucket;
  afterApis: pulumi.CustomResourceOptions;
  /** Required when on: owner emails and the Access team come from the `cloudflare` secret config. */
  access?: pulumi.Output<{ teamDomain: string; ownerEmails: string[] }>;
  /** The app.<zone> Access application's AUD (ghost-app.ts). */
  appAud?: pulumi.Output<string>;
  ghostPrivate?: pulumi.Output<GhostPrivateConfig>;
  appOrigin: string;
  mcpOrigin: string;
}

export function createGhost({ config, control, afterApis, access, appAud, ghostPrivate, appOrigin, mcpOrigin }: GhostInputs) {
  if (!ghostOn(config)) return undefined;
  const { project, region } = config;
  if (!access || !appAud) throw new Error("ghost.enabled on needs ghostApp on and the cloudflare config (its Access application and owners)");
  // The shared dispatch account has read-write on the whole control bucket; with it present, a product repo's job could
  // read private summaries or reset G.Host's daily ledger. Only per-repo principals (each conditioned) are acceptable.
  if (config.bucketPrincipals !== "per-repo") throw new Error("ghost.enabled on needs bucketPrincipals per-repo (no shared read-write grant on globalhost-control)");
  if (!ghostPrivate) throw new Error("ghost.enabled on needs the ghostPrivate secret config (repos and Anthropic federation IDs)");
  const labels = { system: "globalhost", "managed-by": "pulumi" };

  const sa = new gcp.serviceaccount.Account(
    "ghost",
    {
      project,
      accountId: GHOST_ACCOUNT_ID,
      displayName: "globalhost G.Host chat backend (Cloud Run)",
      description: "Federated to Anthropic (ADR-0014). Uses its own KMS key and grant secret, and ghost/ objects in globalhost-control. Nothing else.",
    },
    afterApis,
  );
  const member = pulumi.interpolate`serviceAccount:${sa.email}`;

  // A key ring can't be deleted (GCP keeps the name); its one key costs a few cents a month.
  const ring = new gcp.kms.KeyRing("ghost", { project, name: GHOST_KEY_RING, location: region }, afterApis);
  const key = new gcp.kms.CryptoKey("ghost-mcp-grant", {
    name: GHOST_KEY,
    keyRing: ring.id,
    purpose: "ENCRYPT_DECRYPT",
    labels,
  });
  // Authoritative: the key's entire IAM policy, so a grant added out of band shows up as drift and is removed.
  new gcp.kms.CryptoKeyIAMPolicy("ghost-mcp-grant-policy", {
    cryptoKeyId: key.id,
    policyData: pulumi.jsonStringify({ bindings: [{ role: "roles/cloudkms.cryptoKeyEncrypterDecrypter", members: [member] }] }),
  });

  const secret = new gcp.secretmanager.Secret(
    "ghost-mcp-grant",
    { project, secretId: GHOST_GRANT_SECRET, replication: { auto: {} }, deletionProtection: false, labels },
    afterApis,
  );
  // Authoritative: the secret's whole policy. The backend reads the newest version, adds one per grant change and
  // destroys the older ones. The value is KMS ciphertext, so the secret alone opens nothing.
  const secretPolicy = new gcp.secretmanager.SecretIamPolicy("ghost-mcp-grant-policy", {
    project,
    secretId: secret.secretId,
    policyData: pulumi.jsonStringify({
      bindings: [
        { role: "roles/secretmanager.secretAccessor", members: [member] },
        { role: "roles/secretmanager.secretVersionManager", members: [member] },
      ],
    }),
  });

  new gcp.storage.BucketIAMMember("ghost-control-objects", {
    bucket: control.name,
    role: "roles/storage.objectUser", // compare-and-swap writes replace objects, which needs delete as well as create
    member,
    condition: { title: "ghost-objects", expression: control.name.apply(ghostObjectCondition) },
  });

  const image = config.ghost.image;
  let service: gcp.cloudrunv2.Service | undefined;
  if (image) {
    const env = pulumi
      .all([access, appAud, ghostPrivate, control.name, secret.id, key.id])
      .apply(([a, aud, p, bucket, secretId, keyId]) => [
        { name: "GHOST_APP_ORIGIN", value: appOrigin },
        { name: "GHOST_MCP_ORIGIN", value: mcpOrigin },
        { name: "GHOST_OAUTH_CLIENT_ID", value: GHOST_OAUTH_CLIENT_ID },
        { name: "ACCESS_TEAM_DOMAIN", value: a.teamDomain },
        { name: "ACCESS_AUD", value: aud },
        { name: "OWNER_EMAILS", value: a.ownerEmails.join(",") },
        { name: "GHOST_PROJECT", value: project },
        { name: "GHOST_GRANT_SECRET", value: secretId },
        { name: "GHOST_KMS_KEY", value: keyId },
        { name: "GHOST_CONTROL_BUCKET", value: bucket },
        { name: "GHOST_DAILY_USD", value: String(config.ghost.limits.ghostDailyUsd) },
        { name: "GHOST_REPOS", value: JSON.stringify(p.repos) },
        { name: "GHOST_PREVIEW_BUCKETS", value: JSON.stringify(ghostShotBuckets(config.previews ?? [])) },
        { name: "GHOST_CONNECTORS", value: JSON.stringify(config.ghost.connectors) },
        { name: "ANTHROPIC_ORGANIZATION_ID", value: p.anthropic.organizationId },
        { name: "ANTHROPIC_FEDERATION_RULE_ID", value: p.anthropic.federationRuleId },
        { name: "ANTHROPIC_SERVICE_ACCOUNT_ID", value: p.anthropic.serviceAccountId },
        { name: "ANTHROPIC_WORKSPACE_ID", value: p.anthropic.workspaceId },
      ]);
    service = new gcp.cloudrunv2.Service(
      "ghost",
      {
        project,
        location: region,
        name: GHOST_SERVICE,
        description: "G.Host chat backend (ADR-0024)",
        ingress: "INGRESS_TRAFFIC_ALL",
        deletionProtection: false,
        labels,
        template: {
          serviceAccount: sa.email,
          scaling: { minInstanceCount: 0, maxInstanceCount: GHOST_MAX_INSTANCES },
          maxInstanceRequestConcurrency: 10,
          // A chat turn streams for up to its turn limit (240 s by default).
          timeout: "600s",
          containers: [
            {
              image,
              ports: { containerPort: 8080 },
              envs: env,
              resources: { limits: { cpu: "1", memory: "512Mi" }, cpuIdle: true },
            },
          ],
        },
      },
      { dependsOn: [secretPolicy] },
    );
    new gcp.logging.ProjectExclusion("ghost-noise", {
      project,
      name: "globalhost-ghost-noise",
      description: "G.Host backend: 4xx request logs and DEBUG lines (ADR-0024)",
      filter: ghostLogExclusionFilter(),
    });
    // Deliberate, as for the token broker: the backend authenticates every request itself (Access JWT + Origin).
    new gcp.cloudrunv2.ServiceIamMember("ghost-public", { project, location: region, name: service.name, role: "roles/run.invoker", member: "allUsers" });
  }

  return {
    serviceAccount: sa.email,
    serviceAccountUniqueId: sa.uniqueId,
    kmsKey: key.id,
    grantSecret: secret.id,
    url: service?.uri,
  };
}
