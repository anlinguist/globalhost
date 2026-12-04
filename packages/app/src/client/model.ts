// The structured copy of `inbox` and `item` (packages/mcp tools.ts, `structured: true`), checked field by field before
// any screen uses it (ADR-0030 §5). Nothing here trusts the shape: anything malformed returns null and the screen falls
// back to the tool's text. Free text arrives as a Text: `trusted` only when the server says the owner wrote it, and
// otherwise shown as plain text with a "not you" marker, never linked or styled from its content.

export type Text = { text: string; trusted: true } | { text: string; trusted: false; by: "bot" | "other" };

export type Verdict = "pass" | "changes" | "escalate";
export interface Review {
  verdict: Verdict;
  onHead: boolean;
  escalations: boolean;
}

export type Reason = "factory_pr" | "needs_approval" | "blocked" | "plan_ready" | "failed";

export interface InboxItem {
  repo: string;
  number: number;
  kind: "pr" | "issue";
  title: Text;
  reasons: Reason[];
  labels: string[];
  factoryPr: boolean;
  draft: boolean;
  review: Review | null;
  /** False when the server's call budget ran out before it read this PR's review: the verdict is unknown. */
  reviewChecked: boolean;
}

export interface RecentItem {
  repo: string;
  number: number;
  merged: boolean;
  closedAt: string;
  title: Text;
}

export interface Inbox {
  items: InboxItem[];
  recent: RecentItem[];
}

export interface Comment {
  at: string;
  role: "planner" | "builder" | null;
  body: Text;
}

export interface ItemPr {
  factoryBranch: boolean;
  forIssue: number | null;
  headSha: string;
  draft: boolean;
  merged: boolean;
  mergeable: boolean | null;
  previews: string[];
  shares: string[];
  ci: { total: number; passed: number; failing: number; pending: number; failingNames: Text | null };
  review: (Review & { body: Text }) | null;
}

export interface Item {
  repo: string;
  number: number;
  kind: "pr" | "issue";
  state: "open" | "closed" | "unknown";
  author: "owner" | "bot" | "other";
  labels: string[];
  otherLabels: number;
  title: Text;
  body: Text;
  plan: Text | null;
  pr: ItemPr | null;
  latestRun: { role: "planner" | "builder"; costUsd: number; at: string } | null;
  comments: Comment[];
  commentCount: number;
}

// ---- checks ---------------------------------------------------------------------------------------------------------

class Bad extends Error {}
const fail = (): never => {
  throw new Bad();
};

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : fail());
const arr = (v: unknown, max: number): unknown[] => (Array.isArray(v) && v.length <= max ? v : fail());
const str = (v: unknown, max: number): string => (typeof v === "string" && v.length <= max ? v : fail());
const bool = (v: unknown): boolean => (typeof v === "boolean" ? v : fail());
const int = (v: unknown, max = 9_999_999_999): number => (typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= max ? v : fail());
const oneOf = <T extends string>(v: unknown, values: readonly T[]): T => ((values as readonly unknown[]).includes(v) ? (v as T) : fail());
const nullable = <T>(v: unknown, f: (x: unknown) => T): T | null => (v === null || v === undefined ? null : f(v));

const REPO = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const repo = (v: unknown): string => {
  const s = str(v, 141);
  return REPO.test(s) && !s.split("/")[1]!.startsWith(".") && !s.includes("..") ? s : fail();
};
const number = (v: unknown): number => {
  const n = int(v);
  return n >= 1 ? n : fail();
};
/** A factory label as the server lets it through (FACTORY_LABEL in packages/mcp tools.ts). */
const LABEL = /^(?:factory|needs|approved):[a-z0-9-]{1,40}$/;
const label = (v: unknown): string => {
  const s = str(v, 60);
  return LABEL.test(s) ? s : fail();
};
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const time = (v: unknown): string => {
  const s = str(v, 40);
  return ISO.test(s) || s === "unknown time" ? s : fail();
};

/**
 * A free-text field. Trusted only when it says exactly `trusted: true, by: "owner"`; any other combination is shown as
 * untrusted (fail closed), with `by` read only as a hint for the marker.
 */
export function text(v: unknown, max = 20_000): Text {
  const o = obj(v);
  const t = str(o.text, max + 200);
  if (o.trusted === true && o.by === "owner") return { text: t, trusted: true };
  return { text: t, trusted: false, by: o.by === "bot" ? "bot" : "other" };
}

const review = (v: unknown): Review => {
  const o = obj(v);
  return { verdict: oneOf(o.verdict, ["pass", "changes", "escalate"] as const), onHead: bool(o.onHead), escalations: bool(o.escalations) };
};

const REASONS = ["factory_pr", "needs_approval", "blocked", "plan_ready", "failed"] as const;

function parse<T>(f: () => T): T | null {
  try {
    return f();
  } catch (e) {
    if (e instanceof Bad) return null;
    throw e;
  }
}

export function parseInbox(v: unknown): Inbox | null {
  return parse(() => {
    const o = obj(v);
    if (o.version !== 1) fail();
    const items = arr(o.items, 2000).map((x): InboxItem => {
      const i = obj(x);
      return {
        repo: repo(i.repo),
        number: number(i.number),
        kind: oneOf(i.kind, ["pr", "issue"] as const),
        title: text(i.title, 300),
        reasons: arr(i.reasons, 10).map((r) => oneOf(r, REASONS)),
        labels: arr(i.labels, 100).map(label),
        factoryPr: bool(i.factoryPr),
        draft: bool(i.draft),
        review: nullable(i.review, review),
        reviewChecked: i.reviewChecked === undefined ? true : bool(i.reviewChecked),
      };
    });
    const recent = arr(o.recent, 500).map((x): RecentItem => {
      const i = obj(x);
      return { repo: repo(i.repo), number: number(i.number), merged: bool(i.merged), closedAt: time(i.closedAt), title: text(i.title, 300) };
    });
    return { items, recent };
  });
}

export function parseItem(v: unknown): Item | null {
  return parse(() => {
    const o = obj(v);
    if (o.version !== 1) fail();
    const pr = nullable(o.pr, (x): ItemPr => {
      const p = obj(x);
      const ci = obj(p.ci);
      return {
        factoryBranch: bool(p.factoryBranch),
        forIssue: nullable(p.forIssue, number),
        headSha: /^[0-9a-f]{12}$/.test(str(p.headSha, 12)) ? (p.headSha as string) : fail(),
        draft: bool(p.draft),
        merged: bool(p.merged),
        mergeable: nullable(p.mergeable, bool),
        previews: arr(p.previews ?? [], 20).map((u) => str(u, 300)),
        shares: arr(p.shares ?? [], 60).map((s) => str(s, 600)),
        ci: { total: int(ci.total, 10_000), passed: int(ci.passed, 10_000), failing: int(ci.failing, 10_000), pending: int(ci.pending, 10_000), failingNames: nullable(ci.failingNames, (t) => text(t, 2000)) },
        review: nullable(p.review, (r) => ({ ...review(r), body: text(obj(r).body, 8000) })),
      };
    });
    const run = nullable(o.latestRun, (x) => {
      const r = obj(x);
      const cost = r.costUsd;
      if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0 || cost > 100_000) fail();
      return { role: oneOf(r.role, ["planner", "builder"] as const), costUsd: cost as number, at: time(r.at) };
    });
    return {
      repo: repo(o.repo),
      number: number(o.number),
      kind: oneOf(o.kind, ["pr", "issue"] as const),
      state: oneOf(o.state, ["open", "closed", "unknown"] as const),
      author: oneOf(o.author, ["owner", "bot", "other"] as const),
      labels: arr(o.labels, 100).map(label),
      otherLabels: int(o.otherLabels, 1000),
      title: text(o.title, 300),
      body: text(o.body, 6000),
      plan: nullable(o.plan, (t) => text(t, 12_000)),
      pr,
      latestRun: run,
      comments: arr(o.comments, 100).map((x): Comment => {
        const c = obj(x);
        return { at: time(c.at), role: nullable(c.role, (r) => oneOf(r, ["planner", "builder"] as const)), body: text(c.body, 2000) };
      }),
      commentCount: int(o.commentCount, 100_000),
    };
  });
}

// ---- what the owner sees ------------------------------------------------------------------------------------------

export type Tone = "act" | "warn" | "calm" | "done";
export interface Chip {
  label: string;
  tone: Tone;
}
export type Group = "needs" | "progress" | "done";

/** Where an inbox item goes and the one status chip it gets. The first matching rule wins. */
export function classify(i: InboxItem): { group: Group; chip: Chip; rank: number } {
  const has = (r: Reason) => i.reasons.includes(r);
  const fixing = i.labels.includes("factory:fix-review");
  const rv = i.review && i.review.onHead ? i.review : null;
  if (has("blocked")) return { group: "needs", chip: { label: "Question", tone: "act" }, rank: 0 };
  if (has("plan_ready")) return { group: "needs", chip: { label: "Approve plan", tone: "act" }, rank: 1 };
  if (rv && (rv.verdict === "escalate" || rv.escalations)) return { group: "needs", chip: { label: "Review escalated", tone: "warn" }, rank: 2 };
  if (has("needs_approval")) return { group: "needs", chip: { label: "Needs approval", tone: "warn" }, rank: 3 };
  if (has("failed")) return { group: "needs", chip: { label: "Run failed", tone: "warn" }, rank: 4 };
  if (fixing) return { group: "progress", chip: { label: "Fixing review", tone: "calm" }, rank: 7 };
  if (rv && rv.verdict === "changes") return { group: "needs", chip: { label: "Changes asked", tone: "act" }, rank: 5 };
  if (rv && rv.verdict === "pass" && !i.draft) return { group: "needs", chip: { label: "Ready to ship", tone: "act" }, rank: 6 };
  if (rv && rv.verdict === "pass") return { group: "progress", chip: { label: "Draft", tone: "calm" }, rank: 8 };
  if (i.factoryPr && !i.reviewChecked) return { group: "progress", chip: { label: "Not checked", tone: "calm" }, rank: 9 };
  return { group: "progress", chip: { label: i.review ? "Re-reviewing" : "Building", tone: "calm" }, rank: 9 };
}

export interface Card {
  repo: string;
  number: number;
  title: Text;
  chip: Chip;
}

export function groupInbox(inbox: Inbox): Record<Group, Card[]> {
  const out: Record<Group, Array<Card & { rank: number }>> = { needs: [], progress: [], done: [] };
  for (const i of inbox.items) {
    const c = classify(i);
    out[c.group].push({ repo: i.repo, number: i.number, title: i.title, chip: c.chip, rank: c.rank });
  }
  for (const g of ["needs", "progress"] as const) out[g].sort((a, b) => a.rank - b.rank);
  for (const r of inbox.recent) out.done.push({ repo: r.repo, number: r.number, title: r.title, chip: { label: r.merged ? "Shipped" : "Closed", tone: "done" }, rank: 0 });
  const strip = (cards: Array<Card & { rank: number }>): Card[] => cards.map((c) => ({ repo: c.repo, number: c.number, title: c.title, chip: c.chip }));
  return { needs: strip(out.needs), progress: strip(out.progress), done: strip(out.done) };
}

// ---- the item's actions -------------------------------------------------------------------------------------------

export type ActionId = "plan" | "build" | "steer" | "fix_review" | "ship" | "share" | "revoke" | "discard";

/** The actions an item offers, the first being the primary one (or none, when nothing is the obvious next step). */
export function itemActions(item: Item): { primary: ActionId | null; others: ActionId[] } {
  if (item.state !== "open") return { primary: null, others: [] };
  const labels = new Set(item.labels);
  const factoryIssue = item.labels.some((l) => l.startsWith("factory:"));
  if (item.kind === "issue") {
    if (labels.has("factory:planned")) return { primary: "build", others: ["steer", "discard"] };
    if (labels.has("factory:blocked")) return { primary: "steer", others: ["discard"] };
    if (!factoryIssue) return { primary: "plan", others: [] };
    return { primary: null, others: ["steer", "discard"] };
  }
  const pr = item.pr;
  if (!pr || !pr.factoryBranch || item.author !== "bot") return { primary: null, others: [] };
  const rv = pr.review && pr.review.onHead ? pr.review : null;
  const others: ActionId[] = [];
  let primary: ActionId | null = null;
  const fixing = labels.has("factory:fix-review");
  // fix_review refuses a passing review and a PR already in a fix round, so it's offered only for changes or escalation.
  if (rv && !fixing && (rv.verdict === "changes" || rv.verdict === "escalate" || rv.escalations)) primary = "fix_review";
  const shippable = rv && rv.verdict !== "escalate" && !rv.escalations && !pr.draft;
  if (shippable) {
    if (primary === null) primary = "ship";
    else others.push("ship");
  }
  others.push("steer");
  if (pr.previews.length > 0) others.push("share");
  if (pr.shares.length > 0) others.push("revoke");
  others.push("discard");
  return { primary, others };
}

/** For an item whose structured copy didn't come: every action of its kind (the server refuses what doesn't fit). */
export function fallbackActions(kind: "pull request" | "issue"): ActionId[] {
  return kind === "issue" ? ["plan", "build", "steer", "discard"] : ["fix_review", "ship", "steer", "share", "revoke", "discard"];
}
