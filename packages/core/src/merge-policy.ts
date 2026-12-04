// The merge policy's own decision (PLAN P2-01c, ADR-0015 §6–12, ADR-0034). Pure: the ship step
// (packages/dispatch merge-decision.ts) reads every input fresh, with the merge App's token, from GitHub, git objects
// and the review ledger in GCS, and does the I/O.
//
// The owner's ship (ship.ts) stays as it is. This adds a second way for `globalhost/merge-policy` to pass: the policy
// itself decides to merge a factory PR's head. It decides on every factory PR and records the decision as the
// `globalhost/merge-decision` check (always `neutral`, never required), and it acts (posts merge-policy success and
// merges, pinned to the decided SHA) only when the workflow file says `merge-policy: acting` AND the repo's effective
// level is L3. Below that it is shadow mode: it computes and records, and never merges.
//
// Fail closed everywhere: an input that couldn't be read, is corrupt or is incomplete is never read as clean. The
// decision is merge only when no reason of any kind is left. Codes are a closed set with fixed text, safe to post.
import type { AUTONOMY_LEVELS } from "./factory-yaml/schema.js";
import type { FactoryConfig } from "./factory-yaml/validate.js";
import type { EntryVerdict } from "./guardrails.js";
import type { AdapterDescriptor } from "./factory-yaml/registry.js";
import { missingReleaseSafety } from "./factory-yaml/validate.js";
import { INSTRUCTION_SURFACE_GLOBS, PROD_CREDENTIAL_GLOBS } from "./guardrails.js";
import { taintAllowsAutoMerge, type RunProvenance } from "./provenance.js";
import { ESCALATING_SECURITY_CATEGORIES } from "./review.js";
import type { ReviewLedger, ShadowEntry } from "./review-index.js";
import type { ScanHitCode } from "./review-scan.js";
import type { ChecksSummary, IssueOrigin } from "./ship.js";
import { isOwnerActor } from "./trust-gate.js";

/** The policy's decision on a head, at every level: always `neutral`, never required, from the merge App only. */
export const MERGE_DECISION_CHECK = "globalhost/merge-decision";
/** The flag ADR-0015 §12 names: while an issue with it is open (or was closed by anyone but an owner directly), L2. */
export const DEMOTED_LABEL = "factory:demoted";
/**
 * `merge-policy` in the ship workflow file. `off`: the policy's own decision isn't computed. `shadow` (the default):
 * computed and recorded on every factory PR, never acted on. `acting`: acted on, but only at an effective L3.
 */
export const MERGE_POLICY_MODES = ["off", "shadow", "acting"] as const;
export type MergePolicyMode = (typeof MERGE_POLICY_MODES)[number];
/** ADR-0015 §6: send back at most twice; a third round escalates. */
export const MAX_FIX_ROUNDS = 2;
/** ADR-0015 §12: PRs where the policy said merge and the owner merged that SHA unchanged. */
export const PROMOTION_AGREEMENTS = 20;
/** The closed `miss:*` labels an owner tags a policy miss with (ADR-0015 §12). `miss:security` blocks promotion. */
export const MISS_LABELS = ["miss:function", "miss:security", "miss:performance", "miss:scope", "miss:other"] as const;
export type MissLabel = (typeof MISS_LABELS)[number];
const ZERO_SHA = "0".repeat(40);
const SHA40 = /^[0-9a-f]{40}$/;

export type AutonomyLevel = (typeof AUTONOMY_LEVELS)[number];

// ---- the trigger constant (ADR-0015 §8) -------------------------------------------------------------------------

/**
 * Every escalation trigger of ADR-0015 §8, and where the merge policy finds it. Each is a path glob, a guardrail
 * class or ID, a finding category, or a run fact; the path globs are the guardrails engine's own constants, which the
 * policy re-runs on the final diff (it doesn't trust a posted guardrails check). A test holds this list to the ADR.
 * factory.yaml can add `loadBearing` globs but can't remove any of these.
 */
export const ESCALATION_TRIGGERS = Object.freeze({
  "instruction-surface": { kind: "path-glob", globs: INSTRUCTION_SURFACE_GLOBS, decidedBy: "guardrails-tripped" },
  "prod-credential": { kind: "path-glob", globs: PROD_CREDENTIAL_GLOBS, decidedBy: "guardrails-tripped" },
  "release-set": { kind: "guardrail-class", globs: [], decidedBy: "guardrails-tripped" },
  "load-bearing": { kind: "guardrail-class", globs: [], decidedBy: "guardrails-tripped" },
  "profile-guardrail": { kind: "guardrail-class", globs: [], decidedBy: "guardrails-tripped" },
  "security-category": { kind: "finding-category", categories: ESCALATING_SECURITY_CATEGORIES, decidedBy: "review-escalated" },
  "verifier-rejected-security": { kind: "finding-category", categories: [], decidedBy: "review-escalated" },
  "invalid-verdict": { kind: "review", decidedBy: "verdict-incomplete" },
  "reviewer-addressed-text": { kind: "scan", decidedBy: "reviewer-text" },
  provenance: { kind: "run", decidedBy: "not-owner-originated" },
  taint: { kind: "run", decidedBy: "run-tainted" },
  "review-budget": { kind: "run", decidedBy: "review-budget" },
  "third-fix-round": { kind: "run", decidedBy: "fix-rounds-exceeded" },
} as const);

// ---- decision codes ----------------------------------------------------------------------------------------------

/** What a reason does to the decision: escalate beats fix beats wait; merge only with no reason at all. */
export type ReasonEffect = "escalate" | "fix" | "wait";

export const DECISION_REASONS = {
  "not-factory-pr": ["escalate", "not an open, same-repo factory/issue-N PR from the factory App into the default branch"],
  "not-owner-originated": ["escalate", "the factory issue wasn't opened by an owner"],
  "origin-unknown": ["escalate", "the factory issue's origin couldn't be read"],
  "run-tainted": ["escalate", "a run in this PR's chain was tainted: it saw untrusted input, or an owner action behind it was made through an App"],
  "provenance-unverified": ["escalate", "a run in this PR's chain isn't proven clean (no untrusted input, no egress beyond the allowed set, no owner action through an App), or the run records couldn't all be read"],
  "verdict-pending": ["wait", "no review of this head yet"],
  "review-in-flight": ["wait", "a review of this head is still running (an open reservation in the ledger)"],
  "verdict-unavailable": ["escalate", "the review ledger couldn't be read"],
  "verdict-invalid": ["escalate", "the review ledger is corrupt"],
  "verdict-incomplete": ["escalate", "the review of this head didn't complete (missing, invalid or timed-out output)"],
  "review-escalated": ["escalate", "the review of this head escalated"],
  "review-tainted": ["escalate", "the review run was tainted"],
  "review-changes": ["fix", "the review asked for changes"],
  "fix-rounds-exceeded": ["escalate", `the review asked for changes after ${MAX_FIX_ROUNDS} fix rounds`],
  "review-budget": ["escalate", "the PR's review budget is exceeded"],
  "reviewer-text": ["escalate", "the final diff, its commit messages or the PR text contain text addressed to reviewers"],
  "guardrails-tripped": ["escalate", "a guardrail on the final diff needs the owner"],
  "guardrails-failed": ["escalate", "the guardrails couldn't run on the final diff"],
  "final-diff-unread": ["escalate", "the final diff couldn't be read"],
  "checks-failed": ["fix", "a check on the head didn't pass"],
  "checks-pending": ["wait", "checks on the head are still running or haven't reported"],
  "no-checks": ["wait", "no checks ran on the head"],
  conflict: ["fix", "the PR has a merge conflict"],
  behind: ["wait", "the PR is behind its base"],
  "mergeability-unknown": ["wait", "GitHub hasn't computed whether the PR can merge yet"],
  draft: ["wait", "the PR is a draft"],
  paused: ["wait", "the factory is paused"],
  "pause-unknown": ["wait", "the factory's pause state couldn't be read, so it counts as paused"],
  "head-moved": ["wait", "the head moved while the policy was reading it"],
  error: ["escalate", "the policy couldn't evaluate this head"],
} as const satisfies Record<string, readonly [ReasonEffect, string]>;
export type DecisionReason = keyof typeof DECISION_REASONS;
export const DECISION_REASON_CODES = Object.keys(DECISION_REASONS) as DecisionReason[];

/** Why the policy may not act on its own merge decision. Empty: it may. */
export const ACTING_BLOCKS = {
  "mode-off": "the ship workflow's merge-policy is off",
  "mode-shadow": "shadow mode: the ship workflow's merge-policy isn't acting",
  "level-below-l3": "the repo's autonomy level (factory.yaml on the default branch) is below L3",
  "level-unknown": "the repo's autonomy level couldn't be read",
  demoted: `the repo is demoted: a ${DEMOTED_LABEL} issue is open, or was closed by someone other than an owner directly`,
  "demotion-unknown": "whether the repo is demoted couldn't be read",
  "factory-repo": "the factory repo never goes above L2 (ADR-0015 §1)",
  "not-release-safe": "a prod part's deploy adapter doesn't declare a build/deploy split, staged rollout and automatic rollback (ADR-0015 §9)",
} as const;
export type ActingBlock = keyof typeof ACTING_BLOCKS;

// ---- the review the decision is bound to ------------------------------------------------------------------------

export type LedgerRead = { status: "ok"; ledger: ReviewLedger } | { status: "missing" } | { status: "invalid" } | { status: "unavailable" };

export interface BoundReview {
  entry: ShadowEntry;
  /** True when the entry reviewed another SHA with the same exact tree diff (a rebase that changed nothing; ADR-0034 §3). */
  carried: boolean;
  /** Every entry that counts for this head: the exact SHA's, or the carried patch's. */
  all: ShadowEntry[];
}

const newest = (a: ShadowEntry, b: ShadowEntry) => Date.parse(b.recordedAt) - Date.parse(a.recordedAt);

/**
 * The review that binds to this head: entries for the head SHA itself, or (only when there are none) entries for an
 * earlier head whose patch ID equals the head's, which the policy computed itself from the final diff. A carried
 * review needs a real patch ID on both sides: the zero ID (empty diff, or unknown) never carries. Null: nothing binds.
 */
export function reviewForHead(ledger: ReviewLedger, headSha: string, headPatchId: string | null): BoundReview | null {
  const exact = ledger.runs.filter((r) => r.sha === headSha).sort(newest);
  if (exact.length > 0) return { entry: exact[0]!, carried: false, all: exact };
  if (headPatchId === null || !SHA40.test(headPatchId) || headPatchId === ZERO_SHA) return null;
  const same = ledger.runs.filter((r) => r.patchId === headPatchId && r.patchId !== ZERO_SHA).sort(newest);
  return same.length > 0 ? { entry: same[0]!, carried: true, all: same } : null;
}

/** Fix rounds already used: distinct reviewed SHAs (other than this head's) whose review asked for changes. */
export function fixRoundsUsed(ledger: ReviewLedger, bound: BoundReview | null): number {
  const current = new Set((bound?.all ?? []).map((e) => e.sha));
  return new Set(ledger.runs.filter((r) => r.overall === "changes" && !current.has(r.sha)).map((r) => r.sha)).size;
}

// ---- the decision ------------------------------------------------------------------------------------------------

/** One factory run's provenance, as its run marker records it (packages/dispatch github.ts MarkerSchema). */
export interface ChainRun {
  /** The marker says the run was tainted. */
  tainted: boolean;
  /** The marker says provenance was recorded and clean. Neither flag: no provenance recorded, which counts as tainted. */
  clean: boolean;
}

export type GuardrailsResult = { ok: true; verdict: EntryVerdict; open: readonly string[] } | { ok: false };

export interface AutonomousMergeInput {
  /** Same-repo factory/issue-N branch, opened by the factory App's bot, into the default branch. */
  factoryPr: boolean;
  open: boolean;
  draft: boolean;
  /** GitHub's `mergeable`: null while computing. */
  mergeable: boolean | null;
  mergeableState: string;
  headSha: string;
  /** The head is the same after every read (re-read last). */
  headStable: boolean;
  /** issueOrigin with trustDirectLabels false: only "owner" is owner-originated here. */
  origin: IssueOrigin;
  /** The factory bot's run markers on the issue (planner) and the PR (builder rounds), and whether all were read. */
  chain: { complete: boolean; runs: readonly ChainRun[] };
  ledger: LedgerRead;
  /** The PR's review budget from factory.yaml on the default branch; null when unread (then any spend escalates). */
  reviewPerPrUsd: number | null;
  /** From the final diff, computed by the policy; null when it wasn't computed (yet). */
  headPatchId: string | null;
  scanHits: readonly ScanHitCode[] | null;
  guardrails: GuardrailsResult | null;
  /** The final diff couldn't be read or bundled at all (the three fields above stay null). */
  finalDiffUnread?: boolean;
  checks: ChecksSummary;
  paused: boolean | null;
}

export interface AutonomousMergeDecision {
  /** merge: every condition holds. fix: send back to the builder. escalate: the owner. wait: decide again later. */
  action: "merge" | "fix" | "escalate" | "wait";
  /** Distinct, in DECISION_REASONS order. Empty exactly when the action is merge. */
  reasons: DecisionReason[];
  /** The SHA whose review the decision is bound to (the head's own, or a carried one), if any. */
  reviewedSha: string | null;
  carried: boolean;
  /** True when the final-diff inputs (patch ID, scan, guardrails) are still needed to decide. */
  needsFinalDiff: boolean;
}

/**
 * The policy's decision on one head (ADR-0015 §6–8). Every input is evaluated and every reason collected, so the
 * record says all of what's wrong. The final-diff inputs are expensive (a clone and a child process); when they are
 * null and nothing else already escalates, `needsFinalDiff` says to compute them and decide again.
 */
export function decideAutonomousMerge(input: AutonomousMergeInput): AutonomousMergeDecision {
  const reasons = new Set<DecisionReason>();
  if (!input.factoryPr || !input.open || !SHA40.test(input.headSha)) reasons.add("not-factory-pr");
  if (input.draft || input.mergeableState === "draft") reasons.add("draft");
  if (!input.headStable) reasons.add("head-moved");

  // Provenance and taint (§7): the owner's own issue, and every run in the chain recorded clean.
  if (input.origin === "unknown") reasons.add("origin-unknown");
  else if (input.origin !== "owner") reasons.add("not-owner-originated");
  const chain = input.chain.runs.map((r) => ({ provenance: provenanceOf(r) }));
  if (input.chain.runs.some((r) => r.tainted)) reasons.add("run-tainted");
  else if (!input.chain.complete || !taintAllowsAutoMerge(chain)) reasons.add("provenance-unverified");

  // The review (§3, §6, §8), read only from the ledger.
  let reviewedSha: string | null = null;
  let carried = false;
  const ledger = input.ledger;
  if (ledger.status === "unavailable") reasons.add("verdict-unavailable");
  else if (ledger.status === "invalid") reasons.add("verdict-invalid");
  else {
    const runs = ledger.status === "ok" ? ledger.ledger : null;
    const bound = runs ? reviewForHead(runs, input.headSha, input.headPatchId) : null;
    // Over the PR's review budget escalates (§8, §13). The budget comes with the final diff (factory.yaml on the default
    // branch); once that's read, a budget that still couldn't be read can't be checked, so it escalates too.
    const diffRead = input.headPatchId !== null && input.scanHits !== null && input.guardrails !== null;
    if (runs && input.reviewPerPrUsd !== null && runs.reviewSpendUsd > input.reviewPerPrUsd) reasons.add("review-budget");
    if (runs && input.reviewPerPrUsd === null && diffRead) reasons.add("review-budget");
    // A review still running on this head (or on the head a carried review came from) may yet escalate or ask for
    // changes: the policy waits for it, whatever an earlier review said (ADR-0034 §3).
    if (runs && runs.reservations.some((r) => r.sha === input.headSha || (bound !== null && r.sha === bound.entry.sha))) reasons.add("review-in-flight");
    if (!bound) {
      // A head with no review of its own may still get a carried one once the final diff's patch ID is known.
      reasons.add("verdict-pending");
    } else {
      reviewedSha = bound.entry.sha;
      carried = bound.carried;
      // An escalation is final: any escalated review of this head (or the carried patch) escalates, however many
      // re-reviews passed since.
      if (bound.all.some((e) => e.status !== "completed")) reasons.add("verdict-incomplete");
      if (bound.all.some((e) => e.overall === "escalate" || e.escalations.length > 0)) reasons.add("review-escalated");
      if (bound.all.some((e) => e.taint.tainted)) reasons.add("review-tainted");
      if (bound.all.some((e) => e.scanHits.length > 0)) reasons.add("reviewer-text");
      if (bound.entry.overall === "changes") {
        reasons.add(fixRoundsUsed(runs!, bound) >= MAX_FIX_ROUNDS ? "fix-rounds-exceeded" : "review-changes");
      }
    }
  }

  // The final diff (§6: triggers are recomputed on it; the scan of §5).
  if (input.finalDiffUnread) reasons.add("final-diff-unread");
  if (input.scanHits !== null && input.scanHits.length > 0) reasons.add("reviewer-text");
  if (input.guardrails !== null) {
    if (!input.guardrails.ok) reasons.add("guardrails-failed");
    else if (input.guardrails.verdict !== "pass") reasons.add("guardrails-tripped");
  }

  // CI, mergeability and the kill switch.
  if (input.checks.state === "failure") reasons.add("checks-failed");
  else if (input.checks.state === "pending") reasons.add("checks-pending");
  else if (input.checks.state === "none") reasons.add("no-checks");
  if (input.mergeableState === "dirty" || input.mergeable === false) reasons.add("conflict");
  else if (input.mergeableState === "behind") reasons.add("behind");
  else if (input.mergeable === null || input.mergeableState === "unknown") reasons.add("mergeability-unknown");
  if (input.paused === null) reasons.add("pause-unknown");
  else if (input.paused) reasons.add("paused");

  const finalDiffKnown = input.headPatchId !== null && input.scanHits !== null && input.guardrails !== null;
  const listed = DECISION_REASON_CODES.filter((r) => reasons.has(r));
  const effects = new Set(listed.map((r) => DECISION_REASONS[r][0]));
  const action: AutonomousMergeDecision["action"] = effects.has("escalate") ? "escalate" : effects.has("fix") ? "fix" : effects.has("wait") ? "wait" : finalDiffKnown ? "merge" : "wait";
  // Worth computing the final diff only when it could still change the outcome: nothing escalates yet, and the only
  // waits are a review that a carried patch ID might bind, or a PR that's behind (acting brings it up to date, which
  // needs the level the final diff's read of factory.yaml gives).
  const couldCarry = ledger.status === "ok" && ledger.ledger.runs.length > 0;
  const waitsOnlyForReview = listed.every((r) => DECISION_REASONS[r][0] !== "wait" || (r === "verdict-pending" && couldCarry) || r === "behind");
  const needsFinalDiff = !finalDiffKnown && action !== "escalate" && waitsOnlyForReview;
  return { action, reasons: listed, reviewedSha, carried, needsFinalDiff };
}

function provenanceOf(r: ChainRun): RunProvenance | undefined {
  if (r.tainted) return { viaOwnerApp: true, sources: ["earlier-run"] };
  return r.clean ? { viaOwnerApp: false, sources: [] } : undefined;
}

// ---- the level ---------------------------------------------------------------------------------------------------

export type DemotionState = "none" | "demoted" | "unknown";

/** The title the release observer gives a demotion issue (packages/dispatch demotion.ts). */
export const DEMOTION_ISSUE_TITLE = "Factory demoted to L2: an agent merge caused an incident";

export interface DemotionIssue {
  number: number;
  state: "open" | "closed";
  /** Labels on the issue now. */
  labels: readonly string[];
  /**
   * The issue was a demotion issue at some point even if the label is gone now: its events show `factory:demoted`
   * applied, or it has the observer's title. Removing the label never restores the level (ADR-0034 §7).
   */
  everDemotion?: boolean;
  /** The newest `closed` event (closed issues only): who, and whether through an App (null: GitHub says directly). */
  closedBy: { actor: { id: number; type: string } | null; viaApp: boolean | null } | null;
}

/**
 * ADR-0015 §12: the issue is the flag. Any open issue labelled `factory:demoted` demotes, whoever opened it (more
 * demotion is always safe). A closed one restores the level only if an owner closed it directly (not through an App,
 * which includes the MCP server); otherwise it still demotes. An incomplete list is unknown, which also can't act.
 */
export function demotionState(issues: readonly DemotionIssue[], complete: boolean, ownerIds: readonly number[]): DemotionState {
  if (!complete) return "unknown";
  for (const i of issues) {
    if (!i.labels.includes(DEMOTED_LABEL) && i.everDemotion !== true) continue;
    if (i.state === "open") return "demoted";
    const c = i.closedBy;
    if (!c || !c.actor || c.viaApp !== false || !isOwnerActor(c.actor, ownerIds)) return "demoted";
  }
  return "none";
}

export interface LevelInput {
  mode: MergePolicyMode;
  /** factory.yaml `autonomy` on the default branch; null when unread or invalid. */
  configured: AutonomyLevel | null;
  demotion: DemotionState;
  factoryRepo: boolean;
  /** Every prod part's deploy adapter declares ADR-0015 §9's three properties; null when unread. */
  releaseSafe: boolean | null;
}

/** The effective level (ADR-0015 §12): the configured one, capped at L2 while demoted (or unsure) and in the factory repo. */
export function effectiveLevel(input: Pick<LevelInput, "configured" | "demotion" | "factoryRepo">): AutonomyLevel | null {
  if (input.configured === null) return null;
  if (input.configured === "L3" && (input.demotion !== "none" || input.factoryRepo)) return "L2";
  return input.configured;
}

/** Why the policy may not act on a merge decision here. Empty means it may (ADR-0015 §1, §9, §12). */
export function actingBlocks(input: LevelInput): ActingBlock[] {
  const out: ActingBlock[] = [];
  if (input.mode === "off") out.push("mode-off");
  else if (input.mode === "shadow") out.push("mode-shadow");
  if (input.configured === null) out.push("level-unknown");
  else if (input.configured !== "L3") out.push("level-below-l3");
  if (input.demotion === "demoted") out.push("demoted");
  else if (input.demotion === "unknown") out.push("demotion-unknown");
  if (input.factoryRepo) out.push("factory-repo");
  if (input.releaseSafe !== true) out.push("not-release-safe");
  return out;
}

// ---- the record --------------------------------------------------------------------------------------------------

/**
 * The decision's machine record: the check run's `external_id` (GitHub keeps check runs, so this is what the L3
 * promotion count reads; ADR-0034). `v1:<action>:<acted|shadow>:<head sha>:<reasons fingerprint>`. Fixed alphabet.
 * The fingerprint (FNV-1a of the reason codes) only tells one record from the next; nothing reads reasons from it.
 */
export function decisionExternalId(d: Pick<AutonomousMergeDecision, "action"> & { reasons?: readonly DecisionReason[] }, acted: boolean, headSha: string): string {
  if (!SHA40.test(headSha)) throw new Error("decision record: the head must be a 40-hex SHA");
  return `v1:${d.action}:${acted ? "acted" : "shadow"}:${headSha}:${fnv1a((d.reasons ?? []).join(","))}`;
}

function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

const EXTERNAL_ID = /^v1:(merge|fix|escalate|wait):(acted|shadow):([0-9a-f]{40}):[0-9a-f]{8}$/;

export interface DecisionRecord {
  action: AutonomousMergeDecision["action"];
  acted: boolean;
  sha: string;
}

export function parseDecisionExternalId(id: string | null | undefined): DecisionRecord | null {
  const m = typeof id === "string" ? EXTERNAL_ID.exec(id) : null;
  return m ? { action: m[1] as DecisionRecord["action"], acted: m[2] === "acted", sha: m[3]! } : null;
}

/**
 * Who is about to merge a head, recorded by the merge App on it (same check name) before its merge call, so a merge
 * whose `acted` record never got posted can still be told apart (ADR-0034 §7):
 *   - `v1:merge:intent:<sha>`: the policy is about to merge this head itself;
 *   - `v1:ship:<sha>`: an owner's ship is about to merge it.
 */
export function intentExternalId(headSha: string): string {
  if (!SHA40.test(headSha)) throw new Error("intent record: the head must be a 40-hex SHA");
  return `v1:merge:intent:${headSha}`;
}
export function shipExternalId(headSha: string): string {
  if (!SHA40.test(headSha)) throw new Error("ship record: the head must be a 40-hex SHA");
  return `v1:ship:${headSha}`;
}

/**
 * Whether the merge policy merged a head by itself, from the merge App's own records on it (callers pass only those):
 * `acted`, or `intent` with no owner `ship` record. The merge itself must have been made by the merge App's bot.
 */
export function policyMergedFromRecords(externalIds: ReadonlyArray<string | null | undefined>, headSha: string): boolean {
  const ids = externalIds.filter((x): x is string => typeof x === "string");
  if (ids.some((id) => { const r = parseDecisionExternalId(id); return r !== null && r.acted && r.sha === headSha; })) return true;
  return ids.includes(intentExternalId(headSha)) && !ids.includes(shipExternalId(headSha));
}

// ---- promotion (ADR-0015 §12) ------------------------------------------------------------------------------------

export interface PromotionPr {
  number: number;
  /** The newest merge-decision record on the PR's final head, from the merge App; null if none. */
  decision: DecisionRecord | null;
  /** The head SHA the PR merged at; null when closed without merging. */
  mergedSha: string | null;
  /** `miss:*` labels an owner applied directly and that are still on the PR. */
  misses: readonly MissLabel[];
}

export interface PromotionTally {
  /** The policy said merge (in shadow) and the PR merged at exactly that SHA. */
  agreements: number[];
  /** The policy said merge and the PR didn't merge at that SHA, or the owner tagged it a miss. */
  misses: number[];
  /** Misses the owner hasn't tagged with a `miss:*` label. */
  untagged: number[];
  securityMiss: boolean;
  /** The count part of promotion: the evals and ADR-0015 §1 and §9 are separate conditions. */
  countMet: boolean;
}

/** ADR-0015 §12's count over closed factory PRs. Decisions the policy acted on don't count: they're not the owner's merge. */
export function promotionTally(prs: readonly PromotionPr[]): PromotionTally {
  const agreements: number[] = [];
  const misses: number[] = [];
  const untagged: number[] = [];
  let securityMiss = false;
  for (const pr of prs) {
    const d = pr.decision && !pr.decision.acted ? pr.decision : null;
    const agreed = d !== null && d.action === "merge" && pr.mergedSha === d.sha;
    const disagreed = d !== null && d.action === "merge" && !agreed;
    if (pr.misses.includes("miss:security")) securityMiss = true;
    if (disagreed || pr.misses.length > 0) {
      misses.push(pr.number);
      if (pr.misses.length === 0) untagged.push(pr.number);
    } else if (agreed) agreements.push(pr.number);
  }
  return { agreements, misses, untagged, securityMiss, countMet: agreements.length >= PROMOTION_AGREEMENTS && untagged.length === 0 && !securityMiss };
}

// ---- demotion triggers -------------------------------------------------------------------------------------------

/**
 * GitHub's revert button names the branch `revert-<n>-<original branch>`. A merged PR from such a branch reverts PR n.
 * Returns n, or null.
 */
export function revertedPr(headRef: string): number | null {
  const m = /^revert-([1-9][0-9]{0,9})-/.exec(headRef);
  return m ? Number(m[1]) : null;
}

// ---- release safety (ADR-0015 §9) --------------------------------------------------------------------------------

/** The registry's adapters as release safety reads them, so a registry of any concrete adapter types fits. */
export interface ReleaseSafetyRegistry {
  adapter(id: string): Pick<AdapterDescriptor, "releaseSafety"> | undefined;
}

/**
 * Whether every release target of every part declares all of ADR-0015 §9 (RELEASE_SAFETY_KEYS), by the same check
 * `validateFactoryConfig` uses for L3. An unknown adapter, a missing declaration, a throw or any non-`true` is unsafe.
 * No release target at all: nothing deploys.
 */
export function releaseSafeFor(config: Pick<FactoryConfig, "parts">, registry: ReleaseSafetyRegistry): boolean {
  for (const part of Object.values(config.parts)) {
    for (const release of part.release) {
      const adapter = registry.adapter(release.adapter);
      if (!adapter || missingReleaseSafety(adapter, release.config).length > 0) return false;
    }
  }
  return true;
}
