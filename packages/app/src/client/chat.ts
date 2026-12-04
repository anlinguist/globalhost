// The Chat screen (ADR-0024), the app's home: a conversation with Ghost, served by globalhost-ghost behind the app
// Worker's /api/ghost/*. Behind the Worker's GHOST_CHAT flag: while it is off, /api/ghost/session answers 404 and this
// screen says chat is off (the Inbox and Settings still work from the header).
//
// What the owner sees, and how:
//   - Ghost's own text in the app's markdown subset (chat-blocks.ts): no links, so nothing it repeats is clickable.
//   - Every tool call is one quiet line that opens to its result. Results stay in a labelled box: they hold other
//     people's words.
//   - A write appears as a card with exactly what will happen, the action and every argument; nothing happens until
//     Confirm. A ship or share then opens the ship page, where the passkey confirms it, as everywhere else in the app.
//   - A preference Ghost wants to remember appears as a before/after list to keep or discard.
//   - Suggested prompts only fill the composer. Nothing is sent without the owner pressing Send.
//   - Conversations are saved by the backend: the Chats sheet (app.ts) lists them; one opens here to read or continue.
//     A saved card is history, without buttons: a pending action doesn't survive in the backend, so a saved
//     confirmation shows as expired (guest emails in it come back masked), and a saved ship link never becomes a button.
// The screen fills the visual viewport (html.chat-mode, styles in chat.css): the log scrolls, the composer stays above
// the iOS keyboard and the home indicator.
import { MCP_AUTHORIZE } from "./api.js";
import { formatSize, shortName } from "./attachments.js";
import { assistantText, argList, toolResult } from "./chat-blocks.js";
import {
  canSend,
  confirmKindOf,
  ERROR_TEXT,
  confirmExpired,
  errorAction,
  FILES_ONLY_MESSAGE,
  nearBottom,
  pendingConfirmOf,
  serialRunner,
  SUGGESTIONS,
  takeFrames,
  toolLine,
  type AttachmentMeta,
  type ChatEvent,
  type HistoryItem,
} from "./chat-model.js";
import { Composer, KIND_LABEL, type Attached } from "./composer.js";
import { attachmentUrl, getConversation, ghostSession, post } from "./ghost-api.js";
import { icon } from "./icons.js";
import { findConfirmLink } from "./links.js";
import type { MiniDocument } from "./render.js";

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

// ---- the viewport: the screen is exactly the visual viewport, so the iOS keyboard never covers the composer --------

let viewportTracked = false;
function trackViewport(): void {
  if (viewportTracked) return;
  viewportTracked = true;
  const root = document.documentElement;
  const vv = window.visualViewport;
  const update = () => {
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
  update();
}

// ---- state for the open conversation ---------------------------------------------------------------------------------

let conversation: string | undefined;
let busy = false;
let awaiting = false;
/** The next Ghost block starts a turn: it gets the sender line. */
let turnStart = true;
/** Keep the log pinned to the bottom as content arrives (the owner hasn't scrolled up). */
let stick = true;
let lastSent = "";
/** The running stream's abort, for Stop. */
let abort: AbortController | null = null;
/** blob: URLs of images sent in this conversation, revoked when it's cleared. */
let sentUrls: string[] = [];
const busyListeners: Array<(busy: boolean) => void> = [];

const log = el("div", "chat-log");
log.setAttribute("role", "log");
log.setAttribute("aria-label", "Conversation");
const thread = el("div", "chat-thread");
const toolLines = new Map<string, { box: HTMLDetailsElement; label: HTMLElement }>();
const working = el("div", "chat-working");
const jump = el("button", "chat-jump");
const dropHint = el("div", "drop-hint");
const composer = new Composer({ submit: () => submit(), stop: () => stopTurn(), changed: () => refreshComposer() });

/** Called with true while Ghost is answering, false when done (the header's New chat waits for it). */
export function onBusy(listener: (busy: boolean) => void): void {
  busyListeners.push(listener);
}

/** The conversation showing now, if it has one yet. */
export const currentConversation = (): string | undefined => conversation;

/** Whether Ghost is answering now (in the conversation showing). */
export const isBusy = (): boolean => busy;

function toBottom(smooth: boolean): void {
  log.scrollTo({ top: log.scrollHeight, behavior: smooth && !reducedMotion() ? "smooth" : "auto" });
}

function append(node: Node, ghost = true): void {
  if (ghost && turnStart) {
    turnStart = false;
    const who = el("div", "chat-who");
    who.append(mark(18), el("span", undefined, "Ghost"));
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
  if (on) {
    // Its own turn line if nothing of Ghost's has come yet this turn.
    working.classList.toggle("first", turnStart);
    thread.append(working);
    if (stick) toBottom(true);
  }
  for (const l of busyListeners) l(on);
  refreshComposer();
}

function refreshComposer(): void {
  composer.setMode(busy, awaiting, canSend(composer.text(), busy, awaiting, composer.state()));
}

function fillComposer(text: string): void {
  composer.fill(text);
}

/**
 * One stream at a time: a Confirm pressed while the turn that asked for it is still streaming waits for that turn to
 * end, and the screen stays busy until the last queued stream is done.
 */
const queue = serialRunner((on) => {
  if (!on) working.remove();
  setBusy(on);
});

/** Takes an error event before the log does: true when the caller has shown it (a confirm card marking itself expired). */
type ErrorHook = (code: string) => boolean;

function stream(path: string, body: unknown | (() => unknown), onError?: ErrorHook): Promise<void> {
  return queue(() => streamOnce(path, typeof body === "function" ? (body as () => unknown)() : body, onError));
}

/** Streams one POST's events into the log. Stop aborts it. */
async function streamOnce(path: string, body: unknown, onError?: ErrorHook): Promise<void> {
  const ctl = new AbortController();
  abort = ctl;
  const r = await post(path, body, ctl.signal);
  try {
    if (ctl.signal.aborted) return void showError("stopped");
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
      for (const e of events) if (!(e.type === "error" && onError?.(e.code))) handle(e);
    }
  } catch {
    showError(ctl.signal.aborted ? "stopped" : "upstream");
  } finally {
    if (abort === ctl) abort = null;
  }
}

function stopTurn(): void {
  abort?.abort();
}

function showError(code: string): void {
  const box = el("div", "chat-error");
  box.append(el("p", undefined, ERROR_TEXT[code] ?? ERROR_TEXT.upstream!));
  const act = errorAction(code);
  if (act === "new") box.append(button("Start a new chat", () => newChat(), "btn quiet small"));
  else if (act === "retry" && lastSent) box.append(button("Put my message back", () => fillComposer(lastSent), "btn quiet small"));
  else if (act === "reload") box.append(button("Reload", () => location.reload(), "btn quiet small"));
  else if (act === "connect") box.append(connectButton("Connect Ghost", "btn quiet small"));
  if (code === "stopped") box.classList.add("quiet");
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

function warningNote(text: string): HTMLElement {
  const p = el("p", "chat-warning");
  p.setAttribute("role", "note");
  p.append(el("strong", undefined, "Heads up. "), document.createTextNode(text));
  return p;
}

const EXPIRED = "Expired. Ask Ghost again if it's still needed.";

function confirmCard(e: Extract<ChatEvent, { type: "confirm" }>, live = true): HTMLElement {
  const card = el("section", "chat-card chat-confirm");
  card.setAttribute("aria-label", "Confirm an action");
  const what = el("p", "chat-card-lead", e.summary);
  const foot = el("div", "chat-card-actions");
  // The backend's caution (attachments in a conversation that writes to a public repo), above the details.
  const warn = e.warning ? [warningNote(e.warning)] : [];
  if (!live) {
    // A saved card: what was asked, never a button. (The one pending card a saved chat still waits on is offered live by
    // openConversation and recoverPending, not here.)
    card.classList.add("answered");
    const outcome = e.state === "approved" ? "Confirmed" : e.state === "declined" ? "Cancelled" : EXPIRED;
    foot.append(el("p", "chat-card-done muted", outcome));
    card.append(what, ...warn, asNode(argList(mdoc, e.tool, e.args)), foot);
    return card;
  }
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
    // Queued behind the turn still streaming, if any; the conversation is read when it actually runs. If the backend
    // has nothing to act on, the card says Expired (the chat can go on); if a reply is still running, it opens again.
    void stream("/api/ghost/confirm", () => ({ conversation, action: e.action, approve }), (code) => {
      if (confirmExpired(code)) {
        foot.replaceChildren(el("p", "chat-card-done muted", EXPIRED));
        return true;
      }
      if (code === "busy") {
        foot.replaceChildren(no, yes);
        yes.disabled = false;
        no.disabled = false;
        card.classList.remove("answered");
        awaiting = true;
        refreshComposer();
      }
      return false;
    });
  };
  const yes = button("Confirm", () => settle(true));
  const no = button("Cancel", () => settle(false), "btn quiet");
  foot.append(no, yes);
  card.append(what, ...warn, asNode(argList(mdoc, e.tool, e.args)), foot);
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

function memoryCard(e: Extract<ChatEvent, { type: "memory" }>, live = true): HTMLElement {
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
  card.append(el("p", "chat-card-lead", `Remember this for ${e.repo}?`), list("Now", e.before), list("After", e.after), foot);
  if (!live) {
    foot.append(el("p", "chat-card-done muted", "From earlier in this chat"));
    return card;
  }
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
  return card;
}

function handle(e: ChatEvent, live = true): void {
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
      // A saved ship link may be stale: only a live answer gets the button.
      if (kind && link && live) append(handoffCard(kind, link.url));
      return;
    }
    case "confirm":
      return append(confirmCard(e, live));
    case "memory":
      return append(memoryCard(e, live));
    case "notice":
      return append(el("p", "chat-notice", e.text));
    case "done":
      // The turn's cost is the backend's to count; the screen doesn't show it (Settings will, later).
      return;
    case "error":
      if (!live) return;
      if (e.code === "conversation_gone") conversation = undefined;
      // The backend waits on a confirmation this screen never showed (Stop, then the turn asked): fetch it and offer it.
      if (e.code === "awaiting_confirmation" && conversation) return void recoverPending(conversation);
      return showError(e.code);
  }
}

function connectButton(label: string, cls = "btn primary"): HTMLButtonElement {
  const go = button(
    label,
    () => {
      go.disabled = true;
      void post("/api/ghost/connect", {}).then(async (r) => {
        const b = typeof r === "string" || !r.ok ? null : ((await r.json().catch(() => null)) as { authorizeUrl?: unknown } | null);
        const url = b && typeof b.authorizeUrl === "string" && b.authorizeUrl.startsWith(MCP_AUTHORIZE) ? b.authorizeUrl : null;
        if (url) location.assign(url);
        else go.disabled = false;
      });
    },
    cls,
  );
  return go;
}

function emptyState(): HTMLElement {
  const box = el("div", "chat-empty");
  box.append(
    mark(40),
    el("h2", "chat-empty-title", "Ask about your products"),
    el("p", "chat-empty-note", "Ghost reads the factory's inbox and items. Anything that changes GitHub waits for you to confirm it here."),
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

// ---- the owner's messages, with their attachments ---------------------------------------------------------------------

interface ShownFile {
  name: string;
  type: string;
  size: number;
  /** Where an image's thumbnail comes from: the local preview, or the backend's copy. */
  src: string | null;
}

function fileList(files: ShownFile[]): HTMLElement {
  const box = el("ul", "owner-files");
  box.setAttribute("aria-label", "Attachments");
  for (const f of files) {
    const li = el("li");
    if (f.type.startsWith("image/") && f.src) {
      li.className = "owner-thumb";
      const img = el("img");
      img.src = f.src;
      img.alt = `Image: ${shortName(f.name)}`;
      img.loading = "lazy";
      img.decoding = "async";
      li.append(img);
    } else {
      li.className = "owner-chip";
      const glyph = el("span", "att-glyph");
      glyph.append(icon("file", 18));
      const info = el("span", "att-info");
      info.append(el("span", "att-name", shortName(f.name)), el("span", "att-meta", `${KIND_LABEL[f.type] ?? (f.type.startsWith("image/") ? "Image" : "File")}, ${formatSize(f.size)}`));
      li.append(glyph, info);
    }
    box.append(li);
  }
  return box;
}

function ownerMessage(text: string, files: ShownFile[]): HTMLElement {
  const mine = el("div", "chat-owner");
  if (files.length) mine.append(fileList(files));
  if (text) mine.append(el("p", "owner-text", text));
  return mine;
}

const fromSaved = (a: AttachmentMeta): ShownFile => ({ name: a.name, type: a.type, size: a.size, src: attachmentUrl(a.id) });
const fromSent = (a: Attached): ShownFile => ({ name: a.name, type: a.type, size: a.file.size, src: a.url ?? (a.meta ? attachmentUrl(a.meta.id) : null) });

function submit(): void {
  const text = composer.text().trim();
  if (!canSend(text, busy, awaiting, composer.state())) return;
  lastSent = text;
  const files = composer.take();
  for (const f of files) if (f.url) sentUrls.push(f.url);
  thread.querySelector(".chat-empty")?.remove();
  append(ownerMessage(text, files.map(fromSent)), false);
  turnStart = true;
  stick = true;
  jump.hidden = true;
  toBottom(true);
  const ids = files.map((f) => f.meta!.id);
  // The backend needs some text; files sent on their own go with a short default line.
  void stream("/api/ghost/chat", { ...(conversation ? { conversation } : {}), message: text || FILES_ONLY_MESSAGE, ...(ids.length ? { attachments: ids } : {}) });
}

/** Shows the confirmation the backend is waiting on, live, read back from the saved conversation. */
async function recoverPending(id: string): Promise<void> {
  const c = await getConversation(id);
  if (conversation !== id) return; // the owner moved on
  const pending = typeof c === "string" ? null : pendingConfirmOf(c.items);
  if (!pending) return showError("awaiting_confirmation");
  const box = el("div", "chat-error quiet");
  box.append(el("p", undefined, "Ghost is waiting for your answer to this first. Confirm or cancel it, then send your message again."));
  if (lastSent) box.append(button("Put my message back", () => fillComposer(lastSent), "btn quiet small"));
  box.append(button("Start a new chat", () => newChat(), "btn quiet small"));
  append(box);
  append(confirmCard(pending, true));
  stick = true;
  toBottom(true);
}

// ---- conversations: new, open a saved one ------------------------------------------------------------------------------

function clear(): void {
  conversation = undefined;
  awaiting = false;
  turnStart = true;
  stick = true;
  jump.hidden = true;
  toolLines.clear();
  for (const u of sentUrls) URL.revokeObjectURL(u);
  sentUrls = [];
}

/** Starts a fresh conversation. The one showing stays saved in Chats. Not while Ghost is answering. */
export function newChat(): void {
  if (busy) return;
  clear();
  thread.replaceChildren(emptyState());
  refreshComposer();
  composer.input.focus({ preventScroll: true });
}

/** Opens a saved conversation to read or continue. Resolves false if it couldn't be loaded (the screen says why). */
export async function openConversation(id: string): Promise<"ok" | "gone" | "busy" | "failed"> {
  if (busy) return "busy";
  const c = await getConversation(id);
  if (busy) return "busy";
  if (c === "gone") return "gone";
  if (typeof c === "string") return "failed";
  clear();
  conversation = c.id;
  thread.replaceChildren();
  // The confirmation it still waits on, if any, is offered live; every other card is history.
  const pending = pendingConfirmOf(c.items);
  for (const item of c.items as HistoryItem[]) {
    if (item.type === "owner") {
      append(ownerMessage(item.text, item.attachments.map(fromSaved)), false);
      turnStart = true;
    } else if (item === pending) append(confirmCard(item, true));
    else handle(item, false);
  }
  if (c.items.length === 0) thread.append(emptyState());
  turnStart = true;
  refreshComposer();
  toBottom(false);
  return "ok";
}

// ---- the screen ------------------------------------------------------------------------------------------------------

let wired = false;
function wire(root: HTMLElement): void {
  if (wired) return;
  wired = true;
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

  // Files dropped anywhere on the chat (desktop) are attached like picked ones.
  dropHint.append(el("span", undefined, "Drop to attach"));
  dropHint.hidden = true;
  let depth = 0;
  const hasFiles = (e: DragEvent) => !!e.dataTransfer && [...e.dataTransfer.types].includes("Files");
  root.addEventListener("dragenter", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth++;
    dropHint.hidden = false;
  });
  root.addEventListener("dragover", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer!.dropEffect = "copy";
  });
  root.addEventListener("dragleave", (e) => {
    if (!hasFiles(e)) return;
    if (--depth <= 0) {
      depth = 0;
      dropHint.hidden = true;
    }
  });
  root.addEventListener("drop", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    dropHint.hidden = true;
    composer.addFiles([...(e.dataTransfer?.files ?? [])]);
    composer.input.focus();
  });
}

let drawing = 0;

/** Renders the Chat screen into `root` (the page's main element), once its backend has answered. */
export async function renderChat(root: HTMLElement): Promise<void> {
  // A newer render (Try again, a reconnect) replaces this one: whatever finishes later must not draw over it.
  const mine = ++drawing;
  const s = await ghostSession();
  if (mine !== drawing) return;
  const panel = (lead: string, ...rest: Node[]) => {
    const p = el("div", "chat-off");
    p.append(mark(40), el("p", "lead", lead), ...rest);
    root.replaceChildren(p);
  };
  if (s === "off") return panel("Chat is off.", el("p", "muted", "The Inbox and Settings are at the top."));
  if (typeof s === "string") return panel(ERROR_TEXT[s] ?? "Ghost's service didn't answer.", button("Try again", () => void renderChat(root)));
  if (!s.connected) {
    return panel(
      "Ghost's chat needs its own connection to the factory.",
      el("p", "muted", "It opens the globalhost MCP server: approve with your passkey there. The chat's backend keeps the connection; this browser and the model never see it."),
      connectButton("Connect Ghost"),
    );
  }

  wire(root);
  trackViewport();
  log.replaceChildren(thread);
  const dock = el("div", "chat-dock");
  const inner = el("div", "chat-dock-inner");
  inner.append(composer.error, composer.root);
  dock.append(jump, inner);
  refreshComposer();
  root.replaceChildren(log, dock, dropHint);
  toBottom(false);
}
