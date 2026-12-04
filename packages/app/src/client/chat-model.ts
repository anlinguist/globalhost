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
  not_connected: "G.Host isn't connected to the factory. Connect below.",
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
