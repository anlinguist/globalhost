// `globalhost dispatch worker-preview-deploy | worker-preview-delete` (ADR-0035 decision 5): the cloudflare-workers
// preview workflow's deploy and teardown jobs, as `<product>-worker-preview` through WIF. Both run from the default
// branch's copy of the workflow only, and run no product code: the adapter reads the pull request's build output and
// the default branch's Wrangler configuration as data. The token they read can only touch the preview-only Worker.
//
// The Worker and the secret's name come from the workflow file (rendered from factory.yaml). The PR number and head
// commit come from the workflow's `resolve` job, which read them from GitHub's API, never from the build.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deleteWorkerPreview, deployWorkerPreview, type WorkerDeployDeps } from "@globalhost/adapter-cloudflare-workers";
import { z } from "zod";
import type { Env } from "./dispatch.js";
import { gcloudAccessToken, type AccessToken } from "./gcp.js";
import { GitHubClient, GitHubError } from "./github.js";
import { pinnedWrangler } from "./worker-release.js";

export interface WorkerPreviewStepDeps {
  env: Env;
  log: (line: string) => void;
  fetchImpl?: typeof fetch;
  gcpToken?: AccessToken;
  /** Tests inject one; the default installs and runs the pinned Wrangler. */
  wrangler?: WorkerDeployDeps["wrangler"];
  workDir?: string;
}

const BRANCH = /^[A-Za-z0-9._/-]{1,200}$/;

/**
 * Not an independent check: the branch name comes from the same workflow file as the job. What enforces the default
 * branch is the WIF provider (`ref`, `job_workflow_ref`), without which the secret can't be read. This only stops a
 * misplaced copy of the step early, with a clear message.
 */
function requireDefaultBranch(env: Env, step: string, event: string): void {
  if (env.GITHUB_EVENT_NAME !== event) throw new Error(`${step}: this job wasn't started by ${event}`);
  const branch = env.GLOBALHOST_DEFAULT_BRANCH ?? "";
  if (!BRANCH.test(branch) || env.GITHUB_REF !== `refs/heads/${branch}`) throw new Error(`${step}: this job isn't running on the default branch`);
}

function adapterDeps(deps: WorkerPreviewStepDeps, wrangler: WorkerDeployDeps["wrangler"]) {
  return { accessToken: deps.gcpToken ?? gcloudAccessToken, wrangler, log: deps.log, ...(deps.fetchImpl ? { fetch: deps.fetchImpl } : {}) };
}

const REPO_SLUG = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const PR_NUMBER = /^[1-9][0-9]{0,6}$/;

/**
 * Whether the pull request is still open at the commit that was built. The job may have waited behind the PR's
 * teardown (same concurrency group): uploading then would leave a preview of a closed PR that nothing removes.
 */
async function stillCurrent(deps: WorkerPreviewStepDeps): Promise<boolean> {
  const { env } = deps;
  const repo = env.GITHUB_REPOSITORY ?? "";
  const pr = env.GLOBALHOST_PREVIEW_PR ?? "";
  if (!REPO_SLUG.test(repo) || !PR_NUMBER.test(pr) || !env.GITHUB_TOKEN) throw new Error("worker-preview-deploy: the repo, PR number or token is missing");
  try {
    const got = await new GitHubClient(env.GITHUB_TOKEN, deps.fetchImpl).request(
      "GET",
      `/repos/${repo}/pulls/${pr}`,
      undefined,
      z.object({ state: z.string(), head: z.object({ sha: z.string() }) }),
    );
    return got.state === "open" && got.head.sha === env.GLOBALHOST_PREVIEW_SHA;
  } catch (e) {
    throw new Error(`worker-preview-deploy: reading the pull request failed${e instanceof GitHubError ? ` (HTTP ${e.status})` : ""}`, { cause: e });
  }
}

export async function workerPreviewDeployStep(deps: WorkerPreviewStepDeps): Promise<{ preview: string; worker: string } | { skipped: "closed-or-moved" }> {
  const { env } = deps;
  requireDefaultBranch(env, "worker-preview-deploy", "workflow_run");
  if (!(await stillCurrent(deps))) return { skipped: "closed-or-moved" };
  const wrangler = deps.wrangler ?? (await pinnedWrangler(env, "worker-preview-deploy"));
  return deployWorkerPreview(
    {
      worker: env.GLOBALHOST_WORKER ?? "",
      pr: env.GLOBALHOST_PREVIEW_PR ?? "",
      sha: env.GLOBALHOST_PREVIEW_SHA ?? "",
      configPath: env.GLOBALHOST_WORKER_CONFIG ?? "",
      artifactDir: env.GLOBALHOST_WORKER_ARTIFACT ?? "",
      workDir: deps.workDir ?? mkdtempSync(join(tmpdir(), "globalhost-worker-preview-")),
      deploySecret: env.GLOBALHOST_WORKER_PREVIEW_SECRET ?? "",
    },
    adapterDeps(deps, wrangler),
  );
}

export async function workerPreviewDeleteStep(deps: WorkerPreviewStepDeps): Promise<{ preview: string; outcome: "deleted" | "absent" }> {
  const { env } = deps;
  requireDefaultBranch(env, "worker-preview-delete", "pull_request_target");
  const wrangler = deps.wrangler ?? (await pinnedWrangler(env, "worker-preview-delete"));
  return deleteWorkerPreview(
    {
      worker: env.GLOBALHOST_WORKER ?? "",
      pr: env.GLOBALHOST_PREVIEW_PR ?? "",
      workDir: deps.workDir ?? mkdtempSync(join(tmpdir(), "globalhost-worker-preview-")),
      deploySecret: env.GLOBALHOST_WORKER_PREVIEW_SECRET ?? "",
    },
    adapterDeps(deps, wrangler),
  );
}
