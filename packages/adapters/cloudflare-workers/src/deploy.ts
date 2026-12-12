// The `cloudflare-workers` release workflow's deploy job (ADR-0035 decisions 3 and 4), run by
// `globalhost dispatch worker-release-deploy`. It is the only code that ever holds the Worker's deploy token.
//
// It runs no product code. Its inputs are data: the default branch's Wrangler configuration (parsed here, never handed
// to Wrangler as written) and the build job's output (one bundled module and, optionally, static files). From those it
// writes its own working directory, so nothing the build produced can steer Wrangler or the token:
//   - the configuration Wrangler reads is rebuilt from an allowlist of keys, with `main`, `assets.directory` and
//     `no_bundle` set here. A key outside the list (a `build` command, `env`, `alias`, …) refuses the release;
//   - the build output may hold only `worker/index.js` (with Wrangler's own map and README beside it) and `assets/`;
//     a symlink, a Wrangler configuration, `.wrangler`, `.env*` or `.dev.vars*` anywhere in it refuses the release.
// The token is scoped to this one Worker and can't change its routes or custom domains (checked live, ADR-0035), so
// the job runs `wrangler versions upload` and `wrangler versions deploy`, never `wrangler deploy`. What only
// `wrangler deploy` applies stays with the owner: routes, custom domains, cron triggers, queue consumers and Durable
// Object migrations (an upload with a pending migration fails, so nothing half-applies).
import { cpSync, copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "@globalhost/core";
import { HealthCheckError, SHA_PATTERN, readHealthCommit } from "@globalhost/adapter-gce-vm-pull";
import { DEPLOY_SECRET_PATTERN, WORKER_HEALTH_URL_PATTERN, WORKER_NAME_PATTERN } from "./config.js";

/** The variable the Worker's health endpoint reports (ADR-0022 §10). */
export const RELEASE_COMMIT_VAR = "GLOBALHOST_RELEASE_COMMIT";
/** How long the deploy job waits for the new version to report the commit before putting the previous one back. */
export const DEPLOY_HEALTH_WAIT_MS = 3 * 60_000;
export const DEPLOY_HEALTH_POLL_MS = 5_000;
export const MAX_ARTIFACT_FILES = 20_000;
export const MAX_ARTIFACT_BYTES = 200 * 1024 * 1024;
export const MAX_CONFIG_BYTES = 256 * 1024;

export type DeployRefusalCode =
  | "bad-input"
  | "bad-config"
  | "config-key"
  | "wrong-worker"
  | "bad-artifact"
  | "forbidden-file"
  | "assets-mismatch"
  | "not-a-descendant"
  | "bad-secret";

/** The job refused before it changed anything. */
export class DeployRefusal extends Error {
  constructor(
    readonly code: DeployRefusalCode,
    detail?: string,
  ) {
    super(`worker-release-deploy: refused (${code})${detail ? `: ${detail}` : ""}`);
    this.name = "DeployRefusal";
  }
}

/** A call to Google, Cloudflare, GitHub or Wrangler failed. Carries a fixed label and a status, never a response body. */
export class DeployApiError extends Error {
  constructor(
    readonly what: string,
    readonly status?: number,
  ) {
    super(`worker-release-deploy: ${what} failed${status === undefined ? "" : ` (${status})`}`);
    this.name = "DeployApiError";
  }
}

// ── The Wrangler configuration ──

/**
 * JSON with comments and trailing commas, as Wrangler reads `wrangler.jsonc` and `wrangler.json`. Strings are copied
 * through untouched, so a `//` inside a value stays.
 */
export function parseJsonc(text: string): unknown {
  let out = "";
  let pendingComma = -1;
  const n = text.length;
  let i = 0;
  while (i < n) {
    const c = text[i]!;
    if (c === "/" && text[i + 1] === "/") {
      while (i < n && text[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end === -1) throw new DeployRefusal("bad-config", "an unterminated comment");
      i = end + 2;
      out += " ";
      continue;
    }
    if (c === " " || c === "\t" || c === "\n" || c === "\r") {
      out += c;
      i++;
      continue;
    }
    if ((c === "}" || c === "]") && pendingComma !== -1) out = out.slice(0, pendingComma) + " " + out.slice(pendingComma + 1);
    pendingComma = c === "," ? out.length : -1;
    if (c === '"') {
      let j = i + 1;
      while (j < n && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      if (j >= n) throw new DeployRefusal("bad-config", "an unterminated string");
      out += text.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    out += c;
    i++;
  }
  try {
    return JSON.parse(out);
  } catch {
    throw new DeployRefusal("bad-config", "not valid JSON");
  }
}

/**
 * Every top-level key the release job passes on to Wrangler. They declare what the Worker is bound to and how it runs;
 * none names a file to read, a command to run or a module to substitute. `main`, `assets.directory` and `$schema` are
 * accepted and replaced or dropped. Anything else refuses the release, so a new Wrangler feature is opted into here.
 */
export const ALLOWED_CONFIG_KEYS: ReadonlySet<string> = new Set([
  "$schema",
  "name",
  "main",
  "compatibility_date",
  "compatibility_flags",
  "workers_dev",
  "preview_urls",
  "route",
  "routes",
  "assets",
  "vars",
  "keep_vars",
  "kv_namespaces",
  "r2_buckets",
  "d1_databases",
  "durable_objects",
  "migrations",
  "queues",
  "services",
  "send_email",
  "analytics_engine_datasets",
  "ai",
  "vectorize",
  "hyperdrive",
  "browser",
  "version_metadata",
  "observability",
  "placement",
  "limits",
  "triggers",
  "logpush",
  "previews",
]);

/** The only keys of `assets` passed on; `directory` is set here. */
const ALLOWED_ASSETS_KEYS: ReadonlySet<string> = new Set(["directory", "binding", "run_worker_first", "not_found_handling", "html_handling"]);
const LOGGABLE_KEY = /^[A-Za-z0-9_$-]{1,40}$/;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * The configuration the job writes for Wrangler, from the default branch's own. Throws a DeployRefusal for a key
 * outside the allowlist, another Worker's name, or assets that the build and the configuration disagree about.
 */
export function releaseConfig(raw: unknown, worker: string, hasAssets: boolean): Record<string, unknown> {
  if (!isPlainObject(raw)) throw new DeployRefusal("bad-config", "not an object");
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_CONFIG_KEYS.has(key)) throw new DeployRefusal("config-key", LOGGABLE_KEY.test(key) ? key : "a key with unexpected characters");
  }
  if (raw.name !== worker) throw new DeployRefusal("wrong-worker");
  const out: Record<string, unknown> = { ...raw };
  delete out.$schema;
  // The commit the health endpoint reports comes from this job's own `--var`, never from the file.
  if (raw.vars !== undefined) {
    if (!isPlainObject(raw.vars)) throw new DeployRefusal("bad-config", "vars is not an object");
    out.vars = Object.fromEntries(Object.entries(raw.vars).filter(([key]) => key !== RELEASE_COMMIT_VAR));
  }
  out.main = "worker/index.js";
  out.no_bundle = true;
  // Otherwise Wrangler follows the module's `sourceMappingURL` comment and reads that path, wherever it points.
  out.upload_source_maps = false;
  if (raw.assets === undefined) {
    if (hasAssets) throw new DeployRefusal("assets-mismatch", "the build has assets and the configuration has none");
  } else {
    if (!isPlainObject(raw.assets)) throw new DeployRefusal("bad-config", "assets is not an object");
    if (!hasAssets) throw new DeployRefusal("assets-mismatch", "the configuration has assets and the build has none");
    for (const key of Object.keys(raw.assets)) {
      if (!ALLOWED_ASSETS_KEYS.has(key)) throw new DeployRefusal("config-key", LOGGABLE_KEY.test(key) ? `assets.${key}` : "an assets key with unexpected characters");
    }
    out.assets = { ...raw.assets, directory: "assets" };
  }
  return out;
}

// ── The build output ──

/** Names that can redirect Wrangler or its credential, wherever they sit in the build output. */
const FORBIDDEN_NAME = /^(?:wrangler\.(?:json|jsonc|toml)|\.wrangler|\.env.*|\.dev\.vars.*|\.git|node_modules)$/i;
/** What `wrangler deploy --dry-run --outdir` writes beside the bundle; only `index.js` is used. */
const WORKER_DIR_FILES: ReadonlySet<string> = new Set(["index.js", "index.js.map", "README.md"]);

/** Wrangler prints each asset's path on its own line; a name with a line break could forge a line of its output. */
// eslint-disable-next-line no-control-regex
const UNPRINTABLE_NAME = /[\x00-\x1f\x7f\u0085\u2028\u2029]/;

/** Walks a directory of plain files. Refuses a symlink, a special file, a forbidden name, or too much of it. */
function checkTree(root: string, budget: { files: number; bytes: number }): void {
  for (const name of readdirSync(root)) {
    if (FORBIDDEN_NAME.test(name)) throw new DeployRefusal("forbidden-file");
    if (UNPRINTABLE_NAME.test(name)) throw new DeployRefusal("bad-artifact", "a file name with a control character");
    const path = join(root, name);
    const st = lstatSync(path);
    if (st.isDirectory()) checkTree(path, budget);
    else if (st.isFile()) {
      budget.files += 1;
      budget.bytes += st.size;
      if (budget.files > MAX_ARTIFACT_FILES || budget.bytes > MAX_ARTIFACT_BYTES) throw new DeployRefusal("bad-artifact", "too many files or bytes");
    } else throw new DeployRefusal("bad-artifact", "a symlink or special file");
  }
}

/** Checks the build output's shape and returns whether it has static assets. */
export function checkArtifact(artifactDir: string): { hasAssets: boolean } {
  let top: string[];
  try {
    if (!lstatSync(artifactDir).isDirectory()) throw new Error("not a directory");
    top = readdirSync(artifactDir);
  } catch {
    throw new DeployRefusal("bad-artifact", "the build output is missing");
  }
  if (top.some((name) => name !== "worker" && name !== "assets")) throw new DeployRefusal("bad-artifact", "only worker/ and assets/ are expected");
  const budget = { files: 0, bytes: 0 };
  checkTree(artifactDir, budget);
  const workerDir = join(artifactDir, "worker");
  let workerFiles: string[];
  try {
    workerFiles = readdirSync(workerDir);
    if (!lstatSync(join(workerDir, "index.js")).isFile()) throw new Error("not a file");
  } catch {
    throw new DeployRefusal("bad-artifact", "worker/index.js is missing");
  }
  if (workerFiles.some((name) => !WORKER_DIR_FILES.has(name))) throw new DeployRefusal("bad-artifact", "worker/ holds more than one bundled module");
  const hasAssets = top.includes("assets");
  if (hasAssets && !lstatSync(join(artifactDir, "assets")).isDirectory()) throw new DeployRefusal("bad-artifact", "assets is not a directory");
  return { hasAssets };
}

// ── The deploy ──

export interface WranglerResult {
  code: number;
  stdout: string;
  /** On a failure: the end of Wrangler's own output, with the credential values removed by the runner. */
  detail?: string;
}

export interface WorkerDeployInput {
  /** `owner/name`, for the descendant check. */
  repo: string;
  /** The merged commit. */
  sha: string;
  worker: string;
  healthUrl: string;
  /** The default branch's Wrangler configuration, as checked out by the job. `.json` or `.jsonc`. */
  configPath: string;
  /** The build job's output: `worker/index.js` and optionally `assets/`. */
  artifactDir: string;
  /** An empty directory this job owns. */
  workDir: string;
  /** `projects/<project>/secrets/<name>`. */
  deploySecret: string;
}

export interface WorkerDeployDeps {
  githubToken: string;
  /** A Google access token for the job's identity, which can read the one secret. */
  accessToken: () => Promise<string>;
  /** Runs the pinned Wrangler in `cwd` with exactly `env` (plus what a process needs to start). */
  wrangler: (args: readonly string[], env: Readonly<Record<string, string>>, cwd: string) => Promise<WranglerResult>;
  fetch?: typeof globalThis.fetch;
  log: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface WorkerDeployResult {
  outcome: "deployed" | "rolled-back" | "not-confirmed";
  sha: string;
  versionId: string;
  /** The version that served before, when exactly one did. */
  previousVersionId?: string;
}

const REPO_PATTERN = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const VERSION_LINE = /^Worker Version ID: ([0-9a-f-]{36})\s*$/gm;
const REQUEST_TIMEOUT_MS = 30_000;

const SecretSchema = z.strictObject({
  accountId: z.string().regex(/^[0-9a-f]{32}$/),
  token: z.string().regex(/^[A-Za-z0-9_-]{20,300}$/),
});
const DeploymentsSchema = z.object({
  success: z.literal(true),
  result: z.object({
    deployments: z.array(z.object({ versions: z.array(z.object({ version_id: z.string().regex(UUID), percentage: z.number() })) })),
  }),
});

/** Reads `{accountId, token}` from Secret Manager as the job's identity. */
export async function readSecret(deploySecret: string, deps: Pick<WorkerDeployDeps, "accessToken">, doFetch: typeof globalThis.fetch): Promise<z.output<typeof SecretSchema>> {
  let res: Response;
  try {
    res = await doFetch(`https://secretmanager.googleapis.com/v1/${deploySecret}/versions/latest:access`, {
      headers: { authorization: `Bearer ${await deps.accessToken()}` },
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new DeployApiError("reading the deploy secret");
  }
  if (!res.ok) throw new DeployApiError("reading the deploy secret", res.status);
  try {
    const body = z.object({ payload: z.object({ data: z.string() }) }).parse(await res.json());
    return SecretSchema.parse(JSON.parse(Buffer.from(body.payload.data, "base64").toString("utf8")));
  } catch {
    throw new DeployRefusal("bad-secret");
  }
}

/**
 * Refuses a commit that isn't ahead of the one the Worker reports, so re-running an old release can't roll a healthy
 * prod back. It can't refuse when the Worker reports no commit (down, or deployed by hand): then there is nothing to
 * compare, and only someone who can re-run a workflow could use that.
 */
async function checkDescendant(input: WorkerDeployInput, deps: WorkerDeployDeps, doFetch: typeof globalThis.fetch): Promise<void> {
  let current: string;
  try {
    current = await readHealthCommit(input.healthUrl, doFetch);
  } catch (e) {
    // No commit reported: a first release, or a hand deploy. Nothing to compare against.
    if (e instanceof HealthCheckError) return;
    throw e;
  }
  if (current === input.sha) return;
  let res: Response;
  try {
    res = await doFetch(`https://api.github.com/repos/${input.repo}/compare/${current}...${input.sha}`, {
      headers: { authorization: `Bearer ${deps.githubToken}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new DeployApiError("comparing with the deployed commit");
  }
  // 404: the deployed commit isn't in this repo's history (a hand deploy from a branch since deleted). Not comparable.
  if (res.status === 404) return;
  if (!res.ok) throw new DeployApiError("comparing with the deployed commit", res.status);
  const status = z.object({ status: z.string() }).safeParse(await res.json().catch(() => null));
  if (!status.success || status.data.status !== "ahead") throw new DeployRefusal("not-a-descendant");
}

/** The default branch's Wrangler configuration, parsed. A missing, large or non-plain file is refused. */
export function readConfigFile(configPath: string): unknown {
  let text: string;
  try {
    const st = lstatSync(configPath);
    if (!st.isFile() || st.size > MAX_CONFIG_BYTES) throw new Error("not a small plain file");
    text = readFileSync(configPath, "utf8");
  } catch {
    throw new DeployRefusal("bad-config", "the Wrangler configuration is missing");
  }
  return parseJsonc(text);
}

/** Fills the job's own empty directory: the one module, the assets, and the configuration this job wrote. */
export function stageWorkDir(workDir: string, artifactDir: string, hasAssets: boolean, config: Record<string, unknown>): void {
  if (readdirSync(workDir).length !== 0) throw new DeployRefusal("bad-input");
  mkdirSync(join(workDir, "worker"));
  copyFileSync(join(artifactDir, "worker", "index.js"), join(workDir, "worker", "index.js"));
  if (hasAssets) cpSync(join(artifactDir, "assets"), join(workDir, "assets"), { recursive: true, errorOnExist: true, verbatimSymlinks: true });
  writeFileSync(join(workDir, "wrangler.json"), JSON.stringify(config, null, 2));
}

export async function deployWorkerRelease(input: WorkerDeployInput, deps: WorkerDeployDeps): Promise<WorkerDeployResult> {
  const doFetch = deps.fetch ?? globalThis.fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  const { sha, worker } = input;
  if (
    !REPO_PATTERN.test(input.repo) ||
    !SHA_PATTERN.test(sha) ||
    !WORKER_NAME_PATTERN.test(worker) ||
    !WORKER_HEALTH_URL_PATTERN.test(input.healthUrl) ||
    !DEPLOY_SECRET_PATTERN.test(input.deploySecret) ||
    !/\.jsonc?$/.test(input.configPath) ||
    deps.githubToken === ""
  ) {
    throw new DeployRefusal("bad-input");
  }

  // 1. Everything that can refuse, before any credential is read.
  const { hasAssets } = checkArtifact(input.artifactDir);
  const config = releaseConfig(readConfigFile(input.configPath), worker, hasAssets);
  await checkDescendant(input, deps, doFetch);

  // 2. The working directory: this job's configuration, the one module, the static files. Nothing else.
  stageWorkDir(input.workDir, input.artifactDir, hasAssets, config);

  // 3. The token, and what serves now.
  const secret = await readSecret(input.deploySecret, deps, doFetch);
  const api = async (path: string, what: string): Promise<unknown> => {
    let res: Response;
    try {
      res = await doFetch(`https://api.cloudflare.com/client/v4/accounts/${secret.accountId}/workers/scripts/${worker}${path}`, {
        headers: { authorization: `Bearer ${secret.token}` },
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new DeployApiError(what);
    }
    if (!res.ok) throw new DeployApiError(what, res.status);
    return res.json().catch(() => null);
  };
  const deployments = DeploymentsSchema.safeParse(await api("/deployments", "reading the current deployment"));
  if (!deployments.success) throw new DeployApiError("reading the current deployment");
  const serving = deployments.data.result.deployments[0]?.versions ?? [];
  // Only a single version at 100% is something to go back to; a split is the owner's doing and is left alone.
  const previousVersionId = serving.length === 1 && serving[0]!.percentage === 100 ? serving[0]!.version_id : undefined;

  // 4. Upload. The token exists only in this child's environment.
  const uploaded = await deps.wrangler(
    ["versions", "upload", "--config", "wrangler.json", "--var", `${RELEASE_COMMIT_VAR}:${sha}`, "--message", `globalhost release ${sha}`],
    { CLOUDFLARE_API_TOKEN: secret.token, CLOUDFLARE_ACCOUNT_ID: secret.accountId, WRANGLER_SEND_METRICS: "false", CI: "true" },
    input.workDir,
  );
  // From here the job's own failures still leave prod on the version that served before: nothing is deployed yet.
  if (uploaded.code !== 0) {
    if (uploaded.detail) deps.log(`worker-release-deploy: wrangler said:\n${uploaded.detail}`);
    throw new DeployApiError("wrangler versions upload", uploaded.code);
  }
  // The last such line: Wrangler prints the ID after everything else it says about the upload.
  const versionId = [...uploaded.stdout.matchAll(VERSION_LINE)].at(-1)?.[1];
  if (versionId === undefined || !UUID.test(versionId)) throw new DeployApiError("reading the uploaded version's ID");
  deps.log(`worker-release-deploy: uploaded version ${versionId}`);

  // 5. Deploy it, then require the Worker itself to report the commit.
  // `wrangler versions deploy`, not the bare API call: it also applies the configuration's logpush and observability.
  const wranglerEnv = { CLOUDFLARE_API_TOKEN: secret.token, CLOUDFLARE_ACCOUNT_ID: secret.accountId, WRANGLER_SEND_METRICS: "false", CI: "true" };
  const deployVersion = async (id: string, what: string): Promise<void> => {
    const out = await deps.wrangler(["versions", "deploy", `${id}@100%`, "--yes", "--config", "wrangler.json", "--message", `globalhost release ${sha}`], wranglerEnv, input.workDir);
    if (out.code !== 0) {
      if (out.detail) deps.log(`worker-release-deploy: wrangler said:\n${out.detail}`);
      throw new DeployApiError(what, out.code);
    }
  };
  await deployVersion(versionId, "deploying the version");
  const until = now() + DEPLOY_HEALTH_WAIT_MS;
  for (;;) {
    try {
      if ((await readHealthCommit(input.healthUrl, doFetch)) === sha) return { outcome: "deployed", sha, versionId, ...(previousVersionId ? { previousVersionId } : {}) };
    } catch (e) {
      if (!(e instanceof HealthCheckError)) throw e;
    }
    if (now() >= until) break;
    await sleep(DEPLOY_HEALTH_POLL_MS);
  }
  if (previousVersionId === undefined || previousVersionId === versionId) return { outcome: "not-confirmed", sha, versionId };
  await deployVersion(previousVersionId, "putting the previous version back");
  deps.log(`worker-release-deploy: the Worker didn't report the commit; version ${previousVersionId} is serving again`);
  return { outcome: "rolled-back", sha, versionId, previousVersionId };
}
