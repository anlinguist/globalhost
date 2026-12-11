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
//   - Conversations are saved by the backend: the Chats sheet (app.ts) lists them; one opens here to read or continue.
//     A saved card is history, without buttons: a pending action doesn't survive in the backend, so a saved
//     confirmation shows as expired (guest emails in it come back masked), and a saved ship link never becomes a button.
// The screen fills the visual viewport (html.chat-mode, styles in chat.css): the log scrolls, the composer stays above
// the iOS keyboard and the home indicator.
import { MCP_AUTHORIZE } from "./api.js";
import { formatSize, shortName } from "./attachments.js";
import { assistantText, argList, toolResult } from "./chat-blocks.js";
import { shotStrip } from "./shot-strip.js";
import { FALLBACK_DEFAULT, FALLBACK_REASON, type BriefActionId } from "./briefing.js";
import {
  canSend,
  chatBody,
  confirmKindOf,
  ERROR_TEXT,
  confirmExpired,
  errorAction,
  FILES_ONLY_MESSAGE,
  nearBottom,
  pendingConfirmOf,
  serialRunner,
  suggestionOf,
  shotUrl,
  takeFrames,
  filedIssueOf,
  toolGroupLine,
  toolLine,
  type AttachmentMeta,
  type ChatEvent,
  type HistoryItem,
} from "./chat-model.js";
import { Composer, KIND_LABEL, type Attached } from "./composer.js";
import type { ActionId, Item } from "./model.js";
import { isSettled, planStatus, planStatusView, remember, watchPlan, type PlanStatus, type PlanWatch } from "./plan-status.js";
import { Sheet } from "./sheet.js";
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
/** Whether the conversation showing is about one inbox item (its chip is up): there a reply can steer it. */
let itemBound = false;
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
  composer.setMode(busy, awaiting, canSend(composer.text(), busy, awaiting, composer.state()), itemBound, conversation === undefined && !brief ? (project?.label ?? null) : null);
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
    if (typeof r === "string") return void (onError?.(r) || showError(r));
    if (!r.ok || !r.body) {
      const code = r.status === 404 ? "off" : "upstream";
      return void (onError?.(code) || showError(code));
    }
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

/** A tool's quiet line: closed by default, opens to its result. Consecutive ones share a group (toolGroupLine). */
function toolBox(call: string, name: string): { box: HTMLDetailsElement; label: HTMLElement } {
  const have = toolLines.get(call);
  if (have) return have;
  const box = el("details", "chat-tool running");
  box.dataset.tool = name;
  box.dataset.state = "running";
  const summary = el("summary");
  const label = el("span", "chat-tool-label", toolLine(name, "running"));
  summary.append(label);
  box.append(summary);
  const made = { box, label };
  toolLines.set(call, made);
  // Right after another tool line (nothing of Ghost's or the owner's between), it joins that line's group.
  let prev = thread.lastElementChild;
  if (prev === working) prev = prev.previousElementSibling;
  if (prev instanceof HTMLDetailsElement && prev.classList.contains("chat-tools")) {
    prev.querySelector(".chat-tools-list")!.append(box);
    refreshGroup(prev);
    if (stick) toBottom(true);
  } else if (prev instanceof HTMLDetailsElement && prev.classList.contains("chat-tool")) {
    const group = el("details", "chat-tool chat-tools");
    const head = el("summary");
    head.append(el("span", "chat-tool-label"));
    const list = el("div", "chat-tools-list");
    group.append(head, list);
    prev.replaceWith(group);
    list.append(prev, box);
    refreshGroup(group);
    if (stick) toBottom(true);
  } else append(box);
  return made;
}

/** Redraws a group's one line from its calls: what ran, and how many failed (visible while it's closed). */
function refreshGroup(group: Element): void {
  const rows = [...group.querySelectorAll<HTMLElement>(".chat-tools-list > .chat-tool")];
  const line = toolGroupLine(rows.map((r) => ({ name: r.dataset.tool ?? "tool", state: (r.dataset.state as "running" | "done" | "failed" | undefined) ?? "done" })));
  const label = group.querySelector(":scope > summary > .chat-tool-label");
  if (!label) return;
  label.replaceChildren(document.createTextNode(line.text));
  if (line.failed) label.append(el("span", "chat-tools-failed", ` · ${line.failed} failed`));
  group.classList.toggle("busy", line.running > 0);
}

/** Marks a tool's line done or failed, and its group's line with it. */
function settleTool(box: HTMLDetailsElement, label: HTMLElement, name: string, failed: boolean): void {
  box.classList.remove("running");
  box.classList.toggle("failed", failed);
  box.dataset.state = failed ? "failed" : "done";
  label.textContent = toolLine(name, failed ? "failed" : "done");
  const group = box.parentElement?.closest(".chat-tools");
  if (group) refreshGroup(group);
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

export interface PlanHooks {
  /** The item screen's own action (its confirm sheet, app.ts); `onOk` once the write succeeded. */
  run(id: ActionId, repo: string, number: number, onOk: () => void): void;
  /** One `item` read (structured), or null. */
  read(repo: string, number: number): Promise<Item | null>;
}
let planHooks: PlanHooks | null = null;

/** What "Plan it" under a filed idea runs, and how its status is read (app.ts). */
export function onPlanIdea(h: PlanHooks): void {
  planHooks = h;
}

type Issue = { repo: string; number: number };
const issueKey = (i: Issue) => `${i.repo}#${i.number}`;
type Phase = "plan" | "build";
/** When this page asked for each plan or build (for "started 3 min ago"); unknown for one asked elsewhere. */
const planStarted = new Map<string, { at: number; what: Phase }>();
/** One watch per issue: a newer card for it takes over. Each ends by itself when its card leaves the screen. */
const planWatches = new Map<string, PlanWatch>();
/** Settled answers, for the session: a saved chat reopened doesn't read those ideas again (plan-status.ts remember). */
const planSettled = new Map<string, PlanStatus>();

function showPlanStatus(box: HTMLElement, issue: Issue, s: PlanStatus): void {
  const key = issueKey(issue);
  remember(planSettled, key, s);
  const started = planStarted.get(key);
  const phase: Phase = s.kind === "building" ? "build" : "plan";
  const view = planStatusView(mdoc, s, started && started.what === phase ? started.at : null, Date.now(), {
    open: () => openDetails?.(issue.repo, issue.number),
    retry: (id) => planHooks?.run(id, issue.repo, issue.number, () => followPlan(box, issue, id === "rebuild" ? "build" : "plan")),
  });
  box.className = "chat-filed-status";
  box.replaceChildren(asNode(view));
  if (stick) toBottom(false);
}

/** The plan (or a build) was just asked for, or is underway: show it, and read the item until it settles. */
function followPlan(box: HTMLElement, issue: Issue, what: Phase, startedHere = true): void {
  const key = issueKey(issue);
  if (startedHere) planStarted.set(key, { at: Date.now(), what });
  planSettled.delete(key);
  planWatches.get(key)?.stop();
  showPlanStatus(box, issue, { kind: what === "build" ? "building" : "planning" });
  const hooks = planHooks;
  if (!hooks) return;
  const watch: PlanWatch = watchPlan(
    {
      read: () => hooks.read(issue.repo, issue.number),
      show: (s) => showPlanStatus(box, issue, s),
      alive: () => box.isConnected,
      visible: () => document.visibilityState === "visible",
      onVisible: (cb) => {
        const f = () => {
          if (document.visibilityState === "visible") cb();
        };
        document.addEventListener("visibilitychange", f);
        return () => document.removeEventListener("visibilitychange", f);
      },
      now: () => Date.now(),
      setTimer: (cb, ms) => window.setTimeout(cb, ms),
      clearTimer: (t) => window.clearTimeout(t as number),
      onStop: () => {
        if (planWatches.get(key) === watch) planWatches.delete(key);
      },
    },
    what,
  );
  planWatches.set(key, watch);
}

/**
 * Under a filed idea: plan it (the owner confirms on the app's own sheet), or open the issue's Details sheet (which links
 * to GitHub). No link is made here: the chat's only anchor stays the ship-page button. Once the plan is asked for, the
 * buttons give way to its status (plan-status.ts). In saved history the item is read once: a plan underway is followed
 * the same way, an answer is shown, and an idea not planned yet keeps its buttons.
 */
function filedCard(issue: Issue, live: boolean): HTMLElement {
  const box = el("div", "chat-filed");
  box.setAttribute("role", "group");
  box.setAttribute("aria-label", `${issue.repo}#${issue.number}`);
  box.append(
    button("Plan it", () => planHooks?.run("plan", issue.repo, issue.number, () => followPlan(box, issue, "plan"))),
    button("Open issue", () => openDetails?.(issue.repo, issue.number), "btn quiet"),
  );
  // Settled earlier in this session: shown as it was, without another read.
  const known = live ? undefined : planSettled.get(issueKey(issue));
  if (known) showPlanStatus(box, issue, known);
  else if (!live && planHooks) {
    void planHooks.read(issue.repo, issue.number).then((item) => {
      // Gone, or the owner already asked for the plan from this card meanwhile.
      if (!box.isConnected || box.className !== "chat-filed") return;
      const s = planStatus(item);
      if (s.kind === "planning" || s.kind === "building") followPlan(box, issue, s.kind === "building" ? "build" : "plan", false);
      else if (isSettled(s)) showPlanStatus(box, issue, s);
    });
  }
  return box;
}

const conversationListeners: Array<(id: string | undefined) => void> = [];

/** Called when the conversation showing changes: it got its id, another opened, or a new chat started. */
export function onConversation(listener: (id: string | undefined) => void): void {
  conversationListeners.push(listener);
}

function tellConversation(): void {
  for (const l of conversationListeners) l(conversation);
}

function handle(e: ChatEvent, live = true): void {
  switch (e.type) {
    case "conversation":
      if (conversation !== e.id) {
        conversation = e.id;
        tellConversation();
      }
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
      settleTool(box, label, e.name, e.isError);
      // Inside its labelled box: a tool's output holds other people's words. A refusal's reason is its text.
      box.append(asNode(toolResult(mdoc, e.name, e.text, e.isError)));
      const kind = e.isError ? null : confirmKindOf(e.name);
      const link = kind ? findConfirmLink(e.text, kind) : null;
      // A saved ship link may be stale: only a live answer gets the button.
      if (kind && link && live) append(handoffCard(kind, link.url));
      // A filed idea: offer to plan it, through the app's own confirmed write (never on Ghost's say-so). Unlike a ship
      // link, this can't go stale (the owner confirms on the app's sheet), so saved history shows it too.
      const filed = !e.isError && e.name === "file_idea" ? filedIssueOf(e.text) : null;
      if (filed) append(filedCard(filed, live), false);
      return;
    }
    case "confirm":
      return append(confirmCard(e, live));
    case "memory":
      return append(memoryCard(e, live));
    case "notice":
      return append(el("p", "chat-notice", e.text));
    case "brief":
      // A briefing started (or, live and cached, is being replayed). In saved history, a later one is marked.
      if (live) briefCached = e.cached;
      else {
        if (thread.childElementCount > 0) append(el("p", "chat-notice chat-brief-mark", "Briefed again"), false);
        turnStart = true;
      }
      return;
    case "suggest":
      // Only remembered: the buttons are the app's, drawn once the turn ends; the highlight applies only to one of them.
      if (live) turnSuggest = e.action;
      return;
    case "shots":
      // Under the briefing's text: the preview screenshots the backend picked (from trusted state, never from text).
      return append(shotRow(e), false);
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

// ---- preview screenshots under a briefing ------------------------------------------------------------------------------
// A row of thumbnails, each labelled with its route as plain text; a tap opens the viewer sheet. The images come from the
// app Worker's shot route (same origin), which checks every part of the path and that the bytes are a PNG.

type ShotSet = Extract<ChatEvent, { type: "shots" }>;

let viewer: Sheet | null = null;
function viewerSheet(): Sheet | null {
  const d = document.getElementById("viewer");
  if (!(d instanceof HTMLDialogElement)) return null;
  viewer ??= new Sheet(d);
  return viewer;
}

/** The full-size viewer: the route as its title, the image at full width (scrolls when tall), back and forth. */
function openShot(set: ShotSet, index: number): void {
  const sheet = viewerSheet();
  const shot = set.shots[index];
  if (!sheet || !shot) return;
  const frame = el("div", "sheet-content viewer-frame");
  const head = el("div", "sheet-head");
  const bar = el("div", "sheet-bar");
  const count = el("div", "sheet-bar-start viewer-count", set.shots.length > 1 ? `${index + 1} of ${set.shots.length}` : "");
  const title = el("h2", "sheet-title viewer-title", shot.route);
  bar.append(count, title, button("Done", () => sheet.close(), "sheet-done"));
  head.append(el("div", "grabber"), bar);
  const img = el("img", "viewer-img");
  img.src = shotUrl(set, shot);
  img.alt = `Preview screenshot of ${shot.route}`;
  img.decoding = "async";
  const note = el("p", "viewer-note muted", `${shot.vp === "mobile" ? "Phone" : "Desktop"} · commit ${set.sha12}${shot.targeted ? " · a page this change affects" : ""}`);
  frame.append(head, img, note);
  if (set.shots.length > 1) {
    const nav = el("div", "sheet-actions viewer-nav");
    const prev = button("Previous", () => openShot(set, index - 1), "btn quiet");
    const next = button("Next", () => openShot(set, index + 1), "btn quiet");
    prev.disabled = index === 0;
    next.disabled = index === set.shots.length - 1;
    nav.append(prev, next);
    frame.append(nav);
  }
  sheet.show(frame, `Screenshot: ${shot.route}`);
}

function shotRow(set: ShotSet): HTMLElement {
  const box = asNode(shotStrip(mdoc, set, (i) => openShot(set, i)));
  // An image that isn't there (an expired object): its tile goes, and the strip with the last one.
  for (const img of box.querySelectorAll("img")) {
    img.addEventListener("error", () => {
      img.closest(".shot-item")?.remove();
      if (!box.querySelector(".shot-item")) box.remove();
    });
  }
  return box;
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

// ---- the empty chat and the current project (ADR-0030 amendment 2026-12-11) -----------------------------------------
// app.ts owns the picked project: it draws the empty chat's summary (view.ts homeView) and says which project a new
// conversation is tied to. Only the first message of a conversation carries it, as its own field (chatBody).

let home: (() => Node) | null = null;
let project: { label: string; repos: string[] } | null = null;

function emptyState(): HTMLElement {
  const box = el("div", "chat-empty");
  box.append(mark(40));
  if (home) box.append(home());
  else box.append(el("h2", "chat-empty-title", "Ask about your products"), el("p", "chat-empty-note", "Ghost reads the factory's inbox and items. Anything that changes GitHub waits for you to confirm it here."));
  return box;
}

/** Sets how the empty chat is drawn, and redraws it if it's showing. */
export function setHome(draw: () => Node): void {
  home = draw;
  refreshHome();
}

/** Redraws the empty chat (the project or its data changed). Nothing happens once a conversation has started. */
export function refreshHome(): void {
  const shown = thread.querySelector(".chat-empty");
  if (shown && !shown.classList.contains("chat-missing") && conversation === undefined && !brief) shown.replaceWith(emptyState());
}

/** The project a new conversation is tied to; null for "All products". */
export function setProject(p: { label: string; repos: string[] } | null): void {
  project = p;
  refreshComposer();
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
  turnSuggest = null;
  const ctx = brief;
  void stream("/api/ghost/chat", chatBody(conversation, text || FILES_ONLY_MESSAGE, ids, project)).then(() => {
    // In an item's conversation, a reply that recommends one of its buttons brings the buttons back.
    const pick = turnSuggest;
    if (ctx && brief === ctx && pick && ctx.offered.some((o) => o.id === pick)) appendButtons(ctx, pick);
  });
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

// ---- briefings: an inbox item opened as a conversation ---------------------------------------------------------------
// The app opens an item here: Ghost's briefing streams in, then the app's own buttons for the item (briefing.ts),
// computed from its state. Ghost may have recommended one of them (`suggest`); only one the app offers is highlighted.
// A button runs the app's own path for that action (confirm sheet, steer sheet, ship page), exactly as the Details sheet
// does: tapping it is the owner's instruction, and nothing runs on Ghost's say-so.

export interface BriefContext {
  repo: string;
  number: number;
  /** "numu-know #58 · <title>": the chip above the conversation (plain text). */
  label: string;
  /** The buttons, in order, with their words (the app's, from the item's state). */
  offered: Array<{ id: BriefActionId; label: string }>;
  /** The plain summary from state, shown if Ghost can't brief. */
  fallback: string;
  act(id: BriefActionId): void;
}

/** The briefing showing now (its buttons stay live while it does). */
let brief: BriefContext | null = null;
let briefCached = false;
/** The button Ghost recommended in the stream running now. */
let turnSuggest: BriefActionId | null = null;
let openDetails: ((repo: string, number: number) => void) | null = null;
const subjectBar = el("div", "chat-subject");
subjectBar.hidden = true;

/** Where the chip above an item's conversation leads: the item's Details sheet (app.ts). */
export function onSubjectDetails(f: (repo: string, number: number) => void): void {
  openDetails = f;
}

function showSubject(s: { repo: string; number: number; label: string } | null): void {
  subjectBar.replaceChildren();
  subjectBar.hidden = !s;
  itemBound = !!s;
  refreshComposer();
  if (!s) return;
  const b = el("button", "chat-subject-chip");
  b.type = "button";
  b.setAttribute("aria-label", `${s.label}. Open details`);
  b.append(el("span", "chat-subject-text", s.label), el("span", "chat-subject-more", "Details"), icon("chevron", 16));
  b.addEventListener("click", () => openDetails?.(s.repo, s.number));
  subjectBar.append(b);
}

/** The buttons under a briefing. The recommended one leads, under "Ghost suggests"; otherwise the state's first does. */
function briefButtons(ctx: BriefContext, suggested: BriefActionId | null): HTMLElement | null {
  if (ctx.offered.length === 0) return null;
  const box = el("div", "chat-brief-actions");
  box.setAttribute("role", "group");
  box.setAttribute("aria-label", "What you can do");
  const lead = ctx.offered.find((o) => o.id === suggested) ?? ctx.offered[0]!;
  const make = (o: { id: BriefActionId; label: string }, cls: string) => button(o.label, () => ctx.act(o.id), cls);
  if (suggested && lead.id === suggested) {
    const pick = el("div", "chat-suggested");
    const said = el("p", "chat-suggested-label");
    said.append(mark(15), el("span", undefined, "Ghost suggests"));
    pick.append(said, make(lead, "btn primary"));
    box.append(pick);
  } else box.append(make(lead, "btn primary"));
  const rest = ctx.offered.filter((o) => o !== lead);
  if (rest.length) {
    const row = el("div", "chat-brief-more");
    for (const o of rest) row.append(make(o, "btn quiet"));
    box.append(row);
  }
  return box;
}

function appendButtons(ctx: BriefContext, suggested: BriefActionId | null): void {
  if (brief !== ctx) return;
  const b = briefButtons(ctx, suggested);
  if (b) append(b, false);
}

/** The app's own summary, when Ghost can't brief (over budget, chat off, not connected, an error). Same buttons. */
function showFallback(ctx: BriefContext, code: string): void {
  if (brief !== ctx) return;
  turnStart = true;
  append(asNode(assistantText(mdoc, ctx.fallback)));
  append(el("p", "chat-notice", FALLBACK_REASON[code] ?? FALLBACK_DEFAULT), false);
  appendButtons(ctx, null);
}

/** Draws a saved conversation's items (the one pending confirmation offered live). */
function drawItems(items: readonly HistoryItem[]): void {
  const pending = pendingConfirmOf(items);
  for (const item of items) {
    if (item.type === "owner") {
      append(ownerMessage(item.text, item.attachments.map(fromSaved)), false);
      turnStart = true;
    } else if (item === pending) append(confirmCard(item, true));
    else handle(item, false);
  }
}

/**
 * Opens an item's conversation and asks for its briefing. Unchanged since the last one, the backend replays it at no
 * cost; changed, Ghost briefs again in the same conversation. "busy" while Ghost is answering elsewhere.
 */
export function openBriefing(ctx: BriefContext): "ok" | "busy" {
  if (busy) return "busy";
  opening++;
  clear();
  brief = ctx;
  briefCached = false;
  turnSuggest = null;
  thread.replaceChildren();
  showSubject(ctx);
  refreshComposer();
  let failed: string | null = null;
  const offered = ctx.offered.map((o) => o.id);
  void stream("/api/ghost/brief", { repo: ctx.repo, number: ctx.number }, (code) => {
    failed ??= code;
    return true;
  }).then(async () => {
    if (brief !== ctx) return;
    if (failed || !conversation) return showFallback(ctx, failed ?? "upstream");
    const id = conversation;
    // A replay, or a new briefing in a conversation with earlier turns: draw the whole saved conversation.
    const c = await getConversation(id);
    if (brief !== ctx || conversation !== id) return;
    if (c && typeof c !== "string") {
      const earlier = c.items.findIndex((i) => i.type === "brief") < c.items.map((i) => i.type).lastIndexOf("brief");
      if (briefCached || earlier) {
        thread.replaceChildren();
        toolLines.clear();
        turnStart = true;
        drawItems(c.items);
        turnStart = true;
        appendButtons(ctx, suggestionOf(c.items, offered));
        stick = true;
        toBottom(false);
        return;
      }
    } else if (briefCached) return showFallback(ctx, "upstream");
    appendButtons(ctx, turnSuggest && offered.includes(turnSuggest) ? turnSuggest : null);
  });
  return "ok";
}

/** The item whose briefing the chat shows now, if any (cleared by a new chat or opening another conversation). */
export function briefSubject(): { repo: string; number: number } | null {
  return brief ? { repo: brief.repo, number: brief.number } : null;
}

/** The item's state changed under the briefing (the owner acted): its buttons are redrawn from the new state. */
export function refreshBriefing(repo: string, number: number, offered: BriefContext["offered"], note?: string): void {
  if (!brief || brief.repo !== repo || brief.number !== number) return;
  brief = { ...brief, offered };
  for (const old of thread.querySelectorAll(".chat-brief-actions")) old.remove();
  if (note) append(el("p", "chat-notice", note), false);
  appendButtons(brief, null);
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
  brief = null;
  briefCached = false;
  turnSuggest = null;
  showSubject(null);
}

/** Starts a fresh conversation. The one showing stays saved in Chats. Not while Ghost is answering. */
export function newChat(): void {
  if (busy) return;
  opening++;
  clear();
  thread.replaceChildren(emptyState());
  refreshComposer();
  composer.input.focus({ preventScroll: true });
  tellConversation();
}

/** Bumped by every open, new chat and briefing: an open whose read comes back after a newer one is dropped. */
let opening = 0;

/** Opens a saved conversation to read or continue. "stale": a newer open, new chat or briefing came first. */
export async function openConversation(id: string): Promise<"ok" | "gone" | "busy" | "failed" | "stale"> {
  if (busy) return "busy";
  const mine = ++opening;
  const c = await getConversation(id);
  if (mine !== opening) return "stale";
  if (busy) return "busy";
  if (c === "gone") return "gone";
  if (typeof c === "string") return "failed";
  clear();
  conversation = c.id;
  thread.replaceChildren();
  // An item's conversation keeps its chip (to Details); its buttons were for the state then, so they aren't redrawn.
  if (c.subject) showSubject({ ...c.subject, label: c.title });
  // The confirmation it still waits on, if any, is offered live; every other card is history.
  drawItems(c.items);
  if (c.items.length === 0) thread.append(emptyState());
  turnStart = true;
  refreshComposer();
  toBottom(false);
  tellConversation();
  return "ok";
}

/**
 * Opens the conversation a link names (`#/chat/<id>`, already checked against the id pattern). One that isn't saved
 * shows a plain "not found" with a way to start a new chat; one that couldn't be read leaves the chat showing as it
 * was, with a note. Nothing from the link is drawn.
 */
export async function openLinked(id: string): Promise<"ok" | "gone" | "busy" | "failed" | "stale"> {
  const r = await openConversation(id);
  if (r === "failed") append(el("p", "chat-notice", "Couldn't open that chat. Check your connection and try again."), false);
  if (r === "gone") {
    clear();
    const box = el("div", "chat-empty chat-missing");
    box.append(mark(40), el("h2", "chat-empty-title", "Chat not found"), el("p", "chat-empty-note", "It may have been deleted, or the link is wrong."), button("Start a new chat", () => newChat(), "btn quiet"));
    thread.replaceChildren(box);
    refreshComposer();
  }
  return r;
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
  root.replaceChildren(subjectBar, log, dock, dropHint);
  toBottom(false);
}
