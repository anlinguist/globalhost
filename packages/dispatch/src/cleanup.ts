// The nightly cleanup's policy (P1-13 slice 2, ADR-0020): pure code, no I/O. cleanup-step.ts reads and writes.
//
// Everything here fails toward keeping. A preview tag or authorized domain is an orphan only if GitHub says, right
// now, that its PR closed over an hour ago. Claims go only for a PR closed for a week with no open hold, and a ledger
// goes with them only if it's empty; one that records a review goes once its PR has been closed for
// REVIEW_LEDGER_RETENTION_DAYS (ADR-0034), a few per night.
// Names match exactly or not at all, and anything that doesn't is left alone.
import { addUsd, type ReviewLedger } from "@globalhost/core";
import { SESSION_METADATA } from "@globalhost/runner";

/** The workflow's own teardown runs on close, so anything younger could still be in its hands. */
export const ORPHAN_MIN_CLOSED_MS = 60 * 60_000;
/** How long a closed PR keeps its claims, and its ledger if that's empty. */
export const REVIEW_STATE_RETENTION_DAYS = 7;
/**
 * How long a closed PR keeps a ledger that records reviews (ADR-0034). The merge policy reads ledgers only for open
 * PRs, and the L3 promotion count reads GitHub's own records (the merge App's `globalhost/merge-decision` checks and
 * the PRs' merges), not ledgers. The archived review records a ledger points to age out of the runs bucket after 30
 * days, so a ledger older than that indexes nothing. A PR reopened after this starts a fresh review budget.
 */
export const REVIEW_LEDGER_RETENTION_DAYS = 30;
/**
 * Recorded ledgers deleted per run at most, so a backlog (the first applied run after this landed) drains over a few
 * nights instead of tripping MAX_CHANGES_PER_RUN, which would stop all cleanup.
 */
export const MAX_LEDGER_EXPIRIES_PER_RUN = 5;
/** A review reservation this old, on a closed PR, is a crashed run: far longer than any job. */
export const RELEASE_RESERVATION_AFTER_HOURS = 24;
/** A dead session's dispatch hold. Past the watcher's 24 hours, so it's red for a night before it's released. */
export const RELEASE_DISPATCH_HOLD_AFTER_HOURS = 48;
/**
 * Tags, domains, closed PRs' claims and empty ledgers, and releases, together. A PR's owner and guest hosts in one dev
 * project are one change (one write). Above it nothing is touched: it means a bug.
 */
export const MAX_CHANGES_PER_RUN = 20;
export const PREVIEW_ZONE = "globalhost.ai";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** Canonical decimal only, up to 10 digits: `pr-0`, `pr-007`, `pr-1x` and `pr-1-canary` aren't ours. */
const PR_DIGITS = /^[1-9][0-9]{0,9}$/;

/** The PR number of a tag that is exactly `pr-<n>`, or null. */
export function prFromTag(tag: string): number | null {
  if (!tag.startsWith("pr-")) return null;
  const digits = tag.slice(3);
  return PR_DIGITS.test(digits) ? Number(digits) : null;
}

/** A PR's guest host (ADR-0026 §1) is its owner host's first label plus this. */
export const GUEST_HOST_SUFFIX = "-share";

/**
 * The PR number of a domain that is exactly `<product>-<part>-pr-<n>.globalhost.ai` (the owner host) or
 * `<product>-<part>-pr-<n>-share.globalhost.ai` (its guest host, ADR-0026 §8), or null.
 */
export function prFromDomain(domain: string, product: string, part: string): number | null {
  const prefix = `${product}-${part}-pr-`;
  const suffix = `.${PREVIEW_ZONE}`;
  if (!domain.startsWith(prefix) || !domain.endsWith(suffix)) return null;
  let digits = domain.slice(prefix.length, domain.length - suffix.length);
  if (digits.endsWith(GUEST_HOST_SUFFIX)) digits = digits.slice(0, -GUEST_HOST_SUFFIX.length);
  return PR_DIGITS.test(digits) ? Number(digits) : null;
}

/** What GitHub says about a number. Anything but a clean answer is `unknown`. */
export type PrTruth =
  | { kind: "open" }
  | { kind: "closed"; closedAtMs: number; /** GitHub's casing: spend records keep it. */ repo: string }
  | { kind: "unknown"; /** Fixed text or an HTTP status, for a public log. */ why: string };

export type PreviewVerdict = "orphan" | "open" | "closed-recently" | "unknown";

/** Strictly more than the hour, so exactly an hour keeps. */
export function previewVerdict(truth: PrTruth, nowMs: number): PreviewVerdict {
  if (truth.kind === "open") return "open";
  if (truth.kind === "unknown") return "unknown";
  return nowMs - truth.closedAtMs > ORPHAN_MIN_CLOSED_MS ? "orphan" : "closed-recently";
}

export interface TrafficEntry {
  type?: string | undefined;
  percent?: number | undefined;
  tag?: string | undefined;
}

/** A tag entry is removable only if it's a pinned revision with no traffic, as the preview workflow deploys it. */
export function isRemovableTagEntry(entry: TrafficEntry): boolean {
  return entry.type === "TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION" && (entry.percent ?? 0) === 0;
}

/** The traffic list without these tags. Entries are kept whole, and only removable ones ever go. */
export function trafficWithout<T extends TrafficEntry>(traffic: readonly T[], tags: ReadonlySet<string>): T[] {
  return traffic.filter((e) => !(e.tag !== undefined && tags.has(e.tag) && isRemovableTagEntry(e)));
}

/**
 * A ledger holding nothing but open reservations. One with any review in it stays until REVIEW_LEDGER_RETENTION_DAYS
 * after its PR closed: its `runs` are the shadow index, and its total is the PR's budget if the PR reopens (ADR-0020,
 * ADR-0034).
 */
export function isEmptyLedger(ledger: Pick<ReviewLedger, "runs" | "reviewSpendUsd">): boolean {
  return ledger.runs.length === 0 && ledger.reviewSpendUsd === 0;
}

export interface ReviewPlan {
  /** Reservations to release. */
  release: string[];
  deleteClaims: boolean;
  deleteLedger: boolean;
  /** The ledger records reviews and goes only because its retention ran out (ADR-0034). */
  expired?: true;
  /** Why it's kept, when that needs saying. An open PR, or a recently closed one, is just normal. */
  kept?: string;
}

/** What to do with one PR's review state. `ledger` is null when it has claims only. */
export function planReviewPr(truth: PrTruth, ledger: ReviewLedger | null | "corrupt", nowMs: number): ReviewPlan {
  const none = { release: [], deleteClaims: false, deleteLedger: false };
  if (truth.kind === "open") return none;
  if (truth.kind === "unknown") return { ...none, kept: truth.why };
  if (ledger === "corrupt") return { ...none, kept: "its ledger is corrupt" };
  const reservations = ledger?.reservations ?? [];
  const staleBefore = nowMs - RELEASE_RESERVATION_AFTER_HOURS * HOUR_MS;
  const release = reservations.filter((r) => Date.parse(r.reservedAt) < staleBefore).map((r) => r.runId);
  const open = reservations.length - release.length;
  if (nowMs - truth.closedAtMs < REVIEW_STATE_RETENTION_DAYS * DAY_MS) return { ...none, release };
  if (open > 0) return { ...none, release, kept: "an open reservation is under 24 hours old" };
  if (ledger !== null && !isEmptyLedger(ledger) && nowMs - truth.closedAtMs >= REVIEW_LEDGER_RETENTION_DAYS * DAY_MS) {
    return { release, deleteClaims: true, deleteLedger: true, expired: true };
  }
  return { release, deleteClaims: true, deleteLedger: ledger !== null && isEmptyLedger(ledger) };
}

/** Whether a dead session's hold is old enough to release. An unparseable time is kept. */
export function dispatchHoldReleasable(at: string, nowMs: number): boolean {
  const ms = Date.parse(at);
  return !Number.isNaN(ms) && nowMs - ms > RELEASE_DISPATCH_HOLD_AFTER_HOURS * HOUR_MS;
}

// ---- Managed Agents sessions of private repos (ADR-0022 §4) ----
//
// A session holds the repo's source text in the shared workspace, so a private repo's sessions are deleted once their
// run is over and its records archived. "Over" is read from the session itself: it isn't running, and it hasn't
// changed for long enough that nothing will resume it. Reviews and assessments are never resumed; a planner or builder
// session is resumed by an owner's reply or steering comment, so it's kept for a week after its last turn. A repo is
// public only when GitHub says so right now; anything else, including an error, counts as private. A session without
// the factory's repo metadata isn't the factory's, and is left alone. A failed deletion is reported (the job fails)
// and, since the session is still listed, tried again the next night.
//
// Fail-closed by design: a GitHub error on a public repo's lookup makes its sessions deletable too, which costs only
// the chance to resume them. And an owner can resume a session between the re-read and the delete; the window is a
// second, and only a session idle past its retention is in it, so the cost is one steering comment failing.
// Deletions have their own cap, not the shared one: a backlog of due sessions must never stop the rest of the cleanup.

/** Never resumed: the run archives its records as it ends, so a day covers any job still reading its outputs. */
export const SESSION_RETENTION_HOURS_UNRESUMED = 24;
/** Planner and builder sessions (and any role this code doesn't know): an owner can resume them, so a week. */
export const SESSION_RETENTION_HOURS_RESUMABLE = REVIEW_STATE_RETENTION_DAYS * 24;
/** The most sessions one sweep lists. Beyond it the sweep still works on what it listed, and reports a failure. */
export const MAX_SESSIONS_LISTED = 5000;
/** The most sessions one night deletes, oldest first. The rest are reported and wait for the next night. */
export const MAX_SESSION_DELETIONS_PER_RUN = 200;
const SESSION_REPO_KEY = SESSION_METADATA.repo;
const SESSION_ROLE_KEY = SESSION_METADATA.role;

const UNRESUMED_ROLES: ReadonlySet<string> = new Set(["reviewer", "assessor"]);

export interface SweepSessionView {
  status: "rescheduling" | "running" | "idle" | "terminated";
  updatedAt: string;
  metadata: Record<string, string>;
}

/** The repo a session names in its metadata, lowercased, or null when it names none (not a factory session). */
export function sessionRepo(s: Pick<SweepSessionView, "metadata">, isSlug: (repo: string) => boolean): string | null {
  const repo = s.metadata[SESSION_REPO_KEY];
  if (typeof repo !== "string" || !isSlug(repo)) return null;
  return repo.toLowerCase();
}

export type SessionKeptReason = "running" | "recent" | "unreadable time" | "over session cap";
export type SessionVerdict = { kind: "delete" } | { kind: "keep"; why: SessionKeptReason } | { kind: "public" };

/** What to do with one factory session. `isPublic` is GitHub's clean "public" answer; anything else is false. */
export function sessionVerdict(s: SweepSessionView, isPublic: boolean, nowMs: number): SessionVerdict {
  if (isPublic) return { kind: "public" };
  if (s.status === "running" || s.status === "rescheduling") return { kind: "keep", why: "running" };
  const updated = Date.parse(s.updatedAt);
  if (Number.isNaN(updated)) return { kind: "keep", why: "unreadable time" };
  const role = s.metadata[SESSION_ROLE_KEY] ?? "";
  const hours = UNRESUMED_ROLES.has(role) ? SESSION_RETENTION_HOURS_UNRESUMED : SESSION_RETENTION_HOURS_RESUMABLE;
  // Strictly older than the retention; a time in the future is "recent".
  return nowMs - updated > hours * HOUR_MS ? { kind: "delete" } : { kind: "keep", why: "recent" };
}

/** Of the sessions due for deletion, the oldest MAX_SESSION_DELETIONS_PER_RUN, and how many wait. */
export function capSessionDeletions<T extends { updatedAt: string }>(due: readonly T[]): { take: T[]; over: number } {
  const sorted = [...due].sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt));
  return { take: sorted.slice(0, MAX_SESSION_DELETIONS_PER_RUN), over: Math.max(0, sorted.length - MAX_SESSION_DELETIONS_PER_RUN) };
}

/** What the session sweep did, in counts: session IDs and repo names stay out of the public log. */
export interface SessionSweepReport {
  /** False when the job has no Anthropic federation for the sweep: nothing was listed. */
  configured: boolean;
  /** Whether deletions were made. Independent of the shared cap: only CLEANUP_APPLY and the kill switch decide it. */
  applied: boolean;
  /** Deleted (or, when not applied, due for deletion within the session cap). */
  deleted: number;
  /** Private-repo sessions not deleted, by reason. "recent" and "running" are normal and aren't shown. */
  kept: Partial<Record<SessionKeptReason, number>>;
}

/** The cap, at most: exactly MAX_CHANGES_PER_RUN goes ahead. */
export const overCap = (changes: number): boolean => changes > MAX_CHANGES_PER_RUN;

/** One thing left alone. PR numbers and fixed text only, because this reaches a public log. */
export interface Kept {
  what: "preview tag" | "authorized domain" | "review state";
  pr: number;
  why: string;
}

export interface CleanupReport {
  mode: "apply" | "dry-run";
  /** The plan was over MAX_CHANGES_PER_RUN, so nothing was changed. */
  overCap: boolean;
  /** Why CLEANUP_APPLY didn't apply: the kill switch is on, or it couldn't be read. */
  dryRunReason?: "paused" | "pause-unreadable";
  planned: number;
  /** PR numbers, done (or, in a dry run, what would be done). */
  tags: number[];
  /** Once per PR and dev project, however many of its hosts (owner and guest) went. */
  domains: number[];
  reviewState: number[];
  /** Held amounts: released without settling, so the session may have spent up to these. */
  reservations: { pr: number; usd: number }[];
  dispatchHolds: { usd: number }[];
  kept: Kept[];
  /** Managed Agents sessions of private repos (ADR-0022 §4). */
  sessions: SessionSweepReport;
  /** Fixed text and HTTP statuses only. Any of these fails the job. */
  failures: string[];
}

const list = (prs: readonly number[]) => (prs.length === 0 ? "none" : [...new Set(prs)].sort((a, b) => a - b).map((n) => `#${n}`).join(", "));

/** The log lines and job summary. Built only from PR numbers, amounts and fixed text: the Actions log is public. */
export function renderCleanupReport(r: CleanupReport): string {
  const verb = r.mode === "apply" ? "Removed" : "Would remove";
  const release = r.mode === "apply" ? "Released" : "Would release";
  const held = addUsd(...r.reservations.map((x) => x.usd), ...r.dispatchHolds.map((x) => x.usd));
  const lines = [
    `## Cleanup (${r.mode === "apply" ? "applied" : "dry run: nothing was changed"})`,
    "",
    ...(r.dryRunReason === "paused" ? ["**The factory is paused, so this is a dry run whatever `CLEANUP_APPLY` says.**", ""] : []),
    ...(r.dryRunReason === "pause-unreadable" ? ["**The kill switch couldn't be read, so this is a dry run whatever `CLEANUP_APPLY` says.**", ""] : []),
    ...(r.overCap ? [`**Over the cap: ${r.planned} changes planned, the limit is ${MAX_CHANGES_PER_RUN}. Nothing was changed.** The counts below are the plan.`, ""] : []),
    `- ${verb} preview tags: ${list(r.tags)}`,
    `- ${verb} authorized domains: ${list(r.domains)}`,
    `- ${verb} review claims and empty ledgers: ${list(r.reviewState)}`,
    `- ${release} review reservations: ${list(r.reservations.map((x) => x.pr))}`,
    `- ${release} dead session holds: ${r.dispatchHolds.length}`,
    ...(held > 0 ? [`- Held amount: $${held.toFixed(2)}. Not in the ledger, and those sessions may have spent up to it.`] : []),
    r.sessions.configured
      ? `- ${r.sessions.applied ? "Deleted" : "Would delete"} private repos' Managed Agents sessions: ${r.sessions.deleted}`
      : "- Private repos' Managed Agents sessions: not swept (this job has no Anthropic federation for the sweep)",
  ];
  const keptSessions = Object.entries(r.sessions.kept).filter(([why, n]) => why !== "recent" && why !== "running" && n > 0);
  if (r.kept.length > 0 || keptSessions.length > 0) {
    lines.push("", "### Kept", "");
    for (const k of r.kept) lines.push(`- ${k.what} of #${k.pr}: ${k.why}`);
    for (const [why, n] of keptSessions) lines.push(`- ${n} private repo session(s): ${why}`);
  }
  if (r.failures.length > 0) {
    lines.push("", "### Failures", "");
    for (const f of r.failures) lines.push(`- ${f}`);
  }
  return `${lines.join("\n")}\n`;
}
