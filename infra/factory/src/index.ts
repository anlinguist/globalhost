// Pulumi entry point (Pulumi.yaml `main: dist/src/index.js`). Run `pnpm build` before `pulumi up`.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as pulumi from "@pulumi/pulumi";
import { CloudflareConfigSchema, SeatKeepEmailsSchema, parseFactoryConfig } from "./config.js";
import { createFactory, type FunctionSource } from "./factory.js";
import { GhostPrivateConfigSchema } from "./ghost.js";

// dist/src/index.js → project root (infra/factory)
const root = fileURLToPath(new URL("../../", import.meta.url));

/** Compiled function code + its deploy manifest and lockfile (Cloud Build runs `npm ci` on them). */
function budgetPauseSource(): FunctionSource {
  const files: Record<string, string> = {
    "index.js": `${root}dist/functions/budget-pause/index.js`,
    "pause.js": `${root}dist/functions/budget-pause/pause.js`,
    "package.json": `${root}functions/budget-pause/deploy/package.json`,
    "package-lock.json": `${root}functions/budget-pause/deploy/package-lock.json`,
  };
  const hash = createHash("sha256");
  const assets: Record<string, pulumi.asset.Asset> = {};
  for (const [name, path] of Object.entries(files).sort(([a], [b]) => a.localeCompare(b))) {
    hash.update(name).update("\0").update(readFileSync(path)).update("\0");
    assets[name] = new pulumi.asset.FileAsset(path);
  }
  return { archive: new pulumi.asset.AssetArchive(assets), hash: hash.digest("hex").slice(0, 16) };
}

/** Built by `pnpm build` (turbo builds the router first); fails loudly if missing rather than deploying nothing. */
const routerScript = readFileSync(`${root}../../packages/preview-router/dist/index.js`, "utf8");

const gcpConfig = new pulumi.Config("gcp");
const cfg = new pulumi.Config();
const config = parseFactoryConfig({
  project: gcpConfig.require("project"),
  region: gcpConfig.require("region"),
  githubOwnerId: cfg.require("githubOwnerId"),
  dispatchRepos: cfg.requireObject("dispatchRepos"),
  ...(cfg.get("dispatchEnvironment") ? { dispatchEnvironment: cfg.get("dispatchEnvironment") } : {}),
  ...(cfg.getNumber("monthlyBudgetUsd") ? { monthlyBudgetUsd: cfg.getNumber("monthlyBudgetUsd") } : {}),
  factoryRepoId: cfg.require("factoryRepoId"),
  previews: cfg.getObject("previews") ?? [],
  releaseObservers: cfg.getObject("releaseObservers") ?? [],
  vmReleases: cfg.getObject("vmReleases") ?? [],
  cloudRunReleases: cfg.getObject("cloudRunReleases") ?? [],
  workerReleases: cfg.getObject("workerReleases") ?? [],
  workerPreviews: cfg.getObject("workerPreviews") ?? [],
  reviewRepos: cfg.getObject("reviewRepos") ?? [],
  ...(cfg.get("reviewEnvironment") ? { reviewEnvironment: cfg.get("reviewEnvironment") } : {}),
  mergeRepos: cfg.getObject("mergeRepos") ?? [],
  auditRepos: cfg.getObject("auditRepos") ?? [],
  ...(cfg.get("mergeEnvironment") ? { mergeEnvironment: cfg.get("mergeEnvironment") } : {}),
  previewActorIds: cfg.getObject("previewActorIds") ?? [],
  ...(cfg.get("accessGuardImage") ? { accessGuardImage: cfg.get("accessGuardImage") } : {}),
  ...(cfg.getObject("tokenBroker") ? { tokenBroker: cfg.getObject("tokenBroker") } : {}),
  removeDirectAppKeyAccess: cfg.getBoolean("removeDirectAppKeyAccess") ?? false,
  ...(cfg.get("bucketPrincipals") ? { bucketPrincipals: cfg.get("bucketPrincipals") } : {}),
  ...(cfg.get("previewSharing") ? { previewSharing: cfg.get("previewSharing") } : {}),
  ...(cfg.getNumber("shareEpoch") !== undefined ? { shareEpoch: cfg.getNumber("shareEpoch") } : {}),
  ...(cfg.getObject("shipPasskeys") ? { shipPasskeys: cfg.getObject("shipPasskeys") } : {}),
  ...(cfg.get("previewSeatCleanup") ? { previewSeatCleanup: cfg.get("previewSeatCleanup") } : {}),
  ...(cfg.get("ghostApp") ? { ghostApp: cfg.get("ghostApp") } : {}),
  ...(cfg.get("site") ? { site: cfg.get("site") } : {}),
  ...(cfg.getObject("ghost") ? { ghost: cfg.getObject("ghost") } : {}),
});
// Account/zone IDs and the owner's email stay out of the public repo: a secret object, validated here.
const cloudflare = cfg.getSecretObject<unknown>("cloudflare")?.apply((v) => CloudflareConfigSchema.parse(v));
// Seat cleanup (ADR-0026 §9): emails and the seat token stay secret. The token is created and set by the owner.
const previewSeatKeepEmails = cfg.getSecretObject<unknown>("previewSeatKeepEmails")?.apply((v) => SeatKeepEmailsSchema.parse(v));
const previewSeatToken = cfg.getSecret("previewSeatToken");
const workerDeployTokens = cfg.getSecretObject<Record<string, string>>("workerDeployTokens");
const workerPreviewTokens = cfg.getSecretObject<Record<string, string>>("workerPreviewTokens");
// Which parts have a preview token yet (`<product>-<part>`). Names only, so they are plain config beside the secret.
const workerPreviewTokenKeys = cfg.getObject<string[]>("workerPreviewTokenKeys");
// G.Host (ADR-0024): private repo names and the Anthropic federation IDs stay out of the public repo.
const ghostPrivate = cfg.getSecretObject<unknown>("ghostPrivate")?.apply((v) => GhostPrivateConfigSchema.parse(v));

const out = createFactory({
  config,
  billingAccount: cfg.requireSecret("billingAccount"),
  budgetPauseSource: budgetPauseSource(),
  factoryRepoName: cfg.require("factoryRepoName"),
  routerScript,
  ...(cloudflare ? { cloudflare } : {}),
  ...(previewSeatKeepEmails ? { previewSeatKeepEmails } : {}),
  ...(previewSeatToken ? { previewSeatToken } : {}),
  ...(workerDeployTokens ? { workerDeployTokens } : {}),
  ...(workerPreviewTokens ? { workerPreviewTokens } : {}),
  ...(workerPreviewTokenKeys ? { workerPreviewTokenKeys } : {}),
  ...(ghostPrivate ? { ghostPrivate } : {}),
});

export const projectNumber = out.projectNumber;
export const runsBucket = out.runsBucket;
export const controlBucket = out.controlBucket;
export const controlStateObject = out.controlStateObject;
export const ghDispatchServiceAccount = out.ghDispatchServiceAccount;
export const workloadIdentityProvider = out.workloadIdentityProvider;
export const githubAppKeySecret = out.githubAppKeySecret;
export const budgetTopic = out.budgetTopic;
export const budgetPauseFunction = out.budgetPauseFunction;
export const imagesRepository = out.imagesRepository;
export const imagePublisherServiceAccount = out.imagePublisherServiceAccount;
export const imagesWorkloadIdentityProvider = out.imagesWorkloadIdentityProvider;
export const previews = out.previews;
export const releaseObservers = out.releaseObservers;
/** Per `seed: true` preview product: the seed workflow's WIF provider and service account (repo variables GLOBALHOST_SEED_*). */
export const devSeeders = out.devSeeders;
/** Per product: the publisher's WIF provider and service account (repo variables), the bucket, the key version and the public key to install on the VM. */
export const vmReleases = out.vmReleases;
export const cloudRunReleases = out.cloudRunReleases;
/** Per product: the deploy job's WIF provider and service account (repo variables) and the secret's name (`deploySecret` in factory.yaml). */
export const workerReleases = out.workerReleases;
/** Per part: the preview job's WIF provider and service account (repo variables) and the secret's name the preview workflow is rendered with. */
export const workerPreviews = out.workerPreviews;
export const reviewServiceAccount = out.reviewServiceAccount;
export const reviewWorkloadIdentityProvider = out.reviewWorkloadIdentityProvider;
export const nightlyServiceAccount = out.nightlyServiceAccount;
export const nightlyWorkloadIdentityProvider = out.nightlyWorkloadIdentityProvider;
export const cleanupServiceAccount = out.cleanupServiceAccount;
export const cleanupWorkloadIdentityProvider = out.cleanupWorkloadIdentityProvider;
export const tokenBrokerUrl = out.tokenBrokerUrl;
export const tokenBrokerServiceAccount = out.tokenBrokerServiceAccount;
/** The share records' KV namespace (ADR-0026), once previewSharing is on: the MCP Worker's wrangler.jsonc needs it. */
export const previewSharesKvNamespaceId = out.previewSharesKvNamespaceId;
/** The app.globalhost.ai Access application's AUD (`ghostApp: on`): goes into packages/app/wrangler.jsonc ACCESS_AUD. */
export const ghostAppAccessAud = out.ghostAppAccessAud;
/** G.Host's backend (`ghost.enabled: on` and `ghost.image` set): goes into packages/app/wrangler.jsonc GHOST_BACKEND_URL. */
export const ghostServiceUrl = out.ghostServiceUrl;
/** sa:globalhost-ghost: the identity the Anthropic Console federation rule for G.Host matches (ADR-0014). */
export const ghostServiceAccount = out.ghostServiceAccount;
export const ghostServiceAccountUniqueId = out.ghostServiceAccountUniqueId;
/** Preview-screenshot buckets by repository ID: goes into packages/app/wrangler.jsonc GHOST_SHOT_BUCKETS. */
export const ghostShotBuckets = out.ghostShotBuckets;
