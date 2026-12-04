/**
 * G.Host's daily budget (ADR-0024 §8), enforced in the backend. The Console workspace `globalhost-ghost` has its own
 * monthly limit as the hard cap; this is the daily one, `limits.ghostDailyUsd`.
 *
 * One record per UTC day, `gs://<control>/ghost-state/usage/<day>.json`, changed only by compare-and-swap on the
 * object's generation, so every instance (Cloud Run overlaps revisions while rolling out) sees the same numbers:
 *   - `usdMicros`: settled spend;
 *   - `holds`: reservations. A turn (or a write awaiting the owner's Confirm, whose turn continues later) first
 *     reserves what it may spend, and only what the day has left after settled spend and every other live hold. The
 *     session's server-side Managed Agents budget is then set to that, so the session itself stops there.
 *   - Settling adds the turn's actual cost and shrinks or removes its hold in the same swap.
 * A hold older than HOLD_TTL_MS is ignored and pruned: its conversation has ended (idle timeout) or its process died.
 * The nightly metrics job reads the record (ADR-0020). A record that can't be read or is corrupt refuses new turns.
 */
import { z } from "zod";
import type { ObjectStore } from "./gcp.js";

export const USAGE_PREFIX = "ghost-state/usage/";
/** Longer than the idle timeout (max 60 min) plus a turn, so a live conversation's hold is never pruned. */
export const HOLD_TTL_MS = 90 * 60_000;
const ATTEMPTS = 20;

const HoldSchema = z.strictObject({ id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), usdMicros: z.number().int().nonnegative(), at: z.number() });

export const UsageDaySchema = z.strictObject({
  version: z.literal(1),
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  /** Micro-dollars, so additions are exact. */
  usdMicros: z.number().int().nonnegative(),
  sessions: z.number().int().nonnegative(),
  turns: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  holds: z.array(HoldSchema).max(200).default([]),
});
export type UsageDay = z.infer<typeof UsageDaySchema>;

export const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
export const micros = (usd: number): number => Math.round(usd * 1_000_000);
export const usd = (m: number): number => m / 1_000_000;

export interface UsageDelta {
  usd: number;
  sessions?: number;
  turns?: number;
  inputTokens?: number;
  outputTokens?: number;
}

export class BudgetError extends Error {
  override name = "BudgetError";
}

const empty = (day: string): UsageDay => ({ version: 1, day, usdMicros: 0, sessions: 0, turns: 0, inputTokens: 0, outputTokens: 0, holds: [] });

export class Budget {
  constructor(
    private readonly store: ObjectStore,
    private readonly limitUsd: number,
    private readonly now: () => number,
  ) {}

  get limit(): number {
    return this.limitUsd;
  }

  private name(day: string): string {
    return `${USAGE_PREFIX}${day}.json`;
  }

  private async load(day: string): Promise<{ rec: UsageDay; generation: string }> {
    let obj;
    try {
      obj = await this.store.read(this.name(day));
    } catch {
      throw new BudgetError("usage ledger unreadable");
    }
    if (!obj) return { rec: empty(day), generation: "0" };
    try {
      const r = UsageDaySchema.safeParse(JSON.parse(obj.body));
      if (r.success && r.data.day === day) return { rec: r.data, generation: obj.generation };
    } catch {
      // fall through
    }
    throw new BudgetError("usage ledger corrupt");
  }

  /** Changes today's record by compare-and-swap. `change` returns the new record and a result, or null to write nothing. */
  private async swap<T>(change: (rec: UsageDay) => { next: UsageDay | null; result: T }): Promise<T> {
    const day = utcDay(this.now());
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      const { rec, generation } = await this.load(day);
      const live = { ...rec, holds: rec.holds.filter((h) => this.now() - h.at < HOLD_TTL_MS) };
      const { next, result } = change(live);
      if (next === null) return result;
      let ok: "ok" | "conflict";
      try {
        ok = await this.store.write(this.name(day), `${JSON.stringify(next)}\n`, generation);
      } catch {
        throw new BudgetError("usage ledger unwritable");
      }
      if (ok === "ok") return result;
    }
    throw new BudgetError("usage ledger busy");
  }

  /** Today's record (holds included). Throws BudgetError when it can't be read or is corrupt. */
  async today(): Promise<UsageDay> {
    return (await this.load(utcDay(this.now()))).rec;
  }

  /**
   * Reserves up to `wantUsd` under `holdId` (replacing that hold if it exists) and returns what was granted: never more
   * than the day's limit less settled spend and every other live hold. Zero means nothing is left; then no hold is kept.
   */
  async reserve(holdId: string, wantUsd: number): Promise<number> {
    const granted = await this.swap((rec) => {
      const others = rec.holds.filter((h) => h.id !== holdId);
      const free = micros(this.limitUsd) - rec.usdMicros - others.reduce((n, h) => n + h.usdMicros, 0);
      const grant = Math.max(0, Math.min(micros(wantUsd), free));
      const holds = grant > 0 ? [...others, { id: holdId, usdMicros: grant, at: this.now() }] : others;
      return { next: { ...rec, holds }, result: grant };
    });
    return usd(granted);
  }

  /**
   * Adds a turn's actual cost and its counters. `keepUsd` leaves the hold at that size (a write awaits the owner's
   * Confirm, so the turn isn't over); otherwise the hold goes.
   */
  async settle(holdId: string, delta: UsageDelta, keepUsd = 0): Promise<UsageDay> {
    return this.swap((rec) => {
      const others = rec.holds.filter((h) => h.id !== holdId);
      const keep = micros(keepUsd);
      const next: UsageDay = {
        ...rec,
        usdMicros: rec.usdMicros + Math.max(0, micros(delta.usd)),
        sessions: rec.sessions + (delta.sessions ?? 0),
        turns: rec.turns + (delta.turns ?? 0),
        inputTokens: rec.inputTokens + (delta.inputTokens ?? 0),
        outputTokens: rec.outputTokens + (delta.outputTokens ?? 0),
        holds: keep > 0 ? [...others, { id: holdId, usdMicros: keep, at: this.now() }] : others,
      };
      return { next, result: next };
    });
  }

  /** Drops a hold (a conversation ended while a write awaited Confirm). */
  async release(holdId: string): Promise<void> {
    await this.swap((rec) => (rec.holds.some((h) => h.id === holdId) ? { next: { ...rec, holds: rec.holds.filter((h) => h.id !== holdId) }, result: undefined } : { next: null, result: undefined }));
  }
}
