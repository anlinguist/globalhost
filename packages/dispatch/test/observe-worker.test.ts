// The release observer for `cloudflare-workers` parts (ADR-0035): no build to watch and no cloud identity, just the
// Worker's public health endpoint until it reports the merged commit, failing after 5 minutes. Same fakes as
// observe-vm.test.ts.
import { describe, expect, it } from "vitest";
import { cloudflareWorkers } from "@globalhost/adapter-cloudflare-workers";
import { createRegistry, z, type ProfileDescriptor } from "@globalhost/core";
import { observeStep, releaseMarker } from "../src/observe.js";

const REPO = "anlinguist/demo";
const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const APP_BOT = "globalhost-ai[bot]";
const HEALTH = "https://app.example.com/api/health";

const webApp: ProfileDescriptor = {
  id: "web-app",
  configSchema: z.object({}).passthrough(),
  preview: { kinds: ["url"], outputs: ["url"], inputs: [] },
  release: { allowedAdapters: ["cloudflare-workers"] },
};
const registry = createRegistry([webApp], [cloudflareWorkers]);

const FACTORY_YAML = `version: 1
product: demo
owners:
  - { login: anlinguist, id: 47403803 }
parts:
  web:
    path: .
    profile: web-app
    preview: { enabled: false }
    release:
      - adapter: cloudflare-workers
        config:
          worker: demo-site
          healthUrl: ${HEALTH}
`;

class Fake {
  comments: Array<{ id: number; issue: number; body: string }> = [];
  issues = new Map<number, { state: string; labels: Set<string> }>();
  health: Array<() => Response> = [];
  healthCalls = 0;
  hosts = new Set<string>();
  private nextId = 1;

  fetch = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    this.hosts.add(url.host);
    if (url.href === HEALTH) {
      this.healthCalls++;
      const next = this.health.length > 1 ? this.health.shift()! : this.health[0]!;
      return next();
    }
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    const p = url.pathname;
    let m: RegExpExecArray | null;
    if (p === `/repos/${REPO}`) return Response.json({ default_branch: "main" });
    if (p === `/repos/${REPO}/contents/factory.yaml`) return Response.json({ content: Buffer.from(FACTORY_YAML).toString("base64"), encoding: "base64" });
    if (p === `/repos/${REPO}/commits/${SHA}/pulls`) {
      return Response.json([
        {
          number: 30,
          merged_at: "2026-12-01T00:00:00Z",
          merge_commit_sha: SHA,
          user: { login: APP_BOT, type: "Bot" },
          base: { ref: "main" },
          head: { ref: "factory/issue-12", repo: { full_name: REPO } },
        },
      ]);
    }
    // Demotion (ADR-0034): the merged PR is the owner's, with no merge-policy decision record.
    if ((m = /^\/repos\/[^/]+\/[^/]+\/pulls\/(\d+)$/.exec(p))) {
      return Response.json({ number: Number(m[1]), merged_at: "2026-12-01T00:00:00Z", merged_by: { login: "anlinguist", type: "User" }, head: { ref: "factory/issue-12", sha: SHA } });
    }
    if (/\/commits\/[0-9a-f]{40}\/check-runs$/.test(p)) return Response.json({ check_runs: [] });
    if ((m = /\/issues\/(\d+)\/comments$/.exec(p))) {
      const issue = Number(m[1]);
      if (method === "GET") return Response.json(this.comments.filter((c) => c.issue === issue).map((c) => ({ ...c, user: { login: "github-actions[bot]", id: 1, type: "Bot" } })));
      const c = { id: this.nextId++, issue, body: String(body!.body) };
      this.comments.push(c);
      return Response.json(c, { status: 201 });
    }
    if ((m = /\/issues\/(\d+)\/labels\/(.+)$/.exec(p)) && method === "DELETE") {
      this.issues.get(Number(m[1]))?.labels.delete(decodeURIComponent(m[2]!));
      return new Response(null, { status: 204 });
    }
    if ((m = /\/issues\/(\d+)$/.exec(p))) {
      const issue = this.issues.get(Number(m[1]))!;
      if (method === "PATCH") Object.assign(issue, body);
      return Response.json({ number: Number(m[1]), state: issue.state });
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
}

async function observe(fake: Fake, extraEnv: Record<string, string> = {}) {
  fake.issues.set(12, { state: "open", labels: new Set(["factory:in-review"]) });
  let t = 0;
  let gcpCalls = 0;
  const logs: string[] = [];
  const out = await observeStep({
    env: { GITHUB_REPOSITORY: REPO, GITHUB_SHA: SHA, GITHUB_TOKEN: "ghs_workflowtoken", GITHUB_REF: "refs/heads/main", GLOBALHOST_APP_SLUG: "globalhost-ai", ...extraEnv },
    registry,
    log: (l) => logs.push(l),
    fetchImpl: fake.fetch,
    gcpToken: async () => {
      gcpCalls++;
      return "ya29.unused";
    },
    sleep: async (ms) => {
      t += ms;
    },
    now: () => t,
  });
  return { out, elapsedMs: t, gcpCalls, logs };
}

const commit = (sha: string) => () => Response.json({ commit: sha });
const prComment = (fake: Fake) => fake.comments.find((c) => c.issue === 30)!.body;

describe("observe: cloudflare-workers parts", () => {
  it("confirms the release when the Worker reports the merged commit, then closes the issue", async () => {
    const fake = new Fake();
    fake.health = [commit(OTHER), commit(SHA)];
    const { out, gcpCalls } = await observe(fake);
    expect(out).toMatchObject({ outcome: "succeeded", pulls: [30], closedIssues: [12] });
    expect(out.parts).toEqual([{ label: "web", outcome: "succeeded", kind: "worker" }]);
    expect(prComment(fake)).toBe(`Deployed to prod: the Worker reports this commit ✅\n${releaseMarker(SHA)}`);
    expect(fake.issues.get(12)).toMatchObject({ state: "closed" });
    // No cloud identity is needed, and nothing but GitHub and the health URL is contacted.
    expect(gcpCalls).toBe(0);
    expect([...fake.hosts].sort()).toEqual(["api.github.com", "app.example.com"]);
  });

  it("fails after 5 minutes when the Worker never reports the commit, leaving the issue open", async () => {
    const fake = new Fake();
    fake.health = [commit(OTHER)];
    const { out, elapsedMs } = await observe(fake);
    expect(out.outcome).toBe("failed");
    expect(out.parts).toEqual([{ label: "web", outcome: "not-live", kind: "worker", reason: "not-updated" }]);
    expect(elapsedMs).toBeLessThanOrEqual(5 * 60_000);
    expect(elapsedMs).toBeGreaterThan(4 * 60_000);
    expect(prComment(fake)).toContain(`❌ The Worker didn't report ${SHA.slice(0, 7)} within 5 min`);
    expect(fake.issues.get(12)).toMatchObject({ state: "open" });
    expect(fake.issues.get(12)!.labels.has("factory:in-review")).toBe(true);
  });

  it("reports an unreadable health endpoint as unconfirmed, without quoting it", async () => {
    const fake = new Fake();
    fake.health = [() => new Response("<html>secret stack trace</html>", { status: 503 })];
    const { out, logs } = await observe(fake);
    expect(out.outcome).toBe("failed");
    expect(out.parts[0]).toMatchObject({ outcome: "verify-error", httpStatus: 503 });
    expect(prComment(fake)).toContain("⚠️ The Worker's health endpoint couldn't be read (HTTP 503), so the deploy isn't confirmed.");
    expect(prComment(fake)).not.toContain("secret");
    expect(logs.join("\n")).not.toContain("secret");
  });

  it("never treats a body that isn't exactly {commit} as confirmation", async () => {
    const fake = new Fake();
    fake.health = [() => Response.json({ commit: SHA, extra: true })];
    const { out } = await observe(fake);
    expect(out.outcome).toBe("failed");
    expect(out.parts[0]!.outcome).toBe("verify-error");
  });

  it("ignores another adapter's deploy result: it still polls, and still needs the Worker's own report", async () => {
    const stale = new Fake();
    stale.health = [commit(OTHER)];
    const a = await observe(stale, { GLOBALHOST_DEPLOY_RESULT: "failure" });
    expect(a.out.parts).toEqual([{ label: "web", outcome: "not-live", kind: "worker", reason: "not-updated" }]);
    expect(a.elapsedMs).toBeGreaterThan(4 * 60_000);
    expect(stale.issues.get(12)).toMatchObject({ state: "open" });

    const live = new Fake();
    live.health = [commit(SHA)];
    const b = await observe(live, { GLOBALHOST_DEPLOY_RESULT: "cancelled" });
    expect(b.out.parts).toEqual([{ label: "web", outcome: "succeeded", kind: "worker" }]);
  });

  it.each([
    ["an Access sign-in page served as 200", () => new Response("<html>Sign in</html>", { status: 200, headers: { "content-type": "text/html" } })],
    ["a redirect to a sign-in page", () => new Response(null, { status: 302, headers: { location: "https://login.example/" } })],
    [
      "a network error",
      () => {
        throw new TypeError("fetch failed");
      },
    ],
  ])("never confirms on %s, and puts none of it in a comment or a log", async (_name, answer) => {
    const fake = new Fake();
    fake.health = [answer as () => Response];
    const { out, logs } = await observe(fake);
    expect(out.outcome).toBe("failed");
    expect(out.parts[0]!.outcome).toBe("verify-error");
    expect(fake.issues.get(12)).toMatchObject({ state: "open" });
    expect(prComment(fake) + logs.join("\n")).not.toMatch(/Sign in|login\.example/);
  });
});
