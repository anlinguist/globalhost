/**
 * G.Host's daily budget (ADR-0024 §8), enforced in the backend. The Console workspace `globalhost-ghost` has its own
 * monthly limit as the hard cap; this is the daily one, `limits.ghostDailyUsd`.
 *
 * Spend is recorded per UTC day in `gs://<control>/ghost-state/usage/<day>.json` (compare-and-swap on the object's
 * generation), which the nightly metrics job reads (ADR-0020). A turn starts only when the day's recorded spend plus
 * what open sessions may still spend fits; each session's server-side budget is set to what is left, so Managed
 * Agents itself stops a session at the day's limit (one in-flight request can overshoot, as ADR-0011 notes).
 * A ledger that can't be read or is corrupt refuses new turns (fail closed).
 */
import { z } from "zod";
import type { ObjectStore } from "./gcp.js";

export const USAGE_PREFIX = "ghost-state/usage/";

export const UsageDaySchema = z.strictObject({
  version: z.literal(1),
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  /** Micro-dollars, so additions are exact. */
  usdMicros: z.number().int().nonnegative(),
  sessions: z.number().int().nonnegative(),
  turns: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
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

  /** Today's record; an empty one if there is none. Throws BudgetError on a read failure or a corrupt record. */
  async today(): Promise<UsageDay> {
    const day = utcDay(this.now());
    let obj;
    try {
      obj = await this.store.read(this.name(day));
    } catch {
      throw new BudgetError("usage ledger unreadable");
    }
    if (!obj) return { version: 1, day, usdMicros: 0, sessions: 0, turns: 0, inputTokens: 0, outputTokens: 0 };
    try {
      const r = UsageDaySchema.safeParse(JSON.parse(obj.body));
      if (r.success && r.data.day === day) return r.data;
    } catch {
      // fall through
    }
    throw new BudgetError("usage ledger corrupt");
  }

  /**
   * What a new turn may spend: the day's limit less recorded spend and `openUsd` (the unrecorded spend that open
   * sessions may still run up). Zero or less means refuse.
   */
  async remainingUsd(openUsd: number): Promise<number> {
    const t = await this.today();
    return usd(micros(this.limitUsd) - t.usdMicros - micros(openUsd));
  }

  /** Adds to today's record with compare-and-swap; retried on a conflict. */
  async record(delta: UsageDelta): Promise<void> {
    const day = utcDay(this.now());
    const name = this.name(day);
    for (let attempt = 0; attempt < 5; attempt++) {
      const obj = await this.store.read(name);
      let cur: UsageDay = { version: 1, day, usdMicros: 0, sessions: 0, turns: 0, inputTokens: 0, outputTokens: 0 };
      if (obj) {
        const r = UsageDaySchema.safeParse(JSON.parse(obj.body));
        if (!r.success) throw new BudgetError("usage ledger corrupt");
        cur = r.data;
      }
      const next: UsageDay = {
        ...cur,
        usdMicros: cur.usdMicros + Math.max(0, micros(delta.usd)),
        sessions: cur.sessions + (delta.sessions ?? 0),
        turns: cur.turns + (delta.turns ?? 0),
        inputTokens: cur.inputTokens + (delta.inputTokens ?? 0),
        outputTokens: cur.outputTokens + (delta.outputTokens ?? 0),
      };
      if ((await this.store.write(name, `${JSON.stringify(next)}\n`, obj?.generation ?? "0")) === "ok") return;
    }
    throw new BudgetError("usage ledger busy");
  }
}
