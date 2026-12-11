// The Chat screen's data side (ADR-0024): the SSE frames globalhost-ghost streams through the app Worker, and the saved
// conversations and attachments it lists, checked field by field before the screen uses them. No DOM here, so it is
// tested directly.
import { TYPES } from "./attachments.js";
import { isBriefAction, type BriefActionId } from "./briefing.js";

export type ChatEvent =
  | { type: "conversation"; id: string }
  | { type: "text"; text: string }
  | { type: "tool"; call: string; name: string }
  | { type: "tool_result"; call: string; name: string; text: string; isError: boolean }
  | { type: "confirm"; action: string; tool: string; summary: string; args: Record<string, unknown>; warning?: string; state?: ConfirmState }
  | { type: "memory"; id: string; repo: string; before: string[]; after: string[] }
  | { type: "notice"; code: string; text: string }
  | { type: "done"; stop: string; sessionUsd: number; todayUsd: number | null; limitUsd: number }
  | { type: "brief"; repo: string; number: number; cached: boolean }
  | { type: "suggest"; action: BriefActionId }
  | { type: "shots"; repoId: string; pr: number; sha12: string; shots: ShotRef[] }
  | { type: "error"; code: string };

/** One preview screenshot under a briefing: its route (shown as plain text) and the file the app's shot route serves. */
export interface ShotRef {
  route: string;
  vp: "mobile" | "desktop";
  file: string;
  targeted: boolean;
}

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const str = (x: unknown, max: number): x is string => typeof x === "string" && x.length <= max;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const id = (x: unknown): x is string => typeof x === "string" && ID.test(x);
const strings = (x: unknown): x is string[] => Array.isArray(x) && x.length <= 50 && x.every((s) => str(s, 400));
const money = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && x >= 0 && x < 10_000;
const repoRef = (x: unknown): x is string => typeof x === "string" && /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(x) && !x.includes("..");
const num = (x: unknown): x is number => typeof x === "number" && Number.isInteger(x) && x >= 1 && x <= 9_999_999_999;

/** What a message with files and no text says to the model (the backend refuses an empty message). */
export const FILES_ONLY_MESSAGE = "Here are some files.";

/** A saved confirm card's outcome (history only). */
const CONFIRM_STATES = ["pending", "approved", "declined", "expired"] as const;
export type ConfirmState = (typeof CONFIRM_STATES)[number];

const SHOT_ROUTE = /^\/[A-Za-z0-9/_.~-]{0,100}$/;
const SHOT_FILE = /^(desktop|mobile)-[A-Za-z0-9-]{1,120}\.png$/;
export const MAX_SHOTS = 4;

/**
 * A briefing's screenshots, every field checked: they become an `<img src>` on this origin's shot route, so only
 * values that make exactly `/api/ghost/shot/<digits>/<digits>/<12 hex>/<plain png name>` pass; one bad entry drops all.
 */
function parseShots(v: Record<string, unknown>): ChatEvent | null {
  if (typeof v.repoId !== "string" || !/^[1-9][0-9]{0,19}$/.test(v.repoId)) return null;
  if (typeof v.pr !== "number" || !Number.isInteger(v.pr) || v.pr < 1 || v.pr > 9_999_999) return null;
  if (typeof v.sha12 !== "string" || !/^[0-9a-f]{12}$/.test(v.sha12)) return null;
  if (!Array.isArray(v.shots) || v.shots.length < 1 || v.shots.length > MAX_SHOTS) return null;
  const shots: ShotRef[] = [];
  for (const s of v.shots) {
    if (!isObject(s) || typeof s.route !== "string" || !SHOT_ROUTE.test(s.route) || s.route.includes("..") || s.route.includes("//")) return null;
    if ((s.vp !== "mobile" && s.vp !== "desktop") || typeof s.file !== "string" || !SHOT_FILE.test(s.file) || !s.file.startsWith(`${s.vp}-`)) return null;
    shots.push({ route: s.route, vp: s.vp, file: s.file, targeted: s.targeted === true });
  }
  return { type: "shots", repoId: v.repoId, pr: v.pr, sha12: v.sha12, shots };
}

/** Where the app's Worker serves one screenshot (same origin, so the CSP's img-src 'self' allows it). */
export function shotUrl(set: { repoId: string; pr: number; sha12: string }, shot: ShotRef): string {
  return `/api/ghost/shot/${set.repoId}/${set.pr}/${set.sha12}/${shot.file}`;
}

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
    case "confirm": {
      // The backend appends the warning to the summary too (". <warning>"); the card shows it once, on its own.
      if (!id(v.action) || !str(v.tool, 40) || !str(v.summary, 1000) || !isObject(v.args)) return null;
      const warning = str(v.warning, 300) && v.warning.trim() ? v.warning : undefined;
      const summary = warning && v.summary.endsWith(`. ${warning}`) ? v.summary.slice(0, -(warning.length + 2)) : v.summary;
      const state = typeof v.state === "string" && (CONFIRM_STATES as readonly string[]).includes(v.state) ? (v.state as ConfirmState) : undefined;
      return { type: "confirm", action: v.action, tool: v.tool, summary, args: v.args, ...(warning ? { warning } : {}), ...(state ? { state } : {}) };
    }
    case "memory":
      return id(v.id) && str(v.repo, 200) && strings(v.before) && strings(v.after) ? { type: "memory", id: v.id, repo: v.repo, before: v.before, after: v.after } : null;
    case "notice":
      return str(v.code, 40) && str(v.text, 400) ? { type: "notice", code: v.code, text: v.text } : null;
    case "done":
      return str(v.stop, 40) && money(v.sessionUsd) && (v.todayUsd === null || money(v.todayUsd)) && money(v.limitUsd)
        ? { type: "done", stop: v.stop, sessionUsd: v.sessionUsd, todayUsd: v.todayUsd, limitUsd: v.limitUsd }
        : null;
    case "brief":
      // Saved briefing markers carry no `cached`: they were fresh when they ran.
      return repoRef(v.repo) && num(v.number) ? { type: "brief", repo: v.repo, number: v.number, cached: v.cached === true } : null;
    case "suggest":
      // Only an id the app knows; whether it is highlighted is up to the buttons the app itself offers.
      return isBriefAction(v.action) ? { type: "suggest", action: v.action } : null;
    case "shots":
      return parseShots(v);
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
  stopped: "Stopped. Ghost may still finish that step on its side.",
  not_connected: "Ghost isn't connected to the factory.",
  conversation_gone: "This chat ended (15 minutes idle, or the service restarted). Start a new one; nothing was lost from GitHub.",
  busy: "Ghost is still answering. Wait for it to finish.",
  awaiting_confirmation: "Answer the pending confirmation first.",
  no_such_action: "That confirmation is no longer pending.",
  turn_cap: "This chat reached its message limit. Start a new one.",
  token_cap: "This chat reached its length limit. Start a new one.",
  daily_cap: "Ghost reached today's spending limit. It resets at midnight UTC.",
  session_cap: "This chat reached its spending limit. Start a new one.",
  budget_unreadable: "Ghost couldn't check today's spending, so it isn't answering. Try again shortly.",
  upstream: "Something upstream didn't answer. Try again.",
  offline: "You're offline.",
  off: "Chat is off.",
  access_expired: "Your Cloudflare Access session has ended. Reload to sign in.",
  attachment_unavailable: "An attachment in this chat is no longer available (attachments expire). Send your message again without it, or attach the file again.",
  attachments_over_budget: "Those images or PDFs would go over today's chat budget. Send fewer or smaller files, or try again tomorrow.",
  not_configured: "Ghost isn't set up for that product.",
  item_unavailable: "Ghost couldn't read that item.",
};

// ---- the screen's presentation rules, as data (chat.ts draws them) -------------------------------------------------

/** What an error offers besides its text: start a new chat, put the last message back, reload, or connect. */
export type ErrorAction = "new" | "retry" | "reload" | "connect" | null;

export function errorAction(code: string): ErrorAction {
  if (code === "conversation_gone" || code === "turn_cap" || code === "token_cap" || code === "session_cap" || code === "awaiting_confirmation") return "new";
  if (code === "upstream" || code === "offline" || code === "budget_unreadable" || code === "attachment_unavailable" || code === "attachments_over_budget") return "retry";
  if (code === "access_expired") return "reload";
  if (code === "not_connected") return "connect";
  return null;
}

const TOOL_NOUN: Record<string, string> = {
  inbox: "the inbox",
  item: "an item",
  products: "your products",
  status: "the factory's status",
  ship: "the ship page",
  share_preview: "the share page",
};

/** Tools with their own verb: [running, done, failed]. */
const TOOL_VERB: Record<string, [string, string, string]> = {
  read_file: ["Reading a file", "Read a file", "Couldn't read a file"],
  list_files: ["Listing a folder", "Listed a folder", "Couldn't list a folder"],
  search_code: ["Searching code", "Searched code", "Couldn't search code"],
  memory_read: ["Reading the product summary", "Read the product summary", "Couldn't read the product summary"],
  file_idea: ["Filing the idea", "Filed the idea", "Couldn't file the idea"],
};

/** The one quiet line a tool call gets: "Checking the inbox" while it runs, "Checked the inbox" after. */
export function toolLine(name: string, state: "running" | "done" | "failed"): string {
  if (Object.hasOwn(TOOL_VERB, name)) return TOOL_VERB[name]![state === "running" ? 0 : state === "done" ? 1 : 2];
  const noun = Object.hasOwn(TOOL_NOUN, name) ? TOOL_NOUN[name] : undefined;
  if (name === "ship" || name === "share_preview") return state === "running" ? `Asking for ${noun}` : state === "done" ? `Asked for ${noun}` : `Couldn't get ${noun}`;
  if (noun) return state === "running" ? `Checking ${noun}` : state === "done" ? `Checked ${noun}` : `Couldn't check ${noun}`;
  return state === "running" ? `Running ${name}` : state === "done" ? `Ran ${name}` : `${name} didn't run or failed`;
}

/** How a run of one tool reads in a group's line ("read 6 files", "searched code 3×"); n is how many calls. */
const GROUP_PHRASE: Record<string, (n: number) => string> = {
  read_file: (n) => `read ${n} ${n === 1 ? "file" : "files"}`,
  list_files: (n) => `listed ${n} ${n === 1 ? "folder" : "folders"}`,
  search_code: (n) => `searched code ${n}×`,
  item: (n) => `read ${n} ${n === 1 ? "item" : "items"}`,
  inbox: (n) => (n === 1 ? "checked the inbox" : `checked the inbox ${n}×`),
  products: (n) => (n === 1 ? "checked your products" : `checked your products ${n}×`),
  status: (n) => (n === 1 ? "checked the factory's status" : `checked the factory's status ${n}×`),
  memory_read: (n) => `read ${n} product ${n === 1 ? "summary" : "summaries"}`,
};

/**
 * The one line a run of consecutive tool calls collapses to (ADR-0030 amendment 2026-12-11): what was done, by kind,
 * in the order first seen ("Read 12 files · searched code 3×"), or "Ran 15 tools" past three kinds; failures counted
 * on their own so they stay visible while the group is closed.
 */
export function toolGroupLine(calls: ReadonlyArray<{ name: string; state: "running" | "done" | "failed" }>): { text: string; failed: number; running: number } {
  const counts = new Map<string, number>();
  for (const c of calls) counts.set(c.name, (counts.get(c.name) ?? 0) + 1);
  const parts = [...counts].map(([name, n]) => ((Object.hasOwn(GROUP_PHRASE, name) ? GROUP_PHRASE[name] : undefined) ?? ((k: number) => (k === 1 ? `ran ${name}` : `ran ${name} ${k}×`)))(n));
  const said = parts.length > 3 ? `ran ${calls.length} tools` : parts.join(" · ");
  return { text: said.charAt(0).toUpperCase() + said.slice(1), failed: calls.filter((c) => c.state === "failed").length, running: calls.filter((c) => c.state === "running").length };
}

/**
 * The issue a successful `file_idea` opened, read from the factory's own answer ("Opened issue owner/repo#12 (…)"),
 * checked against the MCP server's repo and number patterns; anything else is null (no buttons).
 */
export function filedIssueOf(text: string): { repo: string; number: number } | null {
  const m = /^Opened issue ([A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100})#([1-9][0-9]{0,9})[ .(]/.exec(text);
  if (!m || m[1]!.split("/")[1]!.startsWith(".") || m[1]!.includes("..")) return null;
  return { repo: m[1]!, number: Number(m[2]) };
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

/** Whether the log is close enough to the bottom that new content should keep it there. */
export function nearBottom(scrollTop: number, scrollHeight: number, clientHeight: number, slack = 96): boolean {
  return scrollHeight - (scrollTop + clientHeight) <= slack;
}

/** Where the composer's attachments stand: how many are uploaded, still uploading, or failed. */
export interface AttachmentState {
  ready: number;
  uploading: number;
  failed: number;
}

const NONE: AttachmentState = { ready: 0, uploading: 0, failed: 0 };

/**
 * Whether the composer can be sent now: text or at least one uploaded attachment, nothing still uploading or failed (the
 * owner removes or retries those first), and never while answering or while a confirmation waits.
 */
export function canSend(text: string, busy: boolean, awaitingConfirm: boolean, files: AttachmentState = NONE): boolean {
  if (busy || awaitingConfirm || files.uploading > 0 || files.failed > 0) return false;
  return text.trim().length > 0 || files.ready > 0;
}

// ---- saved conversations and attachments (GET /api/ghost/conversations, /conversations/:id, POST /attachments) ------

export interface AttachmentMeta {
  id: string;
  name: string;
  type: string;
  size: number;
}

export interface ConversationSummary {
  id: string;
  title: string;
  /** Milliseconds since the epoch. */
  updatedAt: number;
  preview: string;
  /** What it's about: the project it started under, or a briefing's repo. Absent for older ones (shown under All). */
  project?: { label: string; repos: string[] };
}

const PROJECT_LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
function parseProject(v: unknown): { label: string; repos: string[] } | undefined {
  if (!isObject(v) || typeof v.label !== "string" || !PROJECT_LABEL.test(v.label) || !Array.isArray(v.repos) || v.repos.length < 1 || v.repos.length > 20) return undefined;
  return v.repos.every(repoRef) ? { label: v.label, repos: [...v.repos] } : undefined;
}

/**
 * The body of `POST /api/ghost/chat`. The owner's text goes in `message` exactly as typed; the picked project is its
 * own field, sent only to start a conversation, and the backend writes what the model is told about it.
 */
export function chatBody(conversation: string | undefined, message: string, attachments: readonly string[], project: { label: string; repos: string[] } | null): Record<string, unknown> {
  return {
    ...(conversation ? { conversation } : project ? { project: { label: project.label, repos: [...project.repos] } } : {}),
    message,
    ...(attachments.length ? { attachments: [...attachments] } : {}),
  };
}

/** One saved item: what the stream emitted, plus the owner's own messages (with their attachments). */
export type HistoryItem = ChatEvent | { type: "owner"; text: string; attachments: AttachmentMeta[] };

export interface Conversation {
  id: string;
  title: string;
  updatedAt: number;
  items: HistoryItem[];
  /** The inbox item it briefs, if it is an item's conversation. */
  subject?: { repo: string; number: number };
}

/** A time as milliseconds: a number in seconds or milliseconds, or an ISO date string. */
function time(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return v < 1e12 ? v * 1000 : v;
  if (typeof v === "string" && v.length <= 40) {
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : t;
  }
  return null;
}

export function parseAttachment(v: unknown): AttachmentMeta | null {
  if (!isObject(v) || !id(v.id) || !str(v.name, 255) || typeof v.type !== "string" || !Object.hasOwn(TYPES, v.type)) return null;
  if (typeof v.size !== "number" || !Number.isInteger(v.size) || v.size < 0 || v.size > 10 * 1024 * 1024) return null;
  return { id: v.id, name: v.name, type: v.type, size: v.size };
}

export function parseConversationList(v: unknown): ConversationSummary[] | null {
  if (!isObject(v) || !Array.isArray(v.conversations)) return null;
  const out: ConversationSummary[] = [];
  for (const c of v.conversations.slice(0, 500)) {
    if (!isObject(c) || !id(c.id)) continue;
    const updatedAt = time(c.updatedAt);
    if (updatedAt === null) continue;
    const project = parseProject(c.project);
    out.push({ id: c.id, title: str(c.title, 200) && c.title.trim() ? c.title : "Untitled chat", updatedAt, preview: str(c.preview, 400) ? c.preview : "", ...(project ? { project } : {}) });
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

/** An owner message as stored (`{type:"owner", text, attachments, at}`): any malformed attachment is dropped. */
function parseOwner(v: Record<string, unknown>): HistoryItem | null {
  if (!str(v.text, 100_000)) return null;
  const attachments = Array.isArray(v.attachments) ? v.attachments.slice(0, 10).map(parseAttachment).filter((a): a is AttachmentMeta => a !== null) : [];
  return { type: "owner", text: v.text, attachments };
}

/**
 * The confirmation a saved conversation is still waiting on: the last confirm card, if its state is "pending". The
 * backend holds its single-use action while the session lives, so the card is offered live again (Stop, a reload, or
 * another device can lose the card the stream showed). An earlier pending card behind a later one is not offered.
 */
export function pendingConfirmOf(items: readonly HistoryItem[]): Extract<ChatEvent, { type: "confirm" }> | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (it.type === "confirm") return it.state === "pending" ? it : null;
  }
  return null;
}

/**
 * A Confirm or Cancel the backend answered this way found nothing to act on: the session ended (the chat itself can
 * still be continued, resumed with the write expired) or the action was answered already. The card shows Expired.
 */
export const confirmExpired = (code: string): boolean => code === "no_such_action" || code === "conversation_gone";

export function parseConversation(v: unknown): Conversation | null {
  if (!isObject(v) || !id(v.id) || !Array.isArray(v.items)) return null;
  const items: HistoryItem[] = [];
  for (const raw of v.items.slice(0, 2000)) {
    const item = isObject(raw) && raw.type === "owner" ? parseOwner(raw) : parseChatEvent(raw);
    if (item) items.push(item);
  }
  const s = isObject(v.subject) && repoRef(v.subject.repo) && num(v.subject.number) ? { repo: v.subject.repo, number: v.subject.number } : undefined;
  return { id: v.id, title: str(v.title, 200) && v.title.trim() ? v.title : "Untitled chat", updatedAt: time(v.updatedAt) ?? 0, items, ...(s ? { subject: s } : {}) };
}

/** The history list's sections, newest first: Today, Yesterday, Previous 7 days, Older. Empty sections are left out. */
export function historySections(list: readonly ConversationSummary[], now = Date.now()): Array<{ title: string; items: ConversationSummary[] }> {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const today = start.getTime();
  const day = 24 * 60 * 60 * 1000;
  const sections = [
    { title: "Today", from: today, items: [] as ConversationSummary[] },
    { title: "Yesterday", from: today - day, items: [] as ConversationSummary[] },
    { title: "Previous 7 days", from: today - 7 * day, items: [] as ConversationSummary[] },
    { title: "Older", from: -Infinity, items: [] as ConversationSummary[] },
  ];
  for (const c of list) sections.find((s) => c.updatedAt >= s.from)!.items.push(c);
  return sections.filter((s) => s.items.length > 0).map(({ title, items }) => ({ title, items }));
}

/**
 * The button Ghost recommended in the latest briefing: the last `suggest` after the last `brief` marker, and only if it
 * is one of the buttons the app offers now (`offered`, from the item's state). Anything else highlights nothing.
 */
export function suggestionOf(items: readonly HistoryItem[], offered: readonly BriefActionId[]): BriefActionId | null {
  let start = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i]!.type === "brief") {
      start = i;
      break;
    }
  }
  for (let i = items.length - 1; i >= start; i--) {
    const it = items[i]!;
    if (it.type === "suggest") return offered.includes(it.action) ? it.action : null;
  }
  return null;
}

/** The composer's hint. In an item's conversation the chat is the steer: a reply can change the work, or ask about it. */
export function composerPlaceholder(awaiting: boolean, itemBound: boolean, project: string | null = null): string {
  if (awaiting) return "Answer the card above first";
  if (itemBound) return "Reply to steer or ask…";
  // A new chat with a project picked (ADR-0030 amendment 2026-12-11): the message will be tied to it.
  return project ? `Message Ghost about ${project}` : "Message Ghost";
}
