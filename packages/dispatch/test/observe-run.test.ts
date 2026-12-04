// The release observer for `cloud-run` parts (ADR-0033): the deploy job already ran the staged rollout, so the observer
// only confirms, read-only, that the service serves this commit's image by digest. Same fakes style as observe-vm.
import { describe, expect, it } from "vitest";
import { cloudRun, createCloudRunAdapter, type CloudRunApi, type RunRevision, type RunService } from "@globalhost/adapter-cloud-run";
import { createRegistry, z, type ProfileDescriptor } from "@globalhost/core";
import { observeStep, releaseMarker } from "../src/observe.js";

const REPO = "anlinguist/demo";
const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const APP_BOT = "globalhost-ai[bot]";
const IMAGE = "us-central1-docker.pkg.dev/demo-prod/app/demo";

const webApp: ProfileDescriptor = {
  id: "web-app",
  configSchema: z.object({}).passthrough(),
  preview: { kinds: ["url"], outputs: ["url"], inputs: [] },
  release: { allowedAdapters: ["cloud-run"] },
};
const registry = createRegistry([webApp], [cloudRun]);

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
      - adapter: cloud-run
        config: { service: demo, region: us-central1, image: ${IMAGE} }
environments:
  prod: { gcpProject: demo-prod, region: us-central1 }
`;

class Fake {
  comments: Array<{ id: number; issue: number; body: string }> = [];
  issues = new Map<number, { state: string; labels: Set<string> }>();
  hosts = new Set<string>();
  private nextId = 1;

  fetch = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    this.hosts.add(url.host);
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


/** The service as the read-only observer sees it: whatever the test sets. */
class FakeService implements CloudRunApi {
  reads = 0;
  constructor(
    public service: RunService,
    public revisions: Record<string, RunRevision>,
    public fail?: () => Error,
  ) {}
  async getService() {
    this.reads++;
    if (this.fail) throw this.fail();
    return structuredClone(this.service);
  }
  async updateService(): Promise<void> {
    throw new Error("the observer never writes");
  }
  async getRevision(r: string) {
    return structuredClone(this.revisions[r]!);
  }
}

const ready = [{ type: "Ready", state: "CONDITION_SUCCEEDED" }];
const svc = (revision: string): RunService => ({ template: { containers: [{}] }, trafficStatuses: [{ revision, percent: 100 }] });
const rev = (sha: string, image = `${IMAGE}@sha256:${"c".repeat(64)}`): RunRevision => ({ labels: { "globalhost-commit": sha }, containers: [{ image }], conditions: ready });

async function observe(fake: Fake, api: FakeService, extraEnv: Record<string, string> = {}) {
  fake.issues.set(12, { state: "open", labels: new Set(["factory:in-review"]) });
  let t = 0;
  const logs: string[] = [];
  const out = await observeStep({
    env: { GITHUB_REPOSITORY: REPO, GITHUB_SHA: SHA, GITHUB_TOKEN: "ghs_workflowtoken", GITHUB_REF: "refs/heads/main", GLOBALHOST_APP_SLUG: "globalhost-ai", ...extraEnv },
    registry,
    log: (l) => logs.push(l),
    fetchImpl: fake.fetch,
    gcpToken: async () => "ya29.observer",
    runAdapterFactory: (accessToken) => createCloudRunAdapter({ accessToken, api: () => api }),
    sleep: async (ms) => {
      t += ms;
    },
    now: () => t,
  });
  return { out, elapsedMs: t, logs };
}

const prComment = (fake: Fake) => fake.comments.find((c) => c.issue === 30)!.body;

describe("observe: cloud-run parts", () => {
  it("confirms the release when 100% is on a ready revision labelled with the commit and pinned by digest, then closes the issue", async () => {
    const fake = new Fake();
    const api = new FakeService(svc("demo-aaaaaaa-a1"), { "demo-aaaaaaa-a1": rev(SHA) });
    const { out } = await observe(fake, api);
    expect(out).toMatchObject({ outcome: "succeeded", pulls: [30], closedIssues: [12] });
    expect(out.parts).toEqual([{ label: "web", outcome: "succeeded", kind: "rollout" }]);
    expect(prComment(fake)).toBe(`Deployed to prod: Cloud Run serves this commit's image by digest, after a staged rollout ✅\n${releaseMarker(SHA)}`);
    expect(fake.issues.get(12)).toMatchObject({ state: "closed" });
  });

  it("fails, leaving the issue open, when prod still serves the previous commit (the rollout rolled back)", async () => {
    const fake = new Fake();
    const api = new FakeService(svc("demo-prev"), { "demo-prev": rev(OTHER) });
    const { out, elapsedMs } = await observe(fake, api);
    expect(out.outcome).toBe("failed");
    expect(out.parts).toEqual([{ label: "web", outcome: "not-live", kind: "rollout", reason: "not-updated" }]);
    expect(elapsedMs).toBeLessThanOrEqual(5 * 60_000);
    expect(prComment(fake)).toContain(`❌ ${SHA.slice(0, 7)} isn't live`);
    expect(fake.issues.get(12)).toMatchObject({ state: "open" });
  });

  it("never confirms an image referenced by tag, even with the right label", async () => {
    const fake = new Fake();
    const api = new FakeService(svc("demo-x"), { "demo-x": rev(SHA, `${IMAGE}:${SHA}`) });
    expect((await observe(fake, api)).out.outcome).toBe("failed");
  });

  it("reports a permanent Cloud Run read error without quoting it", async () => {
    const { RunApiError } = await import("@globalhost/adapter-cloud-run");
    const fake = new Fake();
    const api = new FakeService(svc("demo-x"), {}, () => new RunApiError(403, "PERMISSION_DENIED", "get service"));
    const { out } = await observe(fake, api);
    expect(out.parts[0]).toMatchObject({ outcome: "verify-error", httpStatus: 403 });
    expect(prComment(fake)).toContain("⚠️ Cloud Run couldn't be read to confirm the deploy (HTTP 403).");
    expect(api.reads).toBe(1);
  });

  describe("after a deploy job that didn't succeed (GLOBALHOST_DEPLOY_RESULT)", () => {
    it("a rollback that didn't finish (traffic split) is reported at once as failed, owner action needed", async () => {
      const fake = new Fake();
      const split: RunService = { template: { containers: [{}] }, trafficStatuses: [{ revision: "demo-prev", percent: 50 }, { revision: "demo-aaaaaaa-a1", percent: 50 }] };
      const api = new FakeService(split, { "demo-prev": rev(OTHER), "demo-aaaaaaa-a1": rev(SHA) });
      const { out, elapsedMs } = await observe(fake, api, { GLOBALHOST_DEPLOY_RESULT: "cancelled" });
      expect(out.outcome).toBe("failed");
      expect(out.parts).toEqual([{ label: "web", outcome: "failed", kind: "rollout", reason: "split-traffic" }]);
      expect(prComment(fake)).toContain("🚨 The deploy of aaaaaaa failed and its rollback didn't finish");
      expect(elapsedMs).toBe(0);
      expect(fake.issues.get(12)).toMatchObject({ state: "open" });
    });

    it("a finished rollback (prod on the previous revision) is reported failed, not waited on", async () => {
      const fake = new Fake();
      const api = new FakeService(svc("demo-prev"), { "demo-prev": rev(OTHER) });
      const { out, elapsedMs } = await observe(fake, api, { GLOBALHOST_DEPLOY_RESULT: "failure" });
      expect(out.parts).toEqual([{ label: "web", outcome: "failed", kind: "rollout", reason: "not-updated" }]);
      expect(prComment(fake)).toContain("didn't finish (refused, failed or cancelled); prod serves the previous revision");
      expect(elapsedMs).toBe(0);
    });

    it("never confirms after a failed deploy job, even if prod serves the commit", async () => {
      const fake = new Fake();
      const api = new FakeService(svc("demo-aaaaaaa-a1"), { "demo-aaaaaaa-a1": rev(SHA) });
      const { out } = await observe(fake, api, { GLOBALHOST_DEPLOY_RESULT: "failure" });
      expect(out.outcome).toBe("failed");
      expect(fake.issues.get(12)).toMatchObject({ state: "open" });
    });

    it("success behaves as before", async () => {
      const fake = new Fake();
      const api = new FakeService(svc("demo-aaaaaaa-a1"), { "demo-aaaaaaa-a1": rev(SHA) });
      expect((await observe(fake, api, { GLOBALHOST_DEPLOY_RESULT: "success" })).out.outcome).toBe("succeeded");
    });
  });
});
