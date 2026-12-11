// The Inbox and Item screens, built from the structured copy (model.ts). Same rules as render.ts (ADR-0030 §5): every
// string goes in as text, nothing the owner didn't write becomes a link, a button label or markup, and untrusted text
// carries a small "not you" marker so it can't pass for the owner's or the app's own words (the bot's titles skip it in
// inbox rows, where nearly every row is the bot's). Written against the same
// minimal DOM as render.ts, so the tests run it with a fake that has no HTML sinks.
import { derive, filterInbox, groupInbox, itemActions, itemSituation, parseShares, type ActionId, type Card, type Chip, type Inbox, type Item, type Scope, type Text } from "./model.js";
import { renderMarkdown } from "./markdown.js";
import { statusLine, type HomeSummary } from "./project.js";
import { safeLink, type MiniDocument, type MiniElement } from "./render.js";

type Tag = Parameters<MiniDocument["createElement"]>[0];

function make(doc: MiniDocument, tag: Tag, cls?: string, text?: string): MiniElement {
  const e = doc.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** `owner/name` shown as just the name: every product has the same owner. */
const shortRepo = (repo: string) => repo.slice(repo.indexOf("/") + 1);

/**
 * A free-text field, inline. Untrusted text is plain text in its own span, after a marker saying who wrote it. The
 * marker is the app's text; nothing from the field reaches an attribute. `botTag: false` (inbox rows) leaves the bot's
 * marker off: on a list where nearly every title is the bot's it says nothing, so only "not you" stands out there.
 */
export function textInline(doc: MiniDocument, t: Text, cls: string, botTag = true): MiniElement {
  const wrap = make(doc, "span", `${cls} ${t.trusted ? "t-owner" : "t-untrusted"}`);
  if (!t.trusted && (t.by !== "bot" || botTag)) wrap.append(make(doc, "span", "from", t.by === "bot" ? "bot" : "not you"));
  wrap.append(make(doc, "span", "t-body", t.text.replace(/\s+/g, " ").trim() || "(no title)"));
  return wrap;
}

/**
 * A free-text field as a block (bodies, comments, the plan, the review), as the presentation-only markdown subset of
 * markdown.ts: no links, images, HTML or anything interactive, headings only as a bold line. Untrusted text stays in
 * its own box under the line saying who wrote it, so it can't pass for the app's own screen.
 */
export function textBlock(doc: MiniDocument, t: Text): MiniElement {
  const box = make(doc, "div", t.trusted ? "block t-owner" : "block t-untrusted");
  if (!t.trusted) box.append(make(doc, "p", "from-line", t.by === "bot" ? "Written by the factory's bot, not you" : "Not written by you"));
  const shown = t.text.trim();
  box.append(shown === "" ? make(doc, "p", "block-text", "(empty)") : renderMarkdown(doc, shown, "block-text md"));
  return box;
}

/** A status: plain words in the tone's color. No pill, no badge: the words carry it. */
function chip(doc: MiniDocument, c: Chip): MiniElement {
  return make(doc, "span", `status tone-${c.tone}`, c.label);
}

// ---- inbox ----------------------------------------------------------------------------------------------------------

export interface InboxHandlers {
  open(repo: string, number: number): void;
  /** Picks a product or project in the switcher. */
  select?(scopeId: string): void;
}

export interface InboxScope {
  scopes: Scope[];
  selected: Scope;
}

/**
 * The product switcher: All, then each project or product, with how many items in it need the owner. Labels are the
 * app's text or names that passed the server's slug pattern; they go in as text, and only the scope id (never shown,
 * never an attribute) reaches the handler.
 */
function scopeBar(doc: MiniDocument, sc: InboxScope, h: InboxHandlers): MiniElement {
  const nav = make(doc, "nav", "scopes");
  nav.setAttribute("aria-label", "Products");
  for (const s of sc.scopes) {
    const on = s.id === sc.selected.id;
    const b = make(doc, "button", on ? "scope on" : "scope");
    b.setAttribute("type", "button");
    b.setAttribute("aria-pressed", on ? "true" : "false");
    b.append(make(doc, "span", "scope-name", s.label));
    if (s.needs > 0) b.append(make(doc, "span", "scope-count", String(s.needs)));
    b.addEventListener("click", () => h.select?.(s.id));
    nav.append(b);
  }
  return nav;
}

function cardRow(doc: MiniDocument, c: Card, h: InboxHandlers): MiniElement {
  const li = make(doc, "li", "row-item");
  const b = make(doc, "button", "row");
  b.setAttribute("type", "button");
  b.setAttribute("aria-label", `${c.repo} #${c.number}: ${c.line}`);
  const top = make(doc, "span", "row-top");
  top.append(textInline(doc, c.title, "row-title", false));
  const meta = make(doc, "span", "row-meta");
  // Where it stands, in Ghost's words from its state (never a label name), in the tone's color.
  meta.append(make(doc, "span", `row-line tone-${c.chip.tone}`, c.line), make(doc, "span", "row-ref", `${shortRepo(c.repo)} #${c.number}`));
  b.append(top, meta);
  b.addEventListener("click", () => h.open(c.repo, c.number));
  li.append(b);
  return li;
}

const GROUPS = [
  { key: "needs", title: "Needs you", empty: "Nothing needs you right now." },
  { key: "progress", title: "In progress", empty: "Nothing is being built." },
  { key: "done", title: "Done this week", empty: null },
] as const;

export function inboxView(doc: MiniDocument, inbox: Inbox, h: InboxHandlers, sc?: InboxScope): MiniElement {
  const root = make(doc, "div", "inbox");
  // The switcher shows once there's more than one product to choose between.
  if (sc && sc.scopes.length > 2) root.append(scopeBar(doc, sc, h));
  const groups = groupInbox(filterInbox(inbox, sc?.selected.repos ?? null));
  const where = sc && sc.selected.repos ? ` in ${sc.selected.label}` : "";
  for (const g of GROUPS) {
    const cards = groups[g.key];
    if (cards.length === 0 && g.empty === null) continue;
    const sec = make(doc, "section", `group group-${g.key}`);
    const head = make(doc, "h2", "group-title", g.title);
    if (cards.length > 0) head.append(make(doc, "span", "count", String(cards.length)));
    sec.append(head);
    if (cards.length === 0) sec.append(make(doc, "p", "empty", g.key === "needs" ? `Nothing${where} needs you right now.` : `Nothing${where} is being built.`));
    else {
      const list = make(doc, "ul", "list");
      for (const c of cards) list.append(cardRow(doc, c, h));
      sec.append(list);
    }
    root.append(sec);
  }
  return root;
}

// ---- item -----------------------------------------------------------------------------------------------------------

export const ACTION_LABEL: Record<ActionId, { issue: string; pr: string }> = {
  plan: { issue: "Ask for a plan", pr: "Ask for a plan" },
  build: { issue: "Approve plan and build", pr: "Approve plan and build" },
  rebuild: { issue: "Build again", pr: "Build again" },
  steer: { issue: "Reply", pr: "Steer" },
  fix_review: { issue: "Fix the review", pr: "Fix the review" },
  ship: { issue: "Ship", pr: "Ship…" },
  share: { issue: "Share preview…", pr: "Share preview…" },
  revoke: { issue: "End shares…", pr: "End shares…" },
  discard: { issue: "Discard", pr: "Discard" },
};

export interface ItemHandlers {
  action(id: ActionId): void;
  /** Opens another item in the app: the PR of an issue, or the issue of a PR. */
  open?(repo: string, number: number): void;
}

/** An in-app link to a related item. Its number is an integer the parser checked; its label is the app's text. */
function related(doc: MiniDocument, item: Item, number: number, label: string, cls: string, h: ItemHandlers): MiniElement {
  const b = make(doc, "button", cls, label);
  b.setAttribute("type", "button");
  b.addEventListener("click", () => h.open?.(item.repo, number));
  return b;
}

const GATE_CHIP: Record<"waiting" | "in-progress" | "refused", Chip> = {
  waiting: { label: "Waiting for your ship", tone: "calm" },
  "in-progress": { label: "Shipping", tone: "calm" },
  refused: { label: "Ship refused", tone: "warn" },
};

const VERDICT_TEXT = { pass: "Passed", changes: "Changes asked", escalate: "Escalated to you" } as const;

function reviewChip(item: Item): Chip | null {
  const rv = item.pr?.review;
  if (!item.pr) return null;
  if (!rv) return { label: "Not reviewed yet", tone: "calm" };
  if (!rv.onHead) return { label: "Re-reviewing", tone: "calm" };
  if (rv.verdict === "escalate" || rv.escalations) return { label: "Escalated to you", tone: "warn" };
  return { label: VERDICT_TEXT[rv.verdict], tone: rv.verdict === "pass" ? "done" : "act" };
}

function stateChip(item: Item): Chip {
  if (item.pr?.merged) return { label: "Shipped", tone: "done" };
  if (item.state === "closed") return { label: "Closed", tone: "done" };
  if (item.state === "unknown") return { label: "Unknown", tone: "calm" };
  // The same table as the inbox, so the two never disagree; the review has its own line below.
  const d = derive(itemSituation(item));
  if (d.rule === "new-issue") return { label: "Open", tone: "calm" };
  if (d.rule === "pr" || d.rule === "re-reviewing" || d.rule === "not-checked") return { label: item.pr?.draft ? "Draft" : "Open", tone: "calm" };
  return d.chip;
}

function ciText(item: Item): Chip | null {
  const ci = item.pr?.ci;
  if (!ci) return null;
  if (ci.total === 0) return { label: "No checks", tone: "calm" };
  if (ci.failing > 0) return { label: `${ci.failing} failing`, tone: "warn" };
  if (ci.pending > 0) return { label: `${ci.pending} running`, tone: "calm" };
  if (ci.notes > 0) return { label: noteLabel(ci.notes, ci.noteNames), tone: "calm" };
  return { label: "All passing", tone: "done" };
}

/** A check that passed with a note: "tests-first: 1 note" for the factory's own report-only check, else a count. */
function noteLabel(n: number, names: Text | null): string {
  const count = `${n} note${n === 1 ? "" : "s"}`;
  // Only the factory's own check name is shown in the chip; any other name stays in its fold, as text from a workflow.
  const only = n === 1 && names ? names.text.split(": ")[0] : undefined;
  return only === "globalhost/tests-first" ? `tests-first: ${count}` : `All passing, ${count}`;
}

function fact(doc: MiniDocument, dl: MiniElement, label: string, value: MiniElement | string): void {
  dl.append(make(doc, "dt", undefined, label));
  const dd = make(doc, "dd");
  dd.append(typeof value === "string" ? make(doc, "span", undefined, value) : value);
  dl.append(dd);
}

function link(doc: MiniDocument, href: string, label: string, cls = "link"): MiniElement | null {
  const safe = safeLink(href);
  if (!safe) return null;
  const a = make(doc, "a", cls, label);
  a.setAttribute("href", safe);
  a.setAttribute("target", "_blank");
  a.setAttribute("rel", "noopener noreferrer");
  return a;
}

/** A folded section. Its body sits in one inset wrapper, so every section lines up with its header row. */
function fold(doc: MiniDocument, title: string, body: MiniElement, note?: string): MiniElement {
  const d = make(doc, "details", "fold");
  const s = make(doc, "summary", undefined, title);
  if (note) s.append(make(doc, "span", "fold-note", note));
  const inner = make(doc, "div", "fold-body");
  inner.append(body);
  d.append(s, inner);
  return d;
}

/** "Jan 2", with the year when it isn't this one; in the device's time zone. */
export function shortDate(ms: number, now = Date.now()): string {
  const d = new Date(ms);
  const sameYear = d.getFullYear() === new Date(now).getFullYear();
  return d.toLocaleDateString(undefined, sameYear ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" });
}

/** The guests a PR's preview is shared with: one line each (email; then until when, whether it opens, the hosts). */
function sharesList(doc: MiniDocument, lines: readonly string[]): { body: MiniElement; count: string | undefined } {
  const sh = parseShares(lines);
  const body = make(doc, "div", "shares");
  if (sh.none && sh.guests.length === 0) body.append(make(doc, "p", "empty", "Not shared with anyone."));
  if (sh.guests.length > 0) {
    const ul = make(doc, "ul", "share-list");
    for (const g of sh.guests) {
      const li = make(doc, "li", "share");
      li.append(make(doc, "span", "share-email", g.email));
      const meta = make(doc, "span", "share-meta");
      meta.append(make(doc, "span", undefined, g.until === null ? "no end date known" : `until ${shortDate(g.until)}`), make(doc, "span", g.live ? "tone-done" : "tone-warn", g.live ? "live" : g.status));
      li.append(meta);
      if (g.hosts.length > 0) li.append(make(doc, "span", "share-hosts", g.hosts.join(", ")));
      ul.append(li);
    }
    body.append(ul);
  }
  for (const n of sh.notes) body.append(make(doc, "p", "note", n));
  return { body, count: sh.guests.length > 0 ? String(sh.guests.length) : undefined };
}

export function itemView(doc: MiniDocument, item: Item, h: ItemHandlers): MiniElement {
  const root = make(doc, "div", "item");
  const isPr = item.kind === "pr";
  const crumb = make(doc, "p", "crumb", `${shortRepo(item.repo)} #${item.number}`);
  crumb.append(make(doc, "span", "kind", isPr ? "Pull request" : "Issue"));
  root.append(crumb);
  const title = make(doc, "h1", "item-title");
  title.append(textInline(doc, item.title, "item-title-text"));
  root.append(title);
  // A factory PR builds an issue: the way back to it (and its plan), in the app.
  if (isPr && item.pr?.factoryBranch && item.pr.forIssue !== null) root.append(related(doc, item, item.pr.forIssue, `Builds issue #${item.pr.forIssue}`, "link-button related", h));

  // The summary: what state it's in and what the factory thinks of it.
  const dl = make(doc, "dl", "facts");
  fact(doc, dl, "State", chip(doc, stateChip(item)));
  const rc = reviewChip(item);
  if (rc) fact(doc, dl, "Review", chip(doc, rc));
  const ci = ciText(item);
  if (ci) fact(doc, dl, "Checks", chip(doc, ci));
  const previews = (item.pr?.previews ?? []).map((u) => link(doc, u, "Open preview", "link preview-link")).filter((a): a is MiniElement => a !== null);
  if (previews.length > 0) {
    const span = make(doc, "span", "previews");
    span.append(...previews);
    fact(doc, dl, "Preview", span);
  }
  if (item.latestRun) fact(doc, dl, "Spent", `$${item.latestRun.costUsd.toFixed(2)} (${item.latestRun.role})`);
  if (item.pr?.mergeable === false) fact(doc, dl, "Merge", chip(doc, { label: "Conflict", tone: "warn" }));
  // The factory's ship gate (the merge App's check) is ship state, not CI.
  const gate = item.pr && !item.pr.merged && item.state === "open" ? item.pr.ci.gate : null;
  if (gate && gate !== "passed") fact(doc, dl, "Ship", chip(doc, GATE_CHIP[gate]));
  root.append(dl);
  // Why the ship was refused: the merge App's words, in a bot box like any other text the owner didn't write.
  if (gate === "refused" && item.pr?.ci.gateReason) {
    const why = textBlock(doc, item.pr.ci.gateReason);
    why.className += " gate-reason";
    root.append(why);
  }

  // The actions: one primary, the rest secondary.
  const { primary, others } = itemActions(item);
  // An issue whose factory PR is open: the work is on the PR now, so that's the one thing to do here.
  if (!isPr && item.state === "open" && item.factoryPr !== null) {
    const bar = make(doc, "div", "actions");
    bar.append(
      make(doc, "p", "note", "The plan was approved and built. Review and ship it on the pull request."),
      related(doc, item, item.factoryPr, `Open pull request #${item.factoryPr}`, "btn primary", h),
    );
    root.append(bar);
  }
  if (primary || others.length > 0) {
    const bar = make(doc, "div", "actions");
    const btn = (id: ActionId, cls: string) => {
      const b = make(doc, "button", cls, ACTION_LABEL[id][isPr ? "pr" : "issue"]);
      b.setAttribute("type", "button");
      b.addEventListener("click", () => h.action(id));
      return b;
    };
    if (primary) bar.append(btn(primary, "btn primary"));
    if (others.length > 0) {
      const row = make(doc, "div", "actions-more");
      for (const id of others) row.append(btn(id, id === "discard" ? "btn quiet danger" : "btn quiet"));
      bar.append(row);
    }
    root.append(bar);
  }

  // The long detail, folded.
  const folds = make(doc, "div", "folds");
  if (item.plan) folds.append(fold(doc, "Plan", textBlock(doc, item.plan)));
  const rv = item.pr?.review;
  if (rv) folds.append(fold(doc, "Review", textBlock(doc, rv.body), rv.onHead ? VERDICT_TEXT[rv.verdict] : "older commit"));
  if (item.pr?.ci.failingNames) folds.append(fold(doc, "Checks not passing", textBlock(doc, item.pr.ci.failingNames)));
  if (item.pr?.ci.noteNames) folds.append(fold(doc, "Check notes", textBlock(doc, item.pr.ci.noteNames)));
  folds.append(fold(doc, "Description", textBlock(doc, item.body)));
  if (item.comments.length > 0) {
    const list = make(doc, "div", "comments");
    for (const c of item.comments) {
      const one = make(doc, "div", "comment");
      const who = c.body.trusted ? "You" : c.body.by === "bot" ? (c.role ? `Factory ${c.role}` : "Factory bot") : "Someone else";
      one.append(make(doc, "p", "comment-head", `${who}, ${c.at === "unknown time" ? "unknown time" : c.at.slice(0, 16).replace("T", " ")} UTC`), textBlock(doc, c.body));
      list.append(one);
    }
    const shown = item.comments.length < item.commentCount ? `last ${item.comments.length} of ${item.commentCount}` : String(item.comments.length);
    folds.append(fold(doc, "Comments", list, shown));
  }
  if ((item.pr?.shares.length ?? 0) > 0) {
    const { body, count } = sharesList(doc, item.pr!.shares);
    folds.append(fold(doc, "Guest shares", body, count));
  }
  const details = make(doc, "dl", "facts small");
  fact(doc, details, "Labels", item.labels.length ? item.labels.join(", ") : "none");
  if (item.otherLabels > 0) fact(doc, details, "Other labels", String(item.otherLabels));
  if (item.pr) fact(doc, details, "Head", item.pr.headSha);
  if (item.pr?.forIssue) fact(doc, details, "For issue", `#${item.pr.forIssue}`);
  folds.append(fold(doc, "Details", details));
  root.append(folds);

  const gh = link(doc, `https://github.com/${item.repo}/${isPr ? "pull" : "issues"}/${item.number}`, "Open on GitHub", "link github-link");
  if (gh) root.append(gh);
  return root;
}

// ---- the empty chat: the current project's situation ------------------------------------------------------------------

/**
 * What the empty chat shows (ADR-0030 amendment 2026-12-11): the picked project's name, how many things need the owner
 * and are in progress, and the week's last merge, all from the inbox answer the app already has. `summary` null (the
 * inbox hasn't come, or failed): the name and a plain line. The merge's title is shown like an inbox row's.
 */
export function homeView(doc: MiniDocument, title: string, summary: HomeSummary | null, onMessage: () => void, now = Date.now()): MiniElement {
  const root = make(doc, "div", "home");
  root.append(make(doc, "h2", "chat-empty-title", title));
  if (!summary) root.append(make(doc, "p", "chat-empty-note", "Ghost reads the factory's inbox and items. Anything that changes GitHub waits for you to confirm it here."));
  else {
    root.append(make(doc, "p", "home-line", statusLine(summary)));
    const s = summary.lastShipped;
    if (s) {
      const p = make(doc, "p", "home-line home-shipped");
      p.append("Last shipped: ", textInline(doc, s.title, "home-shipped-title", false), ` (${s.where ? `${s.where}, ` : ""}${shortDate(s.at, now)})`);
      root.append(p);
    }
  }
  const b = make(doc, "button", "btn quiet home-message", summary && !summary.all ? `Message Ghost about ${title}` : "Message Ghost");
  b.setAttribute("type", "button");
  b.addEventListener("click", onMessage);
  root.append(b);
  return root;
}
