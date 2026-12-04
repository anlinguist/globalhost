// `globalhost dispatch cloud-run-deploy` end to end against fakes of GitHub, Artifact Registry, the Cloud Run Admin API
// and the new revision's health endpoint: the environment checks, the artifact check (a digest mismatch reaches neither
// the registry nor Cloud Run), the push, and the rollout including its rollback when health checks fail. The pieces are
// tested on their own in packages/adapters/cloud-run.
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ArtifactError } from "@globalhost/adapter-cloud-run";
import { cloudRunDeployReport, cloudRunDeployStep, cloudRunRollbackStep, DeployRefusal } from "../src/cloud-run-deploy.js";

const REPO = "example-owner/example";
const SHA = "a".repeat(40);
const PREV_SHA = "b".repeat(40);
const IMAGE = "us-central1-docker.pkg.dev/example-prod/app/example";
const SERVICE_PATH = "/v2/projects/example-prod/locations/us-central1/services/example";
const CONFIG = JSON.stringify({ service: "example", region: "us-central1", image: IMAGE, health: { probes: 3, intervalSeconds: 1 }, rollout: { steps: [50, 100], soakSeconds: 30 } });
const digestOf = (b: Buffer | string) => `sha256:${createHash("sha256").update(b).digest("hex")}`;

let dir: string;
let digest: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gh-run-"));
  mkdirSync(join(dir, "blobs", "sha256"), { recursive: true });
  const put = (s: string) => {
    writeFileSync(join(dir, "blobs", "sha256", digestOf(s).slice(7)), s);
    return { digest: digestOf(s), size: Buffer.byteLength(s) };
  };
  const config = put("{}");
  const layer = put("layer");
  const manifest = JSON.stringify({ schemaVersion: 2, mediaType: "application/vnd.oci.image.manifest.v1+json", config: { mediaType: "c", ...config }, layers: [{ mediaType: "l", ...layer }] });
  const m = put(manifest);
  digest = m.digest;
  writeFileSync(join(dir, "oci-layout"), '{"imageLayoutVersion":"1.0.0"}');
  writeFileSync(join(dir, "index.json"), JSON.stringify({ schemaVersion: 2, manifests: [{ mediaType: "application/vnd.oci.image.manifest.v1+json", ...m }] }));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const env = (over: Record<string, string | undefined> = {}) => ({
  GITHUB_REPOSITORY: REPO,
  GITHUB_SHA: SHA,
  GITHUB_REF: "refs/heads/main",
  GITHUB_EVENT_NAME: "push",
  GITHUB_TOKEN: "ghs_jobtoken",
  GITHUB_RUN_ATTEMPT: "1",
  GLOBALHOST_OCI_LAYOUT: dir,
  GLOBALHOST_IMAGE_DIGEST: digest,
  GLOBALHOST_PROD_PROJECT: "example-prod",
  GLOBALHOST_CLOUD_RUN_CONFIG: CONFIG,
  ...over,
});

interface Svc {
  etag: string;
  template: { revision: string; labels?: Record<string, string>; containers: Array<{ image: string; ports?: unknown[]; env?: unknown[] }> };
  traffic: Array<{ type?: string; revision: string; percent: number; tag?: string }>;
  trafficStatuses?: unknown[];
}

/** GitHub, the registry, Cloud Run v2 and the tagged revision's health endpoint. `healthy` decides the probes. */
function world(opts: { healthy: boolean; compare?: string; onProbe?: (n: number) => Promise<void> | void }) {
  let probes = 0;
  const calls: string[] = [];
  const revisions = new Map<string, { labels: Record<string, string>; containers: Array<{ image: string }>; conditions: unknown[] }>([
    ["example-prev", { labels: { "globalhost-commit": PREV_SHA }, containers: [{ image: `${IMAGE}@sha256:${"d".repeat(64)}` }], conditions: [{ type: "Ready", state: "CONDITION_SUCCEEDED" }] }],
  ]);
  let svc: Svc = { etag: "e0", template: { revision: "example-prev", containers: [{ image: `${IMAGE}@sha256:${"d".repeat(64)}`, ports: [{}] }] }, traffic: [{ revision: "example-prev", percent: 100 }] };
  let n = 0;
  const statuses = () => svc.traffic.map((t) => ({ ...t, ...(t.tag ? { uri: `https://${t.tag}---example-abc-uc.a.run.app` } : {}) }));
  const fetchImpl = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    calls.push(`${method} ${url.host}${url.pathname}`);
    if (url.host === "api.github.com") {
      if (url.pathname === `/repos/${REPO}`) return Response.json({ default_branch: "main" });
      if (url.pathname === `/repos/${REPO}/compare/${PREV_SHA}...${SHA}`) return Response.json({ status: opts.compare ?? "ahead", behind_by: opts.compare === "diverged" ? 1 : 0 });
    }
    if (url.host === "us-central1-docker.pkg.dev") {
      if (url.pathname === "/v2/") return new Response(null, { status: 401, headers: { "www-authenticate": 'Bearer realm="https://us-central1-docker.pkg.dev/v2/token",service="us-central1-docker.pkg.dev"' } });
      if (url.pathname === "/v2/token") return Response.json({ token: "reg" });
      if (method === "HEAD") return new Response(null, { status: 404 });
      if (method === "POST") return new Response(null, { status: 202, headers: { location: "/v2/upload/1" } });
      if (method === "PUT" && url.pathname.startsWith("/v2/upload/")) return new Response(null, { status: 201 });
      if (method === "PUT") return new Response(null, { status: 201, headers: { "docker-content-digest": digestOf(Buffer.from(init.body as Uint8Array)) } });
    }
    if (url.host === "run.googleapis.com") {
      if (url.pathname === SERVICE_PATH && method === "GET") return Response.json({ ...svc, trafficStatuses: statuses() });
      if (url.pathname === SERVICE_PATH && method === "PATCH") {
        const next = JSON.parse(String(init.body)) as Svc;
        if (next.etag !== svc.etag) return Response.json({ error: { status: "ABORTED" } }, { status: 409 });
        if (next.template.revision !== svc.template.revision) {
          revisions.set(next.template.revision, { labels: next.template.labels ?? {}, containers: [{ image: next.template.containers[0]!.image }], conditions: [{ type: "Ready", state: "CONDITION_SUCCEEDED" }] });
        }
        svc = { ...next, etag: `e${++n}` };
        return Response.json({ name: `projects/example-prod/locations/us-central1/operations/op${n}`, done: false });
      }
      if (url.pathname.startsWith("/v2/projects/example-prod/locations/us-central1/operations/")) return Response.json({ done: true });
      const r = /\/revisions\/([a-z0-9-]+)$/.exec(url.pathname);
      if (r && revisions.has(r[1]!)) return Response.json(revisions.get(r[1]!));
    }
    if (url.host.endsWith(".a.run.app")) {
      await opts.onProbe?.(++probes);
      return Response.json({ commit: opts.healthy ? SHA : PREV_SHA });
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  return { calls, fetchImpl, serving: () => svc.traffic.filter((t) => t.percent > 0), tagged: () => svc.traffic.some((t) => t.tag), svc: () => svc };
}

const run = (w: ReturnType<typeof world>, e = env()) => {
  let t = 0;
  return cloudRunDeployStep({ env: e, log: () => {}, fetchImpl: w.fetchImpl, gcpToken: async () => "ya29.deployer", sleep: async (ms) => void (t += ms), now: () => t });
};

describe("cloud-run-deploy", () => {
  it("pushes the verified artifact and promotes it through the steps", async () => {
    const w = world({ healthy: true });
    const r = await run(w);
    expect(r).toMatchObject({ outcome: "promoted", previous: "example-prev", revision: "example-aaaaaaa-a1" });
    expect(cloudRunDeployReport(r).code).toBe(0);
    expect(w.serving()).toEqual([{ type: "TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION", revision: "example-aaaaaaa-a1", percent: 100 }]);
    expect(w.calls).toContain(`PUT us-central1-docker.pkg.dev/v2/example-prod/app/example/manifests/${SHA}`);
  });

  it("rolls back and goes red when the new revision fails its health checks", async () => {
    const w = world({ healthy: false });
    const r = await run(w);
    expect(r).toMatchObject({ outcome: "rolled-back", stage: "pre-traffic" });
    expect(cloudRunDeployReport(r).code).toBe(1);
    expect(w.serving()).toEqual([{ type: "TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION", revision: "example-prev", percent: 100 }]);
  });

  it("an artifact digest mismatch stops before the registry or Cloud Run is contacted", async () => {
    const w = world({ healthy: true });
    await expect(run(w, env({ GLOBALHOST_IMAGE_DIGEST: `sha256:${"0".repeat(64)}` }))).rejects.toBeInstanceOf(ArtifactError);
    expect(w.calls.filter((c) => !c.includes("api.github.com"))).toEqual([]);
  });

  it("refuses a commit that doesn't descend from the one prod serves, changing nothing", async () => {
    const w = world({ healthy: true, compare: "diverged" });
    const r = await run(w);
    expect(r).toMatchObject({ outcome: "refused" });
    expect(w.calls.some((c) => c.startsWith("PATCH"))).toBe(false);
  });

  it.each([
    [{ GITHUB_EVENT_NAME: "workflow_dispatch" }, /wasn't started by a push/],
    [{ GITHUB_REF: "refs/heads/factory/issue-1" }, /isn't running on the default branch/],
    [{ GLOBALHOST_PROD_PROJECT: "x" }, /GLOBALHOST_PROD_PROJECT/],
    [{ GLOBALHOST_CLOUD_RUN_CONFIG: "{" }, /isn't JSON/],
    [{ GLOBALHOST_CLOUD_RUN_CONFIG: JSON.stringify({ service: "example", region: "us-central1", image: "docker.io/evil/x" }) }, /valid cloud-run config/],
    [{ GITHUB_TOKEN: undefined }, /missing or malformed/],
    [{ GLOBALHOST_OCI_LAYOUT: "" }, /absolute path/],
    [{ GLOBALHOST_OCI_LAYOUT: "image" }, /absolute path/],
  ])("refuses %j before touching anything", async (over, message) => {
    const w = world({ healthy: true });
    const p = run(w, env(over));
    await expect(p).rejects.toBeInstanceOf(DeployRefusal);
    await expect(p).rejects.toThrow(message);
    expect(w.calls.filter((c) => !c.includes("api.github.com"))).toEqual([]);
  });

  it("on SIGTERM mid-rollout (the job cancelled at 50%), rolls back to the previous revision before exiting", async () => {
    const signals = new EventEmitter();
    let exited: (code: number) => void = () => {};
    const exit = new Promise<number>((r) => (exited = r));
    // 3 pre-traffic probes, then the 50% window: cancel there, and the rollout itself never gets another answer.
    const w = world({
      healthy: true,
      onProbe: (n) => {
        if (n === 5) signals.emit("SIGTERM");
        if (n >= 5) return new Promise<void>(() => {});
      },
    });
    let t = 0;
    void cloudRunDeployStep({ env: env(), log: () => {}, fetchImpl: w.fetchImpl, gcpToken: async () => "ya29.deployer", sleep: async (ms) => void (t += ms), now: () => t, signals, exit: exited });
    expect(await exit).toBe(1);
    expect(w.serving()).toEqual([{ type: "TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION", revision: "example-prev", percent: 100 }]);
    expect(w.tagged()).toBe(false);
    // Both handlers are one-shot and the second signal (SIGINT then SIGTERM, or a repeat) doesn't start a second rollback.
    expect(signals.listenerCount("SIGINT") + signals.listenerCount("SIGTERM")).toBe(1);
  });

  it("removes its signal handlers when the rollout ends", async () => {
    const signals = new EventEmitter();
    let t = 0;
    await cloudRunDeployStep({ env: env(), log: () => {}, fetchImpl: world({ healthy: true }).fetchImpl, gcpToken: async () => "ya29.deployer", sleep: async (ms) => void (t += ms), now: () => t, signals, exit: () => {} });
    expect(signals.listenerCount("SIGINT") + signals.listenerCount("SIGTERM")).toBe(0);
  });
});

describe("cloud-run-rollback (the deploy job's `if: cancelled() || failure()` step)", () => {
  const rollbackEnv = (over: Record<string, string | undefined> = {}) => ({ GITHUB_SHA: SHA, GITHUB_EVENT_NAME: "push", GLOBALHOST_PROD_PROJECT: "example-prod", GLOBALHOST_CLOUD_RUN_CONFIG: CONFIG, ...over });
  const rollbackStep = (w: ReturnType<typeof world>, e = rollbackEnv()) => cloudRunRollbackStep({ env: e, log: () => {}, fetchImpl: w.fetchImpl, gcpToken: async () => "ya29.deployer", sleep: async () => {}, now: () => 0 });

  it("after a job killed mid-rollout, puts 100% back on the previous revision; running it again changes nothing", async () => {
    const w = world({ healthy: true, onProbe: (n) => (n >= 5 ? new Promise<void>(() => {}) : undefined) });
    let t = 0;
    void cloudRunDeployStep({ env: env(), log: () => {}, fetchImpl: w.fetchImpl, gcpToken: async () => "ya29.deployer", sleep: async (ms) => void (t += ms), now: () => t, signals: new EventEmitter(), exit: () => {} });
    await vi.waitFor(() => expect(w.serving()).toHaveLength(2));
    expect(await rollbackStep(w)).toBe("rolled-back");
    expect(w.serving()).toEqual([{ type: "TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION", revision: "example-prev", percent: 100 }]);
    const patches = w.calls.filter((c) => c.startsWith("PATCH")).length;
    expect(await rollbackStep(w)).toBe("already-safe");
    expect(w.calls.filter((c) => c.startsWith("PATCH")).length).toBe(patches);
  });

  it("does nothing when the deploy never reached Cloud Run (e.g. the artifact check failed)", async () => {
    const w = world({ healthy: true });
    expect(await rollbackStep(w)).toBe("nothing-ours");
    expect(w.calls.some((c) => c.startsWith("PATCH"))).toBe(false);
  });

  it("leaves a finished rollout alone", async () => {
    const w = world({ healthy: true });
    await run(w);
    const patches = w.calls.filter((c) => c.startsWith("PATCH")).length;
    expect(await rollbackStep(w)).toBe("promoted");
    expect(w.calls.filter((c) => c.startsWith("PATCH")).length).toBe(patches);
  });

  it.each([[{ GITHUB_EVENT_NAME: "pull_request" }], [{ GITHUB_SHA: "main" }], [{ GLOBALHOST_PROD_PROJECT: "x" }], [{ GLOBALHOST_CLOUD_RUN_CONFIG: "{}" }]])("refuses %j before touching Cloud Run", async (over) => {
    const w = world({ healthy: true });
    await expect(rollbackStep(w, rollbackEnv(over))).rejects.toBeInstanceOf(DeployRefusal);
    expect(w.calls).toEqual([]);
  });
});
