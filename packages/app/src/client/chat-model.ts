// The Chat screen's data side (ADR-0024): the SSE frames globalhost-ghost streams through the app Worker, checked field
// by field before the screen uses them. No DOM here, so it is tested directly.

export type ChatEvent =
  | { type: "conversation"; id: string }
  | { type: "text"; text: string }
  | { type: "tool"; call: string; name: string }
  | { type: "tool_result"; call: string; name: string; text: string; isError: boolean }
  | { type: "confirm"; action: string; tool: string; summary: string; args: Record<string, unknown> }
  | { type: "memory"; id: string; repo: string; before: string[]; after: string[] }
  | { type: "notice"; code: string; text: string }
  | { type: "done"; stop: string; sessionUsd: number; todayUsd: number | null; limitUsd: number }
  | { type: "error"; code: string };

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const str = (x: unknown, max: number): x is string => typeof x === "string" && x.length <= max;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const id = (x: unknown): x is string => typeof x === "string" && ID.test(x);
const strings = (x: unknown): x is string[] => Array.isArray(x) && x.length <= 50 && x.every((s) => str(s, 400));
const money = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && x >= 0 && x < 10_000;

/** One event, or null when it isn't one this screen knows (ignored). */
export function parseChatEvent(v: unknown): ChatEvent | null {
  if (!isObject(v)) return null;
  switch (v.type) {
    case "conversation":
      return id(v.id) ? { type: "conversation", id: v.id } : null;
    case "text":
      return str(v.text, 100_000) ? { type: "text", text: v.text } : null;
    case "tool":
      return id(v.call) && str(v.name, 40) ? { type: "tool", call: v.call, name: v.name } : null;
    case "tool_result":
      return id(v.call) && str(v.name, 40) && str(v.text, 300_000) && typeof v.isError === "boolean" ? { type: "tool_result", call: v.call, name: v.name, text: v.text, isError: v.isError } : null;
    case "confirm":
      return id(v.action) && str(v.tool, 40) && str(v.summary, 400) && isObject(v.args) ? { type: "confirm", action: v.action, tool: v.tool, summary: v.summary, args: v.args } : null;
    case "memory":
      return id(v.id) && str(v.repo, 200) && strings(v.before) && strings(v.after) ? { type: "memory", id: v.id, repo: v.repo, before: v.before, after: v.after } : null;
    case "notice":
      return str(v.code, 40) && str(v.text, 400) ? { type: "notice", code: v.code, text: v.text } : null;
    case "done":
      return str(v.stop, 40) && money(v.sessionUsd) && (v.todayUsd === null || money(v.todayUsd)) && money(v.limitUsd)
        ? { type: "done", stop: v.stop, sessionUsd: v.sessionUsd, todayUsd: v.todayUsd, limitUsd: v.limitUsd }
        : null;
    case "error":
      return str(v.code, 40) ? { type: "error", code: v.code } : null;
    default:
      return null;
  }
}

/**
 * Splits an SSE buffer into complete frames' data. Returns the parsed events and what is left over (a partial frame).
 * Only `data:` lines are read; `event:` merely repeats the type.
 */
export function takeFrames(buffer: string): { events: ChatEvent[]; rest: string } {
  const events: ChatEvent[] = [];
  const normalized = buffer.replace(/\r\n/g, "\n");
  const frames = normalized.split("\n\n");
  const rest = frames.pop() ?? "";
  for (const frame of frames) {
    const data = frame
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).replace(/^ /, ""))
      .join("\n");
    if (!data) continue;
    try {
      const e = parseChatEvent(JSON.parse(data));
      if (e) events.push(e);
    } catch {
      continue;
    }
  }
  return { events, rest };
}

/** The write tools that answer with a ship-page link, and which kind. */
export function confirmKindOf(tool: string): "ship" | "share" | null {
  return tool === "ship" ? "ship" : tool === "share_preview" ? "share" : null;
}

export const ERROR_TEXT: Record<string, string> = {
  not_connected: "G.Host isn't connected to the factory.",
  conversation_gone: "This chat ended (15 minutes idle, or the service restarted). Start a new one; nothing was lost from GitHub.",
  busy: "G.Host is still answering. Wait for it to finish.",
  awaiting_confirmation: "Answer the pending confirmation first.",
  no_such_action: "That confirmation is no longer pending.",
  turn_cap: "This chat reached its message limit. Start a new one.",
  token_cap: "This chat reached its length limit. Start a new one.",
  daily_cap: "G.Host reached today's spending limit. It resets at midnight UTC.",
  session_cap: "This chat reached its spending limit. Start a new one.",
  budget_unreadable: "G.Host couldn't check today's spending, so it isn't answering. Try again shortly.",
  upstream: "Something upstream didn't answer. Try again.",
  offline: "You're offline.",
  access_expired: "Your Cloudflare Access session has ended. Reload to sign in.",
};

// ---- the screen's presentation rules, as data (chat.ts draws them) -------------------------------------------------

/** What an error offers besides its text: start a new chat, put the last message back, reload, or connect. */
export type ErrorAction = "new" | "retry" | "reload" | "connect" | null;

export function errorAction(code: string): ErrorAction {
  if (code === "conversation_gone" || code === "turn_cap" || code === "token_cap" || code === "session_cap") return "new";
  if (code === "upstream" || code === "offline" || code === "budget_unreadable") return "retry";
  if (code === "access_expired") return "reload";
  if (code === "not_connected") return "connect";
  return null;
}

/** Prompts the empty chat offers. Tapping one only fills the composer; the owner sends it. */
export const SUGGESTIONS: readonly string[] = ["What needs me today?", "Which pull requests are ready to ship?", "How is the factory doing?"];

const TOOL_NOUN: Record<string, string> = {
  inbox: "the inbox",
  item: "an item",
  products: "your products",
  status: "the factory's status",
  ship: "the ship page",
  share_preview: "the share page",
};

/** The one quiet line a tool call gets: "Checking the inbox" while it runs, "Checked the inbox" after. */
export function toolLine(name: string, state: "running" | "done" | "failed"): string {
  const noun = TOOL_NOUN[name];
  if (name === "ship" || name === "share_preview") return state === "running" ? `Asking for ${noun}` : state === "done" ? `Asked for ${noun}` : `Couldn't get ${noun}`;
  if (noun) return state === "running" ? `Checking ${noun}` : state === "done" ? `Checked ${noun}` : `Couldn't check ${noun}`;
  return state === "running" ? `Running ${name}` : state === "done" ? `Ran ${name}` : `${name}: refused or failed`;
}

/** Characters that don't show, or reorder or fake what shows: controls, format (incl. bidi and zero-width), separators. */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const SHORT_ESCAPE: Record<string, string> = { "\n": "\\n", "\r": "\\r", "\t": "\\t" };

/** Makes every invisible character visible: `\n`, `\r`, `\t`, or `\u{…}` in hex. */
export function revealInvisible(s: string): string {
  return s.replace(INVISIBLE, (c) => SHORT_ESCAPE[c] ?? `\\u{${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}}`);
}

/**
 * One argument's value for the confirm card, so what's shown is unambiguous: a string in double quotes (an empty or
 * all-space value, or trailing spaces, can be seen) with `\` and `"` escaped and every invisible character revealed, so
 * one value can't pose as several lines or hide reordered text; anything else as JSON, invisible characters revealed.
 */
export function showArg(v: unknown): string {
  if (typeof v === "string") return `"${revealInvisible(v.replace(/\\/g, "\\\\").replace(/"/g, '\\"'))}"`;
  return revealInvisible(JSON.stringify(v) ?? String(v));
}

/** The confirm card's rows: every argument, in the order the backend sent them, each value shown with showArg. */
export function argRows(args: Record<string, unknown>): Array<{ key: string; value: string }> {
  return Object.entries(args).map(([key, v]) => ({ key: revealInvisible(key), value: showArg(v) }));
}

/**
 * Runs async tasks one after another. `onBusy(true)` when the first is queued, `onBusy(false)` once the last is done,
 * whether tasks succeed or throw.
 */
export function serialRunner(onBusy: (busy: boolean) => void): (task: () => Promise<void>) => Promise<void> {
  let tail: Promise<void> = Promise.resolve();
  let queued = 0;
  return (task) => {
    if (queued++ === 0) onBusy(true);
    const run = tail
      .then(task)
      .catch(() => undefined)
      .finally(() => {
        if (--queued === 0) onBusy(false);
      });
    tail = run;
    return run;
  };
}

const usd = (n: number) => `$${n.toFixed(2)}`;

/** The header's spend line: the day's spend against the cap once a turn has reported it, the cap alone before. */
export function spendLine(s: { limitUsd: number; todayUsd?: number | null; sessionUsd?: number }): { text: string; high: boolean } {
  if (typeof s.todayUsd === "number") return { text: `${usd(s.todayUsd)} of ${usd(s.limitUsd)} today`, high: s.limitUsd > 0 && s.todayUsd >= 0.8 * s.limitUsd };
  if (typeof s.sessionUsd === "number") return { text: `${usd(s.sessionUsd)} this chat, ${usd(s.limitUsd)} a day`, high: false };
  return { text: `Up to ${usd(s.limitUsd)} a day`, high: false };
}

/** Whether the log is close enough to the bottom that new content should keep it there. */
export function nearBottom(scrollTop: number, scrollHeight: number, clientHeight: number, slack = 96): boolean {
  return scrollHeight - (scrollTop + clientHeight) <= slack;
}

/** Whether the composer's text can be sent now. */
export function canSend(text: string, busy: boolean, awaitingConfirm: boolean): boolean {
  return !busy && !awaitingConfirm && text.trim().length > 0;
}
