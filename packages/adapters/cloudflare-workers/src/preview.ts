// The preview workflow's deploy and teardown (ADR-0035 decision 5). The job handles a pull request's build output, so
// it is given nothing that can touch production: its token is scoped to the preview-only Worker `<worker>-preview`,
// and this code only ever names that Worker. It runs no product code. The settings a preview gets come from the
// `previews` block of the default branch's Wrangler configuration (owner-reviewed), never from the pull request's.
//
// Checked live (2026-12-11) with the pinned Wrangler: `wrangler preview --name pr-<n>` with `no_bundle`, a prebuilt
// module and an assets directory uploads them as they are; the preview's bindings are the `previews` block's plus
// `--var`; `wrangler preview delete` of a preview that doesn't exist fails with code 10025.
import { DEPLOY_SECRET_PATTERN, WORKER_NAME_PATTERN } from "./config.js";
import { SHA_PATTERN } from "@globalhost/adapter-gce-vm-pull";
import {
  ALLOWED_CONFIG_KEYS,
  DeployApiError,
  DeployRefusal,
  RELEASE_COMMIT_VAR,
  checkArtifact,
  readConfigFile,
  readSecret,
  releaseConfig,
  stageWorkDir,
  type WorkerDeployDeps,
} from "./deploy.js";

/** The preview-only Worker for a production Worker. Pulumi creates it (infra/factory `workerPreviews`). */
export const previewWorkerName = (worker: string): string => `${worker}-preview`;
/** `pr-<n>-<worker>-preview` is one DNS label, so the production name is at most 44 characters. */
export const MAX_PREVIEWED_WORKER_NAME = 44;
/** A preview's name, and the first part of its host label. */
export const previewName = (pr: number): string => `pr-${pr}`;
const PR_PATTERN = /^[1-9][0-9]{0,6}$/;

/**
 * What a `previews` block may hold: bindings and runtime settings. Not a name, an entry point, assets, routes or
 * anything else that says where code comes from or where the Worker is served.
 */
export const ALLOWED_PREVIEWS_KEYS: ReadonlySet<string> = new Set(
  [...ALLOWED_CONFIG_KEYS].filter((k) => !["$schema", "name", "main", "assets", "route", "routes", "workers_dev", "preview_urls", "triggers", "migrations", "previews", "keep_vars"].includes(k)),
);
const LOGGABLE_KEY = /^[A-Za-z0-9_$-]{1,40}$/;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * The configuration the preview job writes for Wrangler. The default branch's configuration passes the release
 * job's checks first; then only what a preview needs is kept: the compatibility settings, the assets settings and the
 * `previews` block. Production's routes, variables and bindings are not carried over.
 */
export function previewConfig(raw: unknown, worker: string, hasAssets: boolean): Record<string, unknown> {
  const checked = releaseConfig(raw, worker, hasAssets);
  const previews = checked.previews ?? {};
  if (!isPlainObject(previews)) throw new DeployRefusal("bad-config", "previews is not an object");
  for (const key of Object.keys(previews)) {
    if (!ALLOWED_PREVIEWS_KEYS.has(key)) throw new DeployRefusal("config-key", LOGGABLE_KEY.test(key) ? `previews.${key}` : "a previews key with unexpected characters");
  }
  const block: Record<string, unknown> = { ...previews };
  if (block.vars !== undefined) {
    if (!isPlainObject(block.vars)) throw new DeployRefusal("bad-config", "previews.vars is not an object");
    block.vars = Object.fromEntries(Object.entries(block.vars).filter(([key]) => key !== RELEASE_COMMIT_VAR));
  }
  const out: Record<string, unknown> = {
    name: previewWorkerName(worker),
    main: checked.main,
    no_bundle: true,
    // The module is the pull request's: Wrangler must not follow a `sourceMappingURL` comment in it to another file.
    upload_source_maps: false,
    // If Wrangler ever had to create the Worker itself, it must not get an address outside its Access application.
    workers_dev: false,
    previews: block,
  };
  for (const key of ["compatibility_date", "compatibility_flags", "assets"]) if (checked[key] !== undefined) out[key] = checked[key];
  return out;
}

export interface WorkerPreviewInput {
  /** The production Worker's name, as in factory.yaml and the Wrangler configuration. */
  worker: string;
  pr: string;
  /** The pull request's head commit that was built. */
  sha: string;
  configPath: string;
  artifactDir: string;
  workDir: string;
  /** `projects/<project>/secrets/<name>`: `{accountId, token}`, the token scoped to the preview-only Worker. */
  deploySecret: string;
}

export type WorkerPreviewDeps = Pick<WorkerDeployDeps, "accessToken" | "wrangler" | "fetch" | "log">;

function checkInput(input: { worker: string; pr: string; deploySecret: string }): void {
  if (
    !WORKER_NAME_PATTERN.test(input.worker) ||
    input.worker.length > MAX_PREVIEWED_WORKER_NAME ||
    input.worker.includes("--") ||
    !PR_PATTERN.test(input.pr) ||
    !DEPLOY_SECRET_PATTERN.test(input.deploySecret)
  ) {
    throw new DeployRefusal("bad-input");
  }
}

const wranglerEnv = (secret: { accountId: string; token: string }) => ({
  CLOUDFLARE_API_TOKEN: secret.token,
  CLOUDFLARE_ACCOUNT_ID: secret.accountId,
  WRANGLER_SEND_METRICS: "false",
  CI: "true",
});

/** Uploads the build as the preview `pr-<n>` of `<worker>-preview`. A later head of the same PR replaces it. */
export async function deployWorkerPreview(input: WorkerPreviewInput, deps: WorkerPreviewDeps): Promise<{ preview: string; worker: string }> {
  const doFetch = deps.fetch ?? globalThis.fetch;
  checkInput(input);
  if (!SHA_PATTERN.test(input.sha) || !/\.jsonc?$/.test(input.configPath)) throw new DeployRefusal("bad-input");
  const { hasAssets } = checkArtifact(input.artifactDir);
  const config = previewConfig(readConfigFile(input.configPath), input.worker, hasAssets);
  stageWorkDir(input.workDir, input.artifactDir, hasAssets, config);
  const secret = await readSecret(input.deploySecret, deps, doFetch);
  const preview = previewName(Number(input.pr));
  const out = await deps.wrangler(
    // `--ignore-base-config`: nothing set in the dashboard is merged in, only the block this job wrote. `--tag`: so
    // Wrangler doesn't ask git for one.
    [
      "preview",
      "--config",
      "wrangler.json",
      "--name",
      preview,
      "--ignore-base-config",
      "--tag",
      input.sha.slice(0, 12),
      "--var",
      `${RELEASE_COMMIT_VAR}:${input.sha}`,
      "--message",
      `globalhost preview ${input.sha}`,
      "--json",
    ],
    wranglerEnv(secret),
    input.workDir,
  );
  if (out.code !== 0) {
    if (out.detail) deps.log(`worker-preview-deploy: wrangler said:\n${out.detail}`);
    throw new DeployApiError("uploading the preview", out.code);
  }
  deps.log(`worker-preview-deploy: ${preview} of ${previewWorkerName(input.worker)} is at ${input.sha}`);
  return { preview, worker: previewWorkerName(input.worker) };
}

/** Wrangler's words for a preview that isn't there (Cloudflare API code 10025). */
const NOT_FOUND = /Preview not found|\[code: 10025\]/;

/** Deletes the preview `pr-<n>`. One that doesn't exist (never built, or already removed) is not an error. */
export async function deleteWorkerPreview(
  input: { worker: string; pr: string; workDir: string; deploySecret: string },
  deps: WorkerPreviewDeps,
): Promise<{ preview: string; outcome: "deleted" | "absent" }> {
  const doFetch = deps.fetch ?? globalThis.fetch;
  checkInput(input);
  const secret = await readSecret(input.deploySecret, deps, doFetch);
  const preview = previewName(Number(input.pr));
  const out = await deps.wrangler(
    ["preview", "delete", "--worker-name", previewWorkerName(input.worker), "--name", preview, "--skip-confirmation"],
    wranglerEnv(secret),
    input.workDir,
  );
  if (out.code === 0) return { preview, outcome: "deleted" };
  if (out.detail !== undefined && NOT_FOUND.test(out.detail)) return { preview, outcome: "absent" };
  if (out.detail) deps.log(`worker-preview-delete: wrangler said:\n${out.detail}`);
  throw new DeployApiError("deleting the preview", out.code);
}
