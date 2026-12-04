// `globalhost dispatch guardrails` (PLAN P2-03 slice 2, ADR-0015 §8–10, ADR-0028): runs the guardrails engine on a
// factory PR's head and posts the check `globalhost/guardrails` there: success when nothing is left for the owner,
// failure (with fixed text naming each trigger) otherwise. Shadow mode: no ruleset requires it yet.
//
// It runs in the installed `globalhost-guardrails.yml`, from the default branch, on `pull_request_target`. It checks
// out and runs no product-repo code: it fetches the base branch and the PR head into a bare repo (git objects only,
// hooks off) and reads files with `git cat-file`. The engine runs in a child process (guardrails-eval.ts) with a heap
// limit and a hard kill timeout, because profile guardrails parse attacker-written lockfiles; a crash, a kill or a
// malformed answer is a failed check, never a pass. The child gets no token.
//
// `approved:*` labels (ADR-0015 §10): a label clears only its own guardrail, only when an owner (the workflow file's
// IDs that factory.yaml on the default branch also lists; never an App or bot, never a label made through an App)
// applied it after the head's last push, which GitHub's own activity record dates. No label clears an integrity,
// instruction-surface, prod-credential, release-set, immutable, provenance or taint trigger (core CLEARABLE_CLASSES).
//
// Its token is the job's GITHUB_TOKEN (contents, pull requests and issues read; checks write). Logs and posted text
// are fixed text, codes, counts, SHAs and safePath-encoded paths: nothing a PR author wrote, verbatim.
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  APPROVAL_CODES,
  APPROVAL_LABEL_PATTERN,
  CLEARABLE_CLASSES,
  GUARDRAIL_CLASSES,
  GUARDRAILS_CHECK,
  RepoActivitySchema,
  evaluateApproval,
  headPushTime,
  type ApprovalCode,
  type ApprovalEvidence,
  type EntryVerdict,
  type GuardrailEntry,
  type GuardrailReport,
  type LabelEvent,
} from "@globalhost/core";
import { createReviewBundle, removeTemp, type ReviewBundle, type ReviewBundleRequest } from "@globalhost/runner";
import { z } from "zod";
import type { Env } from "./dispatch.js";
import { GitHubClient, GitHubError } from "./github.js";
import { EVAL_FAILURE_CODES, type EvalFailureCode, type EvalInput, type EvalPolicy } from "./guardrails-eval.js";
import { parseOwnerIds } from "./verify-owner-merge.js";

export { GUARDRAILS_CHECK };
/** The child's heap, in MB. A real lockfile at the guardrail's 8 MB cap parses well inside it. */
export const CHILD_HEAP_MB = 1024;
/** The child's wall clock. Past it the child is killed and the check fails. */
export const CHILD_TIMEOUT_MS = 5 * 60_000;
/** The child's answer at most; a report is far smaller (50 paths and 20 subjects per entry). */
export const CHILD_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
/** GitHub's limit on a check run's summary is 65535 characters; stay under it with room for the notice. */
export const MAX_SUMMARY_CHARS = 60_000;
const MAX_EVENT_PAGES = 5;

const REPO_SLUG = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const SLUG = /^[a-z0-9][a-z0-9-]{0,38}$/;
const SHA40 = /^[0-9a-f]{40}$/;
const FACTORY_BRANCH = /^factory\/issue-[1-9][0-9]{0,9}$/;

export interface GuardrailsDeps {
  env: Env;
  log: (line: string) => void;
  fetchImpl?: typeof fetch;
  /** The CLI's entry script, run as `node <entry> dispatch guardrails-eval` for the child. */
  childEntry?: string;
  /** Test seams. */
  runEval?: (input: EvalInput) => Promise<ChildResult>;
  cloneBundle?: (cloneUrl: string, req: ReviewBundleRequest, token?: string) => Promise<ReviewBundle>;
}

export interface GuardrailsOutcome {
  pr: number | null;
  sha: string | null;
  /** posted: the check is on the head with this conclusion. skipped: not a factory PR (or not open). */
  outcome: "posted" | "skipped" | "error";
  conclusion?: "success" | "failure";
  code: string;
}

interface Config {
  repo: string;
  token: string;
  ownerIds: number[];
  botSlugs: string[];
}

function readConfig(env: Env): Config {
  const repo = env.GITHUB_REPOSITORY ?? "";
  if (!REPO_SLUG.test(repo)) throw new Error("guardrails: GITHUB_REPOSITORY is missing or malformed");
  const token = env.GITHUB_TOKEN ?? "";
  if (token === "") throw new Error("guardrails: GITHUB_TOKEN is not set");
  const factorySlug = (env.GLOBALHOST_SHIP_FACTORY_APP_SLUG ?? "").trim();
  if (!SLUG.test(factorySlug)) throw new Error("guardrails: the factory-app-slug input must be the factory App's slug");
  const mergeSlug = (env.GLOBALHOST_MERGE_APP_SLUG ?? "").trim() || "globalhost-merge";
  if (!SLUG.test(mergeSlug)) throw new Error("guardrails: merge-app-slug must be an App slug");
  return { repo, token, ownerIds: parseOwnerIds(env.GLOBALHOST_OWNER_IDS), botSlugs: [...new Set([factorySlug, mergeSlug])] };
}

// ---- the child ----------------------------------------------------------------------------------------------------

export type ChildResult = { kind: "ok"; stdout: string } | { kind: "failed"; code: ChildFailureCode };
export const CHILD_FAILURE_CODES = {
  crashed: "the guardrails process crashed or ran out of memory",
  timeout: "the guardrails process ran past its time limit and was killed",
  "output-too-large": "the guardrails process answered with too much output",
  "spawn-failed": "the guardrails process could not be started",
  "invalid-output": "the guardrails process gave an answer that is not a valid report",
} as const;
export type ChildFailureCode = keyof typeof CHILD_FAILURE_CODES;

/**
 * Runs a command with `input` on stdin and a bounded stdout. A non-zero exit, a signal, the timeout (SIGKILL) or too
 * much output is a failure. stderr is drained and dropped: a crash can print file contents.
 */
export function runChild(
  command: string,
  args: readonly string[],
  input: string,
  opts: { timeoutMs: number; maxOutputBytes: number; env: NodeJS.ProcessEnv },
): Promise<ChildResult> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { env: opts.env, stdio: ["pipe", "pipe", "pipe"] });
    } catch {
      resolve({ kind: "failed", code: "spawn-failed" });
      return;
    }
    const out: Buffer[] = [];
    let size = 0;
    let state: "running" | "timeout" | "output-too-large" | "spawn-failed" = "running";
    const timer = setTimeout(() => {
      if (state === "running") state = "timeout";
      child.kill("SIGKILL");
    }, opts.timeoutMs);
    child.stdout.on("data", (b: Buffer) => {
      size += b.length;
      if (size > opts.maxOutputBytes) {
        if (state === "running") state = "output-too-large";
        child.kill("SIGKILL");
      } else out.push(b);
    });
    child.stderr.on("data", () => undefined);
    child.on("error", () => {
      if (state === "running") state = "spawn-failed";
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (state !== "running") resolve({ kind: "failed", code: state });
      else if (code !== 0 || signal !== null) resolve({ kind: "failed", code: "crashed" });
      else resolve({ kind: "ok", stdout: Buffer.concat(out).toString("utf8") });
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(input);
  });
}

/** The child, as the CLI runs it: a heap limit, a hard kill, and an environment with no token in it. */
export function spawnGuardrailsEval(entry: string): (input: EvalInput, opts?: { timeoutMs?: number }) => Promise<ChildResult> {
  return (input, opts = {}) =>
    runChild(process.execPath, [`--max-old-space-size=${CHILD_HEAP_MB}`, entry, "dispatch", "guardrails-eval"], JSON.stringify(input), {
      // A caller's shorter budget (the merge policy's) kills the child sooner; never later than the usual limit.
      timeoutMs: Math.max(1, Math.min(CHILD_TIMEOUT_MS, opts.timeoutMs ?? CHILD_TIMEOUT_MS)),
      maxOutputBytes: CHILD_MAX_OUTPUT_BYTES,
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
    });
}

// What the child may answer. Its strings are the engine's fixed text or safePath/safeText output, so anything else
// means something went wrong in the child and the answer isn't used.
const SAFE_NAME = z.string().regex(/^[A-Za-z0-9._/+%-]{0,300}(?:\.\.\.)?$/);
const EntrySchema = z.strictObject({
  id: z.string().regex(/^(?:[a-z][a-z0-9-]{0,63}|invalid-guardrail-[0-9]{1,6})$/),
  class: z.enum(GUARDRAIL_CLASSES),
  verdict: z.enum(["pass", "needsApproval", "fail"]),
  reason: z.string().regex(/^[A-Za-z0-9 .,:;()/_=+'?-]{1,400}$/),
  paths: z.array(SAFE_NAME).max(50),
  pathsOmitted: z.number().int().nonnegative(),
  subjects: z.array(SAFE_NAME).max(20),
  subjectsOmitted: z.number().int().nonnegative(),
  approvalLabel: z.string().regex(APPROVAL_LABEL_PATTERN).nullable(),
  approval: z.strictObject({ cleared: z.boolean(), code: z.enum(APPROVAL_CODES) }).nullable(),
});
const OutputSchema = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    report: z.strictObject({ verdict: z.enum(["pass", "needsApproval", "fail"]), entries: z.array(EntrySchema).min(1).max(500) }),
    ownerIds: z.array(z.number().int().positive()).max(50),
    // Read by the merge policy only (ADR-0034); optional so an older child's answer still parses (no policy = can't act).
    policy: z
      .strictObject({ autonomy: z.enum(["L0", "L1", "L2", "L3"]), releaseSafe: z.boolean(), reviewPerPrUsd: z.number().positive().max(50) })
      .optional(),
  }),
  z.strictObject({ ok: z.literal(false), code: z.enum(Object.keys(EVAL_FAILURE_CODES) as [EvalFailureCode, ...EvalFailureCode[]]) }),
]);

export type ParsedEval = { ok: true; report: GuardrailReport; policy: EvalPolicy | null } | { ok: false; code: EvalFailureCode | ChildFailureCode };

/** The label evidence the parent holds itself, and the owner IDs written in the workflow file. */
export type ParentEvidence = Omit<ApprovalEvidence, "ownerIds"> & { workflowOwnerIds: readonly number[] };

/**
 * The child's answer, validated, with every approval and the verdict recomputed here. The child parses
 * attacker-written lockfiles, so its `approval` fields aren't trusted: an approval is evaluated again from the
 * parent's own evidence, only on a clearable class that needs one, against the owner IDs the child reports (those
 * factory.yaml lists) that the workflow file also lists. The child can only narrow the owners, never add one.
 */
export function parseEvalResult(result: ChildResult, evidence: ParentEvidence): ParsedEval {
  if (result.kind === "failed") return { ok: false, code: result.code };
  let parsed: z.infer<typeof OutputSchema>;
  try {
    parsed = OutputSchema.parse(JSON.parse(result.stdout));
  } catch {
    return { ok: false, code: "invalid-output" };
  }
  if (!parsed.ok) return { ok: false, code: parsed.code };
  const { workflowOwnerIds, ...rest } = evidence;
  const workflow = new Set(workflowOwnerIds);
  const ev: ApprovalEvidence = { ...rest, ownerIds: [...new Set(parsed.ownerIds.filter((id) => workflow.has(id)))] };
  const entries: GuardrailEntry[] = parsed.report.entries.map((e) => ({
    ...e,
    approval:
      CLEARABLE_CLASSES.includes(e.class) && e.approvalLabel !== null && e.verdict === "needsApproval"
        ? evaluateApproval({ class: e.class, approvalLabel: e.approvalLabel }, ev)
        : null,
  }));
  return { ok: true, report: { verdict: verdictOf(entries), entries }, policy: parsed.policy ?? null };
}

export function verdictOf(entries: readonly GuardrailEntry[]): EntryVerdict {
  if (entries.some((e) => e.verdict === "fail")) return "fail";
  return entries.some((e) => e.verdict === "needsApproval" && !e.approval?.cleared) ? "needsApproval" : "pass";
}

// ---- rendering ----------------------------------------------------------------------------------------------------

const APPROVAL_TEXT: Record<ApprovalCode, string> = {
  cleared: "cleared",
  "not-clearable": "no label can clear this",
  "invalid-evidence": "the label history or the head's push time could not be read completely, so no label counts",
  "label-absent": "the label is not on the PR",
  "no-event": "no record of who applied the label",
  removed: "the label was removed",
  "not-owner": "the label was not applied by an owner directly (an App, a bot or another account)",
  "before-last-push": "the label was applied before the latest push",
  "wrong-sha": "the label was applied on another head",
};

const code = (s: string) => `\`${s}\``;

function entryLines(e: GuardrailEntry): string[] {
  let state: string;
  if (e.verdict === "fail") state = "**failed**";
  else if (e.approval?.cleared) state = `cleared by ${code(e.approvalLabel!)} on this head`;
  else if (e.approvalLabel !== null && CLEARABLE_CLASSES.includes(e.class)) {
    state = `**needs ${code(e.approvalLabel)} from an owner on this head** (${APPROVAL_TEXT[e.approval?.code ?? "label-absent"]})`;
  } else state = "**needs the owner's ship**; no `approved:*` label clears it";
  const lines = [`- ${code(e.id)} (${e.class}): ${state}. ${e.reason}`];
  const list = (items: string[], omitted: number) => `${items.map(code).join(", ")}${omitted > 0 ? ` and ${omitted} more` : ""}`;
  if (e.paths.length > 0) lines.push(`  - paths: ${list(e.paths, e.pathsOmitted)}`);
  if (e.subjects.length > 0) lines.push(`  - subjects: ${list(e.subjects, e.subjectsOmitted)}`);
  return lines;
}

const FOOTER =
  "Shadow mode: no ruleset requires this check yet, and ship does not wait on it (ADR-0028). An `approved:*` label clears only its own guardrail, only when an owner applies it after the latest push; integrity, instruction-surface, prod-credential, release-set and immutable triggers need the owner's ship (ADR-0015 §10). Paths are percent-encoded; treat them as untrusted.";

/** The check's conclusion, title and summary: fixed text, IDs, classes, codes and encoded paths only. */
export function renderGuardrailCheck(report: GuardrailReport, sha: string): { conclusion: "success" | "failure"; title: string; summary: string } {
  const open = report.entries.filter((e) => e.verdict !== "pass" && !(e.verdict === "needsApproval" && e.approval?.cleared));
  const cleared = report.entries.filter((e) => e.verdict === "needsApproval" && e.approval?.cleared);
  const passed = report.entries.filter((e) => e.verdict === "pass");
  const failed = open.filter((e) => e.verdict === "fail").length;
  const title =
    report.verdict === "pass"
      ? "Nothing needs the owner"
      : report.verdict === "fail"
        ? `${failed} guardrail${failed === 1 ? "" : "s"} failed`
        : `${open.length} guardrail${open.length === 1 ? "" : "s"} need${open.length === 1 ? "s" : ""} the owner`;
  const head = [`Guardrails on head ${code(sha)}: **${report.verdict === "pass" ? "pass" : report.verdict === "fail" ? "fail" : "needs the owner"}**.`, ""];
  const body = [...open, ...cleared].flatMap(entryLines);
  const tail = ["", `Passed: ${passed.length === 0 ? "none" : passed.map((e) => code(e.id)).join(", ")}.`, "", FOOTER];
  let summary = [...head, ...body, ...tail].join("\n");
  if (summary.length > MAX_SUMMARY_CHARS) {
    const kept: string[] = [];
    let used = head.join("\n").length + tail.join("\n").length + 100;
    for (const line of body) {
      if (used + line.length + 1 > MAX_SUMMARY_CHARS) break;
      kept.push(line);
      used += line.length + 1;
    }
    summary = [...head, ...kept, `- (${body.length - kept.length} more lines cut to fit GitHub's limit)`, ...tail].join("\n");
  }
  return { conclusion: report.verdict === "pass" ? "success" : "failure", title, summary };
}

/** Why the step itself couldn't evaluate a head: a closed set, so it is safe to post. */
export const STEP_FAILURE_CODES = {
  "head-moved": "the PR's head moved while it was being evaluated; the new head's run decides",
  "not-default-base": "the PR doesn't target the default branch, whose factory.yaml the guardrails read",
  error: "the guardrails step failed before it could evaluate this head",
} as const;
export type StepFailureCode = keyof typeof STEP_FAILURE_CODES;

export function renderEvalFailure(code_: EvalFailureCode | ChildFailureCode | StepFailureCode, sha: string): { title: string; summary: string } {
  const why = ({ ...EVAL_FAILURE_CODES, ...CHILD_FAILURE_CODES, ...STEP_FAILURE_CODES } as Record<string, string>)[code_] ?? STEP_FAILURE_CODES.error;
  return {
    title: "Guardrails could not run",
    summary: `Guardrails on head ${code(sha)}: **fail**. ${why[0]!.toUpperCase()}${why.slice(1)}. A guardrail that can't run counts as tripped.\n\n${FOOTER}`,
  };
}

// ---- GitHub -------------------------------------------------------------------------------------------------------

const Actor = z.object({ id: z.number().int(), login: z.string(), type: z.string() });
const Pull = z.object({
  number: z.number().int().positive(),
  state: z.string(),
  labels: z.array(z.object({ name: z.string() })),
  head: z.object({ ref: z.string(), sha: z.string(), repo: z.object({ full_name: z.string() }).nullable() }),
  base: z.object({ ref: z.string(), repo: z.object({ full_name: z.string() }) }),
});
type PullT = z.infer<typeof Pull>;
/** `performed_via_github_app`: null is "not through an App"; absent is unknown, which never counts as an owner. */
const IssueEvent = z.object({
  event: z.string(),
  actor: Actor.nullable(),
  created_at: z.string(),
  label: z.object({ name: z.string() }).optional(),
  performed_via_github_app: z.unknown().optional(),
});
const RepoInfo = z.object({ default_branch: z.string().min(1) });
const BotUser = z.object({ id: z.number().int(), type: z.literal("Bot") });
const CheckRun = z.object({ id: z.number().int() });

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
      this.id = (await this.gh.request("POST", `/repos/${this.repo}/check-runs`, { name: GUARDRAILS_CHECK, head_sha: this.sha, ...body }, CheckRun)).id;
    } else {
      await this.gh.request("PATCH", `/repos/${this.repo}/check-runs/${this.id}`, body, CheckRun);
    }
  }
}

async function eventPr(env: Env): Promise<number | undefined> {
  const path = env.GITHUB_EVENT_PATH;
  if (!path) return undefined;
  try {
    const ev = JSON.parse(await readFile(path, "utf8")) as unknown;
    const fromPr = z.object({ pull_request: z.object({ number: z.number().int().positive() }) }).safeParse(ev);
    if (fromPr.success) return fromPr.data.pull_request.number;
    const fromInput = z.object({ inputs: z.object({ pr: z.string().regex(/^[1-9][0-9]{0,9}$/) }) }).safeParse(ev);
    if (fromInput.success) return Number(fromInput.data.inputs.pr);
  } catch {
    return undefined;
  }
  return undefined;
}

/** The repo's own push record for the head: when it became the branch tip. Null when it can't be read. */
async function pushedAt(gh: GitHubClient, repo: string, pull: PullT): Promise<string | null> {
  const acts = await gh
    .request("GET", `/repos/${repo}/activity?ref=${encodeURIComponent(`refs/heads/${pull.head.ref}`)}&per_page=30`, undefined, z.array(RepoActivitySchema))
    .catch(() => []);
  return headPushTime(acts, pull.head.ref, pull.head.sha);
}

/**
 * Label events, bound to heads: an event after the head's push happened on this head (any later push would have moved
 * it, and the run re-reads the head afterwards). Events before it, or with no push time, get no head. A label made
 * through an App, or whose App field is missing, has no actor, so it never counts as an owner's; removals count
 * whoever made them.
 */
export function labelEvents(raw: readonly z.infer<typeof IssueEvent>[], sha: string, lastPushAt: string | null): LabelEvent[] {
  const pushMs = lastPushAt === null ? NaN : Date.parse(lastPushAt);
  const out: LabelEvent[] = [];
  for (const e of raw) {
    if ((e.event !== "labeled" && e.event !== "unlabeled") || e.label === undefined) continue;
    const direct = e.performed_via_github_app === null;
    const atMs = Date.parse(e.created_at);
    out.push({
      action: e.event,
      label: e.label.name,
      actor: direct && e.actor ? { id: e.actor.id, type: e.actor.type, login: e.actor.login } : null,
      at: e.created_at,
      headSha: Number.isFinite(pushMs) && atMs > pushMs ? sha : null,
    });
  }
  return out;
}

async function pagedEvents(gh: GitHubClient, repo: string, n: number): Promise<{ events: z.infer<typeof IssueEvent>[]; complete: boolean }> {
  const events: z.infer<typeof IssueEvent>[] = [];
  for (let page = 1; page <= MAX_EVENT_PAGES; page++) {
    const batch = await gh.request("GET", `/repos/${repo}/issues/${n}/events?per_page=100&page=${page}`, undefined, z.array(IssueEvent));
    events.push(...batch);
    if (batch.length < 100) return { events, complete: true };
  }
  return { events, complete: false };
}

/** Both Apps' bot user IDs. An App that doesn't exist (404) has no bot that could act. */
async function botIds(gh: GitHubClient, slugs: readonly string[]): Promise<number[]> {
  const ids: number[] = [];
  for (const slug of slugs) {
    try {
      ids.push((await gh.request("GET", `/users/${encodeURIComponent(`${slug}[bot]`)}`, undefined, BotUser)).id);
    } catch (e) {
      if (!(e instanceof GitHubError && e.status === 404)) throw e;
    }
  }
  return ids;
}

// ---- the step -----------------------------------------------------------------------------------------------------

export async function guardrailsStep(deps: GuardrailsDeps): Promise<GuardrailsOutcome> {
  const { env, log } = deps;
  const cfg = readConfig(env);
  const gh = new GitHubClient(cfg.token, deps.fetchImpl);
  const n = await eventPr(env);
  if (n === undefined) {
    log("guardrails: no PR in the event; nothing done");
    return { pr: null, sha: null, outcome: "skipped", code: "no-pr" };
  }
  const defaultBranch = (await gh.request("GET", `/repos/${cfg.repo}`, undefined, RepoInfo)).default_branch;
  const pull = await gh.request("GET", `/repos/${cfg.repo}/pulls/${n}`, undefined, Pull);
  const sha = pull.head.sha;
  if (!SHA40.test(sha)) throw new Error("guardrails: the PR's head isn't a SHA");
  const sameRepo = pull.head.repo?.full_name.toLowerCase() === cfg.repo.toLowerCase();
  const skip = (why: string): GuardrailsOutcome => {
    log(`guardrails: #${n}: ${why}; skipped`);
    return { pr: n, sha, outcome: "skipped", code: why };
  };
  if (pull.state !== "open") return skip("not-open");
  if (!sameRepo || !FACTORY_BRANCH.test(pull.head.ref)) return skip("not-a-factory-pr");

  const check = new Check(gh, cfg.repo, sha);
  await check.set("in_progress", undefined, "Evaluating", `Guardrails on head ${code(sha)}: running.`);
  const fail = async (why: Parameters<typeof renderEvalFailure>[0]): Promise<GuardrailsOutcome> => {
    const r = renderEvalFailure(why, sha);
    await check.set("completed", "failure", r.title, r.summary);
    log(`guardrails: #${n} at ${sha.slice(0, 12)}: failure (${why})`);
    return { pr: n, sha, outcome: "posted", conclusion: "failure", code: why };
  };

  let bundle: ReviewBundle | undefined;
  try {
    // The config is read from the default branch, so a PR against another base can't be judged by it.
    if (pull.base.ref !== defaultBranch || pull.base.repo.full_name.toLowerCase() !== cfg.repo.toLowerCase()) return await fail("not-default-base");

    const lastPushAt = await pushedAt(gh, cfg.repo, pull);
    const { events, complete } = await pagedEvents(gh, cfg.repo, n);
    const appActorIds = await botIds(gh, cfg.botSlugs);
    // The labels and the head after the events were read: if the head moved, events after the old push time could
    // belong to the new head, so this run doesn't judge either.
    const now = await gh.request("GET", `/repos/${cfg.repo}/pulls/${n}`, undefined, Pull);
    if (now.head.sha !== sha) return await fail("head-moved");

    bundle = await (deps.cloneBundle ?? createReviewBundle)(`https://github.com/${cfg.repo}.git`, { baseBranch: defaultBranch, pr: n, headSha: sha }, cfg.token);
    const approval = {
      lastPushAt: lastPushAt ?? "",
      appActorIds,
      currentLabels: now.labels.map((l) => l.name),
      events: labelEvents(events, sha, lastPushAt),
      eventsComplete: complete,
    };
    const input: EvalInput = {
      v: 1,
      bareDir: bundle.bareDir,
      baseSha: bundle.baseSha,
      mergeBaseSha: bundle.mergeBaseSha,
      headSha: sha,
      ownerIds: cfg.ownerIds,
      approval,
    };
    const runEval = deps.runEval ?? (deps.childEntry ? spawnGuardrailsEval(deps.childEntry) : undefined);
    if (!runEval) throw new Error("guardrails: no child entry to run the engine in");
    const result = parseEvalResult(await runEval(input), { ...approval, headSha: sha, workflowOwnerIds: cfg.ownerIds });
    if (!result.ok) return await fail(result.code);

    const r = renderGuardrailCheck(result.report, sha);
    await check.set("completed", r.conclusion, r.title, r.summary);
    const open = result.report.entries.filter((e) => e.verdict !== "pass" && !e.approval?.cleared).map((e) => e.id);
    log(`guardrails: #${n} at ${sha.slice(0, 12)}: ${r.conclusion}${open.length > 0 ? ` (${open.join(", ")})` : ""}`);
    return { pr: n, sha, outcome: "posted", conclusion: r.conclusion, code: result.report.verdict };
  } catch (e) {
    // Never leave the check in progress on an error. Only the error's kind and an HTTP status are logged.
    const why = e instanceof GitHubError ? `HTTP ${e.status}` : e instanceof z.ZodError ? "unexpected GitHub response" : (e as Error).name;
    log(`guardrails: #${n}: error (${why})`);
    await fail("error").catch(() => undefined);
    return { pr: n, sha, outcome: "error", code: "error" };
  } finally {
    if (bundle) await removeTemp(join(bundle.bareDir, ".."));
  }
}
