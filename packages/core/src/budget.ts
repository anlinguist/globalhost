// Factory-wide cost controls (P2-05, ADR-0032): the global daily budget across every repo, the per-repo limit on
// concurrent planner and builder sessions, and the admission decision both share. Pure: the control bucket's
// reads and compare-and-swap writes live in packages/dispatch (gcp.ts), which calls these.
import { z } from "zod";
import { addUsd } from "./review-index.js";

/** The global daily budget when the owner hasn't set one (`globalhost budget set-global`). Above any one repo's. */
export const DEFAULT_GLOBAL_DAILY_USD = 60;
/** Ceiling on the global daily budget the owner can set. */
export const MAX_GLOBAL_DAILY_USD = 1000;
/**
 * `limits.maxConcurrentRuns` when a repo doesn't set it: planner and builder sessions running at once in one repo.
 * Never below the repo's `maxConcurrentBuilders` (effectiveMaxConcurrentRuns), so it can't lower a working limit.
 */
export const DEFAULT_MAX_CONCURRENT_RUNS = 4;
/** Entries one day's global ledger may hold. Past it, admission refuses (fail closed) until the next UTC day. */
export const MAX_GLOBAL_ENTRIES = 1000;

const usd = z.number().finite().min(0).max(100_000);

/** `gs://globalhost-control/budget/limits.json`: the owner's factory-wide limits. */
export const GlobalLimitsSchema = z.strictObject({
  version: z.literal(1),
  dailyUsd: z
    .number()
    .finite()
    .min(0.01)
    .max(MAX_GLOBAL_DAILY_USD)
    .refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6, { error: "must have at most 2 decimal places" }),
  updatedAt: z.string().optional(),
});
export type GlobalLimits = z.output<typeof GlobalLimitsSchema>;

/** One admitted session on a day's global ledger: its hold until it settles, then what it actually cost. */
export const GlobalEntrySchema = z.strictObject({
  runId: z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/),
  repo: z.string().min(3).max(140),
  kind: z.enum(["dispatch", "review"]),
  heldUsd: usd,
  /** Set when the run settles; until then heldUsd counts. */
  settledUsd: usd.optional(),
  at: z.string(),
});
export type GlobalEntry = z.output<typeof GlobalEntrySchema>;

/** `gs://globalhost-control/budget/days/<UTC day>.json`: every session admitted that day, from every repo. */
export const GlobalDaySchema = z.strictObject({
  version: z.literal(1),
  entries: z.array(GlobalEntrySchema).max(MAX_GLOBAL_ENTRIES),
});
export type GlobalDay = z.output<typeof GlobalDaySchema>;
export const EMPTY_GLOBAL_DAY: GlobalDay = Object.freeze({ version: 1 as const, entries: [] }) as GlobalDay;

/** What a day's global ledger commits: settled costs plus the holds of runs still open. */
export function globalCommittedUsd(day: GlobalDay): number {
  return addUsd(...day.entries.map((e) => e.settledUsd ?? e.heldUsd));
}

/**
 * Whether `add` more fits: committed + add ≤ limit, in micro-dollars so float error can't let a run in at exactly
 * the limit or keep one out. Anything non-finite or negative refuses: a corrupt input fails closed.
 */
export function fitsBudget({ committed, add, limit }: { committed: number; add: number; limit: number }): boolean {
  if (![committed, add, limit].every(Number.isFinite) || committed < 0 || add <= 0 || limit <= 0) return false;
  return addUsd(committed, add) <= addUsd(limit);
}

/** A hold on a per-repo daily spend record, as the concurrency count reads it. */
export interface HeldRun {
  runId: string;
  at?: unknown;
  kind?: unknown;
}

/**
 * Planner and builder sessions (`kind: "dispatch"` holds) that are live: held less than `staleMinutes` ago. Older
 * holds belong to jobs that died (the job's own timeout is shorter), so they still count against the budget but not
 * against concurrency. A hold whose time can't be read, or is in the future by more than the skew allowance, counts
 * as live (fail closed).
 */
export function liveDispatchHolds(holds: readonly HeldRun[], nowMs: number, staleMinutes: number): number {
  const skewMs = 5 * 60_000;
  let n = 0;
  for (const h of holds) {
    if (h.kind !== "dispatch") continue;
    const at = typeof h.at === "string" ? Date.parse(h.at) : Number.NaN;
    if (!Number.isFinite(at) || at > nowMs + skewMs || nowMs - at < staleMinutes * 60_000) n++;
  }
  return n;
}

/** A repo's limit on concurrent planner and builder sessions, never below its builder slots. */
export function effectiveMaxConcurrentRuns(limits: { maxConcurrentRuns?: number | undefined; maxConcurrentBuilders: number }): number {
  return Math.max(limits.maxConcurrentRuns ?? DEFAULT_MAX_CONCURRENT_RUNS, limits.maxConcurrentBuilders);
}

/** The UTC day of an instant, as spend and global ledgers name it. */
export const utcDay = (d: Date): string => d.toISOString().slice(0, 10);
