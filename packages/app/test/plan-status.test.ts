// "Plan it" status (plan-status.ts): where a filed idea's planning stands, read from the item's state table; the line
// that replaces the buttons (text only, against the fake DOM with no HTML sink); and the read schedule and its stops.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseItem, type Item } from "../src/client/model.js";
import { isSettled, PLAN_POLL_MS, PLAN_WATCH_MS, planStatus, planStatusView, remember, startedText, watchPlan, type PlanStatus, type PlanWatchDeps } from "../src/client/plan-status.js";
import { doc, type FakeElement } from "./fakedom.js";
import { HOSTILE_TITLE, SAMPLE_ITEM } from "./sample.js";

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const bot = (text: string) => ({ text, trusted: false, by: "bot", source: "comment" });

/** The filed idea (#57), with its labels and, optionally, its newest comments. */
function issue(labels: string[], o: { comments?: unknown[]; state?: string; factoryPr?: number } = {}): Item {
  const raw = clone(SAMPLE_ITEM) as Record<string, unknown>;
  Object.assign(raw, {
    number: 57,
    kind: "issue",
    author: "owner",
    pr: null,
    labels,
    state: o.state ?? "open",
    factoryPr: o.factoryPr ?? null,
    factoryPrChecked: true,
    title: { text: HOSTILE_TITLE, trusted: false, by: "other", source: "issue-title" },
    comments: o.comments ?? [],
  });
  const it = parseItem(raw);
  if (!it) throw new Error("fixture didn't parse");
  return it;
}

const HOSTILE_REASON = `**globalhost planner** failed: <img src=x onerror=alert(1)> [click](javascript:alert(1)) ${"x".repeat(300)}`;

describe("where the plan stands", () => {
  it.each<[string, Item | null, PlanStatus["kind"]]>([
    ["planning", issue(["factory:plan"]), "planning"],
    ["plan ready", issue(["factory:planned"]), "ready"],
    ["failed, no plan yet", issue(["factory:plan", "factory:failed"]), "failed"],
    ["a question from the planner", issue(["factory:blocked"]), "moved"],
    ["building already", issue(["factory:building"]), "building"],
    ["build asked for", issue(["factory:planned", "factory:build"]), "building"],
    ["its PR open", issue(["factory:planned", "factory:in-review"], { factoryPr: 58 }), "moved"],
    ["closed", issue(["factory:plan"], { state: "closed" }), "moved"],
    ["not asked yet", issue([]), "idle"],
    ["a label that says nothing about the plan", issue(["factory:review"]), "idle"],
    ["unknown state", issue(["factory:plan"], { state: "unknown" }), "unknown"],
    ["unreadable", null, "unknown"],
  ])("%s", (_n, item, kind) => {
    expect(planStatus(item).kind).toBe(kind);
  });

  it("offers the state's own retry: plan again, or build again on an approved plan", () => {
    expect(planStatus(issue(["factory:plan", "factory:failed"]))).toMatchObject({ kind: "failed", retry: "plan" });
    expect(planStatus(issue(["factory:planned", "factory:failed"]))).toMatchObject({ kind: "failed", retry: "rebuild" });
  });

  it("takes a failure's note from the bot's newest comment only, as the bot's plain text, cut short", () => {
    const s = planStatus(issue(["factory:failed"], { comments: [{ at: "2026-12-11T10:00:00Z", role: null, body: bot(HOSTILE_REASON) }, { at: "2026-12-11T10:01:00Z", role: null, body: { text: "owner words", trusted: true, by: "owner" } }] }));
    if (s.kind !== "failed" || !s.note) throw new Error("no note");
    expect(s.note).toMatchObject({ trusted: false, by: "bot" });
    expect(s.note.text.startsWith("globalhost planner failed: <img src=x onerror=alert(1)> click")).toBe(true);
    expect(s.note.text.length).toBeLessThanOrEqual(160);
    expect(planStatus(issue(["factory:failed"], { comments: [{ at: "2026-12-11T10:00:00Z", role: null, body: { text: "mine", trusted: true, by: "owner" } }] }))).toMatchObject({ note: null });
  });

  it("settles on an answer, never on planning, idle or a failed read", () => {
    expect(["ready", "failed", "moved", "stale"].map((kind) => isSettled({ kind } as PlanStatus))).toEqual([true, true, true, true]);
    expect(["planning", "building", "idle", "unknown"].map((kind) => isSettled({ kind } as PlanStatus))).toEqual([false, false, false, false]);
  });

  it("keeps settled answers for the session, never one still underway or a stale end", () => {
    const cache = new Map<string, PlanStatus>();
    for (const s of [{ kind: "planning" }, { kind: "building" }, { kind: "idle" }, { kind: "unknown" }, { kind: "stale", what: "plan" }] as PlanStatus[]) remember(cache, "a/b#1", s);
    expect(cache.size).toBe(0);
    remember(cache, "a/b#1", { kind: "ready" });
    remember(cache, "a/b#2", planStatus(issue(["factory:planned", "factory:failed"])));
    remember(cache, "a/b#3", planStatus(issue(["factory:blocked"])));
    expect([...cache.values()].map((s) => s.kind)).toEqual(["ready", "failed", "moved"]);
  });

  it("says when it started", () => {
    expect(startedText(0, 30_000)).toBe("started just now");
    expect(startedText(0, 61_000)).toBe("started 1 min ago");
    expect(startedText(0, 12 * 60_000 + 5)).toBe("started 12 min ago");
  });
});

describe("the status line", () => {
  const calls: string[] = [];
  const h = { open: () => calls.push("open"), retry: (id: string) => calls.push(`retry:${id}`) };
  const view = (s: PlanStatus, started: number | null = null) => planStatusView(doc, s, started, 3 * 60_000, h) as FakeElement;
  const buttons = (e: FakeElement) => e.all().filter((x) => x.tag === "button");

  it("planning: one small decorative dot and plain words, no buttons", () => {
    const e = view({ kind: "planning" }, 0);
    expect(e.attrs.get("role")).toBe("status");
    expect(e.textContent).toBe("Planning… started 3 min ago");
    expect(e.all().filter((x) => x.className === "plan-dot").map((x) => x.attrs.get("aria-hidden"))).toEqual(["true"]);
    expect(buttons(e)).toEqual([]);
    expect(view({ kind: "planning" }).textContent).toBe("Planning…");
  });

  it("ready: Open plan opens the Details sheet", () => {
    calls.length = 0;
    const e = view({ kind: "ready" });
    expect(e.textContent).toContain("Plan ready");
    expect(buttons(e).map((b) => b.textContent)).toEqual(["Open plan"]);
    buttons(e)[0]!.listeners[0]!();
    expect(calls).toEqual(["open"]);
  });

  it("building: words it as a build, and a build's failure as one", () => {
    expect(view({ kind: "building" }, 0).textContent).toBe("Building… started 3 min ago");
    expect(view({ kind: "building" }).textContent).toBe("Building…");
    const e = view(planStatus(issue(["factory:planned", "factory:failed"])));
    expect(e.textContent).toContain("Build failed");
    expect(e.textContent).not.toContain("Planning");
    expect(buttons(e).map((b) => b.textContent)).toEqual(["Build again", "Open issue"]);
    expect(view({ kind: "stale", what: "build" }).textContent).toContain("Still building.");
    expect(view({ kind: "stale", what: "plan" }).textContent).toContain("Still planning.");
  });

  it("failed: the bot's latest note as plain text after its marker, the retry, and Open issue", () => {
    calls.length = 0;
    const s = planStatus(issue(["factory:failed"], { comments: [{ at: "2026-12-11T10:00:00Z", role: null, body: bot(HOSTILE_REASON) }] }));
    const e = view(s);
    expect(e.textContent).toContain("Planning failed");
    expect(e.textContent).toContain("Latest note from the factory: ");
    expect(e.textContent).toContain("<img src=x onerror=alert(1)>");
    for (const bad of ["a", "img"]) expect(e.all().map((x) => x.tag)).not.toContain(bad);
    expect(e.all().find((x) => x.className === "from")?.textContent).toBe("bot");
    expect(buttons(e).map((b) => b.textContent)).toEqual(["Ask for a plan", "Open issue"]);
    buttons(e)[0]!.listeners[0]!();
    expect(calls).toEqual(["retry:plan"]);
    // Nothing from the item reaches an attribute, and only the app's buttons listen.
    for (const x of e.all()) {
      for (const v of x.attrs.values()) expect(v).not.toMatch(/img|javascript|globalhost/);
      if (x.tag !== "button") expect(x.listeners).toEqual([]);
    }
  });

  it("never shows the issue's own title or body", () => {
    for (const s of [planStatus(issue(["factory:plan"])), planStatus(issue(["factory:planned"])), planStatus(issue(["factory:blocked"])), { kind: "stale", what: "plan" } as PlanStatus, { kind: "unknown" } as PlanStatus]) {
      expect(view(s).textContent).not.toContain("onerror");
    }
  });

  it("anything else: the state table's words and Open issue", () => {
    const e = view(planStatus(issue(["factory:blocked"])));
    expect(e.textContent).toContain("A question for you.");
    expect(buttons(e).map((b) => b.textContent)).toEqual(["Open issue"]);
  });
});

describe("the watch", () => {
  let now = 0;
  let visible = true;
  let alive = true;
  let onVisible: (() => void) | null = null;
  let reads = 0;
  let answer: () => Item | null = () => issue(["factory:plan"]);
  let shown: PlanStatus["kind"][] = [];
  let stops = 0;

  beforeEach(() => {
    vi.useFakeTimers();
    now = 0;
    visible = true;
    alive = true;
    reads = 0;
    shown = [];
    stops = 0;
    answer = () => issue(["factory:plan"]);
  });
  afterEach(() => vi.useRealTimers());

  const deps = (): PlanWatchDeps => ({
    read: () => {
      reads++;
      return Promise.resolve(answer());
    },
    show: (s) => shown.push(s.kind),
    alive: () => alive,
    visible: () => visible,
    onVisible: (cb) => {
      onVisible = cb;
      return () => (onVisible = null);
    },
    now: () => now,
    setTimer: (cb, ms) => setTimeout(cb, ms),
    clearTimer: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
    onStop: () => stops++,
  });
  const advance = async (ms: number) => {
    now += ms;
    await vi.advanceTimersByTimeAsync(ms);
  };

  it("reads after 15 s, 30 s, then every minute", async () => {
    watchPlan(deps());
    await advance(14_999);
    expect(reads).toBe(0);
    await advance(1);
    expect(reads).toBe(1);
    await advance(29_999);
    expect(reads).toBe(1);
    await advance(1);
    expect(reads).toBe(2);
    await advance(60_000);
    expect(reads).toBe(3);
    await advance(60_000);
    expect(reads).toBe(4);
    expect(PLAN_POLL_MS).toEqual([15_000, 30_000, 60_000]);
  });

  it("stops at an answer", async () => {
    const w = watchPlan(deps());
    await advance(15_000);
    answer = () => issue(["factory:planned"]);
    await advance(30_000);
    expect(shown).toEqual(["planning", "ready"]);
    expect(w.stopped).toBe(true);
    await advance(10 * 60_000);
    expect(reads).toBe(2);
    expect(onVisible).toBeNull();
    expect(stops).toBe(1);
  });

  it("follows a build to its PR, and calls onStop once however it ends", async () => {
    answer = () => issue(["factory:building"]);
    const w = watchPlan(deps(), "build");
    await advance(15_000);
    answer = () => issue(["factory:planned", "factory:in-review"], { factoryPr: 58 });
    await advance(30_000);
    expect(shown).toEqual(["building", "moved"]);
    w.stop();
    expect(stops).toBe(1);
  });

  it("a build watch that runs out says it's still building", async () => {
    answer = () => issue([]);
    const shownFull: PlanStatus[] = [];
    const d = deps();
    d.show = (s) => shownFull.push(s);
    watchPlan(d, "build");
    for (let t = 0; t < PLAN_WATCH_MS + 60_000; t += 15_000) await advance(15_000);
    expect(shownFull[0]).toEqual({ kind: "building" });
    expect(shownFull.at(-1)).toEqual({ kind: "stale", what: "build" });
  });

  it("shows idle as planning (a label read can lag) and keeps going; a failed read shows nothing and keeps going", async () => {
    answer = () => issue([]);
    watchPlan(deps());
    await advance(15_000);
    answer = () => null;
    await advance(30_000);
    expect(shown).toEqual(["planning"]);
    expect(reads).toBe(2);
  });

  it("ends after 30 minutes, saying it's still planning, and reads no more", async () => {
    const w = watchPlan(deps());
    for (let t = 0; t < PLAN_WATCH_MS + 60_000; t += 15_000) await advance(15_000);
    expect(reads).toBeGreaterThan(25);
    expect(w.stopped).toBe(true);
    expect(shown.at(-1)).toBe("stale");
    const n = reads;
    expect(n).toBeLessThanOrEqual(31);
    await advance(60 * 60_000);
    expect(reads).toBe(n);
  });

  it("stops when the card leaves the screen (the owner left the chat)", async () => {
    const w = watchPlan(deps());
    await advance(15_000);
    alive = false;
    await advance(30_000);
    expect(w.stopped).toBe(true);
    expect(reads).toBe(1);
    expect(stops).toBe(1);
  });

  it("reads nothing in the background, and reads once when the page is back, however often it comes and goes", async () => {
    watchPlan(deps());
    await advance(15_000);
    expect(reads).toBe(1);
    visible = false;
    await advance(10 * 60_000);
    expect(reads).toBe(1);
    visible = true;
    onVisible?.();
    onVisible?.();
    await advance(0);
    expect(reads).toBe(2);
    // Back to the schedule (60 s now): coming and going in between reads nothing extra.
    onVisible?.();
    await advance(59_999);
    expect(reads).toBe(2);
    await advance(1);
    expect(reads).toBe(3);
  });

  it("stop() ends it, and a read in flight then shows nothing", async () => {
    let release: (i: Item | null) => void = () => {};
    const d = deps();
    d.read = () => {
      reads++;
      return new Promise((r) => (release = r));
    };
    const w = watchPlan(d);
    await advance(15_000);
    w.stop();
    release(issue(["factory:planned"]));
    await advance(0);
    expect(shown).toEqual([]);
    await advance(10 * 60_000);
    expect(reads).toBe(1);
  });
});
