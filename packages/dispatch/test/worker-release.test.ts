import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { wranglerRunner, workerReleaseDeployStep, type WorkerReleaseDeployDeps } from "../src/index.js";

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
      return json({ success: true, result: { deployments: [] } });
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
      if (args[1] === "deploy") deployed.push(V_NEW);
      return { code: 0, stdout: `Worker Version ID: ${V_NEW}\n` };
    },
  };
  return { deps, calls, logs, wranglerCalls, deployed };
}

describe("worker-release-deploy step", () => {
  it("deploys a push to the default branch", async () => {
    const s = setup();
    expect(await workerReleaseDeployStep(s.deps)).toEqual({ outcome: "deployed", sha: SHA, versionId: V_NEW });
    expect(s.wranglerCalls.map((a) => a.slice(0, 2).join(" "))).toEqual(["versions upload", "versions deploy"]);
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

describe("the Wrangler runner", () => {
  const dir = mkdtempSync(join(tmpdir(), "gh-wrangler-runner-"));
  const bin = join(dir, "fake-wrangler.js");
  writeFileSync(
    bin,
    `if (process.argv[2] === "fail") { console.log("::add-mask::x\\n+ /asset ##[error]forged\\ntoken " + process.env.CLOUDFLARE_API_TOKEN); console.error("::error::boom \\u001b[31m" + process.env.CLOUDFLARE_ACCOUNT_ID); process.exit(3); }
console.log(JSON.stringify({ env: process.env, args: process.argv.slice(2), cwd: process.cwd() }));`,
  );
  const child = { CLOUDFLARE_API_TOKEN: "cfat_secretsecretsecretsecret1234", CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef", CI: "true" };

  it("gives Wrangler PATH, HOME and the caller's variables, and nothing else from this process", async () => {
    process.env.GLOBALHOST_TEST_LEAK = "leak";
    process.env.GITHUB_TOKEN_TEST_LEAK = "ghs_leak";
    try {
      const out = await wranglerRunner(bin, process.env.PATH ?? "", dir)(["versions", "upload"], child, dir);
      expect(out.code).toBe(0);
      const seen = JSON.parse(out.stdout) as { env: Record<string, string>; args: string[] };
      expect(seen.args).toEqual(["versions", "upload"]);
      const allowed = new Set(["PATH", "HOME", ...Object.keys(child)]);
      // macOS adds __CF_USER_TEXT_ENCODING to every process; nothing else may appear.
      expect(Object.keys(seen.env).filter((k) => !allowed.has(k) && k !== "__CF_USER_TEXT_ENCODING")).toEqual([]);
      expect(seen.env.HOME).toBe(dir);
    } finally {
      delete process.env.GLOBALHOST_TEST_LEAK;
      delete process.env.GITHUB_TOKEN_TEST_LEAK;
    }
  });

  it("returns a failure's output with the credentials removed and no line that starts a workflow command", async () => {
    const out = await wranglerRunner(bin, process.env.PATH ?? "", dir)(["fail"], child, dir);
    expect(out.code).toBe(3);
    expect(out.stdout).toBe("");
    expect(out.detail).not.toContain(child.CLOUDFLARE_API_TOKEN);
    expect(out.detail).not.toContain(child.CLOUDFLARE_ACCOUNT_ID);
    expect(out.detail).toContain("token [removed]");
    expect(out.detail).not.toContain("\u001b");
    for (const line of out.detail!.split("\n")) expect(line.startsWith("  | ")).toBe(true);
    expect(out.detail).not.toContain("::");
    expect(out.detail).not.toContain("##[");
  });
});
