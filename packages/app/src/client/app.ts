// The Ghost app shell (ADR-0030): Chat is the home screen; opening an inbox item opens its briefing there (ADR-0024,
// "Briefings"), with the item's buttons and a Details sheet. The Inbox, an item's Details, Chats (saved
// conversations) and Settings open over it as bottom sheets from the header. Every string reaches the page as text
// (render.ts, view.ts); the CSP's Trusted Types refuse any HTML sink.
//
// Routes (routes.ts) name what's open, so a notification or an old link still lands right: #/chat (nothing over the
// chat), #/chat/<id> (a saved conversation), #/inbox, #/item/…, #/chats, #/notifications (Settings). Moving between
// sheets replaces the history entry, so they never pile up behind the back gesture; moving between conversations adds
// one, so back and forward go from chat to chat.
import {
  callTool,
  disconnect,
  getPushKey,
  getSession,
  startConnect,
  subscribePush,
  unsubscribePush,
  type PushProblem,
  type SubscriptionJson,
  type ToolName,
  type ToolResult,
} from "./api.js";
import { briefActionLabel, briefActions, fallbackBrief, previewUrl, type BriefActionId } from "./briefing.js";
import {
  briefSubject,
  currentConversation,
  isBusy,
  newChat,
  onBusy,
  onConversation,
  onPlanIdea,
  onSubjectDetails,
  openBriefing,
  openConversation,
  openLinked,
  refreshBriefing,
  refreshHome,
  renderChat,
  setHome,
  setProject,
  type BriefContext,
} from "./chat.js";
import { historySections, type ConversationSummary } from "./chat-model.js";
import { deleteConversation, listConversations } from "./ghost-api.js";
import { icon } from "./icons.js";
import { confirmSummary, confirmTitle, findConfirmLink, type ConfirmKind } from "./links.js";
import { fallbackActions, parseInbox, parseItem, parseProducts, pickScope, scopes, type ActionId, type Inbox, type Item, type Product, type Scope } from "./model.js";
import { conversationProject, homeSummary, inScope, projectOf, readScope, scopeTitle, titleFromId, writeScope, type KeyValue } from "./project.js";
import { renderToolText, stripPreamble, type MiniDocument } from "./render.js";
import { chatLinkAction, chatRoute, followConversation, itemKind, linkOutcomeHash, parseRoute, routeHash, type Route } from "./routes.js";
import { Sheet } from "./sheet.js";
import { headerStatus, needsStaleNote, RECONNECT_LABEL, STALE_NOTE } from "./status.js";
import { ACTION_LABEL, homeView, inboxView, itemView } from "./view.js";

/** Must match TT_POLICY in the Worker's CSP (`trusted-types ghost-sw`). */
const TT_POLICY = "ghost-sw";
const SW_URL = "/sw.js";

const doc = document as unknown as MiniDocument;
const main = document.getElementById("main") as HTMLElement;
const statusEl = document.getElementById("status") as HTMLElement;
const badge = document.getElementById("inbox-count") as HTMLElement;
const inboxButton = document.getElementById("open-inbox") as HTMLButtonElement;
const newButton = document.getElementById("new-chat") as HTMLButtonElement;

/** The big sheet: Inbox, an item, Chats, Settings. Dismissing it goes back to the chat. */
const panel = new Sheet(document.getElementById("panel") as HTMLDialogElement, { onDismiss: () => go(chatRoute(currentConversation())) });
/** The small sheet over it: confirming a write, and its result. */
const sheet = new Sheet(document.getElementById("sheet") as HTMLDialogElement);

type Child = Node | string;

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

// ---- the panel sheet --------------------------------------------------------------------------------------------------

/** The panel's body: what the stale note and `data-live` apply to. */
let body: HTMLElement = el("div", "panel-body");
/** Bumped on every navigation: an answer that comes back after the owner moved on draws nothing. */
let token = 0;

/**
 * Draws a panel: grabber, a title bar (Back to the inbox when `back`, the title, Done) and its body. Every new body
 * starts as not live; the inbox and item mark themselves once their data has come.
 */
function show(title: string, back: boolean, ...children: Child[]): void {
  const frame = el("div", "sheet-content panel-frame");
  const head = el("div", "sheet-head");
  const bar = el("div", "sheet-bar");
  const start = el("div", "sheet-bar-start");
  if (back) {
    const b = button("Inbox", () => go({ screen: "inbox" }), "sheet-back");
    b.prepend(icon("back", 20));
    start.append(b);
  }
  const h = el("h2", "sheet-title", title);
  h.id = "panel-title";
  const done = button("Done", () => panel.dismiss(), "sheet-done");
  bar.append(start, h, done);
  head.append(el("div", "grabber"), bar);
  body = el("div", "panel-body");
  body.append(...children);
  frame.append(head, body);
  panel.show(frame, title);
}

function loading(title: string, back = false): void {
  show(title, back, el("p", "loading", "Loading…"));
}

// ---- connection and errors ------------------------------------------------------------------------------------------

const REASON_TEXT: Record<string, string> = {
  none: "Ghost isn't connected to the factory yet.",
  expired: "The connection lasts 8 hours and has ended.",
  revoked: "The MCP server ended this connection (a newer one, or a revoke).",
  uncertain: "A token renewal didn't get a clear answer, so the app dropped the connection rather than risk reusing it.",
  refresh_failed: "The MCP server refused to renew the connection.",
};

/** Starts the connect flow (the MCP server's sign-in and consent passkey); false if it couldn't start. */
async function connectNow(): Promise<boolean> {
  const url = await startConnect();
  if (!url) return false;
  location.assign(url);
  return true;
}

function connectCard(reason: string): HTMLElement {
  const go = button("Connect", () => {
    go.disabled = true;
    void connectNow().then((ok) => {
      if (!ok) {
        go.disabled = false;
        statusEl.textContent = "Couldn't start connecting. Try again.";
      }
    });
  });
  const card = el("div", "panel");
  card.append(
    el("p", "lead", REASON_TEXT[reason] ?? REASON_TEXT.none),
    el("p", "muted", "Connecting opens the globalhost MCP server: sign in with GitHub if asked, then approve with your passkey there. The connection lasts 8 hours."),
    go,
  );
  return card;
}

function renderProblem(title: string, r: Exclude<ToolResult, { ok: true }>, retry: () => void): void {
  if (r.error === "not_connected") {
    show(title, false, connectCard(r.reason));
    void refreshStatus();
    return;
  }
  const p = (lead: string, action: HTMLButtonElement) => {
    const box = el("div", "panel");
    box.append(el("p", "lead", lead), action);
    return box;
  };
  if (r.error === "access_expired") return show(title, false, p("Your Cloudflare Access session has ended.", button("Reload to sign in", () => location.reload())));
  if (r.error === "offline") return show(title, false, p("You're offline. The factory can't be reached until you're back online.", button("Try again", retry)));
  show(title, false, p("The factory didn't answer. Try again in a moment.", button("Try again", retry)));
}

/**
 * The header's one line of connection state: empty while all is well, "Offline", or a Reconnect button when the grant
 * has lapsed. A panel of factory data still showing then gets a note that it may be out of date (status.ts).
 */
async function refreshStatus(): Promise<void> {
  const st = headerStatus(await getSession());
  if (st.kind === "reconnect") {
    const b = button(
      RECONNECT_LABEL,
      () => {
        b.disabled = true;
        void connectNow().then((ok) => {
          if (!ok) {
            b.disabled = false;
            b.textContent = "Couldn't start. Try again";
          }
        });
      },
      "status-action",
    );
    statusEl.replaceChildren(el("span", undefined, "Not connected to the factory."), b);
    setBadge(null);
  } else statusEl.textContent = st.kind === "offline" ? "Offline" : "";
  const note = body.querySelector(".stale-note");
  if (needsStaleNote(body.dataset.live === "1", st)) {
    if (!note) body.prepend(el("p", "note stale-note", STALE_NOTE));
  } else note?.remove();
}

/** Marks the panel as showing data fetched just now, and checks the header against it. */
function markLive(): void {
  body.dataset.live = "1";
  void refreshStatus();
}

// ---- the header's inbox count ----------------------------------------------------------------------------------------

/** How many things need the owner, across every product (the inbox's "All" count); null hides it. */
function setBadge(n: number | null): void {
  const show = n !== null && n > 0;
  badge.hidden = !show;
  badge.textContent = show ? (n > 9 ? "9+" : String(n)) : "";
  inboxButton.setAttribute("aria-label", show ? `Inbox, ${n} ${n === 1 ? "needs" : "need"} you` : "Inbox");
}

const needsCount = (model: Inbox): number => scopes(model, null)[0]?.needs ?? 0;

// ---- the current project (ADR-0030 amendment 2026-12-11) --------------------------------------------------------------
// One of the inbox's scopes, picked from the header title (or the inbox's switcher: the same choice), kept on this
// device. Its data is the inbox and products answers the app reads anyway; nothing here adds a model call.

const storage = (): KeyValue | null => {
  try {
    return localStorage;
  } catch {
    return null;
  }
};
let scopeId: string | null = readScope(storage());
/** The last inbox and products answers (products are read at most every 10 minutes: they change rarely). */
let factory: { inbox: Inbox; products: Product[] | null } | null = null;
let productsAt = 0;
let badgeAt = 0;
const PRODUCTS_TTL = 10 * 60_000;

const scopeTitleEl = document.getElementById("scope-title") as HTMLElement;
const pickerButton = document.getElementById("scope-picker") as HTMLButtonElement;

/** The scopes and the picked one, once the inbox has come. A saved scope no longer offered reads as All (not saved). */
function current(): { list: Scope[]; scope: Scope } | null {
  if (!factory) return null;
  const list = scopes(factory.inbox, factory.products);
  return { list, scope: pickScope(list, scopeId) };
}

/** Header title, the new-conversation project and the empty chat, from the picked scope. */
function applyScope(): void {
  const c = current();
  const title = c ? scopeTitle(c.scope) : titleFromId(scopeId);
  scopeTitleEl.textContent = title;
  pickerButton.setAttribute("aria-label", `Current project: ${title}. Change`);
  setProject(c ? projectOf(c.scope) : null);
  refreshHome();
}

function selectScope(id: string): void {
  scopeId = id;
  writeScope(storage(), id);
  applyScope();
}

setHome(() => {
  const c = current();
  const title = c ? scopeTitle(c.scope) : titleFromId(scopeId);
  return homeView(doc, title, c && factory ? homeSummary(c.scope, c.list, factory.inbox) : null) as unknown as Node;
});

/** Each inbox read's turn: an answer older than the one kept is dropped, so the counts never go backwards. */
let factorySeq = 0;
let factoryKept = 0;

/** Keeps the answers for the header, the home and the picker (unless a newer read's answer is already kept). */
function haveFactory(seq: number, inbox: Inbox, products: Product[] | null | undefined): void {
  if (seq < factoryKept) return;
  factoryKept = seq;
  factory = { inbox, products: products === undefined ? (factory?.products ?? null) : products };
  setBadge(needsCount(inbox));
  badgeAt = Date.now();
  applyScope();
}

let badgeRunning = false;
/**
 * Reads the inbox (and, every 10 minutes, the products) for the count and the current project: on start, when the app
 * comes back to the front (at most once a minute) and on a push.
 */
async function refreshBadge(force = false): Promise<void> {
  if (badgeRunning || (!force && Date.now() - badgeAt < 60_000)) return;
  badgeRunning = true;
  try {
    const wantProducts = !factory?.products || Date.now() - productsAt > PRODUCTS_TTL;
    const seq = ++factorySeq;
    const [r, p] = await Promise.all([callTool("inbox", { structured: true }), wantProducts ? callTool("products", { structured: true }) : Promise.resolve(null)]);
    badgeAt = Date.now();
    if (!r.ok) return setBadge(null);
    const model = r.isError ? null : parseInbox(r.structured);
    const products = p && p.ok && !p.isError ? parseProducts(p.structured) : undefined;
    if (products) productsAt = Date.now();
    if (model) haveFactory(seq, model, products ?? undefined);
  } finally {
    badgeRunning = false;
  }
}

/** The picker: All products, then each project or product with how many things in it need the owner. */
async function openPicker(): Promise<void> {
  if (!factory) {
    openSheet(sheetBody("Projects", el("p", "muted", "Loading…")));
    await refreshBadge(true);
    if (!sheet.open) return;
  }
  const c = current();
  if (!c) {
    openSheet(sheetBody("Projects", el("p", "muted", "Couldn't read your products. Try again in a moment."), sheetButtons(button("Close", () => sheet.dismiss(), "btn quiet"))));
    return;
  }
  const ul = el("ul", "list picker");
  for (const s of c.list) {
    const li = el("li", "picker-item");
    const b = el("button", "picker-row");
    b.type = "button";
    const on = s.id === c.scope.id;
    if (on) b.setAttribute("aria-current", "true");
    const name = el("span", "picker-name");
    name.append(el("span", "picker-title", scopeTitle(s)));
    // A project's repos, under its name: a project groups several.
    if (s.repos && s.repos.size > 1) name.append(el("span", "picker-repos", [...s.repos].map((r) => r.slice(r.indexOf("/") + 1)).sort().join(", ")));
    b.append(name);
    if (s.needs > 0) b.append(el("span", "picker-count", String(s.needs)));
    b.setAttribute("aria-label", `${scopeTitle(s)}${s.needs > 0 ? `, ${s.needs} ${s.needs === 1 ? "needs" : "need"} you` : ""}`);
    b.addEventListener("click", () => {
      sheet.close();
      selectScope(s.id);
      // Picking a project starts from its home: the chat showing stays saved in Chats.
      if (!isBusy() && (currentConversation() || briefSubject())) newChat();
      go(chatRoute(currentConversation()));
    });
    li.append(b);
    ul.append(li);
  }
  openSheet(sheetBody("Projects", ul));
}

// ---- navigation ------------------------------------------------------------------------------------------------------

/** Moves to a route, replacing the history entry (the hashchange then draws it). */
function go(r: Route): void {
  const hash = routeHash(r);
  if (location.hash === hash) route();
  else location.replace(hash);
}

const openItem = (repo: string, number: number) => go({ screen: "item", repo, number });

/**
 * From a sheet (Chats) to the conversation now showing, as a new history entry: the sheet's entry becomes the chat
 * that was behind it, so back returns there.
 */
function toChatFromSheet(behind: string | undefined): void {
  const target = routeHash(chatRoute(currentConversation()));
  const back = routeHash(chatRoute(behind));
  if (target === back) return go(chatRoute(currentConversation()));
  history.replaceState(null, "", back);
  location.assign(target);
}

// The URL follows the conversation on screen (ADR-0030 amendment 2026-12-11): #/chat/<id> once it has one.
onConversation((id) => {
  const f = followConversation(location.hash, id);
  if (!f) return;
  if (f.how === "replace") history.replaceState(null, "", f.hash);
  else location.assign(f.hash);
});

/** Whether the chat screen is drawn: before that, a link's conversation waits (renderChat's then opens it). */
let chatReady = false;

/** The chat follows the URL: a link or back/forward to a conversation opens it; to #/chat, a new chat. */
function syncChat(): void {
  if (!chatReady) return;
  const act = chatLinkAction(location.hash, currentConversation());
  if (!act) return;
  // Not while Ghost answers: the URL goes back to the conversation that's answering.
  const keep = () => history.replaceState(null, "", routeHash(chatRoute(currentConversation())));
  if (isBusy()) return keep();
  if (act === "new") return newChat();
  void openLinked(act.open).then((r) => {
    // Busy or unreadable: the URL goes back to the chat still showing. Not found: the entry becomes a new chat's, so
    // what the owner types there follows from #/chat. Stale, or a sheet opened meanwhile: the URL is left alone.
    const to = linkOutcomeHash(location.hash, r, currentConversation());
    if (to && to !== location.hash) history.replaceState(null, "", to);
  });
}

async function renderInbox(): Promise<void> {
  const mine = ++token;
  loading("Inbox");
  // Products (for the switcher) alongside the inbox; the inbox still shows if they don't come.
  const seq = ++factorySeq;
  const [r, p] = await Promise.all([callTool("inbox", { structured: true }), callTool("products", { structured: true })]);
  if (mine === token && r.ok && !r.isError) {
    const fresh = parseInbox(r.structured);
    const products = p.ok && !p.isError ? parseProducts(p.structured) : null;
    if (products) productsAt = Date.now();
    if (fresh) haveFactory(seq, fresh, products ?? undefined);
  }
  if (mine !== token) return;
  if (!r.ok) return renderProblem("Inbox", r, () => void renderInbox());
  const model = r.isError ? null : parseInbox(r.structured);
  if (!model) {
    // Without a structured copy (an older MCP server, or a refusal): the tool's text, as before.
    show("Inbox", false, renderToolText(doc, r.text, { onRef: (ref) => openItem(ref.repo, ref.number) }) as unknown as Node);
    markLive();
    return;
  }
  const list = scopes(model, factory?.products ?? null);
  const holder = el("div");
  // Opens on the current project, with All one tap away; picking here picks the current project too.
  const draw = (id: string | null) => {
    const view = inboxView(doc, model, { open: openItem, select: (next) => (selectScope(next), draw(next)) }, { scopes: list, selected: pickScope(list, id) });
    holder.replaceChildren(view as unknown as Node);
  };
  draw(scopeId);
  show("Inbox", false, holder);
  markLive();
}

async function renderItem(repo: string, number: number): Promise<void> {
  const mine = ++token;
  const title = `${repo.split("/")[1]} #${number}`;
  loading(title);
  const r = await callTool("item", { repo, number, structured: true });
  if (mine !== token) return;
  if (!r.ok) return renderProblem(title, r, () => void renderItem(repo, number));
  const model = r.isError ? null : parseItem(r.structured);
  if (model && model.repo === repo && model.number === number) {
    const isPr = model.kind === "pr";
    const view = itemView(doc, model, { action: (id) => runAction(id, repo, number, isPr), open: openItem });
    show(title, false, view as unknown as Node);
    markLive();
    return;
  }
  // The text, with every action of its kind (the server refuses whichever doesn't fit).
  const out = renderToolText(doc, r.text, { onRef: (ref) => openItem(ref.repo, ref.number) }) as unknown as Node;
  const kind = r.isError ? null : itemKind(stripPreamble(r.text));
  const parts: Child[] = [];
  if (kind) {
    const row = el("div", "actions-more");
    for (const id of fallbackActions(kind)) row.append(button(ACTION_LABEL[id][kind === "issue" ? "issue" : "pr"], () => runAction(id, repo, number, kind === "pull request"), "btn quiet"));
    parts.push(row);
  }
  show(title, false, ...parts, out);
  markLive();
}

// ---- an item's briefing ---------------------------------------------------------------------------------------------
// Opening an inbox item opens its conversation in the chat: Ghost briefs, and the buttons under it are this app's, from
// the item's state (briefing.ts). Each runs the same path as in Details. Everything else about the item is behind the
// chip above the conversation (Details, `#/details/…`).

function briefContext(item: Item): BriefContext {
  const isPr = item.kind === "pr";
  const label = `${item.repo.split("/")[1]} #${item.number} · ${item.title.text.replace(/\s+/g, " ").trim() || "(no title)"}`;
  return {
    repo: item.repo,
    number: item.number,
    label,
    offered: briefActions(item).map((id) => ({ id, label: briefActionLabel(id, item) })),
    fallback: fallbackBrief(item),
    act: (id: BriefActionId) => {
      if (id === "open_pr") {
        if (item.factoryPr !== null) openItem(item.repo, item.factoryPr);
        return;
      }
      if (id === "open_preview") {
        // Rebuilt from the validated host and PR number (briefing.ts previewUrl), opened in a new tab with no opener.
        const url = previewUrl(item);
        if (url) window.open(url, "_blank", "noopener,noreferrer");
        return;
      }
      runAction(id, item.repo, item.number, isPr);
    },
  };
}

async function briefItem(repo: string, number: number): Promise<void> {
  const mine = ++token;
  const title = `${repo.split("/")[1]} #${number}`;
  loading(title);
  const r = await callTool("item", { repo, number, structured: true });
  if (mine !== token) return;
  if (!r.ok) return renderProblem(title, r, () => void briefItem(repo, number));
  const model = r.isError ? null : parseItem(r.structured);
  // Without a structured copy there's no state to brief from or buttons to offer: Details, as before.
  if (!model || model.repo !== repo || model.number !== number) return go({ screen: "details", repo, number });
  if (openBriefing(briefContext(model)) === "busy") {
    const box = el("div", "panel");
    box.append(el("p", "lead", "Ghost is still answering in the chat. Open this again when the reply is done."), button("Details", () => go({ screen: "details", repo, number }), "btn quiet"));
    return show(title, false, box);
  }
  panel.close();
}

/** After an action under a briefing: the item is read again and its buttons drawn from the new state (no model call). */
async function refreshBriefButtons(repo: string, number: number): Promise<void> {
  void refreshBadge(true);
  const r = await callTool("item", { repo, number, structured: true });
  const model = r.ok && !r.isError ? parseItem(r.structured) : null;
  if (model && model.repo === repo && model.number === number) refreshBriefing(repo, number, briefContext(model).offered);
}

/**
 * After the owner opens the ship page from an item's briefing: while the briefing still shows that item and the app is
 * in the foreground, the item is read again every few seconds until it's merged or closed, or SHIP_WATCH_MS passes.
 * Then its buttons are redrawn from the new state, and a merge is said under the briefing. Reads only.
 */
const SHIP_WATCH_MS = 10 * 60 * 1000;
const SHIP_POLL_MS = 15 * 1000;
let shipWatch = 0;
function watchShip(repo: string, number: number): void {
  const mine = ++shipWatch;
  const until = Date.now() + SHIP_WATCH_MS;
  const tick = async (): Promise<void> => {
    const shown = briefSubject();
    if (mine !== shipWatch || !shown || shown.repo !== repo || shown.number !== number) return;
    // Not while Ghost is answering: redrawing the buttons mid-turn would cut that turn's own ending short.
    if (document.visibilityState === "visible" && !isBusy()) {
      const r = await callTool("item", { repo, number, structured: true });
      if (mine !== shipWatch) return;
      const model = r.ok && !r.isError ? parseItem(r.structured) : null;
      // Closed counts only with the PR's details read (a merged PR is closed too).
      if (model && model.repo === repo && model.number === number && !isBusy() && model.pr && (model.pr.merged || model.state === "closed")) {
        refreshBriefing(repo, number, briefContext(model).offered, model.pr.merged ? "Shipped: it's merged." : "It was closed without shipping.");
        void refreshBadge(true);
        return;
      }
    }
    if (Date.now() < until) setTimeout(() => void tick(), SHIP_POLL_MS);
    else void refreshBriefButtons(repo, number);
  };
  setTimeout(() => void tick(), SHIP_POLL_MS);
}

// ---- Chats: saved conversations --------------------------------------------------------------------------------------

function relativeTime(ms: number, now = Date.now()): string {
  const d = new Date(ms);
  const sameDay = new Date(now).toDateString() === d.toDateString();
  if (sameDay) return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (now - ms < 6 * 24 * 60 * 60 * 1000) return d.toLocaleDateString([], { weekday: "short" });
  return d.toLocaleDateString([], { month: "short", day: "numeric" });
}

/** One saved chat; `project`, when the list mixes projects, names the one it's about. */
function historyRow(c: ConversationSummary, list: HTMLElement, project: string | null): HTMLLIElement {
  const li = el("li", "history-item");
  if (c.id === currentConversation()) li.classList.add("current");
  const open = el("button", "history-open");
  open.type = "button";
  const top = el("span", "history-top");
  top.append(el("span", "history-title", c.title), el("span", "history-time", relativeTime(c.updatedAt)));
  open.append(top);
  if (c.preview) open.append(el("span", "history-preview", c.preview));
  if (project) open.append(el("span", "history-project", project));
  if (c.id === currentConversation()) open.setAttribute("aria-current", "true");
  open.addEventListener("click", () => {
    open.disabled = true;
    const behind = currentConversation();
    void openConversation(c.id).then((r) => {
      if (r === "ok") return toChatFromSheet(behind);
      if (r === "stale") return;
      open.disabled = false;
      say(list, r === "busy" ? "Ghost is still answering. Open it when the reply is done." : r === "gone" ? "That chat is no longer saved." : "Couldn't open that chat. Try again.");
    });
  });
  const del = el("button", "history-delete");
  del.type = "button";
  del.setAttribute("aria-label", `Delete “${c.title}”`);
  del.append(icon("trash", 19));
  // Not while Ghost is answering in it: the backend refuses (409) until the reply is done.
  if (c.id === currentConversation() && isBusy()) del.disabled = true;
  del.addEventListener("click", () => {
    // Asks in place: the row turns into the question.
    const ask = el("div", "history-confirm");
    const no = button("Cancel", () => {
      ask.replaceWith(open, del);
      del.focus();
    }, "btn quiet small");
    const yes = button(
      "Delete",
      () => {
        yes.disabled = true;
        no.disabled = true;
        void deleteConversation(c.id).then((r) => {
          if (r !== "ok") {
            yes.disabled = false;
            no.disabled = false;
            return say(list, r === "busy" ? "Ghost is still answering in that chat. Delete it when the reply is done." : "Couldn't delete that chat. Try again.");
          }
          const section = li.parentElement?.closest(".history-section");
          li.remove();
          if (section && !section.querySelector(".history-item")) section.remove();
          if (c.id === currentConversation()) newChat();
          if (!list.querySelector(".history-item")) list.append(el("p", "empty", "No saved chats."));
          say(list, "Chat deleted.");
        });
      },
      "btn primary danger small",
    );
    ask.append(el("span", "history-ask", "Delete this chat?"), no, yes);
    open.replaceWith(ask);
    del.remove();
    no.focus();
  });
  li.append(open, del);
  return li;
}

function say(list: HTMLElement, text: string): void {
  const live = list.parentElement?.querySelector(".history-live");
  if (live) live.textContent = text;
}

async function renderChats(all = false): Promise<void> {
  const mine = ++token;
  const fresh = button("New chat", () => {
    const behind = currentConversation();
    newChat();
    toChatFromSheet(behind);
  }, "history-new");
  fresh.prepend(icon("plus", 20));
  const live = el("p", "history-live note");
  live.setAttribute("role", "status");
  loading("Chats");
  const r = await listConversations();
  if (mine !== token) return;
  const list = el("div", "history");
  if (r === "off") return show("Chats", false, el("p", "muted", "Chat is off."));
  if (typeof r === "string") {
    const p = el("div", "panel");
    p.append(el("p", "lead", r === "offline" ? "You're offline." : r === "access_expired" ? "Your Cloudflare Access session has ended." : "Couldn't load your chats."), button("Try again", () => void renderChats()));
    return show("Chats", false, fresh, p);
  }
  // The current project's conversations, with every chat one tap away; "All products" lists them all.
  const cur = current();
  const picked = cur && cur.scope.repos ? cur.scope : null;
  const filtered = picked && !all;
  const shown = filtered ? r.filter((c) => inScope(c, picked)) : r;
  if (r.length === 0) list.append(el("p", "empty", "No saved chats yet. Each conversation is kept here."));
  else if (shown.length === 0) list.append(el("p", "empty", `No chats about ${picked!.label} yet.`));
  for (const s of historySections(shown)) {
    const sec = el("section", "history-section");
    const ul = el("ul", "list history-list");
    sec.append(el("h3", "group-title", s.title), ul);
    for (const c of s.items) ul.append(historyRow(c, list, filtered ? null : conversationProject(c, cur?.list ?? [])));
    list.append(sec);
  }
  const parts: Child[] = [fresh];
  if (picked && r.length > 0) {
    const row = el("p", "history-scope");
    row.append(el("span", undefined, filtered ? `About ${picked.label}` : "Every project"), button(filtered ? "Show all" : `Only ${picked.label}`, () => void renderChats(!filtered), "link-button"));
    parts.push(row);
  }
  show("Chats", false, ...parts, live, list);
}

// ---- actions --------------------------------------------------------------------------------------------------------

const ACTION_TEXT: Record<"plan" | "build" | "rebuild" | "fix_review" | "discard", (ref: string) => string> = {
  rebuild: (ref) => `Adds factory:build to ${ref} again, so the builder makes a new attempt at its plan and opens a PR.`,
  plan: (ref) => `Adds factory:plan to ${ref}, so the planner writes a plan for you to approve.`,
  build: (ref) => `Adds factory:build to ${ref}, so the builder implements its plan and opens a PR.`,
  fix_review: (ref) => `Adds factory:fix-review to ${ref}. The builder makes one round on the findings of the factory's review of the current head, then the label comes off.`,
  discard: (ref) => `Closes ${ref}. It can be reopened on GitHub.`,
};

/** `onOk`: called once the write succeeded (the plan, build or rebuild was asked for), for a status that follows it. */
function runAction(id: ActionId, repo: string, number: number, isPr: boolean, onOk?: () => void): void {
  const ref = `${repo}#${number}`;
  const label = ACTION_LABEL[id][isPr ? "pr" : "issue"].replace(/…$/, "");
  switch (id) {
    case "plan":
    case "build":
    case "fix_review":
    case "discard":
      return confirmWrite(label, ACTION_TEXT[id](ref), id, { repo, number }, id === "discard" ? "Discard" : label, id === "discard", onOk);
    case "rebuild":
      return confirmWrite(label, ACTION_TEXT.rebuild(ref), "build", { repo, number }, label, false, onOk);
    case "steer":
      return steerSheet(repo, number, isPr);
    case "ship":
      return confirmOnShipPage("ship", repo, number, { repo, pr: number }, "ship");
    case "share":
      return shareSheet(repo, number);
    case "revoke":
      return revokeSheet(repo, number);
  }
}

function sheetBody(title: string, ...children: Child[]): HTMLDivElement {
  const content = el("div", "sheet-content");
  const head = el("div", "sheet-head");
  head.append(el("div", "grabber"), el("h2", "sheet-title", title));
  content.append(head, ...children);
  return content;
}

function sheetButtons(...buttons: HTMLElement[]): HTMLDivElement {
  const row = el("div", "sheet-actions");
  row.append(...buttons);
  return row;
}

function openSheet(content: HTMLElement): void {
  sheet.show(content, content.querySelector(".sheet-title")?.textContent ?? "Confirm");
}

/** A sheet asking to confirm a write, then showing the tool's answer. */
function confirmWrite(title: string, detail: string, tool: ToolName, args: Record<string, unknown>, confirmLabel = "Confirm", danger = false, onOk?: () => void): void {
  const confirm = button(
    confirmLabel,
    () => {
      confirm.disabled = true;
      confirm.textContent = "Working…";
      void callTool(tool, args).then((r) => {
        if (r.ok && !r.isError) onOk?.();
        showResult(title, r);
      });
    },
    danger ? "btn primary danger" : "btn primary",
  );
  openSheet(sheetBody(title, el("p", undefined, detail), sheetButtons(button("Cancel", () => sheet.dismiss(), "btn quiet"), confirm)));
}

function showResult(title: string, r: ToolResult): void {
  if (!r.ok) {
    sheet.close();
    renderProblem(title, r, () => route());
    return;
  }
  const done = button(
    "Done",
    () => {
      sheet.close();
      if (!r.isError) {
        // The briefing the chat shows (if any) gets its buttons redrawn from the new state; a new briefing waits until
        // the owner opens the item again. A screen over the chat (Details, Inbox…) is drawn again.
        const shown = briefSubject();
        if (shown) void refreshBriefButtons(shown.repo, shown.number);
        if (panel.open || !shown) route();
        void refreshBadge(true);
      }
    },
    "btn quiet",
  );
  openSheet(sheetBody(r.isError ? `${title}: not done` : title, renderToolText(doc, r.text) as unknown as Node, sheetButtons(done)));
}

function field(label: string, input: HTMLInputElement | HTMLTextAreaElement, hint?: string): HTMLLabelElement {
  const l = el("label", "field");
  l.append(el("span", "field-label", label), input);
  if (hint) l.append(el("span", "field-hint", hint));
  return l;
}

function steerSheet(repo: string, number: number, isPr: boolean): void {
  const ref = `${repo}#${number}`;
  const text = el("textarea");
  text.maxLength = 8000;
  text.rows = 5;
  const send = button("Send", () => {
    const t = text.value.trim();
    if (!t) return text.focus();
    send.disabled = true;
    void callTool("steer", { repo, number, body: t }).then((r) => showResult(isPr ? "Steer" : "Reply", r));
  });
  openSheet(
    sheetBody(
      isPr ? "Steer" : "Reply",
      field("Comment as you", text, isPr ? `Posted on ${ref}. On a factory PR it redirects the builder.` : `Posted on ${ref}. A reply to a plan revises it.`),
      sheetButtons(button("Cancel", () => sheet.dismiss(), "btn quiet"), send),
    ),
  );
  text.focus();
}

function shareSheet(repo: string, number: number): void {
  const email = el("input");
  email.type = "email";
  email.autocomplete = "off";
  email.maxLength = 254;
  const days = el("input");
  days.type = "number";
  days.min = "1";
  days.max = "30";
  days.placeholder = "Until the PR closes";
  const next = button("Continue", () => {
    const addr = email.value.trim();
    if (!addr) return email.focus();
    const n = days.value === "" ? undefined : Number(days.value);
    const args: Record<string, unknown> = { repo, number, email: addr, ...(n !== undefined && Number.isInteger(n) ? { days: n } : {}) };
    confirmOnShipPage("share_preview", repo, number, args, "share");
  });
  openSheet(
    sheetBody(
      "Share preview",
      field("Guest's email", email),
      field("Days", days, "Optional. You confirm the share on the ship page with your passkey."),
      sheetButtons(button("Cancel", () => sheet.dismiss(), "btn quiet"), next),
    ),
  );
}

function revokeSheet(repo: string, number: number): void {
  const email = el("input");
  email.type = "email";
  email.autocomplete = "off";
  email.maxLength = 254;
  email.placeholder = "Every guest";
  const end = button(
    "End shares",
    () => {
      const addr = email.value.trim();
      end.disabled = true;
      void callTool("revoke_share", { repo, number, ...(addr ? { email: addr } : {}) }).then((r) => showResult("End shares", r));
    },
    "btn primary danger",
  );
  openSheet(sheetBody("End shares", field("Guest's email", email, "Leave empty to end every guest's share of this PR."), sheetButtons(button("Cancel", () => sheet.dismiss(), "btn quiet"), end)));
}

/**
 * Ship and share: the tool only returns a link to ship.globalhost.ai. The sheet says in one line what confirming does
 * (links.ts confirmSummary, from the checked link's own fields) and opens that page as a top-level window, where the
 * owner checks it and uses the ship passkey. Nothing is confirmed in the app. Without a usable link, the server's text.
 */
function confirmOnShipPage(tool: "ship" | "share_preview", repo: string, number: number, args: Record<string, unknown>, kind: ConfirmKind): void {
  const title = confirmTitle(kind, repo, number);
  openSheet(sheetBody(title, el("p", "muted", "Asking the factory…")));
  void callTool(tool, args).then((r) => {
    if (!r.ok) {
      sheet.close();
      renderProblem(title, r, () => route());
      return;
    }
    const link = r.isError ? null : findConfirmLink(r.text, kind);
    const summary = link ? confirmSummary(link, repo, number) : null;
    const close = button("Close", () => sheet.dismiss(), "btn quiet");
    if (!link || !summary) {
      openSheet(sheetBody(`${title}: not ready`, renderToolText(doc, r.text) as unknown as Node, sheetButtons(close)));
      return;
    }
    const a = el("a", "btn primary", kind === "ship" ? "Open the ship page" : "Open the share page");
    a.href = link.url;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    // The page opens in its own window; the sheet goes, and a ship's briefing watches for the merge (watchShip).
    a.addEventListener("click", () => {
      setTimeout(() => sheet.close(), 0);
      if (kind === "ship") watchShip(repo, number);
    });
    openSheet(sheetBody(summary.title, el("p", undefined, summary.line), sheetButtons(close, a)));
  });
}

// ---- push notifications (ADR-0031) ------------------------------------------------------------------------------------
// The MCP Worker sends them; Settings subscribes the device and hands the subscription to the app Worker, which relays
// it with the app's grant. No passkey prompt here (this origin can't run one): connecting the app took the owner's
// consent passkey on the MCP server, and Access guards every request.

const PUSH_TEXT: Record<PushProblem, string> = {
  not_connected: "",
  access_expired: "",
  offline: "You're offline. Try again when you're back online.",
  disabled: "Push notifications aren't turned on in the factory yet.",
  bad_subscription: "The factory didn't accept this browser's push subscription.",
  upstream: "The factory didn't answer. Try again in a moment.",
};

function b64urlToBytes(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "="));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function sameBytes(a: ArrayBuffer | null | undefined, b: Uint8Array): boolean {
  if (!a) return false;
  const x = new Uint8Array(a);
  return x.length === b.length && x.every((v, i) => v === b[i]);
}

function subscriptionJson(s: PushSubscription): SubscriptionJson | null {
  const j = s.toJSON();
  return j.endpoint && j.keys?.p256dh && j.keys.auth ? { endpoint: j.endpoint, keys: { p256dh: j.keys.p256dh, auth: j.keys.auth } } : null;
}

/** The connection: when it ends, and Disconnect. */
async function connectionPanel(): Promise<HTMLElement> {
  const p = el("div", "panel");
  const s = await getSession();
  if (typeof s === "string" || !s.connected || s.endsAt === undefined) {
    if (typeof s !== "string" && !s.connected) return connectCard("none");
    p.append(el("p", "lead", typeof s === "string" && s === "offline" ? "Offline." : "Couldn't read the connection."));
    return p;
  }
  const until = new Date(s.endsAt * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  p.append(
    el("p", "lead", `Connected until ${until}.`),
    el("p", "muted", "The connection lasts 8 hours from when you approved it with your passkey."),
    button("Disconnect", () => void disconnect().then(() => (setBadge(null), renderSettings())), "btn quiet danger"),
  );
  return p;
}

/** Usage will live here (cost by day and by chat). Not built yet. */
function usageRow(): HTMLElement {
  const row = el("div", "panel settings-row");
  row.append(el("span", "settings-row-label", "Usage"), el("span", "settings-row-value", "Coming soon"));
  return row;
}

/** Settings (`#/notifications`, ADR-0031): the connection, push notifications for this device, and usage (later). */
async function renderSettings(): Promise<void> {
  const mine = ++token;
  loading("Settings");
  const conn = await connectionPanel();
  if (mine !== token) return;
  const intro = el("p", undefined, "Get a notification on this device when a plan is ready, a factory PR opens or gets a new preview, a review is posted, or a run fails. Notifications carry only a product name, a number and a link to GitHub.");
  const settings = (...parts: Child[]) => {
    if (mine !== token) return;
    const box = el("div", "panel");
    box.append(intro, ...parts);
    show("Settings", false, el("h3", "group-title", "Connection"), conn, el("h3", "group-title", "Notifications"), box, el("h3", "group-title", "More"), usageRow());
  };
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
    settings(el("p", "muted", "This browser can't get notifications here. On iPhone: Share, then Add to Home Screen, then open Ghost from the home screen."));
    return;
  }
  const key = await getPushKey();
  if (!key.ok) {
    settings(el("p", "muted", key.error === "not_connected" ? "Connect first." : key.error === "access_expired" ? "Your Cloudflare Access session has ended. Reload to sign in." : PUSH_TEXT[key.error]));
    return;
  }
  if (!key.value.enabled || !key.value.vapidPublicKey) {
    settings(el("p", "muted", PUSH_TEXT.disabled));
    return;
  }
  const serverKey = b64urlToBytes(key.value.vapidPublicKey);
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  const msg = el("p", "note", "");
  msg.setAttribute("role", "status");
  const say = (t: string) => {
    msg.textContent = t;
  };
  const failed = (e: PushProblem) => {
    if (e === "not_connected") say("Not connected. Connect first, then try again.");
    else if (e === "access_expired") say("Your Cloudflare Access session has ended. Reload to sign in.");
    else say(PUSH_TEXT[e]);
  };

  const on = button(sub ? "Register this device again" : "Turn on notifications", () => {
    on.disabled = true;
    void (async () => {
      try {
        if ((await Notification.requestPermission()) !== "granted") return say("Notifications are blocked for Ghost. Allow them in Settings, then try again.");
        let s = await reg.pushManager.getSubscription();
        // Subscribed with an older VAPID key: that subscription can't receive anything now.
        if (s && !sameBytes(s.options.applicationServerKey, serverKey)) {
          await s.unsubscribe();
          s = null;
        }
        s ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: serverKey });
        const j = subscriptionJson(s);
        if (!j) return say(PUSH_TEXT.bad_subscription);
        const r = await subscribePush(j);
        if (!r.ok) return failed(r.error);
        sub = s;
        off.hidden = false;
        say(r.value === "subscribed" ? "This device will get notifications. A test notification is on its way." : "Registered, but the test notification couldn't be sent. Try again.");
      } catch {
        say("Couldn't turn on notifications in this browser.");
      } finally {
        on.disabled = false;
      }
    })();
  });
  const off = button(
    "Turn off on this device",
    () => {
      off.disabled = true;
      void (async () => {
        try {
          const s = sub ?? (await reg.pushManager.getSubscription());
          if (s) {
            const r = await unsubscribePush(s.endpoint);
            if (!r.ok) return failed(r.error);
            await s.unsubscribe();
          }
          sub = null;
          off.hidden = true;
          say("Notifications are off on this device.");
        } catch {
          say("Couldn't turn notifications off in this browser.");
        } finally {
          off.disabled = false;
        }
      })();
    },
    "btn quiet",
  );
  off.hidden = !sub;
  const row = el("div", "actions-more");
  row.append(on, off);
  settings(el("p", "muted", sub ? "This device is subscribed." : "This device isn't subscribed."), row, msg);
}

// ---- routing, service worker ----------------------------------------------------------------------------------------

function route(): void {
  if (sheet.open) sheet.close();
  const r = parseRoute(location.hash);
  if (r.screen === "chat") {
    token++;
    if (panel.open) panel.close();
    syncChat();
    return;
  }
  if (r.screen === "inbox") void renderInbox();
  else if (r.screen === "notifications") void renderSettings();
  else if (r.screen === "chats") void renderChats();
  else if (r.screen === "details") void renderItem(r.repo, r.number);
  // An item (and `#/actions/…`, older links and notifications) opens as its briefing in the chat.
  else void briefItem(r.repo, r.number);
}

interface TrustedTypesFactory {
  createPolicy(name: string, rules: { createScriptURL(input: string): string }): { createScriptURL(input: string): unknown };
}

/** Registers the offline shell. Under Trusted Types, `register` takes a TrustedScriptURL: the policy allows "/sw.js" only. */
/** sessionStorage key: the chat to reopen after a reload for a new build. */
const REOPEN_KEY = "ghost-reopen";
/** A new build arriving this soon after the app opened reloads at once: the owner hasn't started reading. */
const JUST_OPENED_MS = 8_000;

function registerServiceWorker(): void {
  if (!("serviceWorker" in navigator)) return;
  const tt = (globalThis as unknown as { trustedTypes?: TrustedTypesFactory }).trustedTypes;
  const url = tt
    ? tt
        .createPolicy(TT_POLICY, {
          createScriptURL: (input) => {
            if (input !== SW_URL) throw new TypeError("ghost-sw: only the app's own service worker");
            return input;
          },
        })
        .createScriptURL(SW_URL)
    : SW_URL;
  let hadController = navigator.serviceWorker.controller !== null;
  void navigator.serviceWorker
    .register(url as string, { scope: "/" })
    .then((reg) => {
      // A home-screen app can stay open for days: look for a new build whenever it comes back to the foreground.
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") void reg.update().catch(() => undefined);
      });
    })
    .catch(() => undefined);
  // The shell is served from the build's cache, so a new build only takes over after a reload. When a new build's worker
  // takes control (not on the very first install), reload once, when nothing would be lost: right after the app opened
  // (the owner hasn't started reading yet), else the next time it comes back to the foreground. The open chat survives
  // it: its id goes to sessionStorage and the reloaded app reopens it.
  let reloaded = false;
  const safeToReload = (): boolean => {
    if (isBusy()) return false;
    for (const t of document.querySelectorAll<HTMLTextAreaElement>("textarea")) if (t.value.trim() !== "") return false;
    return document.querySelector("li.att, dialog[open]") === null;
  };
  const reload = (): void => {
    reloaded = true;
    const id = currentConversation();
    try {
      if (id) sessionStorage.setItem(REOPEN_KEY, id);
    } catch {
      // Storage unavailable: the reload opens a new chat; the old one is still in Chats.
    }
    location.reload();
  };
  const onForeground = (): void => {
    if (document.visibilityState !== "visible" || reloaded) return;
    if (safeToReload()) reload();
  };
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!hadController) {
      hadController = true;
      return;
    }
    if (reloaded) return;
    if (performance.now() < JUST_OPENED_MS && safeToReload()) return reload();
    document.addEventListener("visibilitychange", onForeground);
  });
  // The service worker says when a push arrived (sw.ts), so the count is fresh before the owner opens the inbox.
  navigator.serviceWorker.addEventListener("message", (e: MessageEvent) => {
    const d: unknown = e.data;
    if (typeof d === "object" && d !== null && (d as { type?: unknown }).type === "ghost-push") void refreshBadge(true);
  });
}

function wireHeader(): void {
  onSubjectDetails((repo, number) => go({ screen: "details", repo, number }));
  inboxButton.addEventListener("click", () => go({ screen: "inbox" }));
  pickerButton.addEventListener("click", () => void openPicker());
  applyScope();
  (document.getElementById("open-chats") as HTMLButtonElement).addEventListener("click", () => go({ screen: "chats" }));
  (document.getElementById("open-settings") as HTMLButtonElement).addEventListener("click", () => go({ screen: "notifications" }));
  newButton.addEventListener("click", () => {
    newChat();
    go(chatRoute(currentConversation()));
  });
  // "Plan it" under an idea Ghost filed: the item screen's own plan action and confirm sheet; then the item is read (never
  // written) for the status line that replaces the buttons (plan-status.ts).
  onPlanIdea({
    run: (id, repo, number, onOk) => runAction(id, repo, number, false, onOk),
    read: async (repo, number) => {
      const r = await callTool("item", { repo, number, structured: true });
      const model = r.ok && !r.isError ? parseItem(r.structured) : null;
      return model && model.repo === repo && model.number === number && model.kind === "issue" ? model : null;
    },
  });
  onBusy((b) => {
    newButton.disabled = b;
    // Not while Ghost answers: the header would name another project than the conversation on screen.
    pickerButton.disabled = b;
  });
}

// The chat is the page behind every sheet: it always fills the visual viewport (chat.css).
document.documentElement.classList.add("chat-mode");
window.addEventListener("hashchange", route);
window.addEventListener("online", () => void refreshStatus());
window.addEventListener("offline", () => void refreshStatus());
// Back to the home-screen app after a while: the grant may have lapsed, and the count may have moved.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    void refreshStatus();
    void refreshBadge();
  }
});
window.addEventListener("focus", () => void refreshBadge());
registerServiceWorker();
wireHeader();
void renderChat(main).then(() => {
  chatReady = true;
  // A link to a conversation (#/chat/<id>) opens it; it wins over the chat kept across a reload for a new build.
  if (parseRoute(location.hash).screen === "chat" && chatLinkAction(location.hash, currentConversation())) return syncChat();
  let id: string | null = null;
  try {
    id = sessionStorage.getItem(REOPEN_KEY);
    sessionStorage.removeItem(REOPEN_KEY);
  } catch {
    // Storage unavailable: nothing to reopen.
  }
  if (id && /^[A-Za-z0-9_-]{1,64}$/.test(id)) void openConversation(id);
});
void refreshStatus();
void refreshBadge(true);
route();
