import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { workerPreviewDeleteStep, workerPreviewDeployStep, type WorkerPreviewStepDeps } from "../src/index.js";

const SHA = "a".repeat(40);
const SECRET = "projects/example-factory/secrets/example-site-worker-preview";

function setup(envPatch: Record<string, string | undefined> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "gh-worker-preview-step-"));
  mkdirSync(join(dir, "artifact", "worker"), { recursive: true });
  writeFileSync(join(dir, "artifact", "worker", "index.js"), "export default {}");
  writeFileSync(join(dir, "wrangler.jsonc"), `{ "name": "example", "previews": {} }`);
  mkdirSync(join(dir, "work"));
  const calls: string[] = [];
  const pull = { current: { state: "open", head: { sha: SHA } } as unknown };
  const wranglerCalls: string[][] = [];
  const logs: string[] = [];
  const deps: WorkerPreviewStepDeps = {
    env: {
      GITHUB_REPOSITORY: "owner/example",
      GITHUB_TOKEN: "gh-read-token",
      GITHUB_EVENT_NAME: "workflow_run",
      GITHUB_REF: "refs/heads/main",
      GLOBALHOST_DEFAULT_BRANCH: "main",
      GLOBALHOST_WORKER: "example",
      GLOBALHOST_PREVIEW_PR: "58",
      GLOBALHOST_PREVIEW_SHA: SHA,
      GLOBALHOST_WORKER_CONFIG: join(dir, "wrangler.jsonc"),
      GLOBALHOST_WORKER_ARTIFACT: join(dir, "artifact"),
      GLOBALHOST_WORKER_PREVIEW_SECRET: SECRET,
      ...envPatch,
    },
    log: (line) => logs.push(line),
    fetchImpl: (async (url: string | URL | Request) => {
      calls.push(String(url));
      if (String(url) === "https://api.github.com/repos/owner/example/pulls/58") return new Response(JSON.stringify(pull.current), { headers: { "content-type": "application/json" } });
      if (String(url) === `https://secretmanager.googleapis.com/v1/${SECRET}/versions/latest:access`) {
        return new Response(JSON.stringify({ payload: { data: Buffer.from(JSON.stringify({ accountId: "0123456789abcdef0123456789abcdef", token: "cfat_previewpreviewpreviewpreview12" })).toString("base64") } }));
      }
      throw new Error(`unexpected request ${String(url)}`);
    }) as typeof fetch,
    gcpToken: async () => "google-token",
    workDir: join(dir, "work"),
    wrangler: async (args) => {
      wranglerCalls.push([...args]);
      return { code: 0, stdout: "{}" };
    },
  };
  return { deps, calls, logs, wranglerCalls, pull };
}

describe("worker-preview-deploy", () => {
  it("uploads the preview for the PR the workflow resolved", async () => {
    const s = setup();
    expect(await workerPreviewDeployStep(s.deps)).toEqual({ preview: "pr-58", worker: "example-preview" });
    expect(s.wranglerCalls).toHaveLength(1);
    expect(s.wranglerCalls[0]!.slice(0, 5)).toEqual(["preview", "--config", "wrangler.json", "--name", "pr-58"]);
  });

  it("refuses to run for any event but workflow_run, or off the default branch, before touching anything", async () => {
    for (const patch of [
      { GITHUB_EVENT_NAME: "pull_request" },
      { GITHUB_EVENT_NAME: "pull_request_target" },
      { GITHUB_EVENT_NAME: "push" },
      { GITHUB_EVENT_NAME: "workflow_dispatch" },
      { GITHUB_REF: "refs/heads/factory/issue-1" },
      { GITHUB_REF: "refs/pull/58/merge" },
      { GLOBALHOST_DEFAULT_BRANCH: undefined },
      { GLOBALHOST_DEFAULT_BRANCH: "", GITHUB_REF: "refs/heads/" },
    ]) {
      const s = setup(patch);
      await expect(workerPreviewDeployStep(s.deps)).rejects.toThrow(/^worker-preview-deploy: this job (?:wasn't started by workflow_run|isn't running on the default branch)$/);
      expect(s.calls).toEqual([]);
      expect(s.wranglerCalls).toEqual([]);
    }
  });

  it("uploads nothing for a PR that closed or moved on while the job waited", async () => {
    for (const current of [{ state: "closed", head: { sha: SHA } }, { state: "open", head: { sha: "b".repeat(40) } }]) {
      const s = setup();
      s.pull.current = current;
      expect(await workerPreviewDeployStep(s.deps)).toEqual({ skipped: "closed-or-moved" });
      expect(s.wranglerCalls).toEqual([]);
      expect(s.calls.filter((u) => u.includes("secretmanager"))).toEqual([]);
    }
    const broken = setup();
    broken.pull.current = { nope: true };
    await expect(workerPreviewDeployStep(broken.deps)).rejects.toThrow(/^worker-preview-deploy: reading the pull request failed/);
    const noToken = setup({ GITHUB_TOKEN: undefined });
    await expect(workerPreviewDeployStep(noToken.deps)).rejects.toThrow(/^worker-preview-deploy: the repo, PR number or token is missing$/);
  });

  it("refuses a PR number or commit that isn't one", async () => {
    for (const patch of [{ GLOBALHOST_PREVIEW_PR: "" }, { GLOBALHOST_PREVIEW_PR: "58\n--name pr-1" }]) {
      const s = setup(patch);
      await expect(workerPreviewDeployStep(s.deps)).rejects.toThrow(/the repo, PR number or token is missing/);
      expect(s.calls).toEqual([]);
    }
    const noWorker = setup({ GLOBALHOST_WORKER: undefined });
    await expect(workerPreviewDeployStep(noWorker.deps)).rejects.toThrow(/refused \(bad-input\)/);
    expect(noWorker.wranglerCalls).toEqual([]);
    // A commit that isn't the PR's head is "moved on", not an upload.
    const head = setup({ GLOBALHOST_PREVIEW_SHA: "HEAD" });
    expect(await workerPreviewDeployStep(head.deps)).toEqual({ skipped: "closed-or-moved" });
  });
});

describe("worker-preview-delete", () => {
  const closed = { GITHUB_EVENT_NAME: "pull_request_target" };

  it("deletes the closed PR's preview", async () => {
    const s = setup(closed);
    expect(await workerPreviewDeleteStep(s.deps)).toEqual({ preview: "pr-58", outcome: "deleted" });
    expect(s.wranglerCalls).toEqual([["preview", "delete", "--worker-name", "example-preview", "--name", "pr-58", "--skip-confirmation"]]);
  });

  it("is quiet about a preview that was never built", async () => {
    const s = setup(closed);
    s.deps.wrangler = async () => ({ code: 1, stdout: "", detail: "  | Preview not found. [code: 10025]" });
    expect(await workerPreviewDeleteStep(s.deps)).toEqual({ preview: "pr-58", outcome: "absent" });
  });

  it("refuses to run for any event but a pull request's close on the default branch", async () => {
    for (const patch of [{ GITHUB_EVENT_NAME: "workflow_run" }, { GITHUB_EVENT_NAME: "pull_request" }, { ...closed, GITHUB_REF: "refs/heads/other" }]) {
      const s = setup(patch);
      await expect(workerPreviewDeleteStep(s.deps)).rejects.toThrow(/^worker-preview-delete: /);
      expect(s.calls).toEqual([]);
    }
  });
});
