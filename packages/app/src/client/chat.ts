// The Chat screen (ADR-0024): a conversation with G.Host, served by globalhost-ghost behind the app Worker's
// /api/ghost/*. Behind the Worker's GHOST_CHAT flag: while it is off, /api/ghost/session answers 404, the header link
// stays hidden and this screen says chat is off.
//
// What the owner sees, and how:
//   - G.Host's own text in the app's markdown subset (chat-blocks.ts): no links, so nothing it repeats is clickable.
//   - Every tool call is one quiet line that opens to its result. Results stay in a labelled box: they hold other
//     people's words.
//   - A write appears as a card with exactly what will happen, the action and every argument; nothing happens until
//     Confirm. A ship or share then opens the ship page, where the passkey confirms it, as everywhere else in the app.
//   - A preference G.Host wants to remember appears as a before/after list to keep or discard.
//   - Suggested prompts only fill the composer. Nothing is sent without the owner pressing Send.
// The screen fills the visual viewport (html.chat-mode, styles in chat.css): the log scrolls, the composer stays above
// the iOS keyboard and the home indicator.
import { MCP_AUTHORIZE } from "./api.js";
import { assistantText, argList, toolResult } from "./chat-blocks.js";
import { canSend, confirmKindOf, ERROR_TEXT, errorAction, nearBottom, serialRunner, spendLine, SUGGESTIONS, takeFrames, toolLine, type ChatEvent } from "./chat-model.js";
import { findConfirmLink } from "./links.js";
import type { MiniDocument } from "./render.js";
import { parseRoute } from "./routes.js";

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

const mdoc = document as unknown as MiniDocument;
const asNode = (x: unknown) => x as HTMLElement;
const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/** The ghost mark, ink or paper by color scheme (styles.css .mark-ink/.mark-paper). Decorative. */
function mark(size: number): HTMLElement {
  const wrap = el("span", "chat-mark");
  for (const [cls, src] of [
    ["mark mark-ink", "/mark-ink.svg"],
    ["mark mark-paper", "/mark-paper.svg"],
  ] as const) {
    const img = el("img", cls);
    img.src = src;
    img.alt = "";
    img.width = size;
    img.height = size;
    wrap.append(img);
  }
  return wrap;
}

/** The send button's up arrow, drawn in CSS (chat.css .chat-arrow). */
function arrow(): HTMLElement {
  const a = el("span", "chat-arrow");
  a.setAttribute("aria-hidden", "true");
  return a;
}

// ---- the viewport: the screen is exactly the visual viewport, so the iOS keyboard never covers the composer --------

let viewportTracked = false;
function trackViewport(): void {
  if (viewportTracked) return;
  viewportTracked = true;
  const root = document.documentElement;
  const vv = window.visualViewport;
  const update = () => {
    if (!root.classList.contains("chat-mode")) return;
    const h = vv ? vv.height : window.innerHeight;
    root.style.setProperty("--chat-h", `${Math.round(h)}px`);
    root.style.setProperty("--chat-top", `${Math.round(vv ? vv.offsetTop : 0)}px`);
    // The keyboard is up when the visual viewport is much shorter than the window: the home-indicator inset then
    // sits under the keyboard, so the composer drops it.
    root.classList.toggle("chat-keyboard", window.innerHeight - h > 120);
    if (stick) toBottom(false);
  };
  vv?.addEventListener("resize", update);
  vv?.addEventListener("scroll", update);
  window.addEventListener("resize", update);
  window.addEventListener("hashchange", update);
  update();
  enterChatViewport = update;
}
let enterChatViewport: () => void = () => undefined;

// ---- state for the screen's lifetime (a reload starts a new chat; GitHub is the record) --------------------------------

let conversation: string | undefined;
let busy = false;
let awaiting = false;
/** The next G.Host block starts a turn: it gets the sender line. */
let turnStart = true;
/** Keep the log pinned to the bottom as content arrives (the owner hasn't scrolled up). */
let stick = true;
let lastSent = "";
let limitUsd = 0;

const log = el("div", "chat-log");
log.setAttribute("role", "log");
log.setAttribute("aria-label", "Conversation");
const thread = el("div", "chat-thread");
const toolLines = new Map<string, { box: HTMLDetailsElement; label: HTMLElement }>();
const working = el("div", "chat-working");
const spend = el("p", "chat-spend");
const jump = el("button", "chat-jump");
const composer = el("textarea", "chat-input");
const send = el("button", "chat-send");
let freshButton: HTMLButtonElement | null = null;

function toBottom(smooth: boolean): void {
  log.scrollTo({ top: log.scrollHeight, behavior: smooth && !reducedMotion() ? "smooth" : "auto" });
}

function append(node: Node, ghost = true): void {
  if (ghost && turnStart) {
    turnStart = false;
    const who = el("div", "chat-who");
    who.append(mark(18), el("span", undefined, "G.Host"));
    thread.append(who);
  }
  thread.append(node);
  // The working line always comes last, and loses its own mark once the turn has a sender line.
  if (busy) {
    working.classList.toggle("first", turnStart);
    thread.append(working);
  }
  if (stick) toBottom(true);
  else jump.hidden = false;
}

function setBusy(on: boolean): void {
  busy = on;
  working.hidden = !on;
  log.setAttribute("aria-busy", String(on));
  if (freshButton) freshButton.disabled = on;
  if (on) {
    // Its own turn line if nothing of G.Host's has come yet this turn.
    working.classList.toggle("first", turnStart);
    thread.append(working);
    if (stick) toBottom(true);
  }
  refreshComposer();
}

function refreshComposer(): void {
  send.disabled = !canSend(composer.value, busy, awaiting);
  composer.placeholder = awaiting ? "Confirm or cancel the action above first" : "Message G.Host";
}

function growComposer(): void {
  // CSSOM (allowed under style-src 'self'): fit the text, up to the CSS max-height, then scroll inside.
  composer.style.height = "auto";
  composer.style.height = `${composer.scrollHeight}px`;
}

function fillComposer(text: string): void {
  composer.value = text;
  growComposer();
  refreshComposer();
  composer.focus();
  composer.setSelectionRange(text.length, text.length);
}

function updateSpend(s: { todayUsd?: number | null; sessionUsd?: number }): void {
  const line = spendLine({ limitUsd, ...s });
  spend.textContent = line.text;
  spend.classList.toggle("high", line.high);
}

/**
 * One stream at a time: a Confirm pressed while the turn that asked for it is still streaming waits for that turn to
 * end, and the screen stays busy until the last queued stream is done.
 */
const queue = serialRunner((on) => {
  if (!on) working.remove();
  setBusy(on);
});

function stream(path: string, body: unknown | (() => unknown)): Promise<void> {
  return queue(() => streamOnce(path, typeof body === "function" ? (body as () => unknown)() : body));
}

/** Streams one POST's events into the log. */
async function streamOnce(path: string, body: unknown): Promise<void> {
  const r = await post(path, body);
  try {
    if (typeof r === "string") return void showError(r);
    if (!r.ok || !r.body) return void showError("upstream");
    const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      if (buffer.length > 2_000_000) break;
      const { events, rest } = takeFrames(buffer);
      buffer = rest;
      for (const e of events) handle(e);
    }
  } catch {
    showError("upstream");
  }
}

function showError(code: string): void {
  const box = el("div", "chat-error");
  box.append(el("p", undefined, ERROR_TEXT[code] ?? ERROR_TEXT.upstream!));
  const act = errorAction(code);
  if (act === "new") box.append(button("Start a new chat", () => newChat(), "btn quiet small"));
  else if (act === "retry" && lastSent) box.append(button("Put my message back", () => fillComposer(lastSent), "btn quiet small"));
  else if (act === "reload") box.append(button("Reload", () => location.reload(), "btn quiet small"));
  else if (act === "connect") box.append(connectButton("Connect G.Host", "btn quiet small"));
  append(box);
}

/** A tool's quiet line: closed by default, opens to its result. */
function toolBox(call: string, name: string): { box: HTMLDetailsElement; label: HTMLElement } {
  const have = toolLines.get(call);
  if (have) return have;
  const box = el("details", "chat-tool running");
  const summary = el("summary");
  const label = el("span", "chat-tool-label", toolLine(name, "running"));
  summary.append(label);
  box.append(summary);
  const made = { box, label };
  toolLines.set(call, made);
  append(box);
  return made;
}

function confirmCard(e: Extract<ChatEvent, { type: "confirm" }>): HTMLElement {
  const card = el("section", "chat-card chat-confirm");
  card.setAttribute("aria-label", "Confirm an action");
  const what = el("p", "chat-card-lead", e.summary);
  const foot = el("div", "chat-card-actions");
  const settle = (approve: boolean) => {
    yes.disabled = true;
    no.disabled = true;
    awaiting = false;
    refreshComposer();
    card.classList.add("answered");
    if (!conversation) {
      // The chat ended under the card (or never started): nothing to confirm, and the composer is free again.
      foot.replaceChildren(el("p", "chat-card-done muted", "This chat ended. Nothing was done."));
      return;
    }
    foot.replaceChildren(el("p", approve ? "chat-card-done tone-act" : "chat-card-done muted", approve ? "Confirmed" : "Cancelled"));
    // Queued behind the turn still streaming, if any; the conversation is read when it actually runs.
    void stream("/api/ghost/confirm", () => ({ conversation, action: e.action, approve }));
  };
  const yes = button("Confirm", () => settle(true));
  const no = button("Cancel", () => settle(false), "btn quiet");
  foot.append(no, yes);
  card.append(what, asNode(argList(mdoc, e.tool, e.args)), foot);
  awaiting = true;
  refreshComposer();
  return card;
}

function handoffCard(kind: "ship" | "share", url: string): HTMLElement {
  const card = el("section", "chat-card chat-handoff");
  card.setAttribute("aria-label", kind === "ship" ? "Ship page" : "Share page");
  const a = el("a", "btn primary", kind === "ship" ? "Open the ship page" : "Open the share page");
  a.href = url;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  card.append(
    el("p", "chat-card-lead", kind === "ship" ? "Ready to ship" : "Ready to share"),
    el("p", "note", "Nothing has happened yet. Check what the page shows, then confirm there with your ship passkey."),
    a,
  );
  return card;
}

function memoryCard(e: Extract<ChatEvent, { type: "memory" }>): HTMLElement {
  const card = el("section", "chat-card chat-memory");
  card.setAttribute("aria-label", "Remember a preference");
  const list = (title: string, items: string[]) => {
    const box = el("div", "chat-diff");
    box.append(el("p", "chat-diff-title", title));
    const ul = el("ul");
    for (const i of items.length ? items : ["(nothing)"]) ul.append(el("li", undefined, i));
    box.append(ul);
    return box;
  };
  const foot = el("div", "chat-card-actions");
  const decide = (keep: boolean) => {
    keepBtn.disabled = true;
    dropBtn.disabled = true;
    if (!conversation) return;
    void post("/api/ghost/memory", { conversation, id: e.id, keep }).then(async (r) => {
      const result = typeof r === "string" ? r : ((await r.json().catch(() => null)) as { result?: string } | null)?.result;
      foot.replaceChildren(el("p", "chat-card-done muted", result === "kept" ? "Kept" : result === "dropped" ? "Not kept" : "Couldn't change the memory"));
    });
  };
  const keepBtn = button("Keep", () => decide(true));
  const dropBtn = button("Discard", () => decide(false), "btn quiet");
  foot.append(dropBtn, keepBtn);
  card.append(el("p", "chat-card-lead", `Remember this for ${e.repo}?`), list("Now", e.before), list("After", e.after), foot);
  return card;
}

function handle(e: ChatEvent): void {
  switch (e.type) {
    case "conversation":
      conversation = e.id;
      return;
    case "text":
      // The markdown subset, never links: what the model writes may echo other people's words (ADR-0024 §6). Links come
      // only from UI the app builds itself, such as the ship-page button below a ship result.
      return append(asNode(assistantText(mdoc, e.text)));
    case "tool":
      toolBox(e.call, e.name);
      return;
    case "tool_result": {
      const { box, label } = toolBox(e.call, e.name);
      box.classList.remove("running");
      box.classList.toggle("failed", e.isError);
      label.textContent = toolLine(e.name, e.isError ? "failed" : "done");
      // Inside its labelled box: a tool's output holds other people's words.
      box.append(asNode(toolResult(mdoc, e.name, e.text)));
      const kind = e.isError ? null : confirmKindOf(e.name);
      const link = kind ? findConfirmLink(e.text, kind) : null;
      if (kind && link) append(handoffCard(kind, link.url));
      return;
    }
    case "confirm":
      return append(confirmCard(e));
    case "memory":
      return append(memoryCard(e));
    case "notice":
      return append(el("p", "chat-notice", e.text));
    case "done":
      return updateSpend({ todayUsd: e.todayUsd, sessionUsd: e.sessionUsd });
    case "error":
      if (e.code === "conversation_gone") conversation = undefined;
      return showError(e.code);
  }
}

function connectButton(label: string, cls = "btn primary"): HTMLButtonElement {
  const go = button(label, () => {
    go.disabled = true;
    void post("/api/ghost/connect", {}).then(async (r) => {
      const b = typeof r === "string" || !r.ok ? null : ((await r.json().catch(() => null)) as { authorizeUrl?: unknown } | null);
      const url = b && typeof b.authorizeUrl === "string" && b.authorizeUrl.startsWith(MCP_AUTHORIZE) ? b.authorizeUrl : null;
      if (url) location.assign(url);
      else go.disabled = false;
    });
  }, cls);
  return go;
}

function emptyState(): HTMLElement {
  const box = el("div", "chat-empty");
  box.append(
    mark(44),
    el("h2", "chat-empty-title", "Ask G.Host about your products"),
    el("p", "chat-empty-note", "It reads the factory's inbox and items. Anything that changes GitHub waits for you to confirm it here."),
  );
  const list = el("ul", "chat-suggest");
  list.setAttribute("aria-label", "Suggestions");
  for (const s of SUGGESTIONS) {
    const li = el("li");
    li.append(button(s, () => fillComposer(s), "chat-suggestion"));
    list.append(li);
  }
  box.append(list);
  return box;
}

function newChat(): void {
  if (busy) return;
  if (conversation) void post("/api/ghost/end", { conversation });
  conversation = undefined;
  awaiting = false;
  turnStart = true;
  stick = true;
  jump.hidden = true;
  toolLines.clear();
  thread.replaceChildren(emptyState());
  refreshComposer();
}

function submit(): void {
  const text = composer.value.trim();
  if (!canSend(text, busy, awaiting)) return;
  lastSent = text;
  composer.value = "";
  growComposer();
  thread.querySelector(".chat-empty")?.remove();
  const mine = el("div", "chat-owner");
  mine.append(el("p", undefined, text));
  append(mine, false);
  turnStart = true;
  stick = true;
  jump.hidden = true;
  toBottom(true);
  void stream("/api/ghost/chat", { ...(conversation ? { conversation } : {}), message: text });
}

let wired = false;
function wire(): void {
  if (wired) return;
  wired = true;
  composer.rows = 1;
  composer.maxLength = 8000;
  composer.setAttribute("aria-label", "Message G.Host");
  composer.autocomplete = "off";
  composer.addEventListener("input", () => {
    growComposer();
    refreshComposer();
  });
  composer.addEventListener("keydown", (ev) => {
    // A hardware keyboard sends on Enter (Shift+Enter for a new line); on a phone, Return is a new line.
    if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing && matchMedia("(pointer: fine)").matches) {
      ev.preventDefault();
      submit();
    }
  });
  send.type = "button";
  send.setAttribute("aria-label", "Send");
  send.append(arrow());
  send.addEventListener("click", submit);
  jump.type = "button";
  jump.setAttribute("aria-label", "Jump to the latest message");
  jump.hidden = true;
  jump.addEventListener("click", () => {
    stick = true;
    jump.hidden = true;
    toBottom(true);
  });
  log.addEventListener(
    "scroll",
    () => {
      stick = nearBottom(log.scrollTop, log.scrollHeight, log.clientHeight);
      if (stick) jump.hidden = true;
    },
    { passive: true },
  );
  working.setAttribute("role", "status");
  const dots = el("span", "chat-dots");
  dots.setAttribute("aria-hidden", "true");
  dots.append(el("span"), el("span"), el("span"));
  working.append(mark(18), dots, el("span", "chat-working-text", "Working"));
  working.hidden = true;
  thread.append(emptyState());
}

/** Renders the Chat screen into `main`. */
export async function renderChat(show: (...children: Node[]) => void): Promise<void> {
  const title = el("h1", "title", "Chat");
  const s = await ghostSession();
  // The owner may have left while the session was being read: then this screen must not draw over the new one, nor
  // put the page into chat mode (route() clears it on every navigation).
  if (parseRoute(location.hash).screen !== "chat") return;
  if (s === "off") return show(title, el("p", "muted", "Chat is off."));
  if (typeof s === "string") {
    const err = el("div", "panel");
    err.append(el("p", "lead", ERROR_TEXT[s] ?? "G.Host's service didn't answer."), button("Try again", () => void renderChat(show)));
    return show(title, err);
  }
  if (!s.connected) {
    const card = el("div", "panel");
    card.append(
      el("p", "lead", "G.Host's chat needs its own connection to the factory."),
      el("p", "muted", "It opens the globalhost MCP server: approve with your passkey there. The chat's backend keeps the connection; this browser and the model never see it."),
      connectButton("Connect G.Host"),
    );
    return show(title, card);
  }

  limitUsd = s.limitUsd;
  wire();
  if (!spend.textContent) updateSpend({});
  document.documentElement.classList.add("chat-mode");
  trackViewport();
  enterChatViewport();

  const head = el("div", "chat-head");
  const titles = el("div", "chat-titles");
  titles.append(el("h1", "chat-title", "Chat"), spend);
  freshButton = button("New chat", () => newChat(), "chat-new");
  freshButton.disabled = busy;
  head.append(titles, freshButton);

  log.replaceChildren(thread);
  const dock = el("div", "chat-dock");
  const field = el("div", "chat-field");
  field.append(composer, send);
  dock.append(jump, field);
  refreshComposer();
  show(head, log, dock);
  toBottom(false);
}
