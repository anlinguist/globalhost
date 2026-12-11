import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { workerReleaseDeployStep, type WorkerReleaseDeployDeps } from "../src/index.js";

const SHA = "a".repeat(40);
const V_NEW = "11111111-1111-4111-8111-111111111111";

function setup(envPatch: Record<string, string | undefined> = {}, defaultBranch = "main") {
  const dir = mkdtempSync(join(tmpdir(), "gh-worker-step-"));
  mkdirSync(join(dir, "artifact", "worker"), { recursive: true });
  writeFileSync(join(dir, "artifact", "worker", "index.js"), "export default {}");
  writeFileSync(join(dir, "wrangler.jsonc"), `{ "name": "example" }`);
  mkdirSync(join(dir, "work"));
  const calls: string[] = [];
  const wranglerCalls: string[][] = [];
  const deployed: string[] = [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    calls.push(`${init?.method ?? "GET"} ${u}`);
    if (u === "https://api.github.com/repos/owner/example") return json({ default_branch: defaultBranch });
    if (u === "https://example.com/api/health") return deployed.length > 0 ? json({ commit: SHA }) : json({ error: "unknown" }, 503);
    if (u.startsWith("https://secretmanager.googleapis.com/v1/projects/example-factory/secrets/example-worker-deploy/versions/latest:access")) {
      return json({ payload: { data: Buffer.from(JSON.stringify({ accountId: "0123456789abcdef0123456789abcdef", token: "cfat_secretsecretsecretsecret1234" })).toString("base64") } });
    }
    if (u.endsWith("/workers/scripts/example/deployments")) {
      if ((init?.method ?? "GET") === "GET") return json({ success: true, result: { deployments: [] } });
      deployed.push(V_NEW);
      return json({ success: true, result: {} });
    }
    throw new Error(`unexpected request ${u}`);
  }) as typeof fetch;
  const logs: string[] = [];
  const deps: WorkerReleaseDeployDeps = {
    env: {
      GITHUB_REPOSITORY: "owner/example",
      GITHUB_SHA: SHA,
      GITHUB_TOKEN: "gh-token",
      GITHUB_EVENT_NAME: "push",
      GITHUB_REF: "refs/heads/main",
      GLOBALHOST_WORKER: "example",
      GLOBALHOST_WORKER_HEALTH_URL: "https://example.com/api/health",
      GLOBALHOST_WORKER_CONFIG: join(dir, "wrangler.jsonc"),
      GLOBALHOST_WORKER_ARTIFACT: join(dir, "artifact"),
      GLOBALHOST_WORKER_DEPLOY_SECRET: "projects/example-factory/secrets/example-worker-deploy",
      ...envPatch,
    },
    log: (line) => logs.push(line),
    fetchImpl,
    gcpToken: async () => "google-token",
    workDir: join(dir, "work"),
    sleep: async () => undefined,
    wrangler: async (args) => {
      wranglerCalls.push([...args]);
      return { code: 0, stdout: `Worker Version ID: ${V_NEW}\n` };
    },
  };
  return { deps, calls, logs, wranglerCalls, deployed };
}

describe("worker-release-deploy step", () => {
  it("deploys a push to the default branch", async () => {
    const s = setup();
    expect(await workerReleaseDeployStep(s.deps)).toEqual({ outcome: "deployed", sha: SHA, versionId: V_NEW });
    expect(s.wranglerCalls).toHaveLength(1);
    expect(s.logs.join("\n")).not.toContain("cfat_");
  });

  it.each<[string, Record<string, string | undefined>, string]>([
    ["an event that isn't a push", { GITHUB_EVENT_NAME: "workflow_dispatch" }, "wasn't started by a push"],
    ["a pull request event", { GITHUB_EVENT_NAME: "pull_request_target" }, "wasn't started by a push"],
    ["a branch that isn't the default", { GITHUB_REF: "refs/heads/factory/issue-1" }, "isn't running on the default branch"],
    ["a tag named like the default branch", { GITHUB_REF: "refs/tags/main" }, "isn't running on the default branch"],
  ])("refuses %s before the token is read", async (_name, patch, message) => {
    const s = setup(patch);
    await expect(workerReleaseDeployStep(s.deps)).rejects.toThrow(message);
    expect(s.calls.some((c) => c.includes("secretmanager") || c.includes("cloudflare.com"))).toBe(false);
    expect(s.wranglerCalls).toEqual([]);
  });

  it("refuses a missing repo or token, and inputs the workflow didn't set", async () => {
    for (const patch of [{ GITHUB_REPOSITORY: "not a repo" }, { GITHUB_TOKEN: "" }, { GLOBALHOST_WORKER: undefined }, { GLOBALHOST_WORKER_DEPLOY_SECRET: "projects/x" }]) {
      const s = setup(patch);
      await expect(workerReleaseDeployStep(s.deps)).rejects.toMatchObject({ name: "DeployRefusal", code: "bad-input" });
      expect(s.wranglerCalls).toEqual([]);
    }
  });
});
