// `globalhost dispatch cloud-run-deploy` (ADR-0033 §2-4): the cloud-run release workflow's deploy job. Runs after
// `verify-owner-merge` and the credential-free build, as the product's deployer through WIF, in the `release`
// environment. It runs no product code: it verifies the build's OCI layout against the digest the build reported,
// pushes exactly those bytes to Artifact Registry, and runs the staged rollout, which rolls back on any failure.
//
// The service, region, image repository, health and rollout settings come from the workflow file (rendered from
// factory.yaml by the adapter and reviewed as the release execution set), never from a repo variable. The digest comes
// from the build job's output and is only ever compared, never trusted to name anything.
import {
  ArtifactError,
  cloudRunConfigSchema,
  createCloudRunApi,
  imageParts,
  pushImage,
  RollbackFailedError,
  rollbackIfNeeded,
  runRollout,
  type RollbackCheck,
  verifyOciLayout,
  type RolloutResult,
} from "@globalhost/adapter-cloud-run";
import { GCP_PROJECT_PATTERN } from "@globalhost/core";
import { isAbsolute } from "node:path";
import { z } from "zod";
import type { Env } from "./dispatch.js";
import { gcloudAccessToken, type AccessToken } from "./gcp.js";
import { GitHubClient, GitHubError } from "./github.js";

export interface CloudRunDeployDeps {
  env: Env;
  log: (line: string) => void;
  fetchImpl?: typeof fetch;
  gcpToken?: AccessToken;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /**
   * Where SIGINT/SIGTERM handlers go (default: the process). On either, the step tries `rollbackIfNeeded` before it
   * exits, so a cancelled job doesn't leave a split behind even if the workflow's rollback step never gets to run.
   */
  signals?: { once(signal: "SIGINT" | "SIGTERM", fn: () => void): unknown; off(signal: "SIGINT" | "SIGTERM", fn: () => void): unknown };
  exit?: (code: number) => void;
}

const REPO_SLUG = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const SHA = /^[0-9a-f]{40}$/;

/** A deploy step refusal: fixed text, never anything read from the repo or the artifact. */
export class DeployRefusal extends Error {
  constructor(message: string) {
    super(`cloud-run-deploy: ${message}`);
    this.name = "DeployRefusal";
  }
}

export async function cloudRunDeployStep(deps: CloudRunDeployDeps): Promise<RolloutResult> {
  const { env, log } = deps;
  const ev = (event: string, fields: Record<string, unknown> = {}) => log(JSON.stringify({ event: `cloud_run_deploy.${event}`, ...fields }));
  const repo = env.GITHUB_REPOSITORY ?? "";
  const sha = env.GITHUB_SHA ?? "";
  const token = env.GITHUB_TOKEN ?? "";
  if (!REPO_SLUG.test(repo) || !SHA.test(sha) || !token) throw new DeployRefusal("GITHUB_REPOSITORY, GITHUB_SHA or GITHUB_TOKEN is missing or malformed");
  // Defence in depth: the deployer's WIF binding already requires a push to the default branch in `release`.
  if (env.GITHUB_EVENT_NAME !== "push") throw new DeployRefusal("this job wasn't started by a push");
  const attempt = Number(env.GITHUB_RUN_ATTEMPT ?? "1");
  const prodProject = env.GLOBALHOST_PROD_PROJECT ?? "";
  if (!GCP_PROJECT_PATTERN.test(prodProject)) throw new DeployRefusal("GLOBALHOST_PROD_PROJECT isn't a GCP project id");
  let rawConfig: unknown;
  try {
    rawConfig = JSON.parse(env.GLOBALHOST_CLOUD_RUN_CONFIG ?? "");
  } catch {
    throw new DeployRefusal("GLOBALHOST_CLOUD_RUN_CONFIG isn't JSON");
  }
  const parsed = cloudRunConfigSchema.safeParse(rawConfig);
  if (!parsed.success) throw new DeployRefusal("GLOBALHOST_CLOUD_RUN_CONFIG isn't a valid cloud-run config");
  const config = parsed.data;

  const gh = new GitHubClient(token, deps.fetchImpl);
  let defaultBranch: string;
  try {
    defaultBranch = (await gh.request("GET", `/repos/${repo}`, undefined, z.object({ default_branch: z.string().min(1) }))).default_branch;
  } catch (e) {
    throw new DeployRefusal(`reading the repo failed${e instanceof GitHubError ? ` (HTTP ${e.status})` : ""}`);
  }
  if (env.GITHUB_REF !== `refs/heads/${defaultBranch}`) throw new DeployRefusal("this job isn't running on the default branch");

  // ── The artifact: exactly what the build reported, or nothing. ──
  const layout = env.GLOBALHOST_OCI_LAYOUT ?? "";
  // Absolute only: an empty or relative path would read whatever is in the working directory.
  if (!isAbsolute(layout)) throw new DeployRefusal("GLOBALHOST_OCI_LAYOUT must be an absolute path");
  const image = await verifyOciLayout(layout, env.GLOBALHOST_IMAGE_DIGEST ?? "");
  ev("artifact_verified", { digest: image.digest, blobs: image.blobs.length });
  const target = imageParts(config.image);
  const accessToken = deps.gcpToken ?? gcloudAccessToken;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const pushed = await pushImage(image, { host: target.host, path: target.path, tag: sha }, { fetch: fetchImpl, accessToken });
  const imageRef = `${config.image}@${pushed}`;
  ev("pushed", { digest: pushed });

  // ── The rollout. ──
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  const api = createCloudRunApi({ project: prodProject, region: config.region, service: config.service, accessToken, fetch: fetchImpl, sleep, now });
  const isDescendant = async (previous: string): Promise<boolean> => {
    if (previous === sha) return true;
    const cmp = await gh.request("GET", `/repos/${repo}/compare/${previous}...${sha}?per_page=1`, undefined, z.object({ status: z.string(), behind_by: z.number().int() }));
    return cmp.status === "ahead" && cmp.behind_by === 0;
  };
  const rlog = (e: string, f?: Record<string, unknown>) => log(JSON.stringify({ event: e, ...f }));
  // Cancellation sends SIGINT, then SIGTERM: roll back from what Cloud Run records, then go. Idempotent, so the
  // workflow's rollback step running afterwards does no harm.
  const signals = deps.signals ?? process;
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  let interrupted = false;
  const onSignal = () => {
    if (interrupted) return;
    interrupted = true;
    ev("interrupted");
    void rollbackIfNeeded(api, sha, rlog)
      .then((r) => ev("interrupted_rollback", { result: r }))
      .catch((e: unknown) => ev("interrupted_rollback_failed", { error: e instanceof Error ? e.message.slice(0, 200) : "unknown" }))
      .finally(() => exit(1));
  };
  signals.once("SIGINT", onSignal);
  signals.once("SIGTERM", onSignal);
  let result: RolloutResult;
  try {
    result = await runRollout({ sha, attempt: Number.isInteger(attempt) ? attempt : 1, imageRef, config }, { api, health: { fetch: fetchImpl, now, sleep }, log: rlog, isDescendant });
  } finally {
    signals.off("SIGINT", onSignal);
    signals.off("SIGTERM", onSignal);
  }
  ev("result", { outcome: result.outcome, ...(result.outcome === "refused" ? { reason: result.reason } : {}), ...(result.outcome === "rolled-back" ? { stage: result.stage, reason: result.reason } : {}) });
  return result;
}

/** Exit code and one log line for the CLI. Promoted is the only green outcome. */
export function cloudRunDeployReport(r: RolloutResult): { code: number; line: string } {
  if (r.outcome === "promoted") return { code: 0, line: `cloud-run-deploy: promoted ${r.revision} (previous ${r.previous})` };
  if (r.outcome === "refused") return { code: 1, line: `cloud-run-deploy: refused, nothing changed: ${r.reason}` };
  return { code: 1, line: `cloud-run-deploy: rolled back to ${r.previous} at ${r.stage}: ${r.reason}` };
}

/**
 * `globalhost dispatch cloud-run-rollback`: the release workflow's last deploy-job step, run only when the job failed
 * or was cancelled. It reads Cloud Run and, if this commit's rollout didn't finish, puts 100% back on the revision its
 * revision recorded as previous (`rollbackIfNeeded`). Runs no product code; needs only the deployer's identity.
 */
export async function cloudRunRollbackStep(deps: { env: Env; log: (line: string) => void; fetchImpl?: typeof fetch; gcpToken?: AccessToken; sleep?: (ms: number) => Promise<void>; now?: () => number }): Promise<RollbackCheck> {
  const { env, log } = deps;
  const sha = env.GITHUB_SHA ?? "";
  if (!SHA.test(sha)) throw new DeployRefusal("GITHUB_SHA is missing or malformed");
  if (env.GITHUB_EVENT_NAME !== "push") throw new DeployRefusal("this job wasn't started by a push");
  const prodProject = env.GLOBALHOST_PROD_PROJECT ?? "";
  if (!GCP_PROJECT_PATTERN.test(prodProject)) throw new DeployRefusal("GLOBALHOST_PROD_PROJECT isn't a GCP project id");
  let raw: unknown;
  try {
    raw = JSON.parse(env.GLOBALHOST_CLOUD_RUN_CONFIG ?? "");
  } catch {
    throw new DeployRefusal("GLOBALHOST_CLOUD_RUN_CONFIG isn't JSON");
  }
  const parsed = cloudRunConfigSchema.safeParse(raw);
  if (!parsed.success) throw new DeployRefusal("GLOBALHOST_CLOUD_RUN_CONFIG isn't a valid cloud-run config");
  const api = createCloudRunApi({
    project: prodProject,
    region: parsed.data.region,
    service: parsed.data.service,
    accessToken: deps.gcpToken ?? gcloudAccessToken,
    ...(deps.fetchImpl ? { fetch: deps.fetchImpl } : {}),
    ...(deps.sleep ? { sleep: deps.sleep } : {}),
    ...(deps.now ? { now: deps.now } : {}),
  });
  const result = await rollbackIfNeeded(api, sha, (e, f) => log(JSON.stringify({ event: e, ...f })));
  log(`cloud-run-rollback: ${result}`);
  return result;
}

export const isKnownDeployError = (e: unknown): boolean => e instanceof DeployRefusal || e instanceof ArtifactError || e instanceof RollbackFailedError;
