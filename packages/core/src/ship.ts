// The owner's ship and the merge policy at this stage (ADR-0015 §10, ADR-0021 §6, ADR-0025). Pure: the ship step
// (packages/dispatch ship-step.ts) does the I/O, the MCP server (packages/mcp) builds the same passkey challenge.
//
// `globalhost/merge-policy` passes only when an owner's `factory:ship` label is bound to the PR's current head:
//   - applied by a human owner (type User, an owner ID, never either App's bot), after the head was pushed (a
//     server-side push time, never a commit date), and not removed since;
//   - if GitHub records it as made through a GitHub App (`performed_via_github_app`, the globalhost-owner MCP
//     server), or can't say, or the repo requires it for every ship (`require-attestation`, the default), it counts
//     only with a passkey attestation for this repo, PR and head SHA, made shortly before the label, after any removal
//     of it, and recently. The attestation is checked against a public key written in the workflow file, so a stolen
//     owner token or a compromised factory bot can't forge one. The ceremony runs on its own relying party ID
//     (`ship.globalhost.ai`), an immutable static page that computes the challenge from what it shows, so a
//     compromised MCP Worker can't choose what the owner's passkey signs (ADR-0025 §4);
//   - and the rest of ADR-0021 §6: factory branch and author, an owner-originated issue, no conflict,
//     the factory not paused, every check on the head passed, and (for a ship made through the MCP server) a review
//     verdict on the head with no escalations.
// A draft (the publisher opens every factory PR as one) passes only on such an owner ship: the decision then says
// `markReady`, and the ship step marks it ready for review with the merge App's token right before the merge, after
// every check above was evaluated (ADR-0025, amended 2026-12-04). Nothing else un-drafts a PR: not an agent, not the
// MCP server, and not the merge policy's own L3 decision (merge-policy.ts keeps waiting on a draft).
// Anything that can't be read or placed fails closed. Codes are a closed set with fixed text, safe to post.
import { z } from "zod";
import { TESTS_FIRST_CHECK } from "./tests-first.js";
import { isOwnerActor } from "./trust-gate.js";

/** The merge policy's neutral decision record (merge-policy.ts MERGE_DECISION_CHECK; kept here to avoid an import cycle). */
const MERGE_DECISION_CHECK = "globalhost/merge-decision";

/** The owner's ship label. `factory:*` like the other owner commands; `approved:*` clears single guardrails (ADR-0025). */
export const SHIP_LABEL = "factory:ship";
/** The required check the merge App posts (ADR-0015 §10). */
export const MERGE_POLICY_CHECK = "globalhost/merge-policy";
/**
 * The guardrails check (P2-03, ADR-0028). Shadow mode: unless the branch rules require it, the merge policy ignores it
 * (a run or status of this name, failing, pending or passing, from anyone), so a trip that only the owner's ship can
 * clear doesn't block that ship. When a rule requires it, the rule must pin the App that posts it: a check this name
 * from GitHub Actions can be posted by any workflow in the repo with `checks: write`.
 */
export const GUARDRAILS_CHECK = "globalhost/guardrails";
/**
 * The report-only checks the merge policy ignores unless a branch rule requires them: guardrails in shadow mode
 * (ADR-0028 §6) and acceptance-tests-first, which reports and never blocks (ADR-0029, amended 2026-12-04). Every run or
 * status of these names counts for nothing, whatever its state and whoever posted it, so a legacy failing
 * `globalhost/tests-first` (from the old one-job workflow, or a commit status) can't hold a ship. A rule that requires
 * one must pin the App that posts it.
 */
export const SHIP_IGNORED_CHECKS: readonly string[] = [GUARDRAILS_CHECK, TESTS_FIRST_CHECK];
/** The labels that start factory work (trust-gate.ts START_LABELS). */
const START_LABEL_NAMES = ["factory:plan", "factory:build"] as const;

/**
 * A passkey attestation must be made at most this long before the label it backs (and not after it, beyond skew), and
 * be at most this old when the ship action merges.
 */
export const SHIP_ATTESTATION_MAX_AGE_S = 15 * 60;
const CLOCK_SKEW_S = 60;

const FACTORY_BRANCH = /^factory\/issue-([1-9][0-9]{0,9})$/;
const SHA40 = /^[0-9a-f]{40}$/;
const REPO = /^[a-z0-9-]{1,39}\/[a-z0-9._-]{1,100}$/;
const B64URL = /^[A-Za-z0-9_-]+$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

// ---- the passkey attestation -------------------------------------------------------------------------------------

/** What the MCP server writes in the owner's comment when the owner confirms a ship with the passkey. */
export const ShipAttestationSchema = z.strictObject({
  v: z.literal(1),
  /** `owner/name`, lowercase. */
  repo: z.string().regex(REPO),
  pr: z.number().int().min(1).max(9_999_999_999),
  sha: z.string().regex(SHA40),
  /** Seconds since epoch when the challenge was issued. */
  iat: z.number().int().positive(),
  nonce: z.string().regex(/^[A-Za-z0-9_-]{22,64}$/),
  /** The WebAuthn assertion, base64url. */
  credentialId: z.string().regex(B64URL).max(1500),
  authenticatorData: z.string().regex(B64URL).max(5000),
  clientDataJSON: z.string().regex(B64URL).max(5000),
  signature: z.string().regex(B64URL).max(1000),
});
export type ShipAttestation = z.infer<typeof ShipAttestationSchema>;
export type ShipBinding = Pick<ShipAttestation, "repo" | "pr" | "sha" | "iat" | "nonce">;

const MARKER = /<!-- globalhost:ship (\{[^\n<>]{1,12000}\}) -->/g;

export function renderShipAttestationMarker(a: ShipAttestation): string {
  return `<!-- globalhost:ship ${JSON.stringify(ShipAttestationSchema.parse(a))} -->`;
}

/** Every well-formed attestation marker in a comment body. Hostile text is fine: anything malformed is skipped. */
export function parseShipAttestations(body: string): ShipAttestation[] {
  const out: ShipAttestation[] = [];
  for (const m of body.slice(0, 65_536).matchAll(MARKER)) {
    try {
      const parsed = ShipAttestationSchema.safeParse(JSON.parse(m[1]!));
      if (parsed.success) out.push(parsed.data);
    } catch {
      continue;
    }
    if (out.length >= 10) break;
  }
  return out;
}

// ---- the owner's ship passkey -------------------------------------------------------------------------------------

const EcJwk = z.strictObject({ kty: z.literal("EC"), crv: z.literal("P-256"), x: z.string().regex(B64URL).max(64), y: z.string().regex(B64URL).max(64) });
const OkpJwk = z.strictObject({ kty: z.literal("OKP"), crv: z.literal("Ed25519"), x: z.string().regex(B64URL).max(64) });
const RsaJwk = z.strictObject({ kty: z.literal("RSA"), n: z.string().regex(B64URL).min(340).max(1400), e: z.string().regex(B64URL).max(16) });

/**
 * One ship passkey's public key, as the ship page's /register prints it: the ship action's `owner-passkeys` (written
 * in its workflow file) and the MCP Worker's `SHIP_PASSKEYS` hold the same JSON array of these.
 */
export const OwnerPasskeySchema = z.strictObject({
  /** The credential ID, base64url, as WebAuthn reports it. */
  id: z.string().regex(B64URL).min(16).max(1500),
  jwk: z.union([EcJwk, OkpJwk, RsaJwk]),
});
export type OwnerPasskey = z.infer<typeof OwnerPasskeySchema>;

/** A JSON array of OwnerPasskeySchema (at most 5). Empty or unset means none; anything malformed throws. */
export function parseOwnerPasskeys(raw: string | undefined): OwnerPasskey[] {
  if (raw === undefined || raw.trim() === "") return [];
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error("owner-passkeys is not JSON");
  }
  const parsed = z.array(OwnerPasskeySchema).max(5).safeParse(json);
  if (!parsed.success) throw new Error("owner-passkeys must be a JSON array of { id, jwk } (EC P-256, Ed25519 or RSA public keys)");
  return parsed.data;
}

/**
 * The text whose SHA-256 is the WebAuthn challenge: the repo, PR and head SHA the owner confirmed, when, and a nonce.
 * The ship page (`ship-page/ship-core.js`) computes the same thing in the browser from what it displays; a test holds
 * the two equal.
 */
export function shipChallengeMessage(b: ShipBinding): string {
  return `globalhost-ship:v1\n${b.repo.toLowerCase()}\n${b.pr}\n${b.sha}\n${b.iat}\n${b.nonce}`;
}

function b64url(bytes: Uint8Array): string {
  let bin = "";
  for (const x of bytes) bin += String.fromCharCode(x);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The challenge (base64url SHA-256 of the message). Web Crypto, so the Worker and Node compute the same thing. */
export async function shipChallenge(b: ShipBinding): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(shipChallengeMessage(b)));
  return b64url(new Uint8Array(digest));
}

// ---- server-side facts the step reads ----------------------------------------------------------------------------

/** One entry of `GET /repos/{repo}/activity?ref=…` (newest first). */
export const RepoActivitySchema = z.object({
  after: z.string(),
  ref: z.string(),
  timestamp: z.string(),
  activity_type: z.string(),
});
export type RepoActivity = z.infer<typeof RepoActivitySchema>;

/**
 * When the head became the branch's tip, from GitHub's own push record. Null when the newest activity on the branch
 * isn't a push of this head (it moved again, or the record lags or can't be read), which never approves anything.
 */
export function headPushTime(activities: readonly RepoActivity[], headRef: string, headSha: string): string | null {
  const ref = `refs/heads/${headRef}`;
  const newest = activities.filter((a) => a.ref === ref || a.ref === headRef).sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))[0];
  if (!newest || newest.after !== headSha || !ISO_TIME.test(newest.timestamp)) return null;
  if (!["push", "force_push", "branch_creation"].includes(newest.activity_type)) return null;
  return newest.timestamp;
}

export interface CheckRunInput {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  appSlug: string | null;
  /** The check's App ID (GitHub's `integration_id` in branch rules). */
  appId: number | null;
  /** GitHub's `details_url`: for an Actions job, `<server>/<repo>/actions/runs/<run id>/job/<job id>`. */
  detailsUrl?: string | null;
}

/**
 * The ship workflow run doing the judging (GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID). Its own job is a
 * check run on the head (`merge`, from `github-actions`), in progress for as long as the ship polls: counted, the ship
 * would wait on itself until it gave up. `shipRunIds`: other runs of the trusted ship workflow itself, each looked up
 * and checked with isTrustedShipRun (an earlier ship run's `merge` job ends failed or cancelled on the head too).
 */
export interface SelfRun {
  serverUrl: string;
  repo: string;
  runId: string;
  shipRunIds?: ReadonlySet<string>;
}

const RUN_ID = /^[1-9][0-9]{0,19}$/;
const SELF_REPO = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const SERVER_URL = /^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?$/;

/**
 * The workflow run ID in an Actions job's details URL, only when it is exactly
 * `<server>/<repo>/actions/runs/<digits>/job/<digits>` for this server and repo (repo compared case-insensitively,
 * nothing else allowed), from the `github-actions` App. Otherwise null.
 */
export function actionsJobRunId(r: Pick<CheckRunInput, "appSlug" | "detailsUrl">, self: Pick<SelfRun, "serverUrl" | "repo"> | null | undefined): string | null {
  if (!self || r.appSlug !== "github-actions" || typeof r.detailsUrl !== "string") return null;
  const server = self.serverUrl.replace(/\/+$/, "").toLowerCase();
  if (!SELF_REPO.test(self.repo) || !SERVER_URL.test(server)) return null;
  const url = r.detailsUrl;
  const prefix = `${server}/`;
  if (url.slice(0, prefix.length).toLowerCase() !== prefix) return null;
  const m = /^([A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100})\/actions\/runs\/([1-9][0-9]{0,19})\/job\/[0-9]{1,20}$/.exec(url.slice(prefix.length));
  return m !== null && m[1]!.toLowerCase() === self.repo.toLowerCase() ? m[2]! : null;
}

/**
 * True only for a job of the ship workflow itself: this very run (GITHUB_RUN_ID; every attempt of a run shares its ID),
 * or another run in `shipRunIds`, matched by the run ID in a strict details URL (actionsJobRunId). Never by job name: a
 * PR's workflow can add a job called `merge`. A check run some other workflow made that claims such a URL only hides
 * itself, never another run. No self run (GITHUB_RUN_ID missing or malformed) matches nothing.
 */
export function isSelfRunJob(r: Pick<CheckRunInput, "appSlug" | "detailsUrl">, self: SelfRun | null | undefined): boolean {
  if (!self || !RUN_ID.test(self.runId)) return false;
  const id = actionsJobRunId(r, self);
  return id !== null && (id === self.runId || self.shipRunIds?.has(id) === true);
}

/** `GET /repos/{repo}/actions/runs/{id}`, the fields isTrustedShipRun reads. */
export interface WorkflowRunInfo {
  id: number;
  path: string;
  event: string;
  head_branch: string | null;
  repository: { full_name: string };
  /** Same-repo PRs the run was for; empty for forks. Only `base.ref` is read. */
  pull_requests?: { base: { ref: string } }[];
}

/**
 * A run of the trusted ship workflow: this repo, the ship workflow's own path (from GITHUB_WORKFLOW_REF), and an event
 * that runs the default branch's copy of the file: `pull_request_target` for a PR whose base is the default branch
 * (that event runs the base branch's copy, so a PR based elsewhere could run an edited file), or `workflow_run` on the
 * default branch. Never `pull_request`, `push` or `workflow_dispatch`: those can run a PR's or another branch's file.
 */
export function isTrustedShipRun(run: WorkflowRunInfo, want: { runId: string; repo: string; workflowPath: string; defaultBranch: string }): boolean {
  if (String(run.id) !== want.runId || run.repository.full_name.toLowerCase() !== want.repo.toLowerCase()) return false;
  if (run.path !== want.workflowPath) return false;
  if (run.event === "pull_request_target") {
    const prs = run.pull_requests ?? [];
    return prs.length > 0 && prs.every((pr) => pr.base.ref === want.defaultBranch);
  }
  return run.event === "workflow_run" && run.head_branch === want.defaultBranch;
}

const WORKFLOW_PATH = /^\.github\/workflows\/[A-Za-z0-9._-]{1,100}\.ya?ml$/;

/**
 * The ship workflow's path from GITHUB_WORKFLOW_REF (`<repo>/<path>@<ref>`), only for this repo and a ref of
 * `refs/heads/<default branch>`. Otherwise null, and no other run is looked up.
 */
export function shipWorkflowPath(workflowRef: string | undefined, repo: string, defaultBranch: string): string | null {
  const ref = (workflowRef ?? "").trim();
  const prefix = `${repo.toLowerCase()}/`;
  if (ref.slice(0, prefix.length).toLowerCase() !== prefix) return null;
  const rest = ref.slice(prefix.length);
  const at = rest.lastIndexOf("@");
  if (at < 0) return null;
  const path = rest.slice(0, at);
  return WORKFLOW_PATH.test(path) && rest.slice(at + 1) === `refs/heads/${defaultBranch}` ? path : null;
}
/** A context the branch rules require; `appId` when the rule pins which App must report it. */
export interface RequiredCheck {
  context: string;
  appId?: number;
}
export interface CommitStatusInput {
  context: string;
  state: string;
}
export interface ChecksSummary {
  state: "success" | "pending" | "failure" | "none";
  failing: string[];
  pending: string[];
}

const PASSING = new Set(["success", "neutral", "skipped"]);

/**
 * Every check run and commit status on the head, apart from the merge App's own merge-policy check, the jobs of the
 * ship workflow run doing the judging (`selfRun`, isSelfRunJob), and (while no rule requires them) the report-only
 * SHIP_IGNORED_CHECKS: all must have
 * passed; every context the branch rules require must be among them, from the App the rule names if it names one; and
 * every factory CI check (`ciChecks`, written in the workflow file) must be a check run that completed with `success`
 * (not skipped or neutral). Missing counts as pending, so a fast green check can't merge a head whose CI hasn't been
 * queued yet. A re-run replaces the earlier run of the same name from the same App. Nothing at all is `none`.
 */
export function summarizeChecks(input: {
  checkRuns: readonly CheckRunInput[];
  statuses: readonly CommitStatusInput[];
  required: readonly RequiredCheck[];
  ciChecks: readonly string[];
  mergeAppSlug: string;
  /** The judging ship run, whose own jobs don't count; absent, nothing is left out for it. */
  selfRun?: SelfRun | null;
}): ChecksSummary {
  // The merge App's own checks: merge-policy, and the policy's neutral decision record (merge-policy.ts).
  const own = (name: string, app: string | null) => (name === MERGE_POLICY_CHECK || name === MERGE_DECISION_CHECK) && app === input.mergeAppSlug;
  const shadowRules = input.required.filter((r) => SHIP_IGNORED_CHECKS.includes(r.context));
  const shadow = (name: string) => SHIP_IGNORED_CHECKS.includes(name) && !shadowRules.some((r) => r.context === name);
  const latest = new Map<string, CheckRunInput>();
  for (const r of input.checkRuns) {
    if (own(r.name, r.appSlug) || shadow(r.name) || isSelfRunJob(r, input.selfRun)) continue;
    const key = `${r.appSlug ?? ""}\u0000${r.name}`;
    const prev = latest.get(key);
    if (!prev || r.id > prev.id) latest.set(key, r);
  }
  const failing: string[] = [];
  const pending: string[] = [];
  const passed = new Set<string>();
  /** name -> App IDs whose latest run of it passed. */
  const passedBy = new Map<string, Set<number | null>>();
  const succeeded = new Set<string>();
  for (const r of latest.values()) {
    if (r.status !== "completed") pending.push(r.name);
    else if (PASSING.has(r.conclusion ?? "")) {
      passed.add(r.name);
      passedBy.set(r.name, (passedBy.get(r.name) ?? new Set()).add(r.appId));
      if (r.conclusion === "success") succeeded.add(r.name);
    } else failing.push(r.name);
  }
  for (const s of input.statuses) {
    if (shadow(s.context)) continue;
    if (s.state === "success") passed.add(s.context);
    else if (s.state === "pending") pending.push(s.context);
    else failing.push(s.context);
  }
  const waitFor = (name: string) => {
    if (!failing.includes(name)) pending.push(name);
  };
  // A rule that requires a report-only check without pinning its App can be met by any workflow: refuse it.
  for (const r of shadowRules) if (r.appId === undefined) failing.push(r.context);
  for (const req of input.required) {
    if (req.context === MERGE_POLICY_CHECK) continue;
    const ok = req.appId === undefined ? passed.has(req.context) : passedBy.get(req.context)?.has(req.appId) === true;
    if (!ok) waitFor(req.context);
  }
  for (const name of input.ciChecks) if (!succeeded.has(name)) waitFor(name);
  const state = failing.length > 0 ? "failure" : pending.length > 0 ? "pending" : latest.size + input.statuses.filter((st) => !shadow(st.context)).length === 0 ? "none" : "success";
  return { state, failing: [...new Set(failing)].sort(), pending: [...new Set(pending)].sort() };
}

// ---- the policy --------------------------------------------------------------------------------------------------

export const MERGE_POLICY_CODES = {
  ok: "every condition holds: merging the approved head",
  "no-ship-label": `no ${SHIP_LABEL} label`,
  "not-open": "the PR isn't open",
  "wrong-base": "the PR doesn't target this repo's default branch",
  "not-factory-branch": "the head isn't a same-repo factory/issue-N branch",
  "not-factory-author": "the PR wasn't opened by the factory App",
  "untrusted-origin": "the factory issue wasn't opened by the owner or the factory, and no owner started it directly",
  "origin-unknown": "the factory issue's origin couldn't be read",
  draft: "the PR is a draft",
  "invalid-evidence": "the label history or the head's push time couldn't be read completely",
  "label-not-owner": `${SHIP_LABEL} was applied by someone other than an owner (or by an App's bot)`,
  "stale-head": `${SHIP_LABEL} was applied before the current head was pushed, or attests an older head; re-apply it`,
  "label-removed": `${SHIP_LABEL} was removed after it was applied`,
  "label-via-app-unverified": `${SHIP_LABEL} was applied through a GitHub App without a valid passkey attestation for this head`,
  paused: "the factory is paused",
  "pause-unknown": "the factory's pause state couldn't be read, so it counts as paused",
  "verdict-missing": "no factory review verdict on this head (required for a ship made through the MCP server)",
  "verdict-escalated": "the factory review on this head escalated",
  conflict: "the PR has a merge conflict",
  behind: "the PR is behind its base: the branch is updated, which needs a new ship on the new head",
  "mergeability-unknown": "GitHub hasn't computed whether the PR can merge yet",
  "checks-pending": "checks on the head are still running or haven't reported",
  "checks-failed": "a check on the head didn't pass",
  "no-checks": "no checks ran on the head",
} as const;
export type MergePolicyCode = keyof typeof MERGE_POLICY_CODES;

export interface ShipLabelEvent {
  action: "labeled" | "unlabeled";
  actor: { id: number; type: string; login?: string } | null;
  /** ISO-8601, server time. */
  at: string;
  /** True when made through a GitHub App, false when GitHub says it wasn't, null when it can't be read. */
  viaApp: boolean | null;
}

/** The step's verdict on the owner's passkey attestations for this repo, PR and head. */
export type AttestationStatus =
  /** Every verified attestation's issue time (seconds): any one that fits the label counts. */
  | { status: "verified"; iats: readonly number[] }
  /** A valid attestation exists, but for another head of this PR. */
  | { status: "other-sha" }
  | { status: "none" };

export type IssueOrigin = "owner" | "bot" | "owner-labelled" | "untrusted" | "unknown";

export interface MergePolicyInput {
  /** `owner/name`. */
  repo: string;
  defaultBranch: string;
  ownerIds: readonly number[];
  /** Both Apps' bot user IDs, never owners. */
  appActorIds: readonly number[];
  /** `globalhost-ai[bot]`: the only author of a factory PR. */
  factoryBotLogin: string;
  requireFactoryBranch: boolean;
  /** A verdict on the head is required for every ship, not only those made through the MCP server. */
  alwaysRequireVerdict: boolean;
  /**
   * Every ship needs a passkey attestation, including labels GitHub reports as made directly, and a start label applied
   * "directly" doesn't make a stranger's issue owner-originated. The default (`require-attestation: "true"`): GitHub
   * hasn't been seen to record `performed_via_github_app` on label events made with the owner App's user token.
   */
  alwaysRequireAttestation: boolean;
  /** Now, in milliseconds: an attestation older than SHIP_ATTESTATION_MAX_AGE_S doesn't merge. */
  nowMs: number;
  pr: {
    state: string;
    merged: boolean;
    draft: boolean;
    /** GitHub's `mergeable`: null while it's computing. */
    mergeable: boolean | null;
    mergeableState: string;
    headSha: string;
    headRef: string;
    headRepo: string | null;
    baseRef: string;
    baseRepo: string;
    author: { id: number; type: string; login: string } | null;
    labels: readonly string[];
  };
  /** From headPushTime. */
  headPushedAt: string | null;
  origin: IssueOrigin;
  events: readonly ShipLabelEvent[];
  eventsComplete: boolean;
  attestation: AttestationStatus;
  verdict: { sha: string; verdict: "pass" | "changes" | "escalate"; escalations: boolean } | undefined;
  checks: ChecksSummary;
  /** From the public pause mirror; null when it couldn't be read. */
  paused: boolean | null;
}

export interface MergePolicyDecision {
  /** merge: post success and merge at the head SHA. wait: poll again. update-branch: bring it up to date. refuse: post failure. */
  action: "merge" | "wait" | "update-branch" | "refuse";
  code: MergePolicyCode;
  /** The ship label no longer means anything for this head: remove it so the owner re-applies it deliberately. */
  clearLabel: boolean;
  /** Whether the approving label was made through an App (with a verified attestation). */
  viaApp?: boolean;
  /** merge on a draft: the owner's ship un-drafts it; the step marks it ready for review just before merging. */
  markReady?: boolean;
}

function parseTime(at: unknown): number | null {
  if (typeof at !== "string" || !ISO_TIME.test(at)) return null;
  const ms = Date.parse(at);
  return Number.isNaN(ms) ? null : ms;
}

type ApprovalResult = { ok: true; viaApp: boolean } | { ok: false; code: MergePolicyCode };

/** The owner's ship, bound to the head: the newest qualifying `labeled` event, not removed since. */
export function evaluateShipApproval(input: MergePolicyInput): ApprovalResult {
  if (!input.pr.labels.includes(SHIP_LABEL)) return { ok: false, code: "no-ship-label" };
  const pushedAt = parseTime(input.headPushedAt);
  if (pushedAt === null || input.eventsComplete !== true || !SHA40.test(input.pr.headSha)) return { ok: false, code: "invalid-evidence" };
  const relevant: Array<{ e: ShipLabelEvent; at: number }> = [];
  for (const e of input.events) {
    const at = parseTime(e?.at);
    if (at === null || (e.action !== "labeled" && e.action !== "unlabeled")) return { ok: false, code: "invalid-evidence" };
    relevant.push({ e, at });
  }
  // Oldest first; in the same second a removal counts as last.
  relevant.sort((a, b) => a.at - b.at || Number(a.e.action === "unlabeled") - Number(b.e.action === "unlabeled"));
  let state: ApprovalResult = { ok: false, code: "invalid-evidence" };
  /** The newest removal so far: an attestation made before it was cancelled by it. */
  let removedAt = -Infinity;
  for (const { e, at } of relevant) {
    if (e.action === "unlabeled") {
      state = { ok: false, code: "label-removed" };
      removedAt = at;
      continue;
    }
    if (state.ok) continue; // Re-applying can't undo an approval; only a removal or a push can.
    state = qualify(e, at, pushedAt, removedAt, input);
  }
  return state;
}

function qualify(e: ShipLabelEvent, at: number, pushedAt: number, removedAt: number, input: MergePolicyInput): ApprovalResult {
  const a = e.actor;
  if (!a || !isOwnerActor(a, input.ownerIds) || input.appActorIds.includes(a.id) || a.login?.endsWith("[bot]")) return { ok: false, code: "label-not-owner" };
  // One-second resolution on both records: a label within a second of the push may have come first.
  if (at <= pushedAt + 1000) return { ok: false, code: "stale-head" };
  if (e.viaApp === false && !input.alwaysRequireAttestation) return { ok: true, viaApp: false };
  // Through an App, unknown, or required for every ship: only a passkey attestation for this head counts, made
  // shortly before the label, after the head's push and after any removal of the label, and still recent now.
  const att = input.attestation;
  if (att.status === "other-sha") return { ok: false, code: "stale-head" };
  if (att.status !== "verified" || att.iats.length === 0) return { ok: false, code: "label-via-app-unverified" };
  const labelS = at / 1000;
  const nowS = input.nowMs / 1000;
  let beforePush = false;
  for (const iat of att.iats) {
    if (iat > labelS + CLOCK_SKEW_S || labelS - iat > SHIP_ATTESTATION_MAX_AGE_S) continue;
    if (nowS - iat > SHIP_ATTESTATION_MAX_AGE_S) continue;
    if (iat * 1000 <= removedAt) continue;
    // It names the SHA, but an older push of this head can't be re-approved by replaying it.
    if (iat * 1000 + CLOCK_SKEW_S * 1000 < pushedAt) {
      beforePush = true;
      continue;
    }
    return { ok: true, viaApp: true };
  }
  return { ok: false, code: beforePush ? "stale-head" : "label-via-app-unverified" };
}

const refuse = (code: MergePolicyCode, clearLabel = false): MergePolicyDecision => ({ action: "refuse", code, clearLabel });

export function evaluateMergePolicy(input: MergePolicyInput): MergePolicyDecision {
  const pr = input.pr;
  const repo = input.repo.toLowerCase();
  if (pr.merged || pr.state !== "open") return refuse("not-open");
  if (pr.baseRepo.toLowerCase() !== repo || pr.baseRef !== input.defaultBranch) return refuse("wrong-base");
  const factory = pr.headRepo?.toLowerCase() === repo && FACTORY_BRANCH.test(pr.headRef);
  if (input.requireFactoryBranch) {
    if (!factory) return refuse("not-factory-branch");
    const author = pr.author;
    if (!author || author.type !== "Bot" || author.login !== input.factoryBotLogin) return refuse("not-factory-author");
  }
  if (factory || input.requireFactoryBranch) {
    if (input.origin === "unknown") return refuse("origin-unknown");
    if (input.origin === "untrusted") return refuse("untrusted-origin");
  }
  const approval = evaluateShipApproval(input);
  if (!approval.ok) {
    const clear = ["label-not-owner", "stale-head", "label-via-app-unverified"].includes(approval.code);
    return refuse(approval.code, clear);
  }
  // Past this point only an owner's ship bound to this head: a draft goes on, and is marked ready only at the merge.
  const draft = pr.draft || pr.mergeableState === "draft";
  const viaApp = approval.viaApp;
  const withApp = (d: MergePolicyDecision): MergePolicyDecision => ({ ...d, viaApp });

  if (input.paused === null) return withApp(refuse("pause-unknown"));
  if (input.paused) return withApp(refuse("paused"));

  if (viaApp || input.alwaysRequireVerdict) {
    const v = input.verdict;
    if (!v || v.sha !== pr.headSha) return withApp(refuse("verdict-missing"));
    if (v.verdict === "escalate" || v.escalations) return withApp(refuse("verdict-escalated"));
  }

  if (pr.mergeableState === "dirty" || pr.mergeable === false) return withApp(refuse("conflict"));
  if (pr.mergeableState === "behind") return withApp({ action: "update-branch", code: "behind", clearLabel: true });
  if (pr.mergeable === null || pr.mergeableState === "unknown") return withApp({ action: "wait", code: "mergeability-unknown", clearLabel: false });

  if (input.checks.state === "failure") return withApp(refuse("checks-failed"));
  if (input.checks.state === "pending") return withApp({ action: "wait", code: "checks-pending", clearLabel: false });
  if (input.checks.state !== "success") return withApp(refuse("no-checks"));
  return { action: "merge", code: "ok", clearLabel: false, viaApp, ...(draft ? { markReady: true } : {}) };
}

// ---- the factory issue's origin ------------------------------------------------------------------------------------

export interface OriginEvidence {
  issueAuthor: { id: number; type: string; login: string } | null;
  /** `labeled` events on the issue. */
  labelEvents: ReadonlyArray<{ label: string; actor: { id: number; type: string } | null; viaApp: boolean | null }>;
  eventsComplete: boolean;
}

/**
 * Whose work the factory PR is (ADR-0021 §6: "for an issue the owner opened or labelled"). The owner's own issue or the
 * factory bot's, or one an owner put into the factory with a start label applied directly. A start label applied only
 * through an App doesn't make a stranger's issue owner-originated. With `trustDirectLabels` false (the default while
 * `performed_via_github_app` on label events is unverified, ADR-0025) no label can be proven direct, so only the
 * issue's author counts.
 */
export function issueOrigin(ev: OriginEvidence, ownerIds: readonly number[], factoryBotLogin: string, trustDirectLabels: boolean): IssueOrigin {
  const a = ev.issueAuthor;
  if (a && isOwnerActor(a, ownerIds)) return "owner";
  if (a && a.type === "Bot" && a.login === factoryBotLogin) return "bot";
  const direct = trustDirectLabels && ev.labelEvents.some(
    (e) => (START_LABEL_NAMES as readonly string[]).includes(e.label) && e.actor !== null && isOwnerActor(e.actor, ownerIds) && e.viaApp === false,
  );
  if (direct) return "owner-labelled";
  return ev.eventsComplete ? "untrusted" : "unknown";
}
