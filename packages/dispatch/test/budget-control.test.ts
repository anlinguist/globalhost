// Factory-wide cost controls in the control bucket (P2-05, ADR-0032), against the fake GCS in fakes.ts: per-repo
// admission (budget and concurrency in one compare-and-swap), the global ledger, the owner's limits, and reviews
// on the global budget. Adversarial cases: concurrent starts, corrupt and unreadable ledgers, midnight, exact limits.
import { describe, expect, it } from "vitest";
import { DEFAULT_GLOBAL_DAILY_USD, ShadowEntrySchema, type ShadowEntry } from "@globalhost/core";
import { CONTROL_BUCKET, ControlPlane, GLOBAL_LIMITS_OBJECT, ObjectStore, globalBudgetMode, globalDayObject, type DispatchGuard, type ReviewHead } from "../src/gcp.js";
import { FakeCloud, REPO } from "./fakes.js";

const token = async () => "gcp-token";
const NOON = new Date("2026-12-03T12:00:00.000Z");
const DAY = "2026-12-03";
const SPEND = `${CONTROL_BUCKET}/spend/${DAY}/anlinguist__demo.json`;
const GLOBAL = `${CONTROL_BUCKET}/${globalDayObject(DAY)}`;
const guard: DispatchGuard = { dailyUsd: 30, maxConcurrentRuns: 2, staleMinutes: 75 };

function setup(at: Date = NOON) {
  const cloud = new FakeCloud();
  const stats = { conflicts: 0 };
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const resp = await cloud.fetch(input, init);
    if (resp.status === 412) stats.conflicts++;
    return resp;
  }) as typeof fetch;
  const control = new ControlPlane(new ObjectStore(token, fetchImpl), () => at);
  const read = (name: string) => {
    const o = cloud.objects.get(name);
    return o ? (JSON.parse(o.body) as Record<string, unknown>) : undefined;
  };
  const put = (name: string, body: unknown) => cloud.objects.set(name, { body: typeof body === "string" ? body : JSON.stringify(body), generation: 1 });
  return { cloud, control, stats, read, put };
}

const minsBefore = (d: Date, m: number) => new Date(d.getTime() - m * 60_000).toISOString();

describe("admitDispatchRun: the repo's daily budget", () => {
  it("admits a run that lands exactly on dailyUsd, and refuses the next cent", async () => {
    const { control, put, read } = setup();
    put(SPEND, { usd: 26, runs: [], reservations: [] });
    expect(await control.admitDispatchRun(REPO, "a", 4, guard)).toEqual({ admitted: true, hold: { runId: "a", day: DAY } });
    expect(read(SPEND)).toMatchObject({ reservations: [{ runId: "a", usd: 4, kind: "dispatch", at: NOON.toISOString() }] });
    expect(await control.admitDispatchRun(REPO, "b", 0.01, { ...guard, maxConcurrentRuns: 5 })).toEqual({ admitted: false, reason: "daily-budget", committedUsd: 30 });
  });

  it("counts review reservations and settled spend against it, as before", async () => {
    const { control, put } = setup();
    put(SPEND, { usd: 20, runs: [], reservations: [{ runId: "rev", usd: 8, at: NOON.toISOString() }] });
    expect(await control.admitDispatchRun(REPO, "a", 4, guard)).toMatchObject({ admitted: false, reason: "daily-budget", committedUsd: 28 });
  });

  it("is idempotent for the same run", async () => {
    const { control, read } = setup();
    await control.admitDispatchRun(REPO, "a", 4, guard);
    expect(await control.admitDispatchRun(REPO, "a", 4, guard)).toMatchObject({ admitted: true });
    expect((read(SPEND)!.reservations as unknown[]).length).toBe(1);
  });

  it.each([
    ["not JSON", "{nope"],
    ["a string usd", '{"usd":"lots"}'],
    ["a negative usd", '{"usd":-100}'],
    ["reservations that aren't a list", '{"usd":0,"reservations":"lots"}'],
    ["a reservation with a NaN amount", '{"usd":0,"reservations":[{"runId":"x","usd":"4"}]}'],
    ["an array", "[]"],
  ])("refuses to admit on a corrupt record (%s), and leaves it as it was", async (_why, body) => {
    const { control, put, cloud } = setup();
    put(SPEND, body);
    await expect(control.admitDispatchRun(REPO, "a", 4, guard)).rejects.toThrow("not a valid spend record");
    expect(cloud.objects.get(SPEND)!.body).toBe(body);
  });

  it("refuses (throws) when the record can't be read at all", async () => {
    const { control, cloud } = setup();
    cloud.failing.set("GET storage.googleapis.com/storage/v1/b/globalhost-control/o/spend", 503);
    await expect(control.admitDispatchRun(REPO, "a", 4, guard)).rejects.toThrow("HTTP 503");
  });
});

describe("admitDispatchRun: per-repo concurrency", () => {
  it("refuses at maxConcurrentRuns live planner and builder sessions; reviews don't count", async () => {
    const { control, put } = setup();
    put(SPEND, {
      usd: 0,
      reservations: [
        { runId: "p", usd: 1, at: minsBefore(NOON, 5), kind: "dispatch" },
        { runId: "b", usd: 1, at: minsBefore(NOON, 50), kind: "dispatch" },
        { runId: "rev", usd: 1, at: minsBefore(NOON, 1) },
      ],
    });
    expect(await control.admitDispatchRun(REPO, "c", 1, guard)).toEqual({ admitted: false, reason: "concurrency", live: 2 });
    expect(await control.admitDispatchRun(REPO, "c", 1, { ...guard, maxConcurrentRuns: 3 })).toMatchObject({ admitted: true });
  });

  it("doesn't count a dead job's hold (older than staleMinutes) against concurrency, only against the budget", async () => {
    const { control, put } = setup();
    put(SPEND, { usd: 0, reservations: [{ runId: "dead", usd: 4, at: minsBefore(NOON, 75), kind: "dispatch" }, { runId: "p", usd: 4, at: minsBefore(NOON, 1), kind: "dispatch" }] });
    expect(await control.admitDispatchRun(REPO, "c", 4, guard)).toMatchObject({ admitted: true });
    expect(await control.admitDispatchRun(REPO, "d", 22, { ...guard, maxConcurrentRuns: 9 })).toMatchObject({ admitted: false, reason: "daily-budget", committedUsd: 12 });
  });

  it("lets exactly maxConcurrentRuns of many simultaneous starts through", async () => {
    const { control, stats, read } = setup();
    const results = await Promise.all(["a", "b", "c", "d", "e"].map((r) => control.admitDispatchRun(REPO, r, 1, { ...guard, maxConcurrentRuns: 2 })));
    expect(results.filter((r) => r.admitted)).toHaveLength(2);
    expect(results.filter((r) => !r.admitted && r.reason === "concurrency")).toHaveLength(3);
    expect((read(SPEND)!.reservations as unknown[]).length).toBe(2);
    expect(stats.conflicts).toBeGreaterThan(0); // the race really happened
  });

  it("lets simultaneous starts spend at most the last dollars, never past dailyUsd", async () => {
    const { control, put, read } = setup();
    put(SPEND, { usd: 22, runs: [], reservations: [] });
    const results = await Promise.all(["a", "b", "c", "d"].map((r) => control.admitDispatchRun(REPO, r, 4, { ...guard, maxConcurrentRuns: 9 })));
    expect(results.filter((r) => r.admitted)).toHaveLength(2); // $22 + 2 × $4 = $30 exactly
    const held = (read(SPEND)!.reservations as { usd: number }[]).reduce((a, r) => a + r.usd, 0);
    expect(22 + held).toBe(30);
  });

  describe("across midnight", () => {
    const yday = `${CONTROL_BUCKET}/spend/2026-12-02/anlinguist__demo.json`;
    const today = (at: Date) => `${CONTROL_BUCKET}/spend/${at.toISOString().slice(0, 10)}/anlinguist__demo.json`;

    it("counts yesterday's still-live holds in the first minutes of the day", async () => {
      const at = new Date("2026-12-03T00:10:00.000Z");
      const { control, put, read } = setup(at);
      put(yday, { usd: 0, reservations: [{ runId: "late-1", usd: 4, at: "2026-12-02T23:50:00.000Z", kind: "dispatch" }, { runId: "late-2", usd: 4, at: "2026-12-02T23:55:00.000Z", kind: "dispatch" }] });
      expect(await control.admitDispatchRun(REPO, "a", 4, guard)).toEqual({ admitted: false, reason: "concurrency", live: 2 });
      // Yesterday's money stays yesterday's: today's record is untouched, its budget whole.
      expect(read(today(at))).toBeUndefined();
    });

    it("ignores yesterday once its holds can't be live any more", async () => {
      const at = new Date("2026-12-03T01:16:00.000Z"); // 76 minutes in: past staleMinutes
      const { control, put } = setup(at);
      put(yday, "{corrupt, and not read");
      expect(await control.admitDispatchRun(REPO, "a", 4, guard)).toMatchObject({ admitted: true, hold: { day: "2026-12-03" } });
    });

    it("fails closed on a corrupt record from yesterday while it still matters", async () => {
      const at = new Date("2026-12-03T00:01:00.000Z");
      const { control, put } = setup(at);
      put(yday, "{corrupt");
      await expect(control.admitDispatchRun(REPO, "a", 4, guard)).rejects.toThrow("2026-12-02");
    });

    it("puts a start one millisecond after midnight on the new day's budget", async () => {
      const at = new Date("2026-12-03T00:00:00.001Z");
      const { control, put } = setup(at);
      put(yday, { usd: 30, reservations: [] }); // yesterday spent all of it
      expect(await control.admitDispatchRun(REPO, "a", 4, guard)).toMatchObject({ admitted: true, hold: { day: "2026-12-03" } });
    });
  });
});

describe("GLOBALHOST_GLOBAL_BUDGET=required (set once the owner has run pulumi up)", () => {
  const LIMITS = "GET storage.googleapis.com/storage/v1/b/globalhost-control/o/budget%2Flimits.json";

  it("parses only unset, empty or exactly `required`; a typo throws rather than turning the check off", () => {
    expect(globalBudgetMode({})).toBe("optional");
    expect(globalBudgetMode({ GLOBALHOST_GLOBAL_BUDGET: "" })).toBe("optional");
    expect(globalBudgetMode({ GLOBALHOST_GLOBAL_BUDGET: "required" })).toBe("required");
    for (const v of ["Required", "true", "optional", "off", " required"]) expect(() => globalBudgetMode({ GLOBALHOST_GLOBAL_BUDGET: v })).toThrow();
  });

  it("refuses when the job can't read the limits (403), instead of skipping the check", async () => {
    const { control, cloud } = setup();
    cloud.failing.set(LIMITS, 403);
    await expect(control.globalBudget("required")).rejects.toThrow(/required.*HTTP 403/);
  });

  it("refuses when the owner hasn't set the limits (no object), instead of applying the default", async () => {
    const { control } = setup();
    await expect(control.globalBudget("required")).rejects.toThrow("doesn't exist");
  });

  it.each([500, 503])("refuses on any other read error (HTTP %i)", async (status) => {
    const { control, cloud } = setup();
    cloud.failing.set(LIMITS, status);
    await expect(control.globalBudget("required")).rejects.toThrow(`HTTP ${status}`);
  });

  it("applies the owner's limit when it's there", async () => {
    const { control } = setup();
    await control.setGlobalDailyUsd(40);
    expect(await control.globalBudget("required")).toEqual({ enforced: true, dailyUsd: 40, source: "owner" });
  });
});

describe("the global budget's limits", () => {
  it("applies the default when the owner hasn't set one", async () => {
    const { control } = setup();
    expect(await control.globalBudget()).toEqual({ enforced: true, dailyUsd: DEFAULT_GLOBAL_DAILY_USD, source: "default" });
  });

  it("applies the owner's value, written by set-global", async () => {
    const { control, read } = setup();
    await control.setGlobalDailyUsd(75.5);
    expect(read(`${CONTROL_BUCKET}/${GLOBAL_LIMITS_OBJECT}`)).toEqual({ version: 1, dailyUsd: 75.5, updatedAt: NOON.toISOString() });
    expect(await control.globalBudget()).toEqual({ enforced: true, dailyUsd: 75.5, source: "owner" });
  });

  it("refuses to write a typo", async () => {
    const { control } = setup();
    await expect(control.setGlobalDailyUsd(6000)).rejects.toThrow();
    await expect(control.setGlobalDailyUsd(0)).rejects.toThrow();
  });

  it("stays inert while this job isn't granted the object yet (HTTP 403)", async () => {
    const { control, cloud } = setup();
    cloud.failing.set("GET storage.googleapis.com/storage/v1/b/globalhost-control/o/budget%2Flimits.json", 403);
    expect(await control.globalBudget()).toMatchObject({ enforced: false });
  });

  it.each([500, 503, 429])("fails closed on any other read failure (HTTP %i)", async (status) => {
    const { control, cloud } = setup();
    cloud.failing.set("GET storage.googleapis.com/storage/v1/b/globalhost-control/o/budget%2Flimits.json", status);
    await expect(control.globalBudget()).rejects.toThrow(`HTTP ${status}`);
  });

  it.each([["not JSON", "{"], ["a string", '{"version":1,"dailyUsd":"60"}'], ["over the ceiling", '{"version":1,"dailyUsd":100000}'], ["extra fields", '{"version":1,"dailyUsd":60,"perRepo":{}}']])(
    "fails closed on corrupt limits (%s)",
    async (_why, body) => {
      const { control, put } = setup();
      put(`${CONTROL_BUCKET}/${GLOBAL_LIMITS_OBJECT}`, body);
      await expect(control.globalBudget()).rejects.toThrow("is not valid");
    },
  );
});

describe("admitGlobal and the day's global ledger", () => {
  const entry = (runId: string, usd = 4, repo = REPO) => ({ repo, runId, kind: "dispatch" as const, usd });

  it("admits up to exactly the limit across repos, then refuses", async () => {
    const { control, read } = setup();
    expect(await control.admitGlobal(entry("a", 4, "anlinguist/numu-know"), 10)).toEqual({ admitted: true, day: DAY });
    expect(await control.admitGlobal(entry("b", 6, "anlinguist/related"), 10)).toEqual({ admitted: true, day: DAY });
    expect(await control.admitGlobal(entry("c", 0.01), 10)).toEqual({ admitted: false, committedUsd: 10 });
    expect(read(GLOBAL)).toMatchObject({ version: 1, entries: [{ runId: "a", repo: "anlinguist/numu-know", heldUsd: 4 }, { runId: "b", heldUsd: 6 }] });
  });

  it("is idempotent per run", async () => {
    const { control, read } = setup();
    await control.admitGlobal(entry("a"), 10);
    expect(await control.admitGlobal(entry("a"), 10)).toMatchObject({ admitted: true });
    expect((read(GLOBAL)!.entries as unknown[]).length).toBe(1);
  });

  it("counts settled costs instead of holds, so a cheap run frees room", async () => {
    const { control } = setup();
    await control.admitGlobal(entry("a", 8), 10);
    expect(await control.admitGlobal(entry("b", 4), 10)).toMatchObject({ admitted: false });
    expect(await control.settleGlobal(DAY, "a", 1.5)).toBe(true);
    expect(await control.settleGlobal(DAY, "a", 1.5)).toBe(false); // settles once
    expect(await control.admitGlobal(entry("b", 4), 10)).toMatchObject({ admitted: true });
  });

  it("drops a hold that never ran, but never a settled cost", async () => {
    const { control, read } = setup();
    await control.admitGlobal(entry("a"), 10);
    await control.admitGlobal(entry("b"), 10);
    await control.settleGlobal(DAY, "b", 2);
    expect(await control.dropGlobal(DAY, "a")).toBe(true);
    expect(await control.dropGlobal(DAY, "b")).toBe(false);
    expect(read(GLOBAL)).toMatchObject({ entries: [{ runId: "b", settledUsd: 2 }] });
  });

  it("lets simultaneous starts from different repos take at most the last dollars", async () => {
    const { control, stats } = setup();
    const repos = ["o/a", "o/b", "o/c", "o/d", "o/e", "o/f"];
    const results = await Promise.all(repos.map((repo, i) => control.admitGlobal(entry(`r${i}`, 4, repo), 12)));
    expect(results.filter((r) => r.admitted)).toHaveLength(3);
    const day = await control.globalDay(DAY);
    expect(day!.entries.reduce((a, e) => a + e.heldUsd, 0)).toBe(12);
    expect(stats.conflicts).toBeGreaterThan(0);
  });

  it.each([["not JSON", "{"], ["a negative hold", JSON.stringify({ version: 1, entries: [{ runId: "x", repo: REPO, kind: "dispatch", heldUsd: -1000, at: "t" }] })]])(
    "fails closed on a corrupt ledger (%s) and doesn't overwrite it",
    async (_why, body) => {
      const { control, put, cloud } = setup();
      put(GLOBAL, body);
      await expect(control.admitGlobal(entry("a"), 100)).rejects.toThrow("not a valid global ledger");
      expect(cloud.objects.get(GLOBAL)!.body).toBe(body);
    },
  );

  it("refuses anything but a repo slug and a run id", async () => {
    const { control } = setup();
    await expect(control.admitGlobal(entry("../x"), 100)).rejects.toThrow();
    await expect(control.admitGlobal(entry("a", 4, "not a repo"), 100)).rejects.toThrow();
    expect(() => globalDayObject("../state")).toThrow();
  });
});

describe("reviews on the global budget", () => {
  const SHA = "0123456789abcdef0123456789abcdef01234567";
  const head: ReviewHead = { repo: REPO, pr: 7, sha: SHA };
  const LEDGER = `${CONTROL_BUCKET}/reviews/${REPO}/pr-7.json`;
  const limits = { perRun: 2, perPr: 8, dailyUsd: 30 };

  function entry(runId: string, costUsd: number): ShadowEntry {
    return ShadowEntrySchema.parse({
      sha: SHA,
      patchId: "c".repeat(40),
      baseSha: "b".repeat(40),
      runId,
      sessionId: `sesn_${runId}`,
      agentVersion: 1,
      model: "claude-opus-5-5",
      ciRunId: 42,
      status: "completed",
      verdicts: { function: "pass", security: "pass", performance: "pass" },
      overall: "pass",
      escalations: [],
      taint: { tainted: false, reasons: [] },
      scanHits: [],
      costUsd,
      prSpendUsd: 0,
      reviewPath: `${REPO}/reviews/pr-7/${SHA}/review.json`,
      postedReviewId: null,
      recordedAt: NOON.toISOString(),
    });
  }

  it("is refused when the factory's day is spent, giving back the PR and repo reservations", async () => {
    const { control, put, read } = setup();
    put(GLOBAL, { version: 1, entries: [{ runId: "other", repo: "o/other", kind: "dispatch", heldUsd: 9, at: NOON.toISOString() }] });
    const r = await control.reserveReview(head, "rev-1", { ...limits, globalDailyUsd: 10 });
    expect(r).toEqual({ reserved: false, reason: "global-budget", committedUsd: 9 });
    expect(read(LEDGER)).toMatchObject({ reservations: [] });
    expect(read(SPEND)).toMatchObject({ reservations: [] });
  });

  it("holds on the global ledger, and settles there when the review is recorded", async () => {
    const { control, read } = setup();
    expect(await control.reserveReview(head, "rev-1", { ...limits, globalDailyUsd: 10 })).toMatchObject({ reserved: true });
    expect(read(GLOBAL)).toMatchObject({ entries: [{ runId: "rev-1", kind: "review", heldUsd: 2 }] });
    await control.recordReviewRun(head, entry("rev-1", 0.62));
    expect(read(GLOBAL)).toMatchObject({ entries: [{ runId: "rev-1", heldUsd: 2, settledUsd: 0.62 }] });
  });

  it("records the review even when the global ledger can't be settled (it overcounts instead)", async () => {
    const { control, put, read } = setup();
    expect(await control.reserveReview(head, "rev-1", { ...limits, globalDailyUsd: 10 })).toMatchObject({ reserved: true });
    put(GLOBAL, "{corrupt");
    await control.recordReviewRun(head, entry("rev-1", 0.62));
    expect(read(LEDGER)).toMatchObject({ reviewSpendUsd: 0.62, reservations: [] });
  });

  it("without a global limit, writes nothing to the global ledger (inert)", async () => {
    const { control, read } = setup();
    expect(await control.reserveReview(head, "rev-1", limits)).toMatchObject({ reserved: true });
    expect(read(GLOBAL)).toBeUndefined();
  });
});
