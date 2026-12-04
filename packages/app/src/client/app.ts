// The G.Host app shell (ADR-0030): Inbox, Item and its actions over the MCP tools, through the app Worker. No chat
// agent yet. Every string reaches the page as text (render.ts, view.ts); the CSP's Trusted Types refuse any HTML sink.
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
import { initChatEntry, renderChat } from "./chat.js";
import { findConfirmLink, type ConfirmKind } from "./links.js";
import { fallbackActions, parseInbox, parseItem, parseProducts, pickScope, scopes, type ActionId } from "./model.js";
import { renderToolText, stripPreamble, type MiniDocument } from "./render.js";
import { itemKind, parseRoute, routeHash, type Route } from "./routes.js";
import { headerStatus, needsStaleNote, RECONNECT_LABEL, STALE_NOTE } from "./status.js";
import { ACTION_LABEL, inboxView, itemView } from "./view.js";

/** Must match TT_POLICY in the Worker's CSP (`trusted-types ghost-sw`). */
const TT_POLICY = "ghost-sw";
const SW_URL = "/sw.js";

const doc = document as unknown as MiniDocument;
const main = document.getElementById("main") as HTMLElement;
const statusEl = document.getElementById("status") as HTMLElement;
const sheet = document.getElementById("sheet") as HTMLDialogElement;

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

function show(...children: Child[]): void {
  // Every new screen starts as not live; the inbox and item mark themselves once their data has come.
  delete main.dataset.live;
  main.replaceChildren(...children);
  main.focus({ preventScroll: true });
}

function heading(text: string): HTMLHeadingElement {
  return el("h1", "title", text);
}

function back(): HTMLButtonElement {
  return button("Inbox", () => go({ screen: "inbox" }), "back");
}

function loading(what: string, withBack = false): void {
  const skeleton = el("div", "skeleton");
  for (let i = 0; i < 4; i++) skeleton.append(el("div", "skeleton-row"));
  show(...(withBack ? [back()] : []), heading(what), skeleton);
}

// ---- connection and errors ------------------------------------------------------------------------------------------

const REASON_TEXT: Record<string, string> = {
  none: "G.Host isn't connected to the factory yet.",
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

function renderConnect(reason: string): void {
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
  show(heading("Connect"), card);
  void refreshStatus();
}

function renderProblem(r: Exclude<ToolResult, { ok: true }>): void {
  if (r.error === "not_connected") return renderConnect(r.reason);
  const panel = (lead: string, action: HTMLButtonElement) => {
    const p = el("div", "panel");
    p.append(el("p", "lead", lead), action);
    return p;
  };
  if (r.error === "access_expired") return show(heading("Signed out"), panel("Your Cloudflare Access session has ended.", button("Reload to sign in", () => location.reload())));
  if (r.error === "offline") return show(heading("Offline"), panel("You're offline. The factory can't be reached until you're back online.", button("Try again", () => route())));
  show(heading("Something went wrong"), panel("The factory didn't answer. Try again in a moment.", button("Try again", () => route())));
}

/**
 * The header's one line of connection state: empty while all is well, "Offline", or a Reconnect button when the grant
 * has lapsed. A screen of factory data still showing then gets a note that it may be out of date (status.ts).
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
    statusEl.replaceChildren(b);
  } else statusEl.textContent = st.kind === "offline" ? "Offline" : "";
  const note = main.querySelector(".stale-note");
  if (needsStaleNote(main.dataset.live === "1", st)) {
    if (!note) main.prepend(el("p", "note stale-note", STALE_NOTE));
  } else note?.remove();
}

/** Marks the screen as showing data fetched just now, and checks the header against it. */
function markLive(): void {
  main.dataset.live = "1";
  void refreshStatus();
}

// ---- screens --------------------------------------------------------------------------------------------------------

function go(r: Route): void {
  location.hash = routeHash(r);
}

const openItem = (repo: string, number: number) => go({ screen: "item", repo, number });

/** The last product or project picked in the switcher, on this device only. Read back only if it's still a scope. */
const SCOPE_KEY = "ghost.scope";
const savedScope = (): string | null => {
  try {
    return localStorage.getItem(SCOPE_KEY);
  } catch {
    return null;
  }
};
const saveScope = (id: string): void => {
  try {
    localStorage.setItem(SCOPE_KEY, id);
  } catch {
    // Private mode or storage off: the switcher still works, it just isn't remembered.
  }
};

async function renderInbox(): Promise<void> {
  loading("Inbox");
  // Products (for the switcher) alongside the inbox; the inbox still shows if they don't come.
  const [r, p] = await Promise.all([callTool("inbox", { structured: true }), callTool("products", { structured: true })]);
  if (!r.ok) return renderProblem(r);
  const top = el("div", "screen-head");
  top.append(heading("Inbox"), button("Refresh", () => void renderInbox(), "btn quiet small"));
  const model = r.isError ? null : parseInbox(r.structured);
  if (!model) {
    // Without a structured copy (an older MCP server, or a refusal): the tool's text, as before.
    show(top, renderToolText(doc, r.text, { onRef: (ref) => openItem(ref.repo, ref.number) }) as unknown as Node);
    markLive();
    return;
  }
  const list = scopes(model, p.ok && !p.isError ? parseProducts(p.structured) : null);
  const draw = (id: string | null) => {
    const view = inboxView(doc, model, { open: openItem, select: (next) => (saveScope(next), draw(next)) }, { scopes: list, selected: pickScope(list, id) });
    main.replaceChildren(top, view as unknown as Node);
  };
  show(top);
  draw(savedScope());
  markLive();
}

async function renderItem(repo: string, number: number): Promise<void> {
  loading(`${repo.split("/")[1]} #${number}`, true);
  const r = await callTool("item", { repo, number, structured: true });
  if (!r.ok) return renderProblem(r);
  const model = r.isError ? null : parseItem(r.structured);
  if (model && model.repo === repo && model.number === number) {
    const isPr = model.kind === "pr";
    const view = itemView(doc, model, { action: (id) => runAction(id, repo, number, isPr), open: openItem });
    show(back(), view as unknown as Node);
    markLive();
    return;
  }
  // The text, with every action of its kind (the server refuses whichever doesn't fit).
  const out = renderToolText(doc, r.text, { onRef: (ref) => openItem(ref.repo, ref.number) }) as unknown as Node;
  const kind = r.isError ? null : itemKind(stripPreamble(r.text));
  const parts: Child[] = [back(), heading(`${repo.split("/")[1]} #${number}`)];
  if (kind) {
    const row = el("div", "actions-more");
    for (const id of fallbackActions(kind)) row.append(button(ACTION_LABEL[id][kind === "issue" ? "issue" : "pr"], () => runAction(id, repo, number, kind === "pull request"), "btn quiet"));
    parts.push(row);
  }
  show(...parts, out);
  markLive();
}

// ---- actions --------------------------------------------------------------------------------------------------------

const ACTION_TEXT: Record<"plan" | "build" | "rebuild" | "fix_review" | "discard", (ref: string) => string> = {
  rebuild: (ref) => `Adds factory:build to ${ref} again, so the builder makes a new attempt at its plan and opens a PR.`,
  plan: (ref) => `Adds factory:plan to ${ref}, so the planner writes a plan for you to approve.`,
  build: (ref) => `Adds factory:build to ${ref}, so the builder implements its plan and opens a PR.`,
  fix_review: (ref) => `Adds factory:fix-review to ${ref}. The builder makes one round on the findings of the factory's review of the current head, then the label comes off.`,
  discard: (ref) => `Closes ${ref}. It can be reopened on GitHub.`,
};

function runAction(id: ActionId, repo: string, number: number, isPr: boolean): void {
  const ref = `${repo}#${number}`;
  const label = ACTION_LABEL[id][isPr ? "pr" : "issue"].replace(/…$/, "");
  switch (id) {
    case "plan":
    case "build":
    case "fix_review":
    case "discard":
      return confirmWrite(label, ACTION_TEXT[id](ref), id, { repo, number }, id === "discard" ? "Discard" : label, id === "discard");
    case "rebuild":
      return confirmWrite(label, ACTION_TEXT.rebuild(ref), "build", { repo, number }, label);
    case "steer":
      return steerSheet(repo, number, isPr);
    case "ship":
      return confirmOnShipPage(`Ship ${ref}`, "ship", { repo, pr: number }, "ship");
    case "share":
      return shareSheet(repo, number);
    case "revoke":
      return revokeSheet(repo, number);
  }
}

function sheetBody(title: string, ...children: Child[]): HTMLDivElement {
  const body = el("div", "sheet-content");
  body.append(el("div", "grabber"), el("h2", "sheet-title", title), ...children);
  return body;
}

function sheetButtons(...buttons: HTMLElement[]): HTMLDivElement {
  const row = el("div", "sheet-actions");
  row.append(...buttons);
  return row;
}

/** A sheet asking to confirm a write, then showing the tool's answer. */
function confirmWrite(title: string, detail: string, tool: ToolName, args: Record<string, unknown>, confirmLabel = "Confirm", danger = false): void {
  const confirm = button(
    confirmLabel,
    () => {
      confirm.disabled = true;
      confirm.textContent = "Working…";
      void callTool(tool, args).then((r) => showResult(title, r));
    },
    danger ? "btn primary danger" : "btn primary",
  );
  openSheet(sheetBody(title, el("p", undefined, detail), sheetButtons(button("Cancel", () => sheet.close(), "btn quiet"), confirm)));
}

function showResult(title: string, r: ToolResult): void {
  if (!r.ok) {
    sheet.close();
    renderProblem(r);
    return;
  }
  const done = button(
    "Done",
    () => {
      sheet.close();
      if (!r.isError) route();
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
  const body = el("textarea");
  body.maxLength = 8000;
  body.rows = 5;
  const send = button("Send", () => {
    const text = body.value.trim();
    if (!text) return body.focus();
    send.disabled = true;
    void callTool("steer", { repo, number, body: text }).then((r) => showResult(isPr ? "Steer" : "Reply", r));
  });
  openSheet(
    sheetBody(
      isPr ? "Steer" : "Reply",
      field("Comment as you", body, isPr ? `Posted on ${ref}. On a factory PR it redirects the builder.` : `Posted on ${ref}. A reply to a plan revises it.`),
      sheetButtons(button("Cancel", () => sheet.close(), "btn quiet"), send),
    ),
  );
  body.focus();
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
    confirmOnShipPage(`Share ${repo}#${number}`, "share_preview", args, "share");
  });
  openSheet(
    sheetBody(
      "Share preview",
      field("Guest's email", email),
      field("Days", days, "Optional. You confirm the share on the ship page with your passkey."),
      sheetButtons(button("Cancel", () => sheet.close(), "btn quiet"), next),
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
  openSheet(sheetBody("End shares", field("Guest's email", email, "Leave empty to end every guest's share of this PR."), sheetButtons(button("Cancel", () => sheet.close(), "btn quiet"), end)));
}

/**
 * Ship and share: the tool only returns a link to ship.globalhost.ai. The sheet shows the server's text and opens that
 * page as a top-level window, where the owner checks it and uses the ship passkey. Nothing is confirmed in the app.
 */
function confirmOnShipPage(title: string, tool: "ship" | "share_preview", args: Record<string, unknown>, kind: ConfirmKind): void {
  openSheet(sheetBody(title, el("p", "muted", "Asking the factory…")));
  void callTool(tool, args).then((r) => {
    if (!r.ok) {
      sheet.close();
      renderProblem(r);
      return;
    }
    const link = r.isError ? null : findConfirmLink(r.text, kind);
    const parts: Child[] = [renderToolText(doc, r.text) as unknown as Node];
    const buttons: HTMLElement[] = [button("Close", () => sheet.close(), "btn quiet")];
    if (link) {
      const a = el("a", "btn primary", kind === "ship" ? "Open the ship page" : "Open the share page");
      a.href = link.url;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      parts.push(el("p", "note", "Nothing has happened yet. Check what the page shows, then confirm there with your ship passkey."));
      buttons.push(a);
    }
    openSheet(sheetBody(link ? title : `${title}: not ready`, ...parts, sheetButtons(...buttons)));
  });
}

function openSheet(content: Node): void {
  sheet.replaceChildren(content);
  if (!sheet.open) sheet.showModal();
}

// Tapping the backdrop closes the sheet (the dialog element itself is the backdrop's hit target).
sheet.addEventListener("click", (e) => {
  if (e.target === sheet) sheet.close();
});

// ---- push notifications (ADR-0031) ------------------------------------------------------------------------------------
// The MCP Worker sends them; this screen subscribes the device and hands the subscription to the app Worker, which relays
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
    p.append(el("p", "lead", typeof s === "string" && s === "offline" ? "Offline." : "Not connected."), button("Connect", () => renderConnect("none")));
    return p;
  }
  const until = new Date(s.endsAt * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  p.append(
    el("p", "lead", `Connected until ${until}.`),
    el("p", "muted", "The connection lasts 8 hours from when you approved it with your passkey."),
    button("Disconnect", () => void disconnect().then(() => renderConnect("none")), "btn quiet danger"),
  );
  return p;
}

/** Settings (`#/notifications`, ADR-0031): the connection, then push notifications for this device. */
async function renderNotifications(): Promise<void> {
  loading("Settings", true);
  const conn = await connectionPanel();
  const intro = el("p", undefined, "Get a notification on this device when a plan is ready, a factory PR opens or gets a new preview, a review is posted, or a run fails. Notifications carry only a product name, a number and a link to GitHub.");
  const settings = (...parts: Child[]) => {
    const panel = el("div", "panel");
    panel.append(intro, ...parts);
    show(back(), heading("Settings"), el("h2", "group-title", "Connection"), conn, el("h2", "group-title", "Notifications"), panel);
  };
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
    settings(el("p", "muted", "This browser can't get notifications here. On iPhone: Share, then Add to Home Screen, then open G.Host from the home screen."));
    return;
  }
  const key = await getPushKey();
  if (!key.ok) {
    if (key.error === "not_connected" || key.error === "access_expired") return renderProblem(key.error === "not_connected" ? { ok: false, error: "not_connected", reason: key.reason ?? "none" } : { ok: false, error: "access_expired" });
    settings(el("p", "muted", PUSH_TEXT[key.error]));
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
  const failed = (e: PushProblem, reason?: string) => {
    if (e === "not_connected" || e === "access_expired") renderProblem(e === "not_connected" ? { ok: false, error: "not_connected", reason: reason ?? "none" } : { ok: false, error: "access_expired" });
    else say(PUSH_TEXT[e]);
  };

  const on = button(sub ? "Register this device again" : "Turn on notifications", () => {
    on.disabled = true;
    void (async () => {
      try {
        if ((await Notification.requestPermission()) !== "granted") return say("Notifications are blocked for G.Host. Allow them in Settings, then try again.");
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
        if (!r.ok) return failed(r.error, r.reason);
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
            if (!r.ok) return failed(r.error, r.reason);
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
  // The chat fills the viewport while it shows (chat.css); every other screen scrolls the page as usual.
  document.documentElement.classList.remove("chat-mode", "chat-keyboard");
  if (r.screen === "inbox") void renderInbox();
  else if (r.screen === "notifications") void renderNotifications();
  else if (r.screen === "chat") void renderChat(show);
  // `#/actions/…` (older links and notifications) opens the item: its actions are on it now.
  else void renderItem(r.repo, r.number);
}

interface TrustedTypesFactory {
  createPolicy(name: string, rules: { createScriptURL(input: string): string }): { createScriptURL(input: string): unknown };
}

/** Registers the offline shell. Under Trusted Types, `register` takes a TrustedScriptURL: the policy allows "/sw.js" only. */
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
  void navigator.serviceWorker.register(url as string, { scope: "/" }).catch(() => undefined);
}

window.addEventListener("hashchange", route);
window.addEventListener("online", () => void refreshStatus());
window.addEventListener("offline", () => void refreshStatus());
// Back to the home-screen app after a while: the grant may have lapsed under the screen that's showing.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") void refreshStatus();
});
registerServiceWorker();
initChatEntry();
void refreshStatus();
route();
