// "Plan it" under a filed idea, after the owner confirmed it (ADR-0030 amendment 2026-12-11 "Plan it"): the two buttons
// give way to one quiet status line, read from the `item` tool's structured copy through the app's one state table
// (model.ts derive). Planning takes a GitHub Actions run of several minutes, so the line is read again while the chat is
// open and in the foreground, backing off, and stops at an answer, after PLAN_WATCH_MS, or when the card leaves the
// screen. Reads only: nothing here writes, and a retry is the item screen's own confirmed action.
//
// Written against the minimal DOM of render.ts (no HTML sink), so the tests run it with the fake. Every string is the
// app's own text except a failure's reason, which is the bot's comment shown as plain text after its "bot" marker.
import { derive, itemSituation, type ActionId, type Item, type Text } from "./model.js";
import type { MiniDocument, MiniElement } from "./render.js";
import { ACTION_LABEL, textInline } from "./view.js";

export type PlanStatus =
  /** Nothing planned yet (no factory label): the buttons stay. */
  | { kind: "idle" }
  | { kind: "planning" }
  /** Building (after an approved plan, or a Build again from here): followed the same way, to its PR. */
  | { kind: "building" }
  | { kind: "ready" }
  /**
   * The run failed: `retry` is the state's own next step (plan again, or build again on an approved plan: then it was the
   * build that failed). `note` is the bot's newest comment: the model doesn't say which comment reports the failure.
   */
  | { kind: "failed"; retry: ActionId | null; note: Text | null }
  /** Past planning, or somewhere else (a question, building, a PR, closed): the state table's own line. */
  | { kind: "moved"; line: string }
  /** The item couldn't be read, or its state is unknown. */
  | { kind: "unknown" }
  /** Still planning or building when the watch ended (PLAN_WATCH_MS): the inbox takes it from here. */
  | { kind: "stale"; what: "plan" | "build" };

/** Answers: the watch stops on these. `unknown` doesn't (a read can fail once), nor does `idle` while watching. */
export const isSettled = (s: PlanStatus): boolean => s.kind === "ready" || s.kind === "failed" || s.kind === "moved" || s.kind === "stale";

/**
 * Keeps an issue's answer for the session, so reopening a saved chat doesn't read a settled idea again. `stale` isn't an
 * answer (the run may still finish), so it isn't kept.
 */
export function remember(cache: Map<string, PlanStatus>, key: string, s: PlanStatus): void {
  if (isSettled(s) && s.kind !== "stale") cache.set(key, s);
}

const REASON_MAX = 160;

/**
 * The bot's latest note on a failed item: the first line of its newest comment, without markdown marks or link targets,
 * cut short. Still the bot's text (untrusted): shown as plain text after its marker, never as markup.
 */
function noteOf(item: Item): Text | null {
  const c = [...item.comments].reverse().find((x) => !x.body.trusted && x.body.by === "bot");
  if (!c) return null;
  const line = c.body.text
    .split("\n")
    .map((l) => l.replace(/^\s*(?:[#>]+\s*)+/, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[*`|]/g, "").replace(/\s+/g, " ").trim())
    .find((l) => l !== "");
  if (!line) return null;
  return { text: line.length > REASON_MAX ? `${line.slice(0, REASON_MAX - 1)}…` : line, trusted: false, by: "bot" };
}

/** Where a filed idea's planning stands, from the state table's rule for it. */
export function planStatus(item: Item | null): PlanStatus {
  if (!item) return { kind: "unknown" };
  const d = derive(itemSituation(item));
  switch (d.rule) {
    case "planning":
      return { kind: "planning" };
    case "plan-ready":
      return { kind: "ready" };
    case "issue-failed":
      return { kind: "failed", retry: d.primary, note: noteOf(item) };
    case "issue-building":
      return { kind: "building" };
    // Not started, or a factory label that says nothing about the plan (the planner swaps its labels when it posts).
    case "new-issue":
    case "factory-issue":
      return { kind: "idle" };
    case "unknown":
      return { kind: "unknown" };
    default:
      return { kind: "moved", line: d.line };
  }
}

/** "started just now", "started 1 min ago", "started 12 min ago". */
export function startedText(startedAt: number, now: number): string {
  const min = Math.floor(Math.max(0, now - startedAt) / 60_000);
  return min < 1 ? "started just now" : `started ${min} min ago`;
}

export interface PlanStatusHandlers {
  /** The item's Details sheet (the plan is folded there). */
  open(): void;
  /** The state's own retry action, through the app's confirm sheet. */
  retry(id: ActionId): void;
}

function make(doc: MiniDocument, tag: "div" | "p" | "span" | "button", cls?: string, text?: string): MiniElement {
  const e = doc.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function btn(doc: MiniDocument, label: string, cls: string, onClick: () => void): MiniElement {
  const b = make(doc, "button", cls, label);
  b.setAttribute("type", "button");
  b.addEventListener("click", onClick);
  return b;
}

/**
 * The line that replaces the buttons. Planning: a small dot and "Planning… started 3 min ago". Ready: "Plan ready" and
 * Open plan. Failed: "Planning failed", the bot's reason if any, and the retry. Anything else: the state's own words
 * and Open issue. Plain text and at most two buttons; no card, tint or badge.
 */
export function planStatusView(doc: MiniDocument, s: PlanStatus, startedAt: number | null, now: number, h: PlanStatusHandlers): MiniElement {
  const box = make(doc, "div", `plan-status plan-${s.kind}`);
  box.setAttribute("role", "status");
  const line = make(doc, "p", "plan-status-line");
  box.append(line);
  const actions: MiniElement[] = [];
  const openIssue = () => actions.push(btn(doc, "Open issue", "btn quiet", h.open));
  switch (s.kind) {
    case "idle":
    case "planning":
    case "building": {
      const dot = make(doc, "span", "plan-dot");
      dot.setAttribute("aria-hidden", "true");
      const what = s.kind === "building" ? "Building…" : "Planning…";
      line.append(dot, make(doc, "span", undefined, startedAt === null ? what : `${what} ${startedText(startedAt, now)}`));
      break;
    }
    case "ready":
      line.append("Plan ready");
      actions.push(btn(doc, "Open plan", "btn primary", h.open));
      break;
    case "failed": {
      line.append(s.retry === "rebuild" ? "Build failed" : "Planning failed");
      if (s.note) {
        const why = make(doc, "p", "plan-status-reason muted");
        why.append(make(doc, "span", "plan-note-label", "Latest note from the factory: "), textInline(doc, s.note, "plan-reason"));
        box.append(why);
      }
      const retry = s.retry;
      if (retry) actions.push(btn(doc, ACTION_LABEL[retry].issue, "btn primary", () => h.retry(retry)));
      openIssue();
      break;
    }
    case "moved":
      line.append(s.line);
      openIssue();
      break;
    case "unknown":
      line.append("Couldn't check on the plan.");
      openIssue();
      break;
    case "stale":
      line.append(s.what === "build" ? "Still building. The inbox will show it when it's ready." : "Still planning. The inbox will show it when it's ready.");
      openIssue();
      break;
  }
  if (actions.length > 0) {
    const row = make(doc, "div", "plan-status-actions");
    row.append(...actions);
    box.append(row);
  }
  return box;
}

// ---- the watch ---------------------------------------------------------------------------------------------------------

/** Between reads: 15 s, 30 s, then every minute. */
export const PLAN_POLL_MS: readonly number[] = [15_000, 30_000, 60_000];
/** How long a watch runs before it hands over to the inbox. */
export const PLAN_WATCH_MS = 30 * 60 * 1000;

export interface PlanWatchDeps {
  /** One `item` read; null when it failed or didn't parse. */
  read(): Promise<Item | null>;
  show(s: PlanStatus): void;
  /** The card is still on screen (the owner hasn't left the chat). */
  alive(): boolean;
  /** The page is in the foreground. */
  visible(): boolean;
  /** Calls back when the page comes to the foreground; returns the unsubscribe. */
  onVisible(cb: () => void): () => void;
  now(): number;
  setTimer(cb: () => void, ms: number): unknown;
  clearTimer(t: unknown): void;
  /** Called once, however the watch ends. */
  onStop?(): void;
}

export interface PlanWatch {
  stop(): void;
  readonly stopped: boolean;
}

/**
 * Reads the item on PLAN_POLL_MS's schedule while `alive()` and `visible()`. In the background it reads nothing: the
 * next due read waits for the page to come back, and happens then (once, however often it comes and goes). Stops on a
 * settled status, when the card leaves the screen, or after PLAN_WATCH_MS (showing `stale` if it was still planning).
 * `idle` while watching shows as planning: the plan was just asked for, and a label read can lag.
 */
export function watchPlan(d: PlanWatchDeps, what: "plan" | "build" = "plan"): PlanWatch {
  const start = d.now();
  let reads = 0;
  let timer: unknown = null;
  let parked = false;
  let busy = false;
  let stopped = false;
  /** The last in-progress answer was building (for the stale line's wording). */
  let building = what === "build";
  const unsubscribe = d.onVisible(() => {
    if (!parked || stopped) return;
    parked = false;
    // Parked only when a read came due, so the last one is at least PLAN_POLL_MS[0] old: read now.
    schedule(0);
  });
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    if (timer !== null) d.clearTimer(timer);
    timer = null;
    unsubscribe();
    d.onStop?.();
  };
  const schedule = (ms: number): void => {
    if (stopped || timer !== null || busy) return;
    timer = d.setTimer(() => {
      timer = null;
      void tick();
    }, ms);
  };
  const tick = async (): Promise<void> => {
    if (stopped) return;
    if (!d.alive()) return stop();
    if (d.now() - start >= PLAN_WATCH_MS) {
      d.show({ kind: "stale", what: building ? "build" : "plan" });
      return stop();
    }
    if (!d.visible()) {
      parked = true;
      return;
    }
    busy = true;
    const item = await d.read().catch(() => null);
    busy = false;
    reads++;
    if (stopped || !d.alive()) return stop();
    const s = planStatus(item);
    if (s.kind === "building" || s.kind === "planning") building = s.kind === "building";
    if (item) d.show(s.kind === "idle" ? { kind: building ? "building" : "planning" } : s);
    if (item && isSettled(s)) return stop();
    schedule(PLAN_POLL_MS[Math.min(reads, PLAN_POLL_MS.length - 1)]!);
  };
  schedule(PLAN_POLL_MS[0]!);
  return {
    stop,
    get stopped() {
      return stopped;
    },
  };
}
