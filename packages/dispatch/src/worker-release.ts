// `globalhost dispatch worker-release-deploy` (ADR-0035 decisions 3 and 4): the cloudflare-workers release workflow's
// deploy job. Runs after `verify-owner-merge` (its own job, which this one `needs:`) and the credential-free build, as
// `<product>-worker-release` through WIF. It runs no product code: the adapter's `deployWorkerRelease` reads the build
// output and the default branch's Wrangler configuration as data and writes its own working directory.
//
// The Worker, its health URL and the secret's name come from the workflow file (rendered from factory.yaml by the
// adapter and reviewed as part of the release execution set), never from a repo variable.
//
// Wrangler is the factory's own pinned copy (`packages/wrangler-pin`), installed here lockfile-exact and without
// install scripts, before the token is read. It gets a minimal environment: the token never enters this process's.
import { execFile } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { DeployRefusal, deployWorkerRelease, type WorkerDeployDeps, type WorkerDeployResult } from "@globalhost/adapter-cloudflare-workers";
import { z } from "zod";
import type { Env } from "./dispatch.js";
import { gcloudAccessToken, type AccessToken } from "./gcp.js";
import { GitHubClient, GitHubError } from "./github.js";

const exec = promisify(execFile);

export interface WorkerReleaseDeployDeps {
  env: Env;
  log: (line: string) => void;
  fetchImpl?: typeof fetch;
  gcpToken?: AccessToken;
  /** Tests inject one; the default installs and runs the pinned Wrangler. */
  wrangler?: WorkerDeployDeps["wrangler"];
  workDir?: string;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const REPO_SLUG = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
export const WRANGLER_PIN_PACKAGE = "@globalhost/wrangler-pin";
const WRANGLER_TIMEOUT_MS = 10 * 60_000;

/**
 * Installs the pinned Wrangler beside this action's factory checkout and returns a runner for it. The child gets PATH,
 * a throwaway HOME and what the caller passes: nothing else from this job's environment.
 */
/**
 * Runs one Wrangler binary with PATH, HOME and the caller's variables, and nothing else from this process. On a
 * failure it returns the end of Wrangler's output for the run log: the caller's values are removed first, and every
 * line is prefixed, so no line of it can be read as a workflow command.
 */
export function wranglerRunner(bin: string, path: string, home: string): WorkerDeployDeps["wrangler"] {
  return async (args, childEnv, cwd) => {
    try {
      const { stdout } = await exec(process.execPath, [bin, ...args], { cwd, env: { PATH: path, HOME: home, ...childEnv }, timeout: WRANGLER_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 });
      return { code: 0, stdout };
    } catch (e) {
      const { code, stdout, stderr } = e as { code?: unknown; stdout?: unknown; stderr?: unknown };
      let detail = `${typeof stdout === "string" ? stdout : ""}\n${typeof stderr === "string" ? stderr : ""}`;
      for (const value of Object.values(childEnv)) if (value.length >= 6) detail = detail.split(value).join("[removed]");
      detail = detail
        .replace(/[^\x20-\x7e\n]/g, "?")
        // Both spellings of a workflow command, wherever they sit in a line.
        .replace(/::/g, ": :")
        .replace(/##\[/g, "# #[")
        .trim()
        .slice(-3000)
        .split("\n")
        .map((line) => `  | ${line}`)
        .join("\n");
      return { code: typeof code === "number" && code !== 0 ? code : 1, stdout: "", detail };
    }
  };
}

export async function pinnedWrangler(env: Env, step = "worker-release-deploy"): Promise<WorkerDeployDeps["wrangler"]> {
  const actionPath = env.GITHUB_ACTION_PATH ?? "";
  if (actionPath === "") throw new Error(`${step}: GITHUB_ACTION_PATH isn't set`);
  const factoryRoot = resolve(actionPath, "../..");
  try {
    await exec("pnpm", ["install", "--frozen-lockfile", "--ignore-scripts", "--filter", WRANGLER_PIN_PACKAGE], { cwd: factoryRoot, timeout: WRANGLER_TIMEOUT_MS });
  } catch {
    throw new Error(`${step}: installing the pinned Wrangler failed`);
  }
  const bin = join(factoryRoot, "packages", "wrangler-pin", "node_modules", "wrangler", "bin", "wrangler.js");
  const home = mkdtempSync(join(tmpdir(), "globalhost-wrangler-home-"));
  return wranglerRunner(bin, env.PATH ?? "", home);
}

export async function workerReleaseDeployStep(deps: WorkerReleaseDeployDeps): Promise<WorkerDeployResult> {
  const { env, log } = deps;
  const repo = env.GITHUB_REPOSITORY ?? "";
  const token = env.GITHUB_TOKEN ?? "";
  if (!REPO_SLUG.test(repo) || !token) throw new DeployRefusal("bad-input");
  // Defence in depth: the WIF binding already requires a push to the default branch in the `release` environment.
  if (env.GITHUB_EVENT_NAME !== "push") throw new Error("worker-release-deploy: this job wasn't started by a push");
  let defaultBranch: string;
  try {
    defaultBranch = (await new GitHubClient(token, deps.fetchImpl).request("GET", `/repos/${repo}`, undefined, z.object({ default_branch: z.string().min(1) })))
      .default_branch;
  } catch (e) {
    throw new Error(`worker-release-deploy: reading the repo failed${e instanceof GitHubError ? ` (HTTP ${e.status})` : ""}`, { cause: e });
  }
  if (env.GITHUB_REF !== `refs/heads/${defaultBranch}`) throw new Error("worker-release-deploy: this job isn't running on the default branch");

  const wrangler = deps.wrangler ?? (await pinnedWrangler(env));
  return deployWorkerRelease(
    {
      repo,
      sha: env.GITHUB_SHA ?? "",
      worker: env.GLOBALHOST_WORKER ?? "",
      healthUrl: env.GLOBALHOST_WORKER_HEALTH_URL ?? "",
      configPath: env.GLOBALHOST_WORKER_CONFIG ?? "",
      artifactDir: env.GLOBALHOST_WORKER_ARTIFACT ?? "",
      workDir: deps.workDir ?? mkdtempSync(join(tmpdir(), "globalhost-worker-release-")),
      deploySecret: env.GLOBALHOST_WORKER_DEPLOY_SECRET ?? "",
    },
    {
      githubToken: token,
      accessToken: deps.gcpToken ?? gcloudAccessToken,
      wrangler,
      log,
      ...(deps.fetchImpl ? { fetch: deps.fetchImpl } : {}),
      ...(deps.sleep ? { sleep: deps.sleep } : {}),
      ...(deps.now ? { now: deps.now } : {}),
    },
  );
}
