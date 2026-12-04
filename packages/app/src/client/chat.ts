// The Chat screen (ADR-0024): a conversation with G.Host, served by globalhost-ghost behind the app Worker's
// /api/ghost/*. Behind the Worker's GHOST_CHAT flag: while it is off, /api/ghost/session answers 404, the header link
// stays hidden and this screen says chat is off.
//
// What the owner sees, and how:
//   - G.Host's own text is plain text: no markdown, no links (it can repeat what a tool result said).
//   - Every tool call and its result is shown. Results are plain text in a fenced box: they hold other people's words.
//   - A write appears as a card with exactly what will happen; nothing happens until Confirm. A ship or share then
//     opens the ship page, where the passkey confirms it, as everywhere else in the app.
//   - A preference G.Host wants to remember appears as a before/after diff to keep or discard.
import { MCP_AUTHORIZE } from "./api.js";
import { confirmKindOf, ERROR_TEXT, takeFrames, type ChatEvent } from "./chat-model.js";
import { findConfirmLink } from "./links.js";

interface GhostSession {
  connected: boolean;
  limitUsd: number;
}

type Failure = "off" | "offline" | "access_expired" | "error";

async function request(path: string, init: RequestInit): Promise<Response | "offline" | "access_expired"> {
  try {
    const r = await fetch(path, { ...init, credentials: "same-origin", redirect: "manual", cache: "no-store" });
    if (r.type === "opaqueredirect" || (r.status >= 300 && r.status < 400) || r.status === 403) return "access_expired";
    return r;
  } catch {
    return "offline";
  }
}

const post = (path: string, body: unknown) => request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

async function ghostSession(): Promise<GhostSession | Failure> {
  const r = await request("/api/ghost/session", { method: "GET" });
  if (typeof r === "string") return r;
  if (r.status === 404) return "off";
  if (!r.ok) return "error";
  const b: unknown = await r.json().catch(() => null);
  if (typeof b !== "object" || b === null) return "error";
  const o = b as Record<string, unknown>;
  if (o.enabled !== true || typeof o.connected !== "boolean" || typeof o.limitUsd !== "number") return "error";
  return { connected: o.connected, limitUsd: o.limitUsd };
}

/** Shows the header's Chat link when the backend answers (the flag is on). */
export function initChatEntry(): void {
  const link = document.getElementById("chat-link");
  if (!link) return;
  void ghostSession().then((s) => {
    link.hidden = typeof s === "string";
  });
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function button(label: string, onClick: () => void, cls = "btn primary"): HTMLButtonElement {
  const b = el("button", cls, label);
  b.type = "button";
  b.addEventListener("click", onClick);
  return b;
}

// ---- state for the screen's lifetime (a reload starts a new chat; GitHub is the record) --------------------------------

let conversation: string | undefined;
let busy = false;
const log = el("div", "chat-log");
const toolBoxes = new Map<string, HTMLElement>();

const fmt = (usd: number) => `$${usd.toFixed(2)}`;

function append(node: Node): void {
  log.append(node);
  if (node instanceof HTMLElement) node.scrollIntoView({ block: "end", behavior: "smooth" });
}

function line(cls: string, text: string): HTMLElement {
  return el("p", cls, text);
}

/** Streams one POST's events into the log. */
async function stream(path: string, body: unknown, composer: HTMLTextAreaElement, send: HTMLButtonElement): Promise<void> {
  busy = true;
  send.disabled = true;
  const r = await post(path, body);
  try {
    if (typeof r === "string") return void append(line("chat-error", ERROR_TEXT[r] ?? ERROR_TEXT.upstream!));
    if (!r.ok || !r.body) return void append(line("chat-error", ERROR_TEXT.upstream!));
    const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      if (buffer.length > 2_000_000) break;
      const { events, rest } = takeFrames(buffer);
      buffer = rest;
      for (const e of events) handle(e, composer, send);
    }
  } catch {
    append(line("chat-error", ERROR_TEXT.upstream!));
  } finally {
    busy = false;
    send.disabled = false;
  }
}

function handle(e: ChatEvent, composer: HTMLTextAreaElement, send: HTMLButtonElement): void {
  switch (e.type) {
    case "conversation":
      conversation = e.id;
      return;
    case "text": {
      // Plain text, never links: what the model writes may echo other people's words (ADR-0024 §6). Links come only from
      // UI the app builds itself, such as the ship-page button below a ship result.
      const bubble = el("div", "chat-msg assistant");
      bubble.append(el("p", undefined, e.text));
      return append(bubble);
    }
    case "tool": {
      const box = el("details", "chat-tool");
      box.append(el("summary", "muted", `${e.name}…`));
      toolBoxes.set(e.call, box);
      return append(box);
    }
    case "tool_result": {
      let box = toolBoxes.get(e.call);
      if (!box) {
        box = el("details", "chat-tool");
        box.append(el("summary", "muted", e.name));
        append(box);
      }
      const summary = box.querySelector("summary");
      if (summary) summary.textContent = `${e.name}${e.isError ? " (refused or failed)" : ""}`;
      // Plain text, fenced: a tool's output holds other people's words.
      const pre = el("pre", "untrusted chat-tool-text", e.text);
      box.append(pre);
      const kind = e.isError ? null : confirmKindOf(e.name);
      const link = kind ? findConfirmLink(e.text, kind) : null;
      if (kind && link) {
        const a = el("a", "btn primary", kind === "ship" ? "Open the ship page" : "Open the share page");
        a.href = link.url;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        const card = el("div", "panel chat-card");
        card.append(line("note", "Nothing has happened yet. Check what the page shows, then confirm there with your ship passkey."), a);
        append(card);
      }
      return;
    }
    case "confirm": {
      const card = el("div", "panel chat-card");
      card.append(line("lead", e.summary), el("pre", "chat-args", JSON.stringify(e.args, null, 2)));
      const answer = (approve: boolean) => {
        yes.disabled = true;
        no.disabled = true;
        if (!conversation) return;
        void stream("/api/ghost/confirm", { conversation, action: e.action, approve }, composer, send);
      };
      const yes = button("Confirm", () => answer(true));
      const no = button("Decline", () => answer(false), "btn quiet");
      const row = el("div", "actions-more");
      row.append(yes, no);
      card.append(row);
      return append(card);
    }
    case "memory": {
      const card = el("div", "panel chat-card");
      card.append(line("lead", `Remember this for ${e.repo}?`));
      const list = (title: string, items: string[]) => {
        const box = el("div", "chat-diff");
        box.append(line("muted", title));
        const ul = el("ul");
        for (const i of items.length ? items : ["(none)"]) ul.append(el("li", undefined, i));
        box.append(ul);
        return box;
      };
      card.append(list("Now", e.before), list("After", e.after));
      const decide = (keep: boolean) => {
        keepBtn.disabled = true;
        dropBtn.disabled = true;
        if (!conversation) return;
        void post("/api/ghost/memory", { conversation, id: e.id, keep }).then(async (r) => {
          const result = typeof r === "string" ? r : ((await r.json().catch(() => null)) as { result?: string } | null)?.result;
          card.append(line("muted", result === "kept" ? "Kept." : result === "dropped" ? "Not kept." : "Couldn't change the memory."));
        });
      };
      const keepBtn = button("Keep", () => decide(true));
      const dropBtn = button("Discard", () => decide(false), "btn quiet");
      const row = el("div", "actions-more");
      row.append(keepBtn, dropBtn);
      card.append(row);
      return append(card);
    }
    case "notice":
      return append(line("chat-notice muted", e.text));
    case "done":
      return append(line("chat-cost muted", `This chat ${fmt(e.sessionUsd)}${e.todayUsd === null ? "" : ` · today ${fmt(e.todayUsd)} of ${fmt(e.limitUsd)}`}`));
    case "error":
      if (e.code === "conversation_gone") conversation = undefined;
      return append(line("chat-error", ERROR_TEXT[e.code] ?? ERROR_TEXT.upstream!));
  }
}

function connectPanel(): HTMLElement {
  const card = el("div", "panel");
  const go = button("Connect G.Host", () => {
    go.disabled = true;
    void post("/api/ghost/connect", {}).then(async (r) => {
      const b = typeof r === "string" || !r.ok ? null : ((await r.json().catch(() => null)) as { authorizeUrl?: unknown } | null);
      const url = b && typeof b.authorizeUrl === "string" && b.authorizeUrl.startsWith(MCP_AUTHORIZE) ? b.authorizeUrl : null;
      if (url) location.assign(url);
      else go.disabled = false;
    });
  });
  card.append(
    line("lead", "G.Host's chat needs its own connection to the factory."),
    line("muted", "It opens the globalhost MCP server: approve with your passkey there. The chat's backend keeps the connection; this browser and the model never see it."),
    go,
  );
  return card;
}

/** Renders the Chat screen into `main`. */
export async function renderChat(show: (...children: Node[]) => void): Promise<void> {
  const title = el("h1", "title", "Chat");
  const s = await ghostSession();
  if (s === "off") return show(title, line("muted", "Chat is off."));
  if (typeof s === "string") return show(title, line("chat-error", ERROR_TEXT[s] ?? ERROR_TEXT.upstream!));
  if (!s.connected) return show(title, connectPanel());

  const composer = el("textarea", "chat-input");
  composer.rows = 2;
  composer.maxLength = 8000;
  composer.placeholder = "Ask G.Host about your products";
  const send = button("Send", () => {
    const text = composer.value.trim();
    if (!text || busy) return;
    composer.value = "";
    const mine = el("div", "chat-msg owner");
    mine.append(el("p", undefined, text));
    append(mine);
    void stream("/api/ghost/chat", { ...(conversation ? { conversation } : {}), message: text }, composer, send);
  });
  const fresh = button(
    "New chat",
    () => {
      if (busy) return;
      if (conversation) void post("/api/ghost/end", { conversation });
      conversation = undefined;
      toolBoxes.clear();
      log.replaceChildren();
    },
    "btn quiet small",
  );
  const form = el("div", "chat-compose");
  form.append(composer, send);
  const head = el("div", "screen-head");
  head.append(title, fresh);
  show(head, log, form, line("muted chat-limit", `Spending limit: ${fmt(s.limitUsd)} a day.`));
}
