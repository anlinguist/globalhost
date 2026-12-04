// The staged rollout against a fake Cloud Run: the happy path, and every way it must end with prod back on the
// previous revision (flapping health, slow or wrong-commit answers, a deploy that fails mid-way, a concurrent change,
// a 5xx ratio over the limit), plus the case where even the rollback fails.
import { describe, expect, it } from "vitest";
import { cloudRunConfigSchema } from "../src/config.js";
import { COMMIT_ENV, COMMIT_LABEL, PREVIOUS_LABEL, RollbackFailedError, realTraffic, revisionName, rollbackIfNeeded, runRollout, type RolloutDeps } from "../src/rollout.js";
import { FakeRun, IMAGE, IMAGE_REF, PREV_SHA, SHA, fakeHealth, type FakeOptions } from "./fakes.js";

const config = (over: Record<string, unknown> = {}) =>
  cloudRunConfigSchema.parse({ service: "example", region: "us-central1", image: IMAGE, health: { probes: 3, intervalSeconds: 1 }, rollout: { soakSeconds: 30 }, ...over });
const NEW = revisionName("example", SHA, 1);

function setup(script: Parameters<typeof fakeHealth>[0], opts: FakeOptions = {}, extra: Partial<RolloutDeps> = {}, cfg = config()) {
  const api = new FakeRun(opts);
  const events: Array<[string, Record<string, unknown> | undefined]> = [];
  const health = fakeHealth(script);
  const run = () => runRollout({ sha: SHA, attempt: 1, imageRef: IMAGE_REF, config: cfg }, { api, health, log: (e, f) => events.push([e, f]), ...extra });
  return { api, events, health, run };
}

describe("runRollout: success", () => {
  it("creates a tagged no-traffic revision, probes it, then steps traffic 10 → 50 → 100 and drops the tag", async () => {
    const { api, run, health } = setup(["ok"]);
    const r = await run();
    expect(r).toMatchObject({ outcome: "promoted", revision: NEW, previous: "example-prev" });
    // First write: the new revision exists with 0%, prod still on the previous one.
    expect(api.updates[0]!.traffic).toEqual([
      { type: "TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION", revision: "example-prev", percent: 100 },
      { type: "TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION", revision: NEW, percent: 0, tag: "caaaaaaaaaaaa" },
    ]);
    expect(api.updates.map((u) => (u.traffic ?? []).map((t) => `${t.revision}:${t.percent}${t.tag ? "#" : ""}`).join(","))).toEqual([
      `example-prev:100,${NEW}:0#`,
      `example-prev:90,${NEW}:10#`,
      `example-prev:50,${NEW}:50#`,
      `${NEW}:100#`,
      `${NEW}:100`,
    ]);
    expect(api.servingAll()).toBe(NEW);
    // Probes hit only the tagged URL, never the service's main URL.
    expect(new Set(health.calls)).toEqual(new Set(["https://caaaaaaaaaaaa---example-abc123-uc.a.run.app/api/health"]));
  });

  it("changes only the image, the commit env var, the revision name and label: every other setting is sent back as read", async () => {
    const { api, run } = setup(["ok"]);
    await run();
    const t = api.updates[0]!.template;
    expect(t.serviceAccount).toBe("runtime@example-prod.iam.gserviceaccount.com");
    expect(t.labels).toEqual({ team: "x", [COMMIT_LABEL]: SHA, [PREVIOUS_LABEL]: "example-prev" });
    expect(t.containers[0]).toEqual({ image: IMAGE_REF, ports: [{ containerPort: 8080 }], env: [{ name: "KEEP", value: "1" }, { name: COMMIT_ENV, value: SHA }] });
  });

  it("checks the 5xx ratio of real traffic at each step when configured; inconclusive below minRequests", async () => {
    const { api, run } = setup(["ok"], {}, {}, config({ rollout: { soakSeconds: 30, errorRate: { maxRatio: 0.05, minRequests: 20 } } }));
    api.counts = { total: 10, errors: 9 }; // too few requests to judge
    expect((await run()).outcome).toBe("promoted");
  });
});

describe("runRollout: automatic rollback", () => {
  const expectRolledBack = (api: FakeRun) => {
    expect(api.servingAll()).toBe("example-prev");
    expect((api.service.traffic ?? []).some((t) => t.tag)).toBe(false);
  };

  it("health check flapping (pass, fail, pass, …) fails the zero-tolerance gate before any traffic moves", async () => {
    const { api, run } = setup(["ok", "500", "ok", "500", "ok"]);
    const r = await run();
    expect(r).toMatchObject({ outcome: "rolled-back", stage: "pre-traffic" });
    expectRolledBack(api);
    // No user traffic ever reached the new revision.
    expect(api.updates.every((u) => !(u.traffic ?? []).some((t) => t.revision === NEW && (t.percent ?? 0) > 0))).toBe(true);
  });

  it("flapping during a traffic step rolls back from that step", async () => {
    // 3 clean pre-traffic probes, then alternate.
    const { api, run } = setup(["ok", "ok", "ok", "ok", "500", "ok", "500"]);
    const r = await run();
    expect(r).toMatchObject({ outcome: "rolled-back", stage: "traffic-10" });
    expectRolledBack(api);
  });

  it("a revision that recovers at the end of a window still fails if it failed more than the budget allows", async () => {
    const cfg = config({ health: { probes: 10, intervalSeconds: 1, maxFailureRatio: 0.1 } });
    const { api, run } = setup(["500", "500", "ok"], {}, {}, cfg);
    expect(await run()).toMatchObject({ outcome: "rolled-back", stage: "pre-traffic" });
    expectRolledBack(api);
  });

  it("tolerates failures within the budget, but only if the last probe passed", async () => {
    const cfg = config({ health: { probes: 10, intervalSeconds: 1, maxFailureRatio: 0.1 }, rollout: { steps: [100], soakSeconds: 30 } });
    expect((await setup(["500", "ok"], {}, {}, cfg).run()).outcome).toBe("promoted");
    const lastFails = setup(["ok", "ok", "ok", "ok", "ok", "ok", "ok", "ok", "ok", "500"], {}, {}, cfg);
    expect((await lastFails.run()).outcome).toBe("rolled-back");
  });

  it.each([
    ["slow", "a probe over maxLatencyMs"],
    ["wrong", "the revision reports another commit"],
    ["garbage", "a body that isn't the health contract"],
    ["down", "connection errors"],
  ] as const)("rolls back on %s (%s)", async (step, why) => {
    expect(why).toBeTruthy();
    const { api, run } = setup([step]);
    expect((await run()).outcome).toBe("rolled-back");
    expectRolledBack(api);
  });

  it("the deploy failing mid-way (the 50% write errors) rolls back from 10%", async () => {
    const { api, run } = setup(["ok"], { failUpdate: new Set([3]) });
    const r = await run();
    expect(r).toMatchObject({ outcome: "rolled-back", stage: "traffic-50" });
    expect(r.outcome === "rolled-back" && r.reason).toMatch(/deploy step failed: update 3 failed/);
    expectRolledBack(api);
  });

  it("the revision creation failing leaves prod untouched and still confirms it", async () => {
    const { api, run } = setup(["ok"], { failUpdate: new Set([1]) });
    expect(await run()).toMatchObject({ outcome: "rolled-back", stage: "create" });
    expectRolledBack(api);
  });

  it("a new revision that never becomes ready is rolled back before probing", async () => {
    const { api, run, health } = setup(["ok"], { newRevisionNotReady: true });
    expect(await run()).toMatchObject({ outcome: "rolled-back", stage: "create", reason: "the new revision isn't ready" });
    expect(health.calls).toHaveLength(0);
    expectRolledBack(api);
  });

  it("a revision that runs some other image than the pushed digest is rolled back", async () => {
    const { api, run } = setup(["ok"], { runImageOverride: `${IMAGE}@sha256:${"e".repeat(64)}` });
    expect(await run()).toMatchObject({ outcome: "rolled-back", reason: "the new revision doesn't run the pushed digest" });
    expectRolledBack(api);
  });

  it("someone else changing the service mid-rollout stops it and rolls back", async () => {
    const opts: FakeOptions = {
      beforeGet: new Map([[4, (f: FakeRun) => void (f.service = { ...f.service, template: { ...f.service.template, revision: "example-hotfix" } })]]),
    };
    const { api, run } = setup(["ok"], opts);
    const r = await run();
    expect(r).toMatchObject({ outcome: "rolled-back", reason: "someone else changed the service during the rollout" });
    expectRolledBack(api);
  });

  it("a 5xx ratio over the limit at a traffic step rolls back", async () => {
    const { api, run } = setup(["ok"], {}, {}, config({ rollout: { soakSeconds: 30, errorRate: { maxRatio: 0.05, minRequests: 20 } } }));
    api.counts = { total: 100, errors: 6 };
    expect(await run()).toMatchObject({ outcome: "rolled-back", stage: "traffic-10" });
    expectRolledBack(api);
  });

  it("a failure after 100% still rolls back to the previous revision", async () => {
    // Pre-traffic 3 + 10%: 30 + 50%: 30 + most of 100%, then failure.
    const script: Array<"ok" | "500"> = [...Array<"ok">(3 + 31 + 31 + 20).fill("ok"), "500"];
    const { api, run } = setup(script);
    expect(await run()).toMatchObject({ outcome: "rolled-back", stage: "traffic-100" });
    expectRolledBack(api);
  });

  it("throws RollbackFailedError, loudly, when the rollback itself can't be done", async () => {
    const { run } = setup(["500"], { failUpdatesFrom: 2 });
    await expect(run()).rejects.toBeInstanceOf(RollbackFailedError);
  });
});

describe("runRollout: refuses without touching anything", () => {
  it("when traffic is already split", async () => {
    const { api, run } = setup(["ok"]);
    api.revisions.set("other", { conditions: [{ type: "Ready", state: "CONDITION_SUCCEEDED" }] });
    api.service.trafficStatuses = [
      { revision: "example-prev", percent: 90 },
      { revision: "other", percent: 10 },
    ];
    expect(await run()).toMatchObject({ outcome: "refused" });
    expect(api.updates).toHaveLength(0);
  });

  it("when the service is reconciling", async () => {
    const { api, run } = setup(["ok"]);
    api.service.reconciling = true;
    expect(await run()).toMatchObject({ outcome: "refused" });
    expect(api.updates).toHaveLength(0);
  });

  it("when the commit doesn't descend from the one prod serves (no replaying an old build)", async () => {
    const seen: string[] = [];
    const { api, run } = setup(["ok"], {}, { isDescendant: async (prev) => (seen.push(prev), false) });
    expect(await run()).toMatchObject({ outcome: "refused", reason: "this commit doesn't descend from the one prod serves" });
    expect(seen).toEqual([PREV_SHA]);
    expect(api.updates).toHaveLength(0);
  });

  it("rejects an image reference that isn't pinned by digest", async () => {
    const api = new FakeRun();
    await expect(runRollout({ sha: SHA, attempt: 1, imageRef: `${IMAGE}:latest`, config: config() }, { api, health: fakeHealth(["ok"]), log: () => {} })).rejects.toThrow(/imageRef/);
    expect(api.updates).toHaveLength(0);
  });
});

describe("the 5xx gate counts real traffic only", () => {
  const cfg = config({ rollout: { soakSeconds: 30, errorRate: { maxRatio: 0.05, minRequests: 2 } } });
  /** Monitoring's view: this window's probes (all answered, all 200) plus `real` real requests with `errors` 5xx. */
  function countsWithProbes(api: FakeRun, events: Array<[string, Record<string, unknown> | undefined]>, real: number, errors: number) {
    api.requestCounts = async () => {
      const w = events.filter(([e]) => e === "rollout.window").at(-1)![1]!;
      return { total: (w.probes as number) + real, errors };
    };
  }

  it("subtracts the window's own probes: 1 failure in 2 real requests fails the gate", async () => {
    // Counted naively that's 1/(~31 + 2), about 3%, under the 5% limit; real traffic is 1/2.
    const { api, events, run } = setup(["ok"], {}, {}, cfg);
    countsWithProbes(api, events, 2, 1);
    expect(await run()).toMatchObject({ outcome: "rolled-back", stage: "traffic-10", reason: "5xx ratio 1/2 over 0.05" });
    expect(api.servingAll()).toBe("example-prev");
  });

  it("probe traffic alone is inconclusive, so a healthy rollout with no users still promotes", async () => {
    const { api, events, run } = setup(["ok"], {}, {}, cfg);
    countsWithProbes(api, events, 0, 0);
    expect((await run()).outcome).toBe("promoted");
  });

  it("realTraffic subtracts answered probes and their 5xx, clamps at zero, never more errors than requests", () => {
    expect(realTraffic({ total: 5, errors: 3 }, { responses: 10, http5xx: 0 })).toEqual({ total: 0, errors: 0 });
    expect(realTraffic({ total: 12, errors: 3 }, { responses: 10, http5xx: 1 })).toEqual({ total: 2, errors: 2 });
    expect(realTraffic({ total: 12, errors: 9 }, { responses: 10, http5xx: 0 })).toEqual({ total: 2, errors: 2 });
  });
});

describe("rollbackIfNeeded: recovery after a cancelled, timed-out or killed deploy", () => {
  /** Runs the rollout with every write after the Nth failing (its own rollback too), then lets writes work again. */
  async function interruptedAfter(writes: number) {
    const opts: FakeOptions = { failUpdatesFrom: writes + 1 };
    const api = new FakeRun(opts);
    await expect(runRollout({ sha: SHA, attempt: 1, imageRef: IMAGE_REF, config: config() }, { api, health: fakeHealth(["ok"]), log: () => {} })).rejects.toBeInstanceOf(RollbackFailedError);
    delete opts.failUpdatesFrom;
    return api;
  }

  it.each([
    [1, "the tagged 0% revision exists"],
    [2, "10% split"],
    [3, "50% split"],
    [4, "100%, still tagged"],
  ])("after %i write(s) (%s): 100% back on the previous revision, tag dropped; a second run does nothing", async (writes, why) => {
    expect(why).toBeTruthy();
    const api = await interruptedAfter(writes);
    expect(api.service.template.labels?.[PREVIOUS_LABEL]).toBe("example-prev");
    expect(await rollbackIfNeeded(api, SHA, () => {})).toBe("rolled-back");
    expect(api.servingAll()).toBe("example-prev");
    expect((api.service.traffic ?? []).some((t) => t.tag)).toBe(false);
    const n = api.updates.length;
    expect(await rollbackIfNeeded(api, SHA, () => {})).toBe("already-safe");
    expect(api.updates.length).toBe(n);
  });

  it("leaves a finished rollout alone (100% on the new revision, tag dropped)", async () => {
    const api = new FakeRun();
    await runRollout({ sha: SHA, attempt: 1, imageRef: IMAGE_REF, config: config() }, { api, health: fakeHealth(["ok"]), log: () => {} });
    const n = api.updates.length;
    expect(await rollbackIfNeeded(api, SHA, () => {})).toBe("promoted");
    expect(api.updates.length).toBe(n);
    expect(api.servingAll()).toBe(NEW);
  });

  it("does nothing when this commit never got a revision", async () => {
    const api = new FakeRun();
    expect(await rollbackIfNeeded(api, SHA, () => {})).toBe("nothing-ours");
    expect(await rollbackIfNeeded(api, PREV_SHA, () => {})).toBe("nothing-ours");
    expect(api.updates).toHaveLength(0);
  });

  it.each([[undefined], ["Not A Revision"], [NEW]])("fails loudly when the recorded previous revision is unusable (%s)", async (bad) => {
    const api = await interruptedAfter(2);
    const labels = api.service.template.labels!;
    if (bad === undefined) delete labels[PREVIOUS_LABEL];
    else labels[PREVIOUS_LABEL] = bad;
    await expect(rollbackIfNeeded(api, SHA, () => {})).rejects.toBeInstanceOf(RollbackFailedError);
    expect(api.servingAll()).toBeUndefined();
  });
});
