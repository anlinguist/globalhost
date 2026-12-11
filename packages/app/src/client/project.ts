// The current project (ADR-0030 amendment 2026-12-11): one of the inbox's scopes (model.ts `scopes()`), picked from the
// header and kept per device under the inbox switcher's own key. The inbox opens on it, the empty chat summarizes it,
// a new conversation is tied to it, and Chats lists its conversations. No DOM here, so it is tested directly.
import { groupInbox, filterInbox, type Inbox, type Scope, type Text } from "./model.js";
import type { ConversationSummary } from "./chat-model.js";

/** The saved scope id, on this device only (also the inbox switcher's). Read back only if it's still a scope. */
export const SCOPE_KEY = "ghost.scope";

/** The slice of `localStorage` used here; storage can be off (private mode), so both calls may throw. */
export interface KeyValue {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** A scope id as the switcher writes it: "all", "project:<slug>" or "repo:<owner/name>". Anything else is ignored. */
const SCOPE_ID = /^(?:all|project:[a-z][a-z0-9]*(?:-[a-z0-9]+)*|repo:[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100})$/;

export function readScope(store: KeyValue | null): string | null {
  try {
    const v = store?.getItem(SCOPE_KEY) ?? null;
    return v !== null && SCOPE_ID.test(v) ? v : null;
  } catch {
    return null;
  }
}

export function writeScope(store: KeyValue | null, id: string): void {
  if (!SCOPE_ID.test(id)) return;
  try {
    store?.setItem(SCOPE_KEY, id);
  } catch {
    // Storage off: the pick still applies until the app closes, it just isn't remembered.
  }
}

/** The header's name for a scope. The inbox's switcher says "All"; the header and picker say "All products". */
export const scopeTitle = (s: Pick<Scope, "id" | "label">): string => (s.id === "all" ? "All products" : s.label);

/** A name for a saved id before the products and inbox have come (the header shows it meanwhile). */
export function titleFromId(id: string | null): string {
  if (!id || id === "all") return "All products";
  const rest = id.slice(id.indexOf(":") + 1);
  return rest.slice(rest.indexOf("/") + 1);
}

/** What the backend accepts as a project's name (packages/ghost conversations.ts PROJECT_LABEL). */
const LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export interface ProjectRef {
  label: string;
  repos: string[];
}

/** What a new conversation is tied to: the picked scope's name and repos; null for "All products". */
export function projectOf(s: Scope): ProjectRef | null {
  if (!s.repos || s.repos.size === 0 || !LABEL.test(s.label)) return null;
  // Every repo (the backend takes up to 20, as many as `products` lists): none is dropped silently.
  return { label: s.label, repos: [...s.repos].sort() };
}

// ---- the empty chat's summary ----------------------------------------------------------------------------------------

export interface HomeSummary {
  title: string;
  all: boolean;
  needs: number;
  progress: number;
  /** "All products": how many products or projects something needs the owner in. */
  needsIn: number;
  /** The newest merge of the week in scope; `where` names its product under "All products". */
  lastShipped: { title: Text; repo: string; at: number; where: string | null } | null;
}

/** The picked scope's situation, from the inbox answer the app already has (no other call). */
export function homeSummary(scope: Scope, list: readonly Scope[], inbox: Inbox): HomeSummary {
  const all = scope.repos === null;
  const groups = groupInbox(filterInbox(inbox, scope.repos));
  const lower = scope.repos ? new Set([...scope.repos].map((r) => r.toLowerCase())) : null;
  let last: HomeSummary["lastShipped"] = null;
  for (const r of inbox.recent) {
    if (!r.merged || (lower && !lower.has(r.repo.toLowerCase()))) continue;
    const at = Date.parse(r.closedAt);
    if (Number.isNaN(at) || (last && last.at >= at)) continue;
    last = { title: r.title, repo: r.repo, at, where: all ? (scopeOfRepo(list, r.repo)?.label ?? shortRepo(r.repo)) : null };
  }
  return {
    title: scopeTitle(scope),
    all,
    needs: groups.needs.length,
    progress: groups.progress.length,
    needsIn: all ? list.filter((s) => s.repos !== null && s.needs > 0).length : 0,
    lastShipped: last,
  };
}

/** "1 needs you · nothing in progress", or across products "3 need you in 2 products · 1 in progress". */
export function statusLine(s: HomeSummary): string {
  const needs = s.needs === 0 ? "Nothing needs you" : `${s.needs} ${s.needs === 1 ? "needs" : "need"} you${s.all && s.needsIn > 1 ? ` in ${s.needsIn} products` : ""}`;
  const progress = s.progress === 0 ? "nothing in progress" : `${s.progress} in progress`;
  return `${needs} · ${progress}`;
}

// ---- conversations by project ----------------------------------------------------------------------------------------

const shortRepo = (r: string) => r.slice(r.indexOf("/") + 1);

/** The narrowest scope (not "All") holding this repo. */
function scopeOfRepo(list: readonly Scope[], repo: string): Scope | undefined {
  const r = repo.toLowerCase();
  return list.find((s) => s.repos !== null && [...s.repos].some((x) => x.toLowerCase() === r));
}

/** Whether a saved conversation belongs under a scope. "All" holds every one; one without a project only "All". */
export function inScope(c: ConversationSummary, scope: Scope): boolean {
  if (!scope.repos) return true;
  if (!c.project) return false;
  const repos = new Set([...scope.repos].map((r) => r.toLowerCase()));
  return c.project.repos.some((r) => repos.has(r.toLowerCase()));
}

/** The name a conversation's project goes by now (the scope holding its repo), else the name it was saved with. */
export function conversationProject(c: ConversationSummary, list: readonly Scope[]): string | null {
  if (!c.project) return null;
  for (const r of c.project.repos) {
    const s = scopeOfRepo(list, r);
    if (s) return s.label;
  }
  return c.project.label;
}
