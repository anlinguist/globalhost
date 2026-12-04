// A fake Cloud Run service: enough of the v2 semantics for the rollout. An update with a new template revision name
// creates that revision (ready unless told otherwise); traffic is applied as written; trafficStatuses mirrors traffic
// with a run.app URI per tag. Hooks let a test fail a specific write, change the service behind our back, or make a
// revision unready.
import type { CloudRunApi, RunRevision, RunService } from "../src/run-api.js";
import type { HealthDeps } from "../src/health.js";

export const SHA = "a".repeat(40);
export const PREV_SHA = "b".repeat(40);
export const DIGEST = `sha256:${"c".repeat(64)}`;
export const IMAGE = "us-central1-docker.pkg.dev/example-prod/app/example";
export const IMAGE_REF = `${IMAGE}@${DIGEST}`;

export interface FakeOptions {
  /** Fail the Nth updateService call (1-based) by throwing. */
  failUpdate?: Set<number>;
  /** Fail every update from the Nth on (a lost permission, an outage). */
  failUpdatesFrom?: number;
  /** New revisions come up not ready. */
  newRevisionNotReady?: boolean;
  /** Run this right before the Nth getService call (simulate a concurrent change). */
  beforeGet?: Map<number, (f: FakeRun) => void>;
  /** The image the new revision actually runs, if not the one written. */
  runImageOverride?: string;
}

export class FakeRun implements CloudRunApi {
  service: RunService;
  revisions = new Map<string, RunRevision>();
  updates: RunService[] = [];
  gets = 0;
  counts?: { total: number; errors: number };

  constructor(readonly opts: FakeOptions = {}) {
    this.service = {
      etag: "e0",
      template: {
        revision: "example-prev",
        labels: { team: "x" },
        containers: [{ image: `${IMAGE}@sha256:${"d".repeat(64)}`, ports: [{ containerPort: 8080 }], env: [{ name: "KEEP", value: "1" }] }],
        serviceAccount: "runtime@example-prod.iam.gserviceaccount.com",
      },
      traffic: [{ type: "TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION", revision: "example-prev", percent: 100 }],
      trafficStatuses: [{ type: "TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION", revision: "example-prev", percent: 100 }],
    };
    this.revisions.set("example-prev", {
      labels: { "globalhost-commit": PREV_SHA },
      containers: [{ image: `${IMAGE}@sha256:${"d".repeat(64)}`, ports: [{}] }],
      conditions: [{ type: "Ready", state: "CONDITION_SUCCEEDED" }],
    });
  }

  async getService(): Promise<RunService> {
    this.gets++;
    this.opts.beforeGet?.get(this.gets)?.(this);
    return structuredClone(this.service);
  }

  async updateService(svc: RunService): Promise<void> {
    const n = this.updates.length + 1;
    this.updates.push(structuredClone(svc));
    if (this.opts.failUpdate?.has(n) || (this.opts.failUpdatesFrom !== undefined && n >= this.opts.failUpdatesFrom)) throw new Error(`update ${n} failed`);
    if (svc.etag !== this.service.etag) throw new Error("etag conflict");
    const name = svc.template.revision;
    if (name && name !== this.service.template.revision) {
      const c = svc.template.containers[0]!;
      this.revisions.set(name, {
        labels: { ...(svc.template.labels ?? {}) },
        containers: [{ image: this.opts.runImageOverride ?? c.image, ports: c.ports ?? [] }],
        conditions: [{ type: "Ready", state: this.opts.newRevisionNotReady ? "CONDITION_FAILED" : "CONDITION_SUCCEEDED" }],
      });
    }
    for (const t of svc.traffic ?? []) if (!this.revisions.has(t.revision ?? "")) throw new Error("traffic names an unknown revision");
    this.service = {
      ...structuredClone(svc),
      etag: `e${n}`,
      trafficStatuses: (svc.traffic ?? []).map((t) => ({ ...t, ...(t.tag ? { uri: `https://${t.tag}---example-abc123-uc.a.run.app` } : {}) })),
    };
  }

  async getRevision(revision: string): Promise<RunRevision> {
    const r = this.revisions.get(revision);
    if (!r) throw new Error("no such revision");
    return structuredClone(r);
  }

  async requestCounts(): Promise<{ total: number; errors: number }> {
    return this.counts ?? { total: 0, errors: 0 };
  }

  /** Who gets 100% now (or undefined when split). */
  servingAll(): string | undefined {
    const s = (this.service.trafficStatuses ?? []).filter((t) => (t.percent ?? 0) > 0);
    return s.length === 1 && s[0]!.percent === 100 ? s[0]!.revision : undefined;
  }
}

/** A health endpoint whose answers come from `script` (one per probe; the last repeats), on a fake clock. */
export function fakeHealth(script: Array<"ok" | "500" | "slow" | "wrong" | "down" | "garbage">, sha = SHA): HealthDeps & { calls: string[] } {
  let clock = 0;
  let i = 0;
  const calls: string[] = [];
  return {
    calls,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    fetch: (async (url: URL | string) => {
      calls.push(String(url));
      const step = script[Math.min(i++, script.length - 1)]!;
      clock += step === "slow" ? 5000 : 20;
      if (step === "down") throw new TypeError("fetch failed");
      if (step === "500") return new Response("err", { status: 500 });
      if (step === "garbage") return new Response("<html>", { status: 200 });
      return new Response(JSON.stringify({ commit: step === "wrong" ? "f".repeat(40) : sha }), { status: 200 });
    }) as typeof fetch,
  };
}
