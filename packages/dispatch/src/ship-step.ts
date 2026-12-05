// `globalhost dispatch ship` (P2-04, ADR-0006 §4, ADR-0015 §10, ADR-0025): the ship action. It runs in the installed
// `globalhost-ship.yml`, from the default branch, checks out and runs no product-repo code, and is the only factory
// code that merges. Its GitHub token is the `globalhost-merge` App's, minted by the token broker for this job only
// (job `merge`); there is no direct-key path, so nothing happens until the owner creates the App and configures the
// broker (GLOBALHOST_TOKEN_BROKER_URL unset: the step logs that and exits).
//
// Each run is a sweep of the repo's open PRs carrying `factory:ship` (plus the PR the event names), one at a time, so
// a run dropped by the per-repo concurrency group is covered by the next one. For each PR it reads everything fresh,
// applies the policy in core (`evaluateMergePolicy`) and posts the `globalhost/merge-policy` check on the head:
//   merge          success, then `PUT …/merge` pinned to the head SHA (a push in between makes GitHub refuse);
//   wait           in_progress while checks run or GitHub computes mergeability, polling up to the wait limit;
//   update-branch  `PUT …/update-branch` pinned to the head; the new head needs a new ship (the label is removed);
//   refuse         failure with the policy's fixed text; a label that can't count for this head is removed.
//
// Logs and posted text are fixed text, codes, numbers and SHAs: nothing a PR author wrote.
import {
  actionsJobRunId,
  evaluateMergePolicy,
  isTrustedShipRun,
  shipWorkflowPath,
  headPushTime,
  issueOrigin,
  MERGE_DECISION_CHECK,
  MERGE_POLICY_CHECK,
  MERGE_POLICY_CODES,
  shipExternalId,
  parseShipAttestations,
  RepoActivitySchema,
  SHIP_LABEL,
  summarizeChecks,
  type AttestationStatus,
  type MergePolicyDecision,
  type MergePolicyInput,
  type ShipAttestation,
  type SelfRun,
  type ShipLabelEvent,
} from "@globalhost/core";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { brokerInstallationToken, brokerUrl } from "./broker.js";
import type { Env } from "./dispatch.js";
import { GitHubClient, GitHubError } from "./github.js";
import type { EvalInput } from "./guardrails-eval.js";
import { spawnGuardrailsEval, type ChildResult } from "./guardrails-step.js";
import { finalDiffFromGit, ledgerReader, readPolicyMode, runMergeDecisions, type DecisionDeps, type DecisionOutcome } from "./merge-decision.js";
import { parseReviewMarker } from "./review-post.js";
import { attestationStatus, parseOwnerPasskeys, type OwnerPasskey } from "./ship-attestation.js";
import { parseOwnerIds } from "./verify-owner-merge.js";

/**
 * The merge App's installation token, for this job only: read the PR and its history, post the merge-policy check,
 * remove a stale `factory:ship` and comment why, update the branch, and merge. Actions read: look up a workflow run
 * behind a check run on the head, so the ship workflow's own earlier runs aren't counted as checks. No workflows, administration or
 * secrets; no issues write (labels on a PR go through pull requests).
 */
export const MERGE_PERMISSIONS = { contents: "write", pull_requests: "write", checks: "write", issues: "read", statuses: "read", metadata: "read", actions: "read" } as const;

export const DEFAULT_PAUSE_URL = "https://storage.googleapis.com/globalhost-public/pause.json";
/**
 * The ship page's relying party ID (ADR-0025 §4): a static page on GitHub Pages, never the MCP Worker. The only RP ID an
 * attestation can count for. A workflow naming any other `passkey-rp-id` (the Worker's `mcp.globalhost.ai`, or
 * `globalhost.ai`, which the Worker and every preview host can claim) gets no attestation counted; direct-label ships
 * with `require-attestation: "false"` still work.
 */
export const DEFAULT_RP_ID = "ship.globalhost.ai";
export const DEFAULT_MERGE_APP_SLUG = "globalhost-merge";
/** Polling while checks run: every 20 s, up to GLOBALHOST_SHIP_WAIT_MINUTES (default 20, at most 60). */
export const POLL_INTERVAL_MS = 20_000;
/** PRs handled per run: the event's PR first, then the oldest labelled ones. */
export const MAX_PRS_PER_RUN = 10;
const MAX_EVENT_PAGES = 5;
const MAX_COMMENT_PAGES = 3;
const MAX_CHECK_PAGES = 3;

const REPO_SLUG = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const SLUG = /^[a-z0-9][a-z0-9-]{0,38}$/;
const SHA40 = /^[0-9a-f]{40}$/;
const FACTORY_BRANCH = /^factory\/issue-([1-9][0-9]{0,9})$/;

export interface ShipDeps {
  env: Env;
  log: (line: string) => void;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Test seam for the broker token. */
  mintToken?: () => Promise<string>;
  /** The CLI's entry script: the merge policy runs the guardrails engine as `node <entry> dispatch guardrails-eval`. */
  childEntry?: string;
  /** Test seams for the merge policy's own decision (ADR-0034). */
  runEval?: (input: EvalInput, opts?: { timeoutMs?: number }) => Promise<ChildResult>;
  decisionDeps?: Partial<DecisionDeps>;
}

export interface ShipOutcome {
  pr: number;
  sha: string | null;
  /** `decision`: the merge policy's own decision was recorded (or left unchanged); `code` is `decision:<action>`. */
  action: MergePolicyDecision["action"] | "skipped" | "merged" | "merge-failed" | "decision";
  code: string;
}

interface ShipConfig {
  repo: string;
  ownerIds: number[];
  factoryBotLogin: string;
  mergeAppSlug: string;
  passkeys: OwnerPasskey[];
  rpId: string;
  pauseUrl: string;
  mergeMethod: "merge" | "squash" | "rebase";
  waitMs: number;
  requireFactoryBranch: boolean;
  alwaysRequireVerdict: boolean;
  alwaysRequireAttestation: boolean;
  /** The factory CI's check-run names, written in the workflow file: each must have succeeded on the head. */
  ciChecks: string[];
  /** The merge policy's own decision (ADR-0034): off, shadow (default) or acting, written in the workflow file. */
  policyMode: "off" | "shadow" | "acting";
  /** GITHUB_REPOSITORY_ID; null when missing (then the merge policy treats the repo as the factory's and can't act). */
  repoId: number | null;
  /** This ship run (GITHUB_RUN_ID): its own `merge` job is on the head and never counts as a check. Null: none left out. */
  selfRun: SelfRun | null;
  /** GITHUB_WORKFLOW_REF: the ship workflow's own path, for telling its earlier runs from any other workflow's. */
  workflowRef: string | undefined;
}

function readConfig(env: Env): ShipConfig {
  const repo = env.GITHUB_REPOSITORY ?? "";
  if (!REPO_SLUG.test(repo)) throw new Error("ship: GITHUB_REPOSITORY is missing or malformed");
  const factorySlug = (env.GLOBALHOST_SHIP_FACTORY_APP_SLUG ?? "").trim();
  if (!SLUG.test(factorySlug)) throw new Error("ship: the factory-app-slug input must be the factory App's slug");
  const mergeAppSlug = (env.GLOBALHOST_MERGE_APP_SLUG ?? "").trim() || DEFAULT_MERGE_APP_SLUG;
  if (!SLUG.test(mergeAppSlug) || mergeAppSlug === factorySlug) throw new Error("ship: merge-app-slug must be the merge App's slug, not the factory App's");
  const rpId = (env.GLOBALHOST_PASSKEY_RP_ID ?? "").trim() || DEFAULT_RP_ID;
  const pauseUrl = (env.GLOBALHOST_PAUSE_URL ?? "").trim() || DEFAULT_PAUSE_URL;
  if (!pauseUrl.startsWith("https://")) throw new Error("ship: pause-url must be https");
  const method = (env.GLOBALHOST_MERGE_METHOD ?? "").trim() || "merge";
  if (method !== "merge" && method !== "squash" && method !== "rebase") throw new Error("ship: merge-method must be merge, squash or rebase");
  const ciChecks = (env.GLOBALHOST_SHIP_CI_CHECKS ?? "")
    .split(",")
    .map((c) => c.trim())
    .filter((c) => c !== "");
  if (ciChecks.length === 0 || ciChecks.some((c) => c.length > 100)) throw new Error("ship: ci-checks must name the factory CI's check runs, comma-separated");
  const minutes = Number((env.GLOBALHOST_SHIP_WAIT_MINUTES ?? "").trim() || "20");
  if (!Number.isInteger(minutes) || minutes < 0 || minutes > 60) throw new Error("ship: wait-minutes must be 0-60");
  const bool = (name: string, def: boolean) => {
    const v = (env[name] ?? "").trim();
    if (v === "") return def;
    if (v !== "true" && v !== "false") throw new Error(`ship: ${name} must be true or false`);
    return v === "true";
  };
  return {
    repo,
    ownerIds: parseOwnerIds(env.GLOBALHOST_OWNER_IDS),
    factoryBotLogin: `${factorySlug}[bot]`,
    mergeAppSlug,
    passkeys: parseOwnerPasskeys(env.GLOBALHOST_OWNER_PASSKEYS),
    rpId,
    pauseUrl,
    mergeMethod: method,
    waitMs: minutes * 60_000,
    requireFactoryBranch: bool("GLOBALHOST_REQUIRE_FACTORY_BRANCH", true),
    alwaysRequireVerdict: bool("GLOBALHOST_REQUIRE_VERDICT", false),
    // Default on (ADR-0025): every ship needs the passkey until GitHub is seen to record performed_via_github_app on
    // label events made through the owner App. "false" is an explicit opt-out in the workflow file.
    alwaysRequireAttestation: bool("GLOBALHOST_REQUIRE_ATTESTATION", true),
    ciChecks,
    policyMode: readPolicyMode(env),
    repoId: /^[1-9][0-9]{0,15}$/.test((env.GITHUB_REPOSITORY_ID ?? "").trim()) ? Number(env.GITHUB_REPOSITORY_ID!.trim()) : null,
    selfRun: /^[1-9][0-9]{0,19}$/.test((env.GITHUB_RUN_ID ?? "").trim())
      ? { serverUrl: (env.GITHUB_SERVER_URL ?? "").trim() || "https://github.com", repo, runId: env.GITHUB_RUN_ID!.trim() }
      : null,
    workflowRef: env.GITHUB_WORKFLOW_REF,
  };
}

// ---- GitHub shapes -------------------------------------------------------------------------------------------------

const Actor = z.object({ id: z.number().int(), login: z.string(), type: z.string() });
const App = z.object({ slug: z.string().optional(), id: z.number().int().optional() }).nullable();
const RepoInfo = z.object({ default_branch: z.string().min(1) });
const Pull = z.object({
  number: z.number().int().positive(),
  /** The GraphQL node ID: an owner-shipped draft is marked ready for review with it, just before the merge. */
  node_id: z.string().optional(),
  state: z.string(),
  merged: z.boolean(),
  draft: z.boolean().optional(),
  mergeable: z.boolean().nullable(),
  mergeable_state: z.string(),
  user: Actor.nullable(),
  labels: z.array(z.object({ name: z.string() })),
  head: z.object({ ref: z.string(), sha: z.string(), repo: z.object({ full_name: z.string() }).nullable() }),
  base: z.object({ ref: z.string(), repo: z.object({ full_name: z.string() }) }),
});
type PullT = z.infer<typeof Pull>;
/** `performed_via_github_app` absent counts as unknown, null as "not through an App". */
const IssueEvent = z.object({
  event: z.string(),
  actor: Actor.nullable(),
  created_at: z.string(),
  label: z.object({ name: z.string() }).optional(),
  performed_via_github_app: App.optional(),
});
const Issue = z.object({ user: Actor.nullable(), pull_request: z.unknown().optional() });
const Comment = z.object({ user: Actor.nullable(), body: z.string().nullable() });
const Review = z.object({ user: Actor.nullable(), body: z.string().nullable() });
const CheckRuns = z.object({
  total_count: z.number().int(),
  check_runs: z.array(
    z.object({ id: z.number().int(), name: z.string(), status: z.string(), conclusion: z.string().nullable(), app: App.optional(), details_url: z.string().nullable().optional() }),
  ),
});
const WorkflowRun = z.object({ id: z.number().int(), path: z.string(), event: z.string(), head_branch: z.string().nullable(), repository: z.object({ full_name: z.string() }), pull_requests: z.array(z.object({ base: z.object({ ref: z.string() }) })).optional() });
const CombinedStatus = z.object({ statuses: z.array(z.object({ context: z.string(), state: z.string() })) });
const Rules = z.array(z.object({ type: z.string(), parameters: z.unknown().optional() }));
const RequiredChecks = z.object({ required_status_checks: z.array(z.object({ context: z.string(), integration_id: z.number().int().nullable().optional() })) });
const BotUser = z.object({ id: z.number().int(), type: z.literal("Bot") });
const LabelledIssue = z.object({ number: z.number().int().positive(), pull_request: z.unknown().optional() });
const CheckRun = z.object({ id: z.number().int() });

const viaApp = (e: { performed_via_github_app?: z.infer<typeof App> | undefined }): boolean | null =>
  e.performed_via_github_app === undefined ? null : e.performed_via_github_app !== null;

// ---- reads ---------------------------------------------------------------------------------------------------------

async function pagedEvents(gh: GitHubClient, repo: string, n: number): Promise<{ events: z.infer<typeof IssueEvent>[]; complete: boolean }> {
  const events: z.infer<typeof IssueEvent>[] = [];
  for (let page = 1; page <= MAX_EVENT_PAGES; page++) {
    const batch = await gh.request("GET", `/repos/${repo}/issues/${n}/events?per_page=100&page=${page}`, undefined, z.array(IssueEvent));
    events.push(...batch);
    if (batch.length < 100) return { events, complete: true };
  }
  return { events, complete: false };
}

async function shipEvents(gh: GitHubClient, repo: string, n: number): Promise<{ events: ShipLabelEvent[]; complete: boolean }> {
  const { events, complete } = await pagedEvents(gh, repo, n);
  const out: ShipLabelEvent[] = [];
  for (const e of events) {
    if ((e.event !== "labeled" && e.event !== "unlabeled") || e.label?.name !== SHIP_LABEL) continue;
    out.push({ action: e.event, actor: e.actor, at: e.created_at, viaApp: viaApp(e) });
  }
  return { events: out, complete };
}

async function originOf(gh: GitHubClient, cfg: ShipConfig, pull: Pick<PullT, "head">, trustDirectLabels = !cfg.alwaysRequireAttestation): Promise<MergePolicyInput["origin"]> {
  const m = pull.head.repo?.full_name.toLowerCase() === cfg.repo.toLowerCase() ? FACTORY_BRANCH.exec(pull.head.ref) : null;
  if (!m) return "unknown";
  const n = Number(m[1]);
  try {
    const issue = await gh.request("GET", `/repos/${cfg.repo}/issues/${n}`, undefined, Issue);
    if (issue.pull_request) return "untrusted";
    const { events, complete } = await pagedEvents(gh, cfg.repo, n);
    const labelEvents = events
      .filter((e) => e.event === "labeled" && e.label !== undefined)
      .map((e) => ({ label: e.label!.name, actor: e.actor, viaApp: viaApp(e) }));
    return issueOrigin({ issueAuthor: issue.user, labelEvents, eventsComplete: complete }, cfg.ownerIds, cfg.factoryBotLogin, trustDirectLabels);
  } catch {
    return "unknown";
  }
}

async function ownerAttestations(gh: GitHubClient, cfg: ShipConfig, n: number): Promise<ShipAttestation[]> {
  const out: ShipAttestation[] = [];
  for (let page = 1; page <= MAX_COMMENT_PAGES; page++) {
    const batch = await gh.request("GET", `/repos/${cfg.repo}/issues/${n}/comments?per_page=100&page=${page}`, undefined, z.array(Comment));
    for (const c of batch) {
      // Only the owner's comments; the signature is what counts, but nobody else's text is even parsed.
      if (!c.user || c.user.type !== "User" || !cfg.ownerIds.includes(c.user.id) || !c.body) continue;
      out.push(...parseShipAttestations(c.body));
    }
    if (batch.length < 100) break;
  }
  return out;
}

const VERDICT_LINE = /^\*\*globalhost review \(shadow\)\*\* of `[0-9a-f]{12}`: \*\*(pass|changes|escalate)\*\*$/m;

/** The factory bot's newest review with a valid marker and verdict line (review-post.ts renders them). */
async function latestVerdict(gh: GitHubClient, cfg: ShipConfig, n: number): Promise<MergePolicyInput["verdict"]> {
  const reviews = await gh.request("GET", `/repos/${cfg.repo}/pulls/${n}/reviews?per_page=100`, undefined, z.array(Review));
  for (const r of [...reviews].reverse()) {
    if (r.user?.type !== "Bot" || r.user.login !== cfg.factoryBotLogin) continue;
    const marker = parseReviewMarker(r.body);
    const v = r.body ? VERDICT_LINE.exec(r.body) : null;
    if (!marker || !v) continue;
    return { sha: marker.sha, verdict: v[1] as "pass" | "changes" | "escalate", escalations: r.body!.includes("\n**Needs the owner:**\n") };
  }
  return undefined;
}

/** Distinct workflow runs looked up per ship step run; past it, a run's jobs count as checks (fail closed). */
export const MAX_RUN_LOOKUPS = 40;

/**
 * Which workflow runs behind check runs on a head are runs of the trusted ship workflow itself (core
 * isTrustedShipRun). Answers are kept for the whole step run (a run's path, event and branch never change); a failed
 * lookup isn't kept, and its run's jobs count as checks.
 */
export class ShipRuns {
  private readonly known = new Map<string, boolean>();
  private lookups = 0;
  private capped = false;
  constructor(
    private readonly gh: GitHubClient,
    private readonly cfg: ShipConfig,
    private readonly workflowPath: string | null,
    private readonly defaultBranch: string,
    private readonly log: (line: string) => void,
  ) {}

  async trusted(ids: readonly string[]): Promise<Set<string>> {
    const out = new Set<string>();
    const self = this.cfg.selfRun;
    if (!self || !this.workflowPath) return out;
    for (const id of ids) {
      if (id === self.runId) continue;
      let ok = this.known.get(id);
      if (ok === undefined) {
        if (this.lookups >= MAX_RUN_LOOKUPS) {
          if (!this.capped) this.log(`ship: more than ${MAX_RUN_LOOKUPS} workflow runs to look up; the rest count as checks`);
          this.capped = true;
          continue;
        }
        this.lookups++;
        try {
          const run = await this.gh.request("GET", `/repos/${this.cfg.repo}/actions/runs/${id}`, undefined, WorkflowRun);
          ok = isTrustedShipRun(run, { runId: id, repo: this.cfg.repo, workflowPath: this.workflowPath, defaultBranch: this.defaultBranch });
          this.known.set(id, ok);
        } catch (e) {
          this.log(`ship: workflow run lookup failed (${e instanceof GitHubError ? `HTTP ${e.status}` : "unreadable"}); its jobs count as checks`);
          continue;
        }
      }
      if (ok) out.add(id);
    }
    return out;
  }
}

const PASSING_RUN = new Set(["success", "neutral", "skipped"]);

async function checksOn(gh: GitHubClient, cfg: ShipConfig, ships: ShipRuns, sha: string, base: string) {
  const runs: z.infer<typeof CheckRuns>["check_runs"] = [];
  for (let page = 1; page <= MAX_CHECK_PAGES; page++) {
    const batch = await gh.request("GET", `/repos/${cfg.repo}/commits/${sha}/check-runs?per_page=100&page=${page}`, undefined, CheckRuns);
    runs.push(...batch.check_runs);
    if (batch.check_runs.length < 100) break;
    if (page === MAX_CHECK_PAGES) throw new Error("too many check runs to read");
  }
  const status = await gh.request("GET", `/repos/${cfg.repo}/commits/${sha}/status?per_page=100`, undefined, CombinedStatus);
  const rules = await gh.request("GET", `/repos/${cfg.repo}/rules/branches/${encodeURIComponent(base)}`, undefined, Rules);
  const required = rules
    .filter((r) => r.type === "required_status_checks")
    .flatMap((r) => RequiredChecks.safeParse(r.parameters).data?.required_status_checks ?? [])
    .map((c) => (typeof c.integration_id === "number" ? { context: c.context, appId: c.integration_id } : { context: c.context }));
  // Runs behind check runs that would block first (pending or not passing), so the lookup cap never hides those.
  const ids: string[] = [];
  const order = [...runs].sort((a, b) => Number(a.status === "completed" && PASSING_RUN.has(a.conclusion ?? "")) - Number(b.status === "completed" && PASSING_RUN.has(b.conclusion ?? "")));
  for (const r of order) {
    const id = actionsJobRunId({ appSlug: r.app?.slug ?? null, detailsUrl: r.details_url ?? null }, cfg.selfRun);
    if (id !== null && !ids.includes(id)) ids.push(id);
  }
  const shipRunIds = await ships.trusted(ids);
  return summarizeChecks({
    checkRuns: runs.map((r) => ({ id: r.id, name: r.name, status: r.status, conclusion: r.conclusion, appSlug: r.app?.slug ?? null, appId: r.app?.id ?? null, detailsUrl: r.details_url ?? null })),
    statuses: status.statuses,
    required,
    ciChecks: cfg.ciChecks,
    mergeAppSlug: cfg.mergeAppSlug,
    // This run's own job (owner ships and the merge policy's L3 decision both read checks here): never waited on.
    selfRun: cfg.selfRun ? { ...cfg.selfRun, shipRunIds } : null,
  });
}

/** The public pause mirror (ADR-0021 §7): only `{ "paused": <bool> }` counts; anything else is unknown (null). */
async function pauseState(fetchImpl: typeof fetch, url: string): Promise<boolean | null> {
  try {
    const resp = await fetchImpl(url, { redirect: "error", cache: "no-store", signal: AbortSignal.timeout(10_000), headers: { accept: "application/json" } });
    if (!resp.ok) return null;
    const text = await resp.text();
    if (text.length > 1024) return null;
    const parsed = z.strictObject({ paused: z.boolean() }).safeParse(JSON.parse(text));
    return parsed.success ? parsed.data.paused : null;
  } catch {
    return null;
  }
}

interface Gathered {
  input: MergePolicyInput;
  pull: PullT;
}

async function gather(
  gh: GitHubClient,
  cfg: ShipConfig,
  ctx: { defaultBranch: string; appActorIds: number[]; fetchImpl: typeof fetch; now: () => number; ships: ShipRuns },
  n: number,
): Promise<Gathered> {
  const pull = await gh.request("GET", `/repos/${cfg.repo}/pulls/${n}`, undefined, Pull);
  const sha = pull.head.sha;
  if (!SHA40.test(sha)) throw new Error("the PR's head isn't a SHA");
  const sameRepo = pull.head.repo?.full_name.toLowerCase() === cfg.repo.toLowerCase();
  let headPushedAt: string | null = null;
  if (sameRepo) {
    const acts = await gh
      .request("GET", `/repos/${cfg.repo}/activity?ref=${encodeURIComponent(`refs/heads/${pull.head.ref}`)}&per_page=30`, undefined, z.array(RepoActivitySchema))
      .catch(() => []);
    headPushedAt = headPushTime(acts, pull.head.ref, sha);
  }
  const { events, complete } = await shipEvents(gh, cfg.repo, n);
  const needsAttestation = cfg.alwaysRequireAttestation || events.some((e) => e.action === "labeled" && e.viaApp !== false);
  let attestation: AttestationStatus = { status: "none" };
  // Allowlist: only the ship page's RP ID (ADR-0025 §4). Any other configured value counts no attestation.
  if (needsAttestation && cfg.passkeys.length > 0 && cfg.rpId === DEFAULT_RP_ID) {
    attestation = await attestationStatus(await ownerAttestations(gh, cfg, n), { repo: cfg.repo, pr: n, sha, rpId: cfg.rpId, passkeys: cfg.passkeys });
  }
  const input: MergePolicyInput = {
    repo: cfg.repo,
    defaultBranch: ctx.defaultBranch,
    ownerIds: cfg.ownerIds,
    appActorIds: ctx.appActorIds,
    factoryBotLogin: cfg.factoryBotLogin,
    requireFactoryBranch: cfg.requireFactoryBranch,
    alwaysRequireVerdict: cfg.alwaysRequireVerdict,
    alwaysRequireAttestation: cfg.alwaysRequireAttestation,
    nowMs: ctx.now(),
    pr: {
      state: pull.state,
      merged: pull.merged,
      draft: pull.draft ?? false,
      mergeable: pull.mergeable,
      mergeableState: pull.mergeable_state,
      headSha: sha,
      headRef: pull.head.ref,
      headRepo: pull.head.repo?.full_name ?? null,
      baseRef: pull.base.ref,
      baseRepo: pull.base.repo.full_name,
      author: pull.user,
      labels: pull.labels.map((l) => l.name),
    },
    headPushedAt,
    origin: await originOf(gh, cfg, pull),
    events,
    eventsComplete: complete,
    attestation,
    verdict: needsAttestation || cfg.alwaysRequireVerdict ? await latestVerdict(gh, cfg, n) : undefined,
    checks: await checksOn(gh, cfg, ctx.ships, sha, pull.base.ref),
    paused: await pauseState(ctx.fetchImpl, cfg.pauseUrl),
  };
  return { input, pull };
}

// ---- writes --------------------------------------------------------------------------------------------------------

class Check {
  private id: number | undefined;
  constructor(
    private readonly gh: GitHubClient,
    private readonly repo: string,
    private readonly sha: string,
  ) {}

  async set(status: "in_progress" | "completed", conclusion: "success" | "failure" | undefined, title: string, summary: string): Promise<void> {
    const body = { status, ...(conclusion ? { conclusion } : {}), output: { title, summary } };
    if (this.id === undefined) {
      const created = await this.gh.request("POST", `/repos/${this.repo}/check-runs`, { name: MERGE_POLICY_CHECK, head_sha: this.sha, ...body }, CheckRun);
      this.id = created.id;
    } else {
      await this.gh.request("PATCH", `/repos/${this.repo}/check-runs/${this.id}`, body, CheckRun);
    }
  }
}

async function removeShipLabel(gh: GitHubClient, repo: string, n: number, why: string): Promise<void> {
  try {
    await gh.request("DELETE", `/repos/${repo}/issues/${n}/labels/${encodeURIComponent(SHIP_LABEL)}`);
  } catch (e) {
    if (!(e instanceof GitHubError && e.status === 404)) throw e;
  }
  await gh.request("POST", `/repos/${repo}/issues/${n}/comments`, { body: `globalhost ship: removed \`${SHIP_LABEL}\`: ${why}.` });
}

const summaryFor = (code: keyof typeof MERGE_POLICY_CODES, sha: string) =>
  `${MERGE_POLICY_CODES[code]}.\n\nHead \`${sha}\`. The policy passes only on an owner's \`${SHIP_LABEL}\` bound to this head (ADR-0015 §10, ADR-0025).`;

// ---- the step ------------------------------------------------------------------------------------------------------

async function eventPr(env: Env): Promise<number | undefined> {
  const path = env.GITHUB_EVENT_PATH;
  if (!path) return undefined;
  try {
    const ev = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    const fromPr = z.object({ pull_request: z.object({ number: z.number().int().positive() }) }).safeParse(ev);
    if (fromPr.success) return fromPr.data.pull_request.number;
    const fromRun = z.object({ workflow_run: z.object({ pull_requests: z.array(z.object({ number: z.number().int().positive() })) }) }).safeParse(ev);
    if (fromRun.success && fromRun.data.workflow_run.pull_requests.length > 0) return fromRun.data.workflow_run.pull_requests[0]!.number;
    const fromInput = z.object({ inputs: z.object({ pr: z.string().regex(/^[1-9][0-9]{0,9}$/) }) }).safeParse(ev);
    if (fromInput.success) return Number(fromInput.data.inputs.pr);
  } catch {
    return undefined;
  }
  return undefined;
}

export async function shipStep(deps: ShipDeps): Promise<ShipOutcome[]> {
  const { env, log } = deps;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  const cfg = readConfig(env);
  if (cfg.rpId !== DEFAULT_RP_ID) log(`ship: passkey-rp-id isn't ${DEFAULT_RP_ID}; no passkey attestation will count (ADR-0025 §4)`);
  const broker = brokerUrl(env);
  if (!broker && !deps.mintToken) {
    // Gated: without the broker there is no merge token, and there is deliberately no other way to get one.
    log("ship: not configured (GLOBALHOST_TOKEN_BROKER_URL is unset); nothing done");
    return [];
  }
  const token = deps.mintToken
    ? await deps.mintToken()
    : await brokerInstallationToken({ url: broker!, job: "merge", expected: MERGE_PERMISSIONS, env, fetchImpl, ...(deps.sleep ? { sleep: deps.sleep } : {}) });
  const gh = new GitHubClient(token, fetchImpl);

  const defaultBranch = (await gh.request("GET", `/repos/${cfg.repo}`, undefined, RepoInfo)).default_branch;
  // Both Apps' bot users: never owners, whatever ID list they might get into.
  const appActorIds: number[] = [];
  for (const slug of [cfg.factoryBotLogin.replace(/\[bot\]$/, ""), cfg.mergeAppSlug]) {
    appActorIds.push((await gh.request("GET", `/users/${encodeURIComponent(`${slug}[bot]`)}`, undefined, BotUser)).id);
  }

  const outcomes: ShipOutcome[] = [];
  const first = await eventPr(env);

  // The owner's ships first: the merge policy never blocks or delays one (ADR-0034 §1).
  const queue: number[] = [];
  if (first !== undefined) queue.push(first);
  const labelled = await gh.request("GET", `/repos/${cfg.repo}/issues?state=open&labels=${encodeURIComponent(SHIP_LABEL)}&sort=created&direction=asc&per_page=50`, undefined, z.array(LabelledIssue));
  for (const i of labelled) if (i.pull_request !== undefined && !queue.includes(i.number)) queue.push(i.number);

  const deadline = now() + cfg.waitMs;
  // The ship workflow's earlier runs on a head (failed, cancelled) aren't checks either: looked up once per step run.
  const ships = new ShipRuns(gh, cfg, shipWorkflowPath(cfg.workflowRef, cfg.repo, defaultBranch), defaultBranch, log);
  for (const n of queue.slice(0, MAX_PRS_PER_RUN)) {
    try {
      outcomes.push(await shipOne(gh, cfg, { defaultBranch, appActorIds, fetchImpl, sleep, now, deadline, log, ships }, n));
    } catch (e) {
      // One PR's failure doesn't stop the sweep. Only the error's kind and an HTTP status are logged.
      const why = e instanceof GitHubError ? `HTTP ${e.status}` : e instanceof z.ZodError ? "unexpected GitHub response" : (e as Error).name;
      log(`ship: #${n}: error (${why}); nothing merged`);
      outcomes.push({ pr: n, sha: null, action: "refuse", code: "error" });
    }
  }

  // Then the merge policy's own decision (ADR-0034), on the factory PRs still open, within its own time budget. Its
  // errors are recorded on the PR as an escalation and logged; they never fail the ship job.
  if (cfg.policyMode !== "off") {
    const runEval = deps.runEval ?? (deps.childEntry ? spawnGuardrailsEval(deps.childEntry) : undefined);
    const decisionDeps: DecisionDeps = {
      readLedger: deps.decisionDeps?.readLedger ?? ledgerReader(env, { fetchImpl }),
      finalDiff: deps.decisionDeps?.finalDiff ?? (runEval ? finalDiffFromGit({ token, runEval }) : async () => ({ ok: false })),
    };
    const reads = {
      checks: (sha: string, base: string) => checksOn(gh, cfg, ships, sha, base),
      paused: () => pauseState(fetchImpl, cfg.pauseUrl),
      // Provenance for the policy's own merge: only the owner's own issue counts, never a start label (ADR-0015 §7).
      origin: (pull: Pick<PullT, "head">) => originOf(gh, cfg, pull, false),
    };
    try {
      const decided = await runMergeDecisions(
        gh,
        { repo: cfg.repo, repoId: cfg.repoId, ownerIds: cfg.ownerIds, factoryBotLogin: cfg.factoryBotLogin, mergeAppSlug: cfg.mergeAppSlug, mode: cfg.policyMode, mergeMethod: cfg.mergeMethod },
        { defaultBranch, appActorIds, reads, deps: decisionDeps, log, now, deadline: now() + POLICY_BUDGET_MS },
        first,
      );
      outcomes.push(...decided.map(fromDecision));
    } catch (e) {
      const why = e instanceof GitHubError ? `HTTP ${e.status}` : e instanceof z.ZodError ? "unexpected GitHub response" : (e as Error).name;
      log(`merge-policy: error (${why}); nothing merged`);
    }
  }
  return outcomes;
}

/** The merge policy's time in one ship run, after the owner's ships: it starts no new PR after this. */
export const POLICY_BUDGET_MS = 4 * 60_000;

function fromDecision(o: DecisionOutcome): ShipOutcome {
  const action: ShipOutcome["action"] =
    o.outcome === "merged" ? "merged" : o.outcome === "merge-failed" ? "merge-failed" : o.outcome === "update-branch" ? "update-branch" : "decision";
  // A policy error is "decision:error", not "error": it's recorded on the PR and never fails the ship job.
  return { pr: o.pr, sha: o.sha, action, code: `decision:${o.outcome === "error" ? "error" : (o.action ?? o.outcome)}` };
}

interface OneCtx {
  ships: ShipRuns;
  defaultBranch: string;
  appActorIds: number[];
  fetchImpl: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  deadline: number;
  log: (line: string) => void;
}

const READY_MUTATION = "mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft headRefOid } } }";
const ReadyAnswer = z.object({
  data: z.object({ markPullRequestReadyForReview: z.object({ pullRequest: z.object({ isDraft: z.boolean(), headRefOid: z.string() }) }) }).nullable().optional(),
  errors: z.array(z.unknown()).optional(),
});

/** Marks a draft ready for review with the merge App's token (Pull requests: write). Fixed-text reasons only. */
async function markReady(gh: GitHubClient, nodeId: string | undefined, sha: string): Promise<"ok" | string> {
  if (!nodeId) return "no node ID";
  let answer: z.infer<typeof ReadyAnswer>;
  try {
    answer = await gh.request("POST", "/graphql", { query: READY_MUTATION, variables: { id: nodeId } }, ReadyAnswer);
  } catch (e) {
    return e instanceof GitHubError ? `HTTP ${e.status}` : "unreadable answer";
  }
  const pr = answer.data?.markPullRequestReadyForReview.pullRequest;
  if ((answer.errors && answer.errors.length > 0) || !pr) return "GraphQL error";
  if (pr.isDraft) return "still a draft";
  if (pr.headRefOid !== sha) return "the head moved";
  return "ok";
}

async function shipOne(gh: GitHubClient, cfg: ShipConfig, ctx: OneCtx, n: number): Promise<ShipOutcome> {
  let check: Check | undefined;
  let checkSha: string | undefined;
  for (;;) {
    const { input, pull } = await gather(gh, cfg, ctx, n);
    const sha = pull.head.sha;
    const d = evaluateMergePolicy(input);
    const short = sha.slice(0, 12);
    if (d.code === "no-ship-label" || d.code === "not-open") {
      ctx.log(`ship: #${n}: ${d.code}; skipped`);
      return { pr: n, sha, action: "skipped", code: d.code };
    }
    // A new head mid-poll gets its own check.
    if (!check || checkSha !== sha) {
      check = new Check(gh, cfg.repo, sha);
      checkSha = sha;
    }
    if (d.action === "wait") {
      if (ctx.now() + POLL_INTERVAL_MS <= ctx.deadline) {
        await check.set("in_progress", undefined, "Waiting", summaryFor(d.code, sha));
        ctx.log(`ship: #${n} at ${short}: waiting (${d.code})`);
        await ctx.sleep(POLL_INTERVAL_MS);
        continue;
      }
      // Never leave it in progress: the next check-completion event runs the policy again.
      await check.set("completed", "failure", "Not yet", `${summaryFor(d.code, sha)}\n\nStopped waiting; the next CI completion or \`${SHIP_LABEL}\` runs this again.`);
      ctx.log(`ship: #${n} at ${short}: stopped waiting (${d.code})`);
      return { pr: n, sha, action: "wait", code: d.code };
    }
    if (d.action === "refuse") {
      await check.set("completed", "failure", "Refused", summaryFor(d.code, sha));
      if (d.clearLabel) await removeShipLabel(gh, cfg.repo, n, MERGE_POLICY_CODES[d.code]);
      ctx.log(`ship: #${n} at ${short}: refused (${d.code})${d.clearLabel ? `; ${SHIP_LABEL} removed` : ""}`);
      return { pr: n, sha, action: "refuse", code: d.code };
    }
    if (d.action === "update-branch") {
      await check.set("completed", "failure", "Updating the branch", summaryFor(d.code, sha));
      await gh.request("PUT", `/repos/${cfg.repo}/pulls/${n}/update-branch`, { expected_head_sha: sha });
      await removeShipLabel(gh, cfg.repo, n, `${MERGE_POLICY_CODES.behind}. Re-apply it once CI is green on the new head`);
      ctx.log(`ship: #${n} at ${short}: behind; branch update requested, ${SHIP_LABEL} removed`);
      return { pr: n, sha, action: "update-branch", code: d.code };
    }
    // Last look before the check passes: if the owner removed factory:ship while this run was reading, stop.
    const labelsNow = await gh.request("GET", `/repos/${cfg.repo}/issues/${n}/labels?per_page=100`, undefined, z.array(z.object({ name: z.string() })));
    if (!labelsNow.some((l) => l.name === SHIP_LABEL)) {
      await check.set("completed", "failure", "Refused", summaryFor("label-removed", sha));
      ctx.log(`ship: #${n} at ${short}: refused (label-removed just before merging)`);
      return { pr: n, sha, action: "refuse", code: "label-removed" };
    }
    // A draft (every factory PR starts as one): the owner's ship, bound to this head, passed every check above, so the
    // merge App marks it ready for review now, right before merging (ADR-0025, amended 2026-12-04). It changes no
    // commit. Checks were already judged, so a check that re-runs on `ready_for_review` can't hold the merge up.
    // Never done for anything but an owner's ship: not by an agent, the MCP server or the policy's own L3 decision.
    if (d.markReady) {
      const ready = await markReady(gh, pull.node_id, sha);
      if (ready !== "ok") {
        await check.set("completed", "failure", "Merge failed", `The PR is a draft and GitHub didn't mark it ready for review (${ready}). Head \`${sha}\`. Re-apply \`${SHIP_LABEL}\` or run the ship workflow to try again.`);
        ctx.log(`ship: #${n} at ${short}: couldn't mark the draft ready (${ready})`);
        return { pr: n, sha, action: "merge-failed", code: "not-ready" };
      }
      ctx.log(`ship: #${n} at ${short}: draft marked ready for review (owner's ship)`);
    }
    // merge: first the ship record (the release observer tells an owner's ship from the policy's own merge by it,
    // ADR-0034 §7; without it, no merge), then the check passes on this head only, and the merge is pinned to it.
    await gh.request(
      "POST",
      `/repos/${cfg.repo}/check-runs`,
      {
        name: MERGE_DECISION_CHECK,
        head_sha: sha,
        external_id: shipExternalId(sha),
        status: "completed",
        conclusion: "neutral",
        output: { title: "Owner ship", summary: `An owner's \`${SHIP_LABEL}\` is merging head \`${sha}\` (ADR-0025).` },
      },
      z.object({ id: z.number().int() }),
    );
    await check.set("completed", "success", "Owner ship on this head", summaryFor("ok", sha));
    try {
      await gh.request("PUT", `/repos/${cfg.repo}/pulls/${n}/merge`, { sha, merge_method: cfg.mergeMethod });
    } catch (e) {
      // Leave nothing passing behind on a head that didn't merge.
      await check.set("completed", "failure", "Merge failed", `GitHub refused the merge${e instanceof GitHubError ? ` (HTTP ${e.status})` : ""}. Head \`${sha}\`.`);
      ctx.log(`ship: #${n} at ${short}: merge failed${e instanceof GitHubError ? ` (HTTP ${e.status})` : ""}`);
      return { pr: n, sha, action: "merge-failed", code: e instanceof GitHubError ? `http-${e.status}` : "error" };
    }
    ctx.log(`ship: #${n}: merged ${short}${d.viaApp ? " (ship confirmed with the owner's passkey)" : ""}`);
    return { pr: n, sha, action: "merged", code: "ok" };
  }
}
