// Factory-wide cost controls (P2-05, ADR-0032): the admission arithmetic, live-hold counting and schemas, including
// the edges (exactly at the limit, float error, clocks) and corrupt values.
import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_CONCURRENT_RUNS,
  GlobalDaySchema,
  GlobalLimitsSchema,
  MAX_GLOBAL_ENTRIES,
  effectiveMaxConcurrentRuns,
  fitsBudget,
  globalCommittedUsd,
  liveDispatchHolds,
  utcDay,
} from "../src/index.js";

describe("fitsBudget", () => {
  it("admits a run that lands exactly on the limit, and refuses one cent over", () => {
    expect(fitsBudget({ committed: 26, add: 4, limit: 30 })).toBe(true);
    expect(fitsBudget({ committed: 26.01, add: 4, limit: 30 })).toBe(false);
  });

  it("isn't fooled by float error either way", () => {
    // 0.1 + 0.2 > 0.3 in floats; in micro-dollars it's exactly 0.3.
    expect(fitsBudget({ committed: 0.1, add: 0.2, limit: 0.3 })).toBe(true);
    // Ten $0.10 holds are exactly $1.00.
    const committed = Array.from({ length: 9 }, () => 0.1).reduce((a, b) => a + b, 0);
    expect(fitsBudget({ committed, add: 0.1, limit: 1 })).toBe(true);
    expect(fitsBudget({ committed: 0.99, add: 0.02, limit: 1 })).toBe(false);
  });

  it.each([
    ["NaN committed", { committed: Number.NaN, add: 1, limit: 30 }],
    ["Infinity committed (a corrupt record)", { committed: Number.POSITIVE_INFINITY, add: 1, limit: 30 }],
    ["negative committed", { committed: -100, add: 1, limit: 30 }],
    ["zero add", { committed: 0, add: 0, limit: 30 }],
    ["negative add", { committed: 0, add: -5, limit: 30 }],
    ["zero limit", { committed: 0, add: 1, limit: 0 }],
    ["NaN limit", { committed: 0, add: 1, limit: Number.NaN }],
  ])("fails closed on %s", (_why, input) => {
    expect(fitsBudget(input)).toBe(false);
  });
});

describe("liveDispatchHolds", () => {
  const now = Date.parse("2026-12-03T12:00:00.000Z");
  const minsAgo = (m: number) => new Date(now - m * 60_000).toISOString();

  it("counts dispatch holds younger than the stale window, not review reservations", () => {
    const holds = [
      { runId: "a", kind: "dispatch", at: minsAgo(1) },
      { runId: "b", kind: "dispatch", at: minsAgo(74) },
      { runId: "r", at: minsAgo(1) }, // a review reservation has no kind
      { runId: "r2", kind: "review", at: minsAgo(1) },
    ];
    expect(liveDispatchHolds(holds, now, 75)).toBe(2);
  });

  it("drops a hold at exactly the stale age: its job's own timeout has passed", () => {
    expect(liveDispatchHolds([{ runId: "a", kind: "dispatch", at: minsAgo(75) }], now, 75)).toBe(0);
  });

  it("counts a hold whose time is unreadable, or far in the future (a bad clock), as live", () => {
    expect(liveDispatchHolds([{ runId: "a", kind: "dispatch", at: "yesterday-ish" }], now, 75)).toBe(1);
    expect(liveDispatchHolds([{ runId: "a", kind: "dispatch" }], now, 75)).toBe(1);
    expect(liveDispatchHolds([{ runId: "a", kind: "dispatch", at: minsAgo(-60) }], now, 75)).toBe(1);
  });

  it("counts a hold a little in the future (clock skew between runners) as live, not stale", () => {
    expect(liveDispatchHolds([{ runId: "a", kind: "dispatch", at: minsAgo(-2) }], now, 75)).toBe(1);
  });
});

describe("effectiveMaxConcurrentRuns", () => {
  it("defaults to 4, and never below the builder slots, so no repo's working limit drops", () => {
    expect(effectiveMaxConcurrentRuns({ maxConcurrentBuilders: 1 })).toBe(DEFAULT_MAX_CONCURRENT_RUNS);
    expect(effectiveMaxConcurrentRuns({ maxConcurrentBuilders: 5 })).toBe(5);
    expect(effectiveMaxConcurrentRuns({ maxConcurrentBuilders: 1, maxConcurrentRuns: 2 })).toBe(2);
    expect(effectiveMaxConcurrentRuns({ maxConcurrentBuilders: 3, maxConcurrentRuns: 2 })).toBe(3);
  });
});

describe("global ledger schemas", () => {
  const entry = { runId: "r1", repo: "anlinguist/numu-know", kind: "dispatch", heldUsd: 4, at: "2026-12-03T00:00:00.000Z" };

  it("sums settled costs and open holds", () => {
    const day = GlobalDaySchema.parse({ version: 1, entries: [entry, { ...entry, runId: "r2", settledUsd: 1.25 }, { ...entry, runId: "r3", kind: "review", heldUsd: 2 }] });
    expect(globalCommittedUsd(day)).toBe(7.25);
  });

  it.each([
    ["a negative hold", { version: 1, entries: [{ ...entry, heldUsd: -50 }] }],
    ["a NaN-ish hold", { version: 1, entries: [{ ...entry, heldUsd: "4" }] }],
    ["an unknown kind", { version: 1, entries: [{ ...entry, kind: "eval" }] }],
    ["a bad run id", { version: 1, entries: [{ ...entry, runId: "../state" }] }],
    ["unknown fields", { version: 1, entries: [], paused: false }],
    ["too many entries", { version: 1, entries: Array.from({ length: MAX_GLOBAL_ENTRIES + 1 }, (_, i) => ({ ...entry, runId: `r${i}` })) }],
    ["the wrong version", { version: 2, entries: [] }],
  ])("refuses %s", (_why, raw) => {
    expect(GlobalDaySchema.safeParse(raw).success).toBe(false);
  });

  it("accepts the owner's limits and refuses typos and corrupt values", () => {
    expect(GlobalLimitsSchema.parse({ version: 1, dailyUsd: 60 }).dailyUsd).toBe(60);
    for (const dailyUsd of [0, -1, 1001, 12.345, Number.NaN, "60"]) {
      expect(GlobalLimitsSchema.safeParse({ version: 1, dailyUsd }).success).toBe(false);
    }
  });
});

describe("utcDay", () => {
  it("names the UTC day, whatever the local zone", () => {
    expect(utcDay(new Date("2026-12-03T23:59:59.999Z"))).toBe("2026-12-03");
    expect(utcDay(new Date("2026-12-04T00:00:00.000Z"))).toBe("2026-12-04");
  });
});
