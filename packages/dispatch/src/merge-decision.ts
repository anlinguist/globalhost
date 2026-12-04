// The merge policy's own decision, in the ship step (PLAN P2-01c, ADR-0015 §6–12, ADR-0034). The ship action calls
// this before it handles owners' ships. For each open factory PR (the event's first, then the oldest) it reads every
// input fresh, with the merge App's token, decides with core `decideAutonomousMerge`, and records the decision as the
// `globalhost/merge-decision` check on the head (always `neutral`; nothing requires it). It acts on a merge decision
// (posts `globalhost/merge-policy` success and merges, pinned to that SHA) only when the workflow file says
// `merge-policy: acting` and nothing in `actingBlocks` holds: effective level L3, not demoted, not the factory repo,
// every prod part release-safe. Below that it is shadow mode. A PR carrying `factory:ship` is the owner's to ship: the
// policy records its decision there too, but never acts on it.
//
// What it trusts, and from where:
//   - verdicts only from the PR's review ledger in GCS (ADR-0015 §3), never from PR reviews or comments. Without the
//     ledger read configured (the optional GCP step in globalhost-ship.yml) every decision escalates;
//   - triggers recomputed on the final diff: the guardrails engine in its own child process (heap limit, hard kill,
//     no token) over git objects it never checks out, the reviewer-addressed-text scan, and the patch ID that binds a
//     carried review. It doesn't trust the posted `globalhost/guardrails` check (ADR-0028 §2);
//   - provenance from the issue's author and the factory bot's run markers (each must say `clean`);
//   - CI, mergeability and the pause mirror as the owner's ship reads them.
//
// Logs and posted text are fixed text, codes, numbers and SHAs: nothing a PR author wrote.
import {
  ACTING_BLOCKS,
  actingBlocks,
  DECISION_REASONS,
  decideAutonomousMerge,
  decisionExternalId,
  DEMOTED_LABEL,
  DEMOTION_ISSUE_TITLE,
  intentExternalId,
  demotionState,
  effectiveLevel,
  headPushTime,
  MERGE_DECISION_CHECK,
  MERGE_POLICY_CHECK,
  parseDecisionExternalId,
  RepoActivitySchema,
  ReviewLedgerSchema,
  scanDiff,
  SHIP_LABEL,
  type ActingBlock,
  type AutonomousMergeDecision,
  type AutonomyLevel,
  type ChainRun,
  type ChecksSummary,
  type DemotionIssue,
  type DemotionState,
  type GuardrailsResult,
  type IssueOrigin,
  type LedgerRead,
  type MergePolicyMode,
  type ScanHitCode,
} from "@globalhost/core";
import { createReviewBundle, removeTemp, type ReviewBundle, type ReviewBundleRequest } from "@globalhost/runner";
import { join } from "node:path";
import { z } from "zod";
import type { Env } from "./dispatch.js";
import { CONTROL_BUCKET, gcloudAccessToken, ObjectStore, reviewLedgerObject, type AccessToken } from "./gcp.js";
import { runMarkers, type GitHubClient, GitHubError } from "./github.js";
import type { EvalInput, EvalPolicy } from "./guardrails-eval.js";
import { labelEvents, parseEvalResult, type ChildResult } from "./guardrails-step.js";
import { readDiff } from "./review-inputs.js";

/** The factory repo itself never goes above L2 (ADR-0015 §1), whatever its factory.yaml says. Lowercase. */
export const FACTORY_REPOS: readonly string[] = Object.freeze(["anlinguist/globalhost"]);
/** The factory repo by GitHub's repository ID, which a rename or transfer doesn't change. */
export const FACTORY_REPO_IDS: readonly number[] = Object.freeze([1437394155]);

/** The factory repo by name or ID; an unknown ID counts as the factory repo, so the policy can't act (fails closed). */
export function isFactoryRepo(repo: string, repoId: number | null): boolean {
  return repoId === null || FACTORY_REPO_IDS.includes(repoId) || FACTORY_REPOS.includes(repo.toLowerCase());
}
/** Open factory PRs decided per run: the event's PR first, then the oldest. */
export const MAX_DECISIONS_PER_RUN = 10;
/** Final diffs (a bare fetch and a guardrails child each) per run at most; the rest wait for the next run. */
export const MAX_FINAL_DIFFS_PER_RUN = 3;
const MAX_EVENT_PAGES = 5;
const MAX_COMMENT_PAGES = 5;
const SHA40 = /^[0-9a-f]{40}$/;
const FACTORY_BRANCH = /^factory\/issue-([1-9][0-9]{0,9})$/;

/** `merge-policy` in the workflow file; default shadow. */
export function readPolicyMode(env: Env): MergePolicyMode {
  const v = (env.GLOBALHOST_MERGE_POLICY ?? "").trim() || "shadow";
  if (v !== "off" && v !== "shadow" && v !== "acting") throw new Error("ship: merge-policy must be off, shadow or acting");
  return v;
}

export interface DecisionConfig {
  repo: string;
  ownerIds: readonly number[];
  factoryBotLogin: string;
  mergeAppSlug: string;
  mode: MergePolicyMode;
  mergeMethod: "merge" | "squash" | "rebase";
  /** GitHub's ID of this repo (GITHUB_REPOSITORY_ID); null when unknown. */
  repoId: number | null;
}

/** The reads the owner's ship already does (ship-step.ts), handed in so both paths judge CI and pause the same way. */
export interface ShipReads {
  checks(sha: string, baseRef: string): Promise<ChecksSummary>;
  paused(): Promise<boolean | null>;
  /** The factory issue's origin, with no start label counted as proof (trustDirectLabels false). */
  origin(pull: PullT): Promise<IssueOrigin>;
}

export interface FinalDiffRequest {
  repo: string;
  pr: number;
  headSha: string;
  defaultBranch: string;
  ownerIds: readonly number[];
  approval: EvalInput["approval"];
  /** Bot-written, but the reviewer reads them, so the scan does too. */
  prTitle: string;
  prBody: string;
  /** The run's remaining time budget: the clone and the guardrails child are killed when it runs out. Unset: none. */
  timeoutMs?: number;
}
/** `timedOut`: the run's budget ran out mid-way; nothing is recorded and the PR is decided on a later run. */
export type FinalDiff = { ok: false; timedOut?: true } | { ok: true; patchId: string; scanHits: ScanHitCode[]; guardrails: GuardrailsResult; policy: EvalPolicy | null };

export interface DecisionDeps {
  readLedger(repo: string, pr: number): Promise<LedgerRead>;
  finalDiff(req: FinalDiffRequest): Promise<FinalDiff>;
}

export interface DecisionOutcome {
  pr: number;
  sha: string | null;
  /** recorded: the decision check is on the head. merged / merge-failed / update-branch: it acted (L3). */
  outcome: "recorded" | "unchanged" | "skipped" | "deferred" | "merged" | "merge-failed" | "update-branch" | "error";
  action?: AutonomousMergeDecision["action"];
  reasons?: string[];
  blocks?: ActingBlock[];
}

// ---- GitHub shapes -------------------------------------------------------------------------------------------------

const Actor = z.object({ id: z.number().int(), login: z.string(), type: z.string() });
export const DecisionPull = z.object({
  number: z.number().int().positive(),
  state: z.string(),
  merged: z.boolean().optional(),
  draft: z.boolean().optional(),
  mergeable: z.boolean().nullable().optional(),
  mergeable_state: z.string().optional(),
  title: z.string().nullable().optional(),
  body: z.string().nullable().optional(),
  user: Actor.nullable(),
  labels: z.array(z.object({ name: z.string() })),
  head: z.object({ ref: z.string(), sha: z.string(), repo: z.object({ full_name: z.string() }).nullable() }),
  base: z.object({ ref: z.string(), repo: z.object({ full_name: z.string() }) }),
});
export type PullT = z.infer<typeof DecisionPull>;
const IssueEvent = z.object({
  event: z.string(),
  actor: Actor.nullable(),
  created_at: z.string(),
  label: z.object({ name: z.string() }).optional(),
  performed_via_github_app: z.unknown().optional(),
});
const Comment = z.object({ user: Actor, body: z.string().nullable() });
const DecisionRun = z.object({ id: z.number().int(), external_id: z.string().nullable().optional(), app: z.object({ slug: z.string().optional() }).nullable().optional() });
const DecisionRuns = z.object({ check_runs: z.array(DecisionRun) });
const DemotedIssue = z.object({
  number: z.number().int().positive(),
  title: z.string().optional(),
  state: z.enum(["open", "closed"]),
  labels: z.array(z.object({ name: z.string() })),
  pull_request: z.unknown().optional(),
});
/** Pages of 100 read for each issue list behind the demotion state, and other observer issues whose history is read. */
const MAX_DEMOTION_PAGES = 10;
const MAX_HISTORY_READS = 100;
/** Who opens demotion issues: the release observer's job token. */
const OBSERVER_LOGIN = "github-actions[bot]";
const CheckRun = z.object({ id: z.number().int() });

async function paged<T>(gh: GitHubClient, path: string, schema: z.ZodType<T>, pages: number): Promise<{ items: T[]; complete: boolean }> {
  const items: T[] = [];
  for (let page = 1; page <= pages; page++) {
    const batch = await gh.request("GET", `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`, undefined, z.array(schema));
    items.push(...batch);
    if (batch.length < 100) return { items, complete: true };
  }
  return { items, complete: false };
}

/** The run chain: every factory-bot run marker on the issue (planner) and the PR (builder rounds). */
async function chainOf(gh: GitHubClient, cfg: DecisionConfig, issue: number, pr: number): Promise<{ complete: boolean; runs: ChainRun[] }> {
  const onIssue = await paged(gh, `/repos/${cfg.repo}/issues/${issue}/comments`, Comment, MAX_COMMENT_PAGES);
  const onPr = await paged(gh, `/repos/${cfg.repo}/issues/${pr}/comments`, Comment, MAX_COMMENT_PAGES);
  const markers = [...runMarkers(onIssue.items, cfg.factoryBotLogin), ...runMarkers(onPr.items, cfg.factoryBotLogin)];
  const builders = markers.filter((m) => m.role === "builder").length;
  return {
    // No builder run recorded on the PR: the chain can't be shown clean.
    complete: onIssue.complete && onPr.complete && builders > 0,
    runs: markers.map((m) => ({ tainted: m.tainted === true, clean: m.clean === true })),
  };
}

/**
 * Every issue (or PR) labelled `factory:demoted`, with who closed each closed one and whether through an App. More
 * than one page, or a closed one whose events can't all be read, is unknown.
 */
export async function readDemotion(gh: GitHubClient, repo: string, ownerIds: readonly number[]): Promise<DemotionState> {
  try {
    // First the issues labelled now; then every issue the observer opened, so one whose label was removed still counts:
    // those with the observer's title are demotion issues outright, and the rest need their history read. Each list is
    // paginated up to MAX_DEMOTION_PAGES, and at most MAX_HISTORY_READS other observer issues get their history read;
    // only a list or history that can't be read (or is past those caps) makes the state unknown.
    const labelled = await paged(gh, `/repos/${repo}/issues?state=all&labels=${encodeURIComponent(DEMOTED_LABEL)}`, DemotedIssue, MAX_DEMOTION_PAGES);
    const byObserver = await paged(gh, `/repos/${repo}/issues?state=all&creator=${encodeURIComponent(OBSERVER_LOGIN)}`, DemotedIssue, MAX_DEMOTION_PAGES);
    if (!labelled.complete || !byObserver.complete) return "unknown";
    const seen = new Map<number, z.infer<typeof DemotedIssue>>();
    for (const i of [...labelled.items, ...byObserver.items]) if (i.pull_request === undefined) seen.set(i.number, i);
    const issues: DemotionIssue[] = [];
    let complete = true;
    let historyReads = 0;
    for (const i of seen.values()) {
      const labels = i.labels.map((l) => l.name);
      let everDemotion = labels.includes(DEMOTED_LABEL) || i.title === DEMOTION_ISSUE_TITLE;
      let closedBy: DemotionIssue["closedBy"] = null;
      // Open and labelled demotes without more reads; anything else needs the issue's history.
      if (i.state === "closed" || !everDemotion) {
        if (!everDemotion && ++historyReads > MAX_HISTORY_READS) return "unknown";
        const ev = await paged(gh, `/repos/${repo}/issues/${i.number}/events`, IssueEvent, MAX_EVENT_PAGES);
        if (!ev.complete) complete = false;
        if (ev.items.some((e) => e.event === "labeled" && e.label?.name === DEMOTED_LABEL)) everDemotion = true;
        const closed = ev.items.filter((e) => e.event === "closed").at(-1);
        if (closed) {
          const app = closed.performed_via_github_app;
          closedBy = { actor: closed.actor, viaApp: app === undefined ? null : app !== null };
        }
      }
      issues.push({ number: i.number, state: i.state, labels, everDemotion, closedBy });
    }
    return demotionState(issues, complete, ownerIds);
  } catch {
    return "unknown";
  }
}

/** The newest decision the merge App recorded on this head, if any. */
async function latestRecord(gh: GitHubClient, cfg: DecisionConfig, sha: string) {
  const runs = await gh.request(
    "GET",
    `/repos/${cfg.repo}/commits/${sha}/check-runs?check_name=${encodeURIComponent(MERGE_DECISION_CHECK)}&filter=all&per_page=100`,
    undefined,
    DecisionRuns,
  );
  // The newest decision record; intent and ship records (not decisions) are skipped.
  const own = runs.check_runs
    .filter((r) => r.app?.slug === cfg.mergeAppSlug && parseDecisionExternalId(r.external_id ?? null) !== null)
    .sort((a, b) => b.id - a.id)[0];
  const parsed = own ? parseDecisionExternalId(own.external_id ?? null) : null;
  return parsed && own ? { ...parsed, externalId: own.external_id! } : null;
}

// ---- the record ----------------------------------------------------------------------------------------------------

const TITLE: Record<AutonomousMergeDecision["action"], [string, string]> = {
  merge: ["Would merge", "Merging this head (L3)"],
  fix: ["Would send back to the builder", "Sent back to the builder"],
  escalate: ["Would escalate to the owner", "Escalated to the owner"],
  wait: ["Not decided yet", "Not decided yet"],
};

export function renderDecision(
  d: AutonomousMergeDecision,
  sha: string,
  level: { configured: AutonomyLevel | null; effective: AutonomyLevel | null },
  blocks: readonly ActingBlock[],
  acted: boolean,
): { title: string; summary: string } {
  const lines = [`Merge policy on head \`${sha}\`: **${d.action}**${d.carried && d.reviewedSha ? ` (review carried from \`${d.reviewedSha.slice(0, 12)}\`, same patch ID)` : ""}.`, ""];
  if (d.reasons.length > 0) lines.push(...d.reasons.map((r) => `- ${DECISION_REASONS[r][1]}.`), "");
  lines.push(`Autonomy: configured ${level.configured ?? "unknown"}, effective ${level.effective ?? "unknown"}.`);
  if (!acted && d.action === "merge" && blocks.length > 0) lines.push("", "Not acting:", ...blocks.map((b) => `- ${ACTING_BLOCKS[b]}.`));
  lines.push(
    "",
    acted
      ? "The policy merged this exact head itself (ADR-0015 §6, ADR-0034)."
      : "Shadow record: this check never passes or blocks anything. It is what the merge policy would do here; the owner's `factory:ship` is unaffected (ADR-0034).",
  );
  return { title: TITLE[d.action][acted ? 1 : 0], summary: lines.join("\n") };
}

async function postRecord(gh: GitHubClient, cfg: DecisionConfig, sha: string, externalId: string, out: { title: string; summary: string }): Promise<void> {
  await gh.request(
    "POST",
    `/repos/${cfg.repo}/check-runs`,
    { name: MERGE_DECISION_CHECK, head_sha: sha, external_id: externalId, status: "completed", conclusion: "neutral", output: out },
    CheckRun,
  );
}

// ---- one PR --------------------------------------------------------------------------------------------------------

export interface DecisionCtx {
  defaultBranch: string;
  appActorIds: readonly number[];
  reads: ShipReads;
  deps: DecisionDeps;
  log: (line: string) => void;
  /** The policy starts no new PR after `deadline` (ms, by `now`). Unset: no time limit (tests). */
  now?: () => number;
  deadline?: number;
}

function isFactoryPull(pull: PullT, cfg: DecisionConfig, defaultBranch: string): boolean {
  const repo = cfg.repo.toLowerCase();
  return (
    pull.head.repo?.full_name.toLowerCase() === repo &&
    FACTORY_BRANCH.test(pull.head.ref) &&
    pull.base.repo.full_name.toLowerCase() === repo &&
    pull.base.ref === defaultBranch &&
    pull.user?.type === "Bot" &&
    pull.user.login === cfg.factoryBotLogin
  );
}

const ERROR_DECISION: AutonomousMergeDecision = { action: "escalate", reasons: ["error"], reviewedSha: null, carried: false, needsFinalDiff: false };

export async function decideOne(gh: GitHubClient, cfg: DecisionConfig, ctx: DecisionCtx, n: number, opts: { force: boolean }): Promise<DecisionOutcome> {
  const pull = await gh.request("GET", `/repos/${cfg.repo}/pulls/${n}`, undefined, DecisionPull);
  const sha = pull.head.sha;
  if (pull.state !== "open" || pull.merged === true || !SHA40.test(sha) || !isFactoryPull(pull, cfg, ctx.defaultBranch)) return { pr: n, sha, outcome: "skipped" };
  // Already decided for this head, and nothing names this PR: leave it (the event's PR is always decided again).
  const prior = await latestRecord(gh, cfg, sha);
  // An error escalation isn't a decision: decide again next time.
  if (!opts.force && prior && prior.action !== "wait" && prior.externalId !== decisionExternalId(ERROR_DECISION, false, sha)) {
    return { pr: n, sha, outcome: "unchanged", action: prior.action };
  }
  try {
    return await decideAndAct(gh, cfg, ctx, pull, prior?.externalId ?? null);
  } catch (e) {
    // Fail closed: record an escalation (best effort), never act. Only the error's kind and an HTTP status are logged.
    const why = e instanceof GitHubError ? `HTTP ${e.status}` : e instanceof z.ZodError ? "unexpected GitHub response" : (e as Error).name;
    ctx.log(`merge-policy: #${n}: error (${why}); nothing merged`);
    const d = ERROR_DECISION;
    await postRecord(gh, cfg, sha, decisionExternalId(d, false, sha), renderDecision(d, sha, { configured: null, effective: null }, [], false)).catch(() => undefined);
    return { pr: n, sha, outcome: "error", action: "escalate", reasons: ["error"] };
  }
}

async function decideAndAct(gh: GitHubClient, cfg: DecisionConfig, ctx: DecisionCtx, pull: PullT, priorExternalId: string | null): Promise<DecisionOutcome> {
  const n = pull.number;
  const sha = pull.head.sha;
  const issue = Number(FACTORY_BRANCH.exec(pull.head.ref)![1]);
  const acts = await gh
    .request("GET", `/repos/${cfg.repo}/activity?ref=${encodeURIComponent(`refs/heads/${pull.head.ref}`)}&per_page=30`, undefined, z.array(RepoActivitySchema))
    .catch(() => []);
  const pushedAt = headPushTime(acts, pull.head.ref, sha);
  const origin = await ctx.reads.origin(pull);
  const chain = await chainOf(gh, cfg, issue, n);
  const ledger = await ctx.deps.readLedger(cfg.repo, n);
  const checks = await ctx.reads.checks(sha, pull.base.ref);
  const paused = await ctx.reads.paused();

  const base = {
    factoryPr: true,
    open: true,
    draft: pull.draft === true,
    mergeable: pull.mergeable ?? null,
    mergeableState: pull.mergeable_state ?? "unknown",
    headSha: sha,
    headStable: true,
    origin,
    chain,
    ledger,
    reviewPerPrUsd: null as number | null,
    headPatchId: null as string | null,
    scanHits: null as ScanHitCode[] | null,
    guardrails: null as GuardrailsResult | null,
    finalDiffUnread: false,
    checks,
    paused,
  };
  let d = decideAutonomousMerge(base);
  let policy: EvalPolicy | null = null;
  if (d.needsFinalDiff) {
    const events = await paged(gh, `/repos/${cfg.repo}/issues/${n}/events`, IssueEvent, MAX_EVENT_PAGES);
    const fd = await ctx.deps.finalDiff({
      repo: cfg.repo,
      pr: n,
      headSha: sha,
      defaultBranch: ctx.defaultBranch,
      ownerIds: cfg.ownerIds,
      approval: {
        lastPushAt: pushedAt ?? "",
        appActorIds: [...ctx.appActorIds],
        currentLabels: pull.labels.map((l) => l.name),
        events: labelEvents(events.items, sha, pushedAt),
        eventsComplete: events.complete,
      },
      prTitle: pull.title ?? "",
      prBody: pull.body ?? "",
      ...(ctx.deadline !== undefined ? { timeoutMs: Math.max(0, ctx.deadline - (ctx.now ?? Date.now)()) } : {}),
    });
    if (!fd.ok && fd.timedOut) {
      ctx.log(`merge-policy: #${n} at ${sha.slice(0, 12)}: the run's time budget ran out reading the final diff; decided on a later run`);
      return { pr: n, sha, outcome: "deferred" };
    }
    if (fd.ok) {
      policy = fd.policy;
      d = decideAutonomousMerge({ ...base, reviewPerPrUsd: policy?.reviewPerPrUsd ?? null, headPatchId: fd.patchId, scanHits: fd.scanHits, guardrails: fd.guardrails });
    } else {
      d = decideAutonomousMerge({ ...base, finalDiffUnread: true });
    }
  }
  // Re-read last: a push while reading means none of it is about the current head.
  const now = await gh.request("GET", `/repos/${cfg.repo}/pulls/${n}`, undefined, DecisionPull);
  if (now.head.sha !== sha) d = decideAutonomousMerge({ ...base, headStable: false });

  const configured = policy?.autonomy ?? null;
  const factoryRepo = isFactoryRepo(cfg.repo, cfg.repoId);
  // Read only when it can matter: a decision to act on, or a configured L3 whose effective level the record shows.
  const needsDemotion = d.action === "merge" || (d.reasons.length === 1 && d.reasons[0] === "behind") || configured === "L3";
  const demotion: DemotionState = needsDemotion ? await readDemotion(gh, cfg.repo, cfg.ownerIds) : "none";
  const blocks = actingBlocks({ mode: cfg.mode, configured, demotion, factoryRepo, releaseSafe: policy?.releaseSafe ?? null });
  const level = { configured, effective: effectiveLevel({ configured, demotion, factoryRepo }) };
  const ownerShip = now.labels.some((l) => l.name === SHIP_LABEL);
  const mayAct = blocks.length === 0 && !ownerShip;
  const summary = { pr: n, sha, action: d.action, reasons: [...d.reasons], blocks };

  if (mayAct && d.action === "merge") return { ...summary, ...(await act(gh, cfg, ctx, now, d, level)) };
  if (mayAct && d.action === "wait" && d.reasons.length === 1 && d.reasons[0] === "behind") {
    // ADR-0015 §6: bring it up to date, pinned to this head. The new head's review carries only by patch ID, and CI
    // must be green on it again before anything merges.
    await gh.request("PUT", `/repos/${cfg.repo}/pulls/${n}/update-branch`, { expected_head_sha: sha });
    ctx.log(`merge-policy: #${n} at ${sha.slice(0, 12)}: behind; branch update requested`);
    return { ...summary, outcome: "update-branch" };
  }
  const externalId = decisionExternalId(d, false, sha);
  if (priorExternalId === externalId) return { ...summary, outcome: "unchanged" };
  await postRecord(gh, cfg, sha, externalId, renderDecision(d, sha, level, blocks, false));
  ctx.log(`merge-policy: #${n} at ${sha.slice(0, 12)}: ${d.action}${d.reasons.length > 0 ? ` (${d.reasons.join(", ")})` : ""}${d.action === "merge" && blocks.length > 0 ? `; not acting (${blocks.join(", ")})` : ""}`);
  return { ...summary, outcome: "recorded" };
}

/** L3: the policy's own merge, pinned to the decided SHA. The required check passes only on this head. */
async function act(
  gh: GitHubClient,
  cfg: DecisionConfig,
  ctx: DecisionCtx,
  pull: PullT,
  d: AutonomousMergeDecision,
  level: { configured: AutonomyLevel | null; effective: AutonomyLevel | null },
): Promise<Pick<DecisionOutcome, "outcome">> {
  const sha = pull.head.sha;
  // Last look: the kill switch. (The head is pinned by the merge call itself: a push since makes GitHub refuse it.)
  const paused = await ctx.reads.paused();
  if (paused !== false) {
    const w: AutonomousMergeDecision = { ...d, action: "wait", reasons: [paused === null ? "pause-unknown" : "paused"] };
    await postRecord(gh, cfg, sha, decisionExternalId(w, false, sha), renderDecision(w, sha, level, [], false));
    return { outcome: "recorded" };
  }
  // The intent first: if the merge goes through and the acted record below can't be posted, the release observer still
  // tells this merge from an owner's ship (which posts its own ship record before merging). No intent, no merge.
  await gh.request(
    "POST",
    `/repos/${cfg.repo}/check-runs`,
    {
      name: MERGE_DECISION_CHECK,
      head_sha: sha,
      external_id: intentExternalId(sha),
      status: "completed",
      conclusion: "neutral",
      output: { title: "Merging this head (L3)", summary: `The merge policy is merging head \`${sha}\` on its own decision (ADR-0034).` },
    },
    CheckRun,
  );
  const created = await gh.request(
    "POST",
    `/repos/${cfg.repo}/check-runs`,
    {
      name: MERGE_POLICY_CHECK,
      head_sha: sha,
      status: "completed",
      conclusion: "success",
      output: { title: "The merge policy's own decision (L3)", summary: `Head \`${sha}\`: review, guardrails, provenance and CI all allow it (ADR-0015 §6, ADR-0034).` },
    },
    CheckRun,
  );
  try {
    await gh.request("PUT", `/repos/${cfg.repo}/pulls/${pull.number}/merge`, { sha, merge_method: cfg.mergeMethod });
  } catch (e) {
    // Leave nothing passing behind on a head that didn't merge: turn the check to failure, or, if that fails, post a
    // newer failing run of the same check, which GitHub reads instead.
    const failed = { status: "completed", conclusion: "failure", output: { title: "Merge failed", summary: `GitHub refused the merge. Head \`${sha}\`.` } };
    await gh.request("PATCH", `/repos/${cfg.repo}/check-runs/${created.id}`, failed, CheckRun).catch(async () => {
      await gh.request("POST", `/repos/${cfg.repo}/check-runs`, { name: MERGE_POLICY_CHECK, head_sha: sha, ...failed }, CheckRun).catch(() => {
        ctx.log(`merge-policy: #${pull.number} at ${sha.slice(0, 12)}: couldn't turn the merge-policy check to failure`);
      });
    });
    ctx.log(`merge-policy: #${pull.number} at ${sha.slice(0, 12)}: merge failed${e instanceof GitHubError ? ` (HTTP ${e.status})` : ""}`);
    return { outcome: "merge-failed" };
  }
  // The acted record only once the merge happened: the release observer reads it to tell the policy's merges from an
  // owner's ships (demotion.ts), so a merge that failed must never carry one.
  const record = () => postRecord(gh, cfg, sha, decisionExternalId(d, true, sha), renderDecision(d, sha, level, [], true));
  await record().catch(() => record().catch(() => ctx.log(`merge-policy: #${pull.number}: merged, but its acted record couldn't be posted`)));
  ctx.log(`merge-policy: #${pull.number}: merged ${sha.slice(0, 12)} on the policy's own decision (L3)`);
  return { outcome: "merged" };
}

// ---- the sweep -----------------------------------------------------------------------------------------------------

/** Decides the event's PR (always) and the oldest other open factory PRs, up to MAX_DECISIONS_PER_RUN. */
export async function runMergeDecisions(gh: GitHubClient, cfg: DecisionConfig, ctx: DecisionCtx, eventPr: number | undefined): Promise<DecisionOutcome[]> {
  if (cfg.mode === "off") return [];
  const open = await gh.request("GET", `/repos/${cfg.repo}/pulls?state=open&sort=created&direction=asc&per_page=50`, undefined, z.array(DecisionPull));
  const queue: number[] = eventPr !== undefined ? [eventPr] : [];
  for (const p of open) if (isFactoryPull(p, cfg, ctx.defaultBranch) && !queue.includes(p.number)) queue.push(p.number);
  const out: DecisionOutcome[] = [];
  let diffs = 0;
  const counted: DecisionCtx = {
    ...ctx,
    deps: {
      ...ctx.deps,
      finalDiff: (req) => {
        diffs++;
        return ctx.deps.finalDiff(req);
      },
    },
  };
  const now = ctx.now ?? Date.now;
  for (const n of queue.slice(0, MAX_DECISIONS_PER_RUN)) {
    if (diffs >= MAX_FINAL_DIFFS_PER_RUN || (ctx.deadline !== undefined && now() >= ctx.deadline)) {
      ctx.log(`merge-policy: budget for this run used; #${n} and later wait for the next run`);
      break;
    }
    try {
      out.push(await decideOne(gh, cfg, counted, n, { force: n === eventPr }));
    } catch (e) {
      const why = e instanceof GitHubError ? `HTTP ${e.status}` : e instanceof z.ZodError ? "unexpected GitHub response" : (e as Error).name;
      ctx.log(`merge-policy: #${n}: error (${why}); nothing merged`);
      out.push({ pr: n, sha: null, outcome: "error" });
    }
  }
  return out;
}

// ---- the real inputs ------------------------------------------------------------------------------------------------

/**
 * The PR's review ledger, read-only, from the control bucket (ADR-0015 §3). Unavailable unless the ship job federated
 * to GCP (the optional step in globalhost-ship.yml); then every decision escalates, which is safe.
 */
export function ledgerReader(env: Env, opts: { token?: AccessToken; fetchImpl?: typeof fetch } = {}): DecisionDeps["readLedger"] {
  const configured = opts.token !== undefined || (env.GOOGLE_APPLICATION_CREDENTIALS ?? "").trim() !== "";
  const store = new ObjectStore(opts.token ?? gcloudAccessToken, opts.fetchImpl);
  return async (repo, pr) => {
    if (!configured) return { status: "unavailable" };
    let obj;
    try {
      obj = await store.read(CONTROL_BUCKET, reviewLedgerObject({ repo, pr }));
    } catch {
      return { status: "unavailable" };
    }
    if (obj === null) return { status: "missing" };
    let json: unknown;
    try {
      json = JSON.parse(obj.body);
    } catch {
      return { status: "invalid" };
    }
    const parsed = ReviewLedgerSchema.safeParse(json);
    return parsed.success ? { status: "ok", ledger: parsed.data } : { status: "invalid" };
  };
}

export interface FinalDiffDeps {
  token: string;
  runEval: (input: EvalInput, opts?: { timeoutMs?: number }) => Promise<ChildResult>;
  cloneBundle?: (cloneUrl: string, req: ReviewBundleRequest, token?: string) => Promise<ReviewBundle>;
}

/**
 * The final diff, read by the policy itself: the default branch and the PR head fetched into a bare repo (git objects
 * only, hooks off, never checked out), the scan and patch ID from git, and the guardrails engine in its child process.
 * Anything that fails here is `ok: false` or a failed guardrails result, which escalates.
 */
export function finalDiffFromGit(deps: FinalDiffDeps): DecisionDeps["finalDiff"] {
  return async (req) => {
    let bundle: ReviewBundle | undefined;
    const started = Date.now();
    const left = () => (req.timeoutMs === undefined ? undefined : req.timeoutMs - (Date.now() - started));
    if (req.timeoutMs !== undefined && req.timeoutMs <= 0) return { ok: false, timedOut: true };
    const signal = req.timeoutMs === undefined ? undefined : AbortSignal.timeout(req.timeoutMs);
    try {
      bundle = await (deps.cloneBundle ?? createReviewBundle)(
        `https://github.com/${req.repo}.git`,
        { baseBranch: req.defaultBranch, pr: req.pr, headSha: req.headSha, ...(signal ? { signal } : {}) },
        deps.token,
      );
      if (signal?.aborted) return { ok: false, timedOut: true };
      const diff = await readDiff(bundle.bareDir, bundle.mergeBaseSha, req.headSha);
      const hits = scanDiff({
        addedLines: diff.addedLines,
        commitMessages: diff.commitMessages,
        paths: diff.paths,
        artifacts: [
          { name: "pr-title", text: req.prTitle },
          { name: "pr-body", text: req.prBody },
        ],
      });
      const scanHits = [...new Set(hits.map((h) => h.code))];
      const input: EvalInput = {
        v: 1,
        bareDir: bundle.bareDir,
        baseSha: bundle.baseSha,
        mergeBaseSha: bundle.mergeBaseSha,
        headSha: req.headSha,
        ownerIds: [...req.ownerIds],
        approval: req.approval,
      };
      const remaining = left();
      if (remaining !== undefined && remaining <= 0) return { ok: false, timedOut: true };
      const result = await deps.runEval(input, remaining === undefined ? {} : { timeoutMs: remaining });
      // The child killed because the run's budget ran out isn't a guardrails failure: decide later.
      if (result.kind === "failed" && result.code === "timeout" && remaining !== undefined && (left() ?? 1) <= 0) return { ok: false, timedOut: true };
      const parsed = parseEvalResult(result, { ...req.approval, headSha: req.headSha, workflowOwnerIds: req.ownerIds });
      const guardrails: GuardrailsResult = parsed.ok
        ? { ok: true, verdict: parsed.report.verdict, open: parsed.report.entries.filter((e) => e.verdict !== "pass" && !e.approval?.cleared).map((e) => e.id) }
        : { ok: false };
      return { ok: true, patchId: diff.patchId, scanHits, guardrails, policy: parsed.ok ? parsed.policy : null };
    } catch {
      return signal?.aborted ? { ok: false, timedOut: true } : { ok: false };
    } finally {
      if (bundle) await removeTemp(join(bundle.bareDir, ".."));
    }
  };
}
