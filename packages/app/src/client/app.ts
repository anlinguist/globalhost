// The G.Host app shell (ADR-0027): Inbox, Item and Actions over the MCP tools, through the app Worker. No chat agent
// yet. Every string reaches the page as text (render.ts); the CSP's Trusted Types refuse any HTML sink anyway.
import { callTool, disconnect, getSession, startConnect, type ToolName, type ToolResult } from "./api.js";
import { findConfirmLink, type ConfirmKind } from "./links.js";
import { renderToolText, stripPreamble, type MiniDocument } from "./render.js";
import { itemKind, parseRoute, routeHash, type Route } from "./routes.js";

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

function button(label: string, onClick: () => void, cls = "btn"): HTMLButtonElement {
  const b = el("button", cls, label);
  b.type = "button";
  b.addEventListener("click", onClick);
  return b;
}

function show(...children: Child[]): void {
  main.replaceChildren(...children);
  main.focus({ preventScroll: true });
}

function heading(text: string): HTMLHeadingElement {
  return el("h1", "title", text);
}

function loading(what: string): void {
  show(heading(what), el("p", "muted", "Loading…"));
}

// ---- connection and errors ------------------------------------------------------------------------------------------

const REASON_TEXT: Record<string, string> = {
  none: "G.Host isn't connected to the factory yet.",
  expired: "The connection lasts 8 hours and has ended.",
  revoked: "The MCP server ended this connection (a newer one, or a revoke).",
  uncertain: "A token renewal didn't get a clear answer, so the app dropped the connection rather than risk reusing it.",
  refresh_failed: "The MCP server refused to renew the connection.",
};

function renderConnect(reason: string): void {
  const go = button("Connect", () => {
    go.disabled = true;
    void startConnect().then((url) => {
      if (url) location.assign(url);
      else {
        go.disabled = false;
        statusEl.textContent = "Couldn't start connecting. Try again.";
      }
    });
  });
  show(
    heading("Connect"),
    el("p", undefined, REASON_TEXT[reason] ?? REASON_TEXT.none),
    el("p", "muted", "Connecting opens the globalhost MCP server: sign in with GitHub if asked, then approve with your passkey there. The connection lasts 8 hours."),
    go,
  );
  void refreshStatus();
}

function renderProblem(r: Exclude<ToolResult, { ok: true }>): void {
  if (r.error === "not_connected") return renderConnect(r.reason);
  if (r.error === "access_expired") {
    show(heading("Signed out"), el("p", undefined, "Your Cloudflare Access session has ended."), button("Reload to sign in", () => location.reload()));
    return;
  }
  if (r.error === "offline") {
    show(heading("Offline"), el("p", undefined, "You're offline. The factory can't be reached until you're back online."), button("Try again", () => route()));
    return;
  }
  show(heading("Something went wrong"), el("p", undefined, "The factory didn't answer. Try again in a moment."), button("Try again", () => route()));
}

async function refreshStatus(): Promise<void> {
  const s = await getSession();
  if (typeof s === "string") {
    statusEl.replaceChildren(el("span", "muted", s === "offline" ? "Offline" : ""));
    return;
  }
  if (!s.connected || s.endsAt === undefined) {
    statusEl.replaceChildren(el("span", "muted", "Not connected"));
    return;
  }
  const until = new Date(s.endsAt * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const off = button(
    "Disconnect",
    () => {
      void disconnect().then(() => renderConnect("none"));
    },
    "link",
  );
  statusEl.replaceChildren(el("span", "muted", `Connected until ${until} · `), off);
}

// ---- screens --------------------------------------------------------------------------------------------------------

function go(r: Route): void {
  location.hash = routeHash(r);
}

async function renderInbox(): Promise<void> {
  loading("Inbox");
  const r = await callTool("inbox", {});
  if (!r.ok) return renderProblem(r);
  const out = renderToolText(doc, r.text, { onRef: (ref) => go({ screen: "item", repo: ref.repo, number: ref.number }) }) as unknown as Node;
  show(heading("Inbox"), out, button("Refresh", () => void renderInbox(), "btn secondary"));
}

async function renderItem(repo: string, number: number): Promise<void> {
  loading(`${repo}#${number}`);
  const r = await callTool("item", { repo, number });
  if (!r.ok) return renderProblem(r);
  const out = renderToolText(doc, r.text, { onRef: (ref) => go({ screen: "item", repo: ref.repo, number: ref.number }) }) as unknown as Node;
  const nav = el("div", "row");
  nav.append(button("Back to inbox", () => go({ screen: "inbox" }), "btn secondary"));
  if (!r.isError) nav.append(button("Actions", () => go({ screen: "actions", repo, number })));
  show(heading(`${repo}#${number}`), out, nav);
}

/** A sheet asking to confirm a write, then showing the tool's answer. */
function confirmWrite(title: string, detail: string, tool: ToolName, args: Record<string, unknown>): void {
  const body = el("div", "sheet-content");
  const confirm = button("Confirm", () => {
    confirm.disabled = true;
    void callTool(tool, args).then((r) => showResult(title, r));
  });
  const actions = el("div", "row");
  actions.append(button("Cancel", () => sheet.close(), "btn secondary"), confirm);
  body.append(el("h2", "title", title), el("p", undefined, detail), actions);
  openSheet(body);
}

function showResult(title: string, r: ToolResult): void {
  if (!r.ok) {
    sheet.close();
    renderProblem(r);
    return;
  }
  const body = el("div", "sheet-content");
  body.append(el("h2", "title", r.isError ? `${title}: not done` : title), renderToolText(doc, r.text) as unknown as Node, button("Close", () => sheet.close(), "btn secondary"));
  openSheet(body);
}

/**
 * Ship and share: the tool only returns a link to ship.globalhost.ai. The sheet shows the server's text and opens that
 * page as a top-level window, where the owner checks it and uses the ship passkey. Nothing is confirmed in the app.
 */
function confirmOnShipPage(title: string, tool: "ship" | "share_preview", args: Record<string, unknown>, kind: ConfirmKind): void {
  const body = el("div", "sheet-content");
  body.append(el("h2", "title", title), el("p", "muted", "Asking the factory…"));
  openSheet(body);
  void callTool(tool, args).then((r) => {
    if (!r.ok) {
      sheet.close();
      renderProblem(r);
      return;
    }
    const link = r.isError ? null : findConfirmLink(r.text, kind);
    const next = el("div", "sheet-content");
    next.append(el("h2", "title", link ? title : `${title}: not ready`), renderToolText(doc, r.text) as unknown as Node);
    if (link) {
      const a = el("a", "btn", kind === "ship" ? "Open the ship page" : "Open the share page");
      a.href = link.url;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      next.append(
        el("p", undefined, "Nothing has happened yet. Check what the page shows, then confirm there with your ship passkey."),
        a,
      );
    }
    next.append(button("Close", () => sheet.close(), "btn secondary"));
    openSheet(next);
  });
}

function openSheet(content: Node): void {
  sheet.replaceChildren(content);
  if (!sheet.open) sheet.showModal();
}

function field(label: string, input: HTMLInputElement | HTMLTextAreaElement): HTMLLabelElement {
  const l = el("label", "field");
  l.append(el("span", undefined, label), input);
  return l;
}

async function renderActions(repo: string, number: number): Promise<void> {
  loading(`Actions · ${repo}#${number}`);
  const r = await callTool("item", { repo, number });
  if (!r.ok) return renderProblem(r);
  const kind = r.isError ? null : itemKind(stripPreamble(r.text));
  const ref = `${repo}#${number}`;
  const parts: Child[] = [heading(`Actions · ${ref}`)];
  if (kind === null) {
    parts.push(renderToolText(doc, r.text) as unknown as Node);
    show(...parts, button("Back", () => go({ screen: "item", repo, number }), "btn secondary"));
    return;
  }

  if (kind === "issue") {
    const row = el("div", "row");
    row.append(
      button("Ask for a plan", () => confirmWrite("Ask for a plan", `Add factory:plan to ${ref}, so the planner writes a plan.`, "plan", { repo, number })),
      button("Approve the build", () => confirmWrite("Approve the build", `Add factory:build to ${ref}, so the builder implements its plan.`, "build", { repo, number })),
    );
    parts.push(el("h2", "subtitle", "Plan and build"), row);
  }

  const steerText = el("textarea");
  steerText.maxLength = 8000;
  steerText.rows = 4;
  const steer = el("form", "card");
  steer.append(
    el("h2", "subtitle", "Steer"),
    el("p", "muted", kind === "issue" ? "A comment as you: a reply to a plan revises it." : "A comment as you: on a factory PR it redirects the builder."),
    field("Comment", steerText),
    button("Send", () => {
      const body = steerText.value.trim();
      if (body) confirmWrite("Steer", `Comment on ${ref} as you.`, "steer", { repo, number, body });
    }),
  );
  steer.addEventListener("submit", (e) => e.preventDefault());
  parts.push(steer);

  if (kind === "pull request") {
    parts.push(el("h2", "subtitle", "Ship"), button("Ship…", () => confirmOnShipPage(`Ship ${ref}`, "ship", { repo, pr: number }, "ship")));

    const email = el("input");
    email.type = "email";
    email.autocomplete = "off";
    email.maxLength = 254;
    const days = el("input");
    days.type = "number";
    days.min = "1";
    days.max = "30";
    days.placeholder = "until the PR closes";
    const share = el("form", "card");
    share.append(
      el("h2", "subtitle", "Share the preview"),
      field("Guest's email", email),
      field("Days (optional)", days),
      button("Share…", () => {
        const addr = email.value.trim();
        if (!addr) return;
        const n = days.value === "" ? undefined : Number(days.value);
        const args: Record<string, unknown> = { repo, number, email: addr, ...(n !== undefined && Number.isInteger(n) ? { days: n } : {}) };
        confirmOnShipPage(`Share ${ref}`, "share_preview", args, "share");
      }),
    );
    share.addEventListener("submit", (e) => e.preventDefault());

    const revokeEmail = el("input");
    revokeEmail.type = "email";
    revokeEmail.autocomplete = "off";
    revokeEmail.maxLength = 254;
    revokeEmail.placeholder = "every guest";
    const revoke = el("form", "card");
    revoke.append(
      el("h2", "subtitle", "Revoke shares"),
      field("Guest's email (optional)", revokeEmail),
      button("Revoke…", () => {
        const addr = revokeEmail.value.trim();
        confirmWrite("Revoke shares", addr ? `End this guest's share of ${ref}.` : `End every guest's share of ${ref}.`, "revoke_share", { repo, number, ...(addr ? { email: addr } : {}) });
      }),
    );
    revoke.addEventListener("submit", (e) => e.preventDefault());
    parts.push(share, revoke);
  }

  parts.push(button("Back", () => go({ screen: "item", repo, number }), "btn secondary"));
  show(...parts);
}

// ---- routing, service worker ----------------------------------------------------------------------------------------

function route(): void {
  if (sheet.open) sheet.close();
  const r = parseRoute(location.hash);
  if (r.screen === "inbox") void renderInbox();
  else if (r.screen === "item") void renderItem(r.repo, r.number);
  else void renderActions(r.repo, r.number);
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
registerServiceWorker();
void refreshStatus();
route();
