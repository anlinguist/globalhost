// Adversarial tests for the PR #130 review: budget races across tabs and revisions, holds for pending writes, one turn
// per conversation, `products` tainting, and memory proposals bound to their conversation.
import { describe, expect, it } from "vitest";
import { USAGE_PREFIX, UsageDaySchema } from "../src/budget.js";
import { MemoryStore } from "../src/gcp.js";
import type { ChatEvent } from "../src/harness.js";
import { confirmOf, conversationOf, endTurn, needs, say, setup, use, type Brain } from "./fakes.js";

const LEDGER = `${USAGE_PREFIX}2026-12-03.json`;
const simple: Brain = (input) => (input.kind === "message" ? [say("hi"), endTurn()] : [endTurn()]);
const ledger = (store: MemoryStore) => UsageDaySchema.parse(JSON.parse(store.objects.get(LEDGER)!.body));
const heldUsd = (store: MemoryStore) => ledger(store).holds.reduce((n, h) => n + h.usdMicros, 0) / 1e6;

describe("the daily budget under concurrency", () => {
  it("ten tabs starting chats at once can't be granted more than the day's $2", async () => {
    const s = setup(simple, { limits: { ghostDailyUsd: 2, sessionUsd: 0.75 } });
    s.api.costPerInput = 0.75; // every turn spends its whole reservation
    const sinks = Array.from({ length: 10 }, () => [] as ChatEvent[]);
    await Promise.all(sinks.map((ev) => s.harness.chat(undefined, "hi", (e) => void ev.push(e))));
    const granted = s.api.sessions.reduce((n, x) => n + x.spec.budgetUsd, 0);
    expect(granted).toBeLessThanOrEqual(2 + 1e-9);
    expect(ledger(s.store).usdMicros).toBeLessThanOrEqual(2_000_000);
    expect(ledger(s.store).holds).toEqual([]);
    expect(sinks.filter((ev) => ev.some((e) => e.type === "error" && e.code === "daily_cap")).length).toBeGreaterThan(0);
  });

  it("two overlapping revisions sharing the ledger can't overshoot either", async () => {
    const store = new MemoryStore();
    const clock = { t: Date.parse("2026-12-03T12:00:00Z") };
    const a = setup(simple, { store, clock, limits: { ghostDailyUsd: 1, sessionUsd: 0.75 } });
    const b = setup(simple, { store, clock, limits: { ghostDailyUsd: 1, sessionUsd: 0.75 } });
    a.api.costPerInput = b.api.costPerInput = 0.75;
    await Promise.all([a.harness.chat(undefined, "x", a.sink), b.harness.chat(undefined, "y", b.sink), a.harness.chat(undefined, "z", a.sink)]);
    const granted = [...a.api.sessions, ...b.api.sessions].reduce((n, x) => n + x.spec.budgetUsd, 0);
    expect(granted).toBeLessThanOrEqual(1 + 1e-9);
    expect(ledger(store).usdMicros).toBeLessThanOrEqual(1_000_000);
  });

  it("one turn at a time per conversation, even from two tabs at once", async () => {
    const s = setup(simple);
    await s.harness.chat(undefined, "first", s.sink);
    const conv = conversationOf(s.events)!;
    const one: ChatEvent[] = [];
    const two: ChatEvent[] = [];
    await Promise.all([s.harness.chat(conv, "a", (e) => void one.push(e)), s.harness.chat(conv, "b", (e) => void two.push(e))]);
    expect(two).toEqual([{ type: "error", code: "busy" }]);
    expect(s.api.sessions[0]!.inputs.filter((i) => i.kind === "message")).toHaveLength(2);
  });

  it("a write awaiting Confirm keeps a hold that other conversations can't spend", async () => {
    const writer: Brain = (input) => (input.kind === "message" ? [use("plan", { repo: "owner/pub-app", number: 3 }, "w"), needs("w")] : [endTurn()]);
    const s = setup(writer, { limits: { ghostDailyUsd: 1, sessionUsd: 0.75 } });
    s.api.costPerInput = 0.05;
    await s.harness.chat(undefined, "plan #3", s.sink);
    expect(confirmOf(s.events)).toBeDefined();
    // 0.75 reserved, 0.05 spent: 0.70 stays held for the rest of that turn.
    expect(heldUsd(s.store)).toBeCloseTo(0.7);
    s.events.length = 0;
    await s.harness.chat(undefined, "other", s.sink);
    expect(s.api.sessions[1]!.spec.budgetUsd).toBeLessThanOrEqual(1 - 0.05 - 0.7 + 1e-9);
  });

  it("confirm re-checks the budget: with the day spent the write stays pending and nothing runs", async () => {
    const writer: Brain = (input) => (input.kind === "message" ? [use("plan", { repo: "owner/pub-app", number: 3 }, "w"), needs("w")] : [endTurn()]);
    const s = setup(writer, { limits: { ghostDailyUsd: 1, sessionUsd: 0.75 } });
    await s.harness.chat(undefined, "plan #3", s.sink);
    const conv = conversationOf(s.events)!;
    const action = confirmOf(s.events)!.action;
    // Another instance spends the rest of the day (and drops this conversation's hold, as if it had aged out).
    const rec = ledger(s.store);
    await s.store.write(LEDGER, JSON.stringify({ ...rec, usdMicros: 1_000_000, holds: [] }));
    const out: ChatEvent[] = [];
    await s.harness.confirm(conv, action, true, (e) => void out.push(e));
    expect(out).toEqual([{ type: "error", code: "daily_cap" }]);
    expect(s.grant.calls).toEqual([]);
    // Still pending: once there is budget again the owner can confirm.
    await s.store.write(LEDGER, JSON.stringify({ ...rec, usdMicros: 0, holds: [] }));
    await s.harness.confirm(conv, action, true, s.sink);
    expect(s.grant.calls.map((c) => c.name)).toEqual(["plan"]);
    // The session's cap was set again before the turn continued.
    expect(s.api.sessions[0]!.budgetUsd).toBeLessThanOrEqual(0.75 + 1e-9);
  });

  it("ending a conversation with a pending write releases its hold", async () => {
    const writer: Brain = (input) => (input.kind === "message" ? [use("plan", { repo: "owner/pub-app", number: 3 }, "w"), needs("w")] : [endTurn()]);
    const s = setup(writer);
    await s.harness.chat(undefined, "plan #3", s.sink);
    expect(heldUsd(s.store)).toBeGreaterThan(0);
    s.advance(16 * 60_000);
    await s.harness.sweep();
    expect(heldUsd(s.store)).toBe(0);
  });

  it("a session past its own cap is refused before anything is reserved", async () => {
    const s = setup(simple, { limits: { sessionUsd: 0.1 } });
    s.api.costPerInput = 0.1;
    await s.harness.chat(undefined, "1", s.sink);
    const conv = conversationOf(s.events)!;
    s.events.length = 0;
    await s.harness.chat(conv, "2", s.sink);
    expect(s.events).toEqual([{ type: "error", code: "session_cap" }]);
  });
});

describe("a turn whose settle fails", () => {
  /** Makes settles (ledger writes that add spend) fail while `down.on` is set; reservations still work. */
  function breakable(s: ReturnType<typeof setup>) {
    const down = { on: false };
    const write = s.store.write.bind(s.store);
    s.store.write = async (name, body, gen) => {
      const before = s.store.objects.get(name);
      const adds = before ? JSON.parse(body).usdMicros !== JSON.parse(before.body).usdMicros : JSON.parse(body).usdMicros > 0;
      if (down.on && name.startsWith(USAGE_PREFIX) && adds) throw new Error("gcs down");
      return write(name, body, gen);
    };
    return down;
  }

  it("keeps its cost: the hold stays, the next turn is refused until it settles, then the cost is added", async () => {
    const s = setup(simple, { limits: { ghostDailyUsd: 2, sessionUsd: 0.75 } });
    s.api.costPerInput = 0.3;
    const down = breakable(s);
    await s.harness.chat(undefined, "1", s.sink);
    const conv = conversationOf(s.events)!;
    expect(ledger(s.store).usdMicros).toBe(300_000);
    down.on = true;
    await s.harness.chat(conv, "2", s.sink);
    // Not in the ledger yet, but the turn's hold (0.45 granted) is still there, covering it.
    expect(ledger(s.store).usdMicros).toBe(300_000);
    expect(heldUsd(s.store)).toBeCloseTo(0.45);
    // Still down: no new turn for this conversation.
    s.events.length = 0;
    await s.harness.chat(conv, "3", s.sink);
    expect(s.events).toEqual([{ type: "error", code: "budget_unreadable" }]);
    expect(s.api.sessions[0]!.inputs.filter((i) => i.kind === "message")).toHaveLength(2);
    // Back up: the missing 0.3 is added before anything new is reserved.
    down.on = false;
    s.api.costPerInput = 0.1;
    await s.harness.chat(conv, "4", s.sink);
    expect(ledger(s.store).usdMicros).toBe(700_000);
    expect(ledger(s.store).turns).toBe(3);
    expect(ledger(s.store).sessions).toBe(1);
    expect(ledger(s.store).holds).toEqual([]);
  });

  it("closing it doesn't release the hold while the cost is unsettled, and settles it if it can", async () => {
    const s = setup(simple);
    s.api.costPerInput = 0.3;
    const down = breakable(s);
    await s.harness.chat(undefined, "1", s.sink);
    const conv = conversationOf(s.events)!;
    down.on = true;
    s.events.length = 0;
    await s.harness.chat(conv, "2", s.sink);
    const held = heldUsd(s.store);
    expect(held).toBeGreaterThan(0.3 - 1e-9);
    s.advance(16 * 60_000);
    await s.harness.sweep();
    expect(s.harness.size).toBe(0);
    expect(heldUsd(s.store)).toBe(held); // not released
    // Same again, but the ledger is back at close time: the cost is added and the hold goes.
    const t = setup(simple);
    t.api.costPerInput = 0.3;
    const d2 = breakable(t);
    await t.harness.chat(undefined, "1", t.sink);
    const c2 = conversationOf(t.events)!;
    d2.on = true;
    await t.harness.chat(c2, "2", t.sink);
    d2.on = false;
    expect(await t.harness.end(c2)).toBe(true);
    expect(ledger(t.store).usdMicros).toBe(600_000);
    expect(ledger(t.store).holds).toEqual([]);
  });
});

describe("products taints the session with the private products it lists", () => {
  const listThenWrite = (repo: string): Brain => (input) => {
    if (input.kind === "message") return [use("products", {}, "p"), needs("p")];
    if (input.id === "p") return [use("file_idea", { repo, title: "x" }, "w"), needs("w")];
    return [endTurn()];
  };
  const answer = (products: unknown) => () => ({ kind: "ok" as const, text: "Products", isError: false, structured: { version: 1, products } });

  it("refuses a public write after listing a private product", async () => {
    const s = setup(listThenWrite("owner/pub-app"), { answer: answer([{ repo: "owner/pub-app", private: false }, { repo: "owner/secret-app", private: true }]) });
    await s.harness.chat(undefined, "go", s.sink);
    expect(s.grant.calls).toEqual([{ name: "products", args: { structured: true } }]);
    expect(confirmOf(s.events)).toBeUndefined();
  });

  it("allows a write when every listed product is public", async () => {
    const s = setup(listThenWrite("owner/pub-app"), { answer: answer([{ repo: "owner/pub-app", private: false }]) });
    await s.harness.chat(undefined, "go", s.sink);
    expect(confirmOf(s.events)?.tool).toBe("file_idea");
  });

  it("an unconfigured private product, a mismatch, or no structured copy blocks every write", async () => {
    for (const a of [
      answer([{ repo: "someone/hidden", private: true }]),
      answer([{ repo: "owner/pub-app", private: true }]),
      answer([{ repo: "owner/pub-app" }]),
      () => ({ kind: "ok" as const, text: "Products", isError: false }),
    ]) {
      const s = setup(listThenWrite("owner/pub-app"), { answer: a });
      await s.harness.chat(undefined, "go", s.sink);
      expect(confirmOf(s.events)).toBeUndefined();
    }
  });

  it("status names no product and doesn't taint", async () => {
    const s = setup((input) => {
      if (input.kind === "message") return [use("status", {}, "p"), needs("p")];
      if (input.id === "p") return [use("file_idea", { repo: "owner/pub-app", title: "x" }, "w"), needs("w")];
      return [endTurn()];
    });
    await s.harness.chat(undefined, "go", s.sink);
    expect(confirmOf(s.events)?.tool).toBe("file_idea");
  });
});

describe("memory proposals belong to their conversation", () => {
  it("another conversation can't keep a proposal by its id", async () => {
    const s = setup((input) => (input.kind === "message" && input.text === "remember" ? [use("propose_preference", { repo: "owner/pub-app", preference: "Prefer small PRs" }, "p"), needs("p")] : [say("ok"), endTurn()]));
    await s.harness.chat(undefined, "remember", s.sink);
    const a = conversationOf(s.events)!;
    const m = s.events.find((e) => e.type === "memory") as Extract<ChatEvent, { type: "memory" }>;
    s.events.length = 0;
    await s.harness.chat(undefined, "other", s.sink);
    const b = conversationOf(s.events)!;
    expect(b).not.toBe(a);
    expect(await s.harness.decideMemory(b, m.id, true)).toBe("unknown");
    expect(s.store.objects.has("ghost/101/summary.json")).toBe(false);
    expect(await s.harness.decideMemory(a, m.id, true)).toBe("kept");
  });
});
