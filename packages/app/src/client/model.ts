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
  /** A factory PR's issue number (from its `factory/issue-<n>` branch); null otherwise. */
  forIssue: number | null;
  /** A factory PR's issue's factory labels (its state lives there: building, blocked, failed). */
  issueLabels: string[];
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
  /** The factory issue's labels (building, blocked, failed live there). */
  issueLabels: string[];
  headSha: string;
  draft: boolean;
  merged: boolean;
  mergeable: boolean | null;
  /** The head conflicts with the base (GitHub's `mergeable: false` or `mergeable_state: dirty`): ship refuses it. */
  conflict: boolean;
  previews: string[];
  shares: string[];
  /**
   * CI on the head, without the factory's own ship gate (the merge App's `globalhost/merge-policy` and
   * `globalhost/merge-decision`): `gate` is that gate (from its newest run), and `gateReason` the merge App's words
   * when it refused (the bot's text, shown as such); null from a server that doesn't report it, or when it hasn't run.
   */
  ci: {
    total: number;
    passed: number;
    failing: number;
    pending: number;
    failingNames: Text | null;
    /** Passed as neutral: a report-only check's finding (globalhost/tests-first), shown as a note, never as passing silently. */
    notes: number;
    noteNames: Text | null;
    gate: ShipGate | null;
    gateReason: Text | null;
  };
  review: (Review & { body: Text }) | null;
  /**
   * The head's checks as `ship` itself judges them (packages/mcp ship.ts headChecks, core summarizeChecks): the
   * ruleset's required contexts and the repo's factory CI checks, report-only checks (tests-first, shadow guardrails)
   * left out. `unknown` when the server couldn't judge them; null from an older server. Ship is offered only on success.
   * The names are check names (workflow text): untrusted.
   */
  shipGate: { state: ShipChecks; failing: Text | null; pending: Text | null } | null;
}

export const SHIP_CHECKS = ["success", "pending", "failure", "none", "unknown"] as const;
export type ShipChecks = (typeof SHIP_CHECKS)[number];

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
  /** An open issue's open factory PR, if it has one (null for a PR, or an older server). */
  factoryPr: number | null;
  /** False when the server couldn't look the factory PR up (or is older): then `factoryPr: null` means unknown. */
  factoryPrChecked: boolean;
  /** An open issue whose newest factory PR merged: shipped, the issue closes once the deploy is live. */
  factoryPrMerged: number | null;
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
        forIssue: nullable(i.forIssue, number),
        issueLabels: arr(i.issueLabels ?? [], 100).map(label),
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

/** The ship gate's states, as `item` reports them (packages/mcp tools.ts shipGate). */
export const SHIP_GATES = ["waiting", "in-progress", "refused", "passed"] as const;
export type ShipGate = (typeof SHIP_GATES)[number];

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
        issueLabels: arr(p.issueLabels ?? [], 100).map(label),
        headSha: /^[0-9a-f]{12}$/.test(str(p.headSha, 12)) ? (p.headSha as string) : fail(),
        draft: bool(p.draft),
        merged: bool(p.merged),
        mergeable: nullable(p.mergeable, bool),
        conflict: p.conflict === true || p.mergeable === false,
        previews: arr(p.previews ?? [], 20).map((u) => str(u, 300)),
        shares: arr(p.shares ?? [], 60).map((s) => str(s, 600)),
        ci: { total: int(ci.total, 10_000), passed: int(ci.passed, 10_000), failing: int(ci.failing, 10_000), pending: int(ci.pending, 10_000), failingNames: nullable(ci.failingNames, (t) => text(t, 2000)), notes: ci.notes === undefined ? 0 : int(ci.notes, 10_000), noteNames: nullable(ci.noteNames, (t) => text(t, 2000)), gate: SHIP_GATES.find((g) => g === ci.gate) ?? null, gateReason: nullable(ci.gateReason, (t) => text(t, 1000)) },
        review: nullable(p.review, (r) => ({ ...review(r), body: text(obj(r).body, 8000) })),
        shipGate: nullable(p.shipGate, (g) => {
          const o = obj(g);
          return { state: oneOf(o.state, SHIP_CHECKS), failing: nullable(o.failing, (t) => text(t, 2000)), pending: nullable(o.pending, (t) => text(t, 2000)) };
        }),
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
      factoryPr: o.kind === "issue" ? nullable(o.factoryPr, number) : null,
      factoryPrChecked: o.kind === "issue" && o.factoryPrChecked === true,
      factoryPrMerged: o.kind === "issue" ? nullable(o.factoryPrMerged, number) : null,
      latestRun: run,
      comments: arr(o.comments, 100).map((x): Comment => {
        const c = obj(x);
        return { at: time(c.at), role: nullable(c.role, (r) => oneOf(r, ["planner", "builder"] as const)), body: text(c.body, 2000) };
      }),
      commentCount: int(o.commentCount, 100_000),
    };
  });
}

export interface Product {
  repo: string;
  /** factory.yaml's product name (a slug the server checked), or null when it didn't parse. */
  product: string | null;
  /** factory.yaml's multi-repo project (a slug), or null. */
  project: string | null;
}

const SLUG = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const slug = (v: unknown): string => {
  const s = str(v, 40);
  return SLUG.test(s) ? s : fail();
};

/** The structured copy of `products`. */
export function parseProducts(v: unknown): Product[] | null {
  return parse(() => {
    const o = obj(v);
    if (o.version !== 1) fail();
    return arr(o.products, 200).map((x): Product => {
      const p = obj(x);
      return { repo: repo(p.repo), product: nullable(p.product, slug), project: nullable(p.project, slug) };
    });
  });
}

// ---- what the owner sees: one state table -------------------------------------------------------------------------
// Every screen reads an item's state from here: the inbox row's group and status, and the item's primary action. Its
// input is what the factory's labels (ARCHITECTURE §3, label state machine) and the review say, normalized; the rules
// are tried in order and the first match wins.

export type Tone = "act" | "warn" | "calm" | "done";
export interface Chip {
  label: string;
  tone: Tone;
}
export type Group = "needs" | "progress" | "done";

export interface Situation {
  kind: "pr" | "issue";
  state: "open" | "closed" | "merged" | "unknown";
  /** The item's factory labels; for a factory PR, its issue's too. */
  labels: ReadonlySet<string>;
  /** A PR the factory opened from a `factory/issue-<n>` branch (anyone else's PR offers no actions). */
  factoryPr: boolean;
  /** An issue whose factory PR is open: it's past planning, and the PR is where it stands. */
  hasFactoryPr: boolean;
  /** Whether hasFactoryPr is known (the item view looked it up); false in the inbox. */
  prChecked: boolean;
  /** An open issue whose factory PR merged (the item view only): it shipped and waits on its deploy. */
  prMerged?: boolean;
  draft: boolean;
  review: Review | null;
  reviewChecked: boolean;
  /**
   * The head's checks as ship judges them (ItemPr.shipGate): `ok`, `pending`, `failing` or `unknown` (unreadable, none
   * reported, or an older server). Undefined in the inbox, which doesn't read them: there a passed review reads "Review
   * passed; open it to check." (never "Ready to ship"), and the item itself (its briefing, Details) says whether checks
   * hold the ship.
   */
  checks?: "ok" | "pending" | "failing" | "unknown";
  /** The head conflicts with the base (the item's `conflict`); unknown (false) in the inbox. */
  conflict?: boolean;
}

export interface Derived {
  /** null: not something the inbox lists (a plain issue, say). */
  group: Group | null;
  chip: Chip;
  /** The rule's one-liner in Ghost's voice. */
  line: string;
  /** Order within a group: lower first. */
  rank: number;
  primary: ActionId | null;
  /** The rule that matched (for tests). */
  rule: string;
}

const onHead = (s: Situation) => (s.review && s.review.onHead ? s.review : null);
const escalated = (s: Situation) => {
  const rv = onHead(s);
  return !!rv && (rv.verdict === "escalate" || rv.escalations);
};
/**
 * The owner's ship can go ahead: a review of the head that isn't an escalation. A draft counts for a factory PR only: the
 * publisher opens every factory PR as a draft, and the ship action marks it ready for review after the owner's ship, right
 * before merging (ADR-0025, 2026-12-04 amendment). Anyone else's draft stays a draft.
 */
const shippable = (s: Situation) => {
  const rv = onHead(s);
  return !!rv && rv.verdict !== "escalate" && !rv.escalations && (!s.draft || s.factoryPr);
};
/** Shippable, and nothing in the head's checks holds the ship (the same answer `ship` gives; unknown doesn't offer it). */
const shipOk = (s: Situation) => shippable(s) && !s.conflict && s.checks === "ok";
const has = (s: Situation, l: string) => s.labels.has(l);
const isPr = (s: Situation) => s.kind === "pr";
const isIssue = (s: Situation) => s.kind === "issue";

interface Rule {
  name: string;
  when: (s: Situation) => boolean;
  group: Group | null;
  chip: Chip;
  /** One short line in Ghost's voice: what the owner reads in the inbox (never a label name). */
  line: string;
  rank: number;
  primary: ActionId | null | ((s: Situation) => ActionId | null);
}

const c = (label: string, tone: Tone): Chip => ({ label, tone });

/**
 * The table. It covers every factory label: plan, planned, build, building, in-review, blocked, failed, fix-review,
 * ship, demoted and needs:owner-approval (approved:* and review don't change what the owner sees).
 */
export const STATE_RULES: readonly Rule[] = [
  { name: "merged", when: (s) => s.state === "merged", group: "done", chip: c("Shipped", "done"), line: "Shipped.", rank: 0, primary: null },
  { name: "closed", when: (s) => s.state === "closed", group: "done", chip: c("Closed", "done"), line: "Closed.", rank: 0, primary: null },
  { name: "unknown", when: (s) => s.state === "unknown", group: null, chip: c("Unknown", "calm"), line: "I couldn't read where this stands.", rank: 0, primary: null },
  // An issue with its factory PR open is past planning, whatever labels it still carries: the PR is the thing to open.
  { name: "issue-has-pr", when: (s) => isIssue(s) && s.hasFactoryPr, group: "progress", chip: c("PR open", "calm"), line: "Built. The pull request is where it stands now.", rank: 20, primary: null },
  { name: "blocked", when: (s) => has(s, "factory:blocked"), group: "needs", chip: c("Question for you", "act"), line: "A question for you.", rank: 0, primary: "steer" },
  { name: "fixing", when: (s) => isPr(s) && has(s, "factory:fix-review"), group: "progress", chip: c("Fixing review", "calm"), line: "Fixing the review, nothing to do.", rank: 10, primary: null },
  { name: "shipping", when: (s) => isPr(s) && has(s, "factory:ship"), group: "progress", chip: c("Shipping", "calm"), line: "Shipping, nothing to do.", rank: 11, primary: null },
  { name: "escalated", when: (s) => isPr(s) && escalated(s), group: "needs", chip: c("Review escalated", "warn"), line: "The review needs your call.", rank: 2, primary: "fix_review" },
  {
    name: "needs-approval",
    when: (s) => has(s, "needs:owner-approval"),
    group: "needs",
    chip: c("Needs approval", "warn"),
    line: "Waiting on your approval.", rank: 3,
    primary: (s) => (!isPr(s) ? null : onHead(s)?.verdict === "changes" ? "fix_review" : shipOk(s) ? "ship" : null),
  },
  { name: "pr-failed", when: (s) => isPr(s) && has(s, "factory:failed"), group: "needs", chip: c("Run failed", "warn"), line: "The last run failed.", rank: 4, primary: "steer" },
  // A failed run on an issue: build again if it has an approved plan, otherwise ask for the plan again.
  { name: "issue-failed", when: (s) => isIssue(s) && has(s, "factory:failed"), group: "needs", chip: c("Run failed", "warn"), line: "The last run failed.", rank: 4, primary: (s) => (has(s, "factory:planned") ? "rebuild" : "plan") },
  { name: "changes", when: (s) => isPr(s) && onHead(s)?.verdict === "changes", group: "needs", chip: c("Changes asked", "act"), line: "The review asked for changes.", rank: 5, primary: "fix_review" },
  // A passed review whose branch conflicts with the base: ship refuses it until the branch is updated (a steer).
  { name: "conflict", when: (s) => isPr(s) && shippable(s) && s.conflict === true, group: "needs", chip: c("Needs updating", "warn"), line: "Its branch needs updating: it conflicts.", rank: 4, primary: "steer" },
  // A passed review whose head's checks hold the ship (ship's own evaluation, ItemPr.shipGate): no Ship until they pass.
  { name: "checks-failing", when: (s) => isPr(s) && shippable(s) && s.checks === "failing", group: "needs", chip: c("Checks failing", "warn"), line: "A check it needs to ship is failing.", rank: 4, primary: "steer" },
  { name: "checks-running", when: (s) => isPr(s) && shippable(s) && s.checks === "pending", group: "progress", chip: c("Checks running", "calm"), line: "Checks are still running, nothing to do.", rank: 12, primary: null },
  { name: "checks-unknown", when: (s) => isPr(s) && shippable(s) && s.checks === "unknown", group: "progress", chip: c("Checks unknown", "calm"), line: "I couldn't confirm its checks.", rank: 13, primary: null },
  // The inbox doesn't read checks: a passed review there says so, never "Ready to ship" (the item's own rules decide).
  { name: "review-passed", when: (s) => isPr(s) && shippable(s) && s.checks === undefined, group: "needs", chip: c("Review passed", "act"), line: "Review passed; open it to check.", rank: 6, primary: null },
  { name: "ready", when: (s) => isPr(s) && shipOk(s), group: "needs", chip: c("Ready to ship", "act"), line: "Ready to ship.", rank: 6, primary: "ship" },
  // Someone else's draft with a passing review (a factory draft is shippable above: the ship action un-drafts it).
  { name: "draft", when: (s) => isPr(s) && onHead(s)?.verdict === "pass", group: "progress", chip: c("Draft", "calm"), line: "A draft, nothing to do yet.", rank: 12, primary: null },
  { name: "not-checked", when: (s) => isPr(s) && s.factoryPr && !s.reviewChecked, group: "progress", chip: c("Not checked", "calm"), line: "I couldn't check its review yet.", rank: 13, primary: null },
  { name: "pr-building", when: (s) => isPr(s) && (has(s, "factory:building") || has(s, "factory:build")), group: "progress", chip: c("Building", "calm"), line: "Building, nothing to do.", rank: 14, primary: null },
  { name: "re-reviewing", when: (s) => isPr(s) && s.review !== null, group: "progress", chip: c("Re-reviewing", "calm"), line: "Being reviewed again, nothing to do.", rank: 15, primary: null },
  { name: "pr", when: isPr, group: "progress", chip: c("Awaiting review", "calm"), line: "Waiting for its review, nothing to do.", rank: 16, primary: null },
  // Issues without a PR (yet). A plan stops awaiting approval once it's building or in review.
  // Still labelled in review, but its factory PR is known to be gone (closed without merging): build it again.
  { name: "issue-shipped", when: (s) => isIssue(s) && has(s, "factory:in-review") && s.prChecked && s.prMerged === true, group: "progress", chip: c("Shipped", "calm"), line: "Shipped. It closes once the deploy is live.", rank: 15, primary: null },
  { name: "issue-pr-closed", when: (s) => isIssue(s) && has(s, "factory:in-review") && s.prChecked && !s.hasFactoryPr, group: "needs", chip: c("PR closed", "warn"), line: "Its pull request was closed without shipping.", rank: 4, primary: "rebuild" },
  { name: "issue-in-review", when: (s) => has(s, "factory:in-review"), group: "progress", chip: c("In review", "calm"), line: "In review, nothing to do.", rank: 17, primary: null },
  { name: "issue-building", when: (s) => has(s, "factory:building") || has(s, "factory:build"), group: "progress", chip: c("Building", "calm"), line: "Building, nothing to do.", rank: 14, primary: null },
  { name: "plan-ready", when: (s) => has(s, "factory:planned"), group: "needs", chip: c("Approve plan", "act"), line: "Needs your call on the plan.", rank: 1, primary: "build" },
  { name: "planning", when: (s) => has(s, "factory:plan"), group: "progress", chip: c("Planning", "calm"), line: "Planning, nothing to do.", rank: 18, primary: null },
  { name: "demoted", when: (s) => has(s, "factory:demoted"), group: "needs", chip: c("Autonomy lowered", "warn"), line: "The factory lowered its autonomy here.", rank: 4, primary: null },
  { name: "factory-issue", when: (s) => [...s.labels].some((l) => l.startsWith("factory:")), group: "progress", chip: c("Open", "calm"), line: "Open, nothing to do.", rank: 19, primary: null },
  { name: "new-issue", when: () => true, group: null, chip: c("Not started", "calm"), line: "Not started.", rank: 0, primary: "plan" },
];

export function derive(s: Situation): Derived {
  const r = STATE_RULES.find((x) => x.when(s))!;
  let primary = typeof r.primary === "function" ? r.primary(s) : r.primary;
  // Only the factory's own PRs take actions, and nothing closed does.
  if ((isPr(s) && !s.factoryPr) || s.state !== "open") primary = null;
  return { group: r.group, chip: r.chip, line: r.line, rank: r.rank, primary, rule: r.name };
}

/** What each inbox reason says, as the label it comes from (an older server may send a reason without its labels). */
const REASON_LABEL: Record<Reason, string | null> = {
  factory_pr: null,
  needs_approval: "needs:owner-approval",
  blocked: "factory:blocked",
  plan_ready: "factory:planned",
  failed: "factory:failed",
};

export function inboxSituation(i: InboxItem): Situation {
  const labels = new Set([...i.labels, ...i.issueLabels]);
  for (const r of i.reasons) {
    const l = REASON_LABEL[r];
    if (l) labels.add(l);
  }
  return { kind: i.kind, state: "open", labels, factoryPr: i.factoryPr, hasFactoryPr: false, prChecked: false, draft: i.draft, review: i.review, reviewChecked: i.reviewChecked };
}

export function itemSituation(item: Item): Situation {
  const pr = item.pr;
  return {
    kind: item.kind,
    state: pr?.merged ? "merged" : item.state,
    labels: new Set([...item.labels, ...(pr?.issueLabels ?? [])]),
    factoryPr: !!pr && pr.factoryBranch && item.author === "bot",
    hasFactoryPr: item.kind === "issue" && item.factoryPr !== null,
    prChecked: item.kind === "issue" && item.factoryPrChecked,
    prMerged: item.kind === "issue" && item.factoryPrMerged !== null,
    draft: pr?.draft ?? false,
    review: pr?.review ?? null,
    reviewChecked: true,
    checks: !pr ? undefined : CHECKS_OF[pr.shipGate?.state ?? "unknown"],
    conflict: pr?.conflict ?? false,
  };
}

const CHECKS_OF: Record<ShipChecks, NonNullable<Situation["checks"]>> = { success: "ok", pending: "pending", failure: "failing", none: "unknown", unknown: "unknown" };

/** Where an inbox item goes and the one status it shows. Anything the inbox lists that the table doesn't place is "In progress". */
export function classify(i: InboxItem): { group: Group; chip: Chip; line: string; rank: number } {
  const d = derive(inboxSituation(i));
  return { group: d.group ?? "progress", chip: d.chip, line: d.line, rank: d.rank };
}

/**
 * One row per piece of work: an issue whose factory PR is also listed folds into the PR's row (its labels join the
 * PR's, minus the stale plan approval), so an issue and its PR show once, as the PR. The server already does this;
 * doing it here too keeps an older server's answer right.
 */
export function mergeInbox(inbox: Inbox): Inbox {
  const prs = new Map<string, InboxItem>();
  for (const i of inbox.items) if (i.kind === "pr" && i.factoryPr && i.forIssue !== null) prs.set(`${i.repo}#${i.forIssue}`, i);
  const folded = new Map<InboxItem, InboxItem>();
  for (const i of inbox.items) {
    const pr = i.kind === "issue" ? prs.get(`${i.repo}#${i.number}`) : undefined;
    if (!pr) continue;
    const into = folded.get(pr) ?? { ...pr, issueLabels: [...pr.issueLabels], reasons: [...pr.reasons] };
    for (const l of i.labels) if (!into.issueLabels.includes(l)) into.issueLabels.push(l);
    for (const r of i.reasons) if (r !== "plan_ready" && !into.reasons.includes(r)) into.reasons.push(r);
    folded.set(pr, into);
  }
  const items = inbox.items.filter((i) => !(i.kind === "issue" && prs.has(`${i.repo}#${i.number}`))).map((i) => folded.get(i) ?? i);
  return { items, recent: inbox.recent };
}

export interface Card {
  repo: string;
  number: number;
  title: Text;
  chip: Chip;
  /** What Ghost says about it in one line (the rule's line). */
  line: string;
}

export function groupInbox(inbox: Inbox): Record<Group, Card[]> {
  const out: Record<Group, Array<Card & { rank: number }>> = { needs: [], progress: [], done: [] };
  for (const i of mergeInbox(inbox).items) {
    const c = classify(i);
    out[c.group].push({ repo: i.repo, number: i.number, title: i.title, chip: c.chip, line: c.line, rank: c.rank });
  }
  for (const g of ["needs", "progress"] as const) out[g].sort((a, b) => a.rank - b.rank);
  for (const r of inbox.recent) out.done.push({ repo: r.repo, number: r.number, title: r.title, chip: { label: r.merged ? "Shipped" : "Closed", tone: "done" }, line: r.merged ? "Shipped." : "Closed.", rank: 0 });
  const strip = (cards: Array<Card & { rank: number }>): Card[] => cards.map((x) => ({ repo: x.repo, number: x.number, title: x.title, chip: x.chip, line: x.line }));
  return { needs: strip(out.needs), progress: strip(out.progress), done: strip(out.done) };
}

// ---- products and projects: the scope switcher ---------------------------------------------------------------------

export interface Scope {
  /** "all", "project:<slug>" or "repo:<owner/name>". */
  id: string;
  label: string;
  /** null: every repo. */
  repos: ReadonlySet<string> | null;
  /** How many items in it need the owner. */
  needs: number;
}

/**
 * "All", then one scope per multi-repo project (its repos together) and one per product outside a project. Products
 * come from the `products` tool; a repo the inbox lists that isn't among them (an older server, or no answer) gets its
 * own. Most-needed first.
 */
export function scopes(inbox: Inbox, products: Product[] | null): Scope[] {
  const groups = new Map<string, { label: string; repos: Set<string> }>();
  const add = (id: string, label: string, repo: string) => {
    const g = groups.get(id) ?? { label, repos: new Set<string>() };
    g.repos.add(repo);
    groups.set(id, g);
  };
  const short = (r: string) => r.slice(r.indexOf("/") + 1);
  for (const p of products ?? []) {
    if (p.project) add(`project:${p.project}`, p.project, p.repo);
    else add(`repo:${p.repo}`, p.product ?? short(p.repo), p.repo);
  }
  const known = new Set([...groups.values()].flatMap((g) => [...g.repos]));
  for (const i of [...inbox.items, ...inbox.recent]) if (!known.has(i.repo)) add(`repo:${i.repo}`, short(i.repo), i.repo);
  const needsIn = (repos: ReadonlySet<string> | null) => groupInbox(filterInbox(inbox, repos)).needs.length;
  const list = [...groups.entries()]
    .map(([id, g]): Scope => ({ id, label: g.label, repos: g.repos, needs: needsIn(g.repos) }))
    .sort((a, b) => b.needs - a.needs || a.label.localeCompare(b.label));
  return [{ id: "all", label: "All", repos: null, needs: needsIn(null) }, ...list];
}

export function filterInbox(inbox: Inbox, repos: ReadonlySet<string> | null): Inbox {
  if (!repos) return inbox;
  return { items: inbox.items.filter((i) => repos.has(i.repo)), recent: inbox.recent.filter((r) => repos.has(r.repo)) };
}

/** The saved scope if it still exists, else "All". */
export function pickScope(list: Scope[], saved: string | null): Scope {
  return list.find((s) => s.id === saved) ?? list[0]!;
}

// ---- the item's actions -------------------------------------------------------------------------------------------

/** `rebuild` is the `build` tool again, after a failed run or a closed PR. */
export type ActionId = "plan" | "build" | "rebuild" | "steer" | "fix_review" | "ship" | "share" | "revoke" | "discard";

/** The actions an item offers, the first being the primary one (or none, when nothing is the obvious next step). */
export function itemActions(item: Item): { primary: ActionId | null; others: ActionId[] } {
  if (item.state !== "open") return { primary: null, others: [] };
  const s = itemSituation(item);
  const { primary } = derive(s);
  if (item.kind === "issue") {
    // With its factory PR open, the issue's view sends the owner to the PR: steering and shipping happen there.
    if (s.hasFactoryPr) return { primary: null, others: [] };
    const factoryIssue = item.labels.some((l) => l.startsWith("factory:"));
    return { primary, others: factoryIssue ? (["steer", "discard"] as ActionId[]).filter((a) => a !== primary) : [] };
  }
  const pr = item.pr;
  if (!pr || !s.factoryPr) return { primary: null, others: [] };
  const others: ActionId[] = [];
  // fix_review refuses a passing review and a PR already in a fix round: offered only on changes or an escalation.
  const rv = onHead(s);
  if (primary !== "fix_review" && rv && !s.labels.has("factory:fix-review") && (rv.verdict === "changes" || escalated(s))) others.push("fix_review");
  if (primary !== "ship" && shipOk(s) && !s.labels.has("factory:ship")) others.push("ship");
  if (primary !== "steer") others.push("steer");
  if (pr.previews.length > 0) others.push("share");
  // Ending shares is offered unless the server said there are none.
  if (pr.shares.length > 0 && !parseShares(pr.shares).none) others.push("revoke");
  others.push("discard");
  return { primary, others };
}

/** One guest's share of a PR's preview, from the server's owner-only share lines (packages/mcp share.ts shareLines). */
export interface GuestShare {
  email: string;
  hosts: string[];
  /** When the share ends, as an epoch ms; null if the server didn't know. */
  until: number | null;
  /** True when the router would let the guest in now. */
  live: boolean;
  /** The server's words for the record's state: "live" or "won't open (reason)". */
  status: string;
}

export interface Shares {
  /** No share records at all ("Shares: none."). */
  none: boolean;
  guests: GuestShare[];
  /** Anything else the server said (couldn't read, malformed records, a line this app doesn't know), as its text. */
  notes: string[];
}

const SHARE_LINE = /^- ([^\s:]{1,254}@[^\s:]{1,254}): ([^;]{1,2000}); until ([^;]{1,40}); (.{1,300})$/;

/**
 * The share lines `item` returns, as a list. They're the server's own text (never a guest's: the email passed the
 * server's check when the share was made), parsed loosely: a line that doesn't fit is kept as a note, as written.
 */
export function parseShares(lines: readonly string[]): Shares {
  const out: Shares = { none: false, guests: [], notes: [] };
  for (const raw of lines) {
    const line = raw.trim();
    if (line === "") continue;
    if (/^Shares: none\.?$/.test(line)) {
      out.none = true;
      continue;
    }
    // The heading line: its count is the number of guests listed below, so it isn't shown on its own.
    if (/^Shares \(owner-only[^)]*\): \d+ guest\(s\)$/.test(line)) continue;
    const m = SHARE_LINE.exec(line);
    if (m) {
      const t = Date.parse(m[3]!);
      out.guests.push({
        email: m[1]!,
        hosts: m[2]!.split(",").map((h) => h.trim()).filter((h) => h !== ""),
        until: Number.isFinite(t) ? t : null,
        live: m[4] === "live",
        status: m[4]!,
      });
      continue;
    }
    out.notes.push(line.replace(/^- /, "").replace(/^Shares: /, ""));
  }
  if (out.guests.length > 0 || out.notes.length > 0) out.none = false;
  return out;
}

/** For an item whose structured copy didn't come: every action of its kind (the server refuses what doesn't fit). */
export function fallbackActions(kind: "pull request" | "issue"): ActionId[] {
  return kind === "issue" ? ["plan", "build", "steer", "discard"] : ["fix_review", "ship", "steer", "share", "revoke", "discard"];
}

