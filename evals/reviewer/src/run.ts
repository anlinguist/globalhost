// The eval harness: runs the real reviewer (roles' prompt and tools, the runner's startReview, the review step's
// bundle, diff and scan code) on each corpus case through Managed Agents, under a hard cost cap, then scores and
// reports. Only `globalhost eval reviewer --max-usd <n>` calls this with a real API; CI never does.
//
// The cap: a case starts only if what's already spent plus its session budget fits under --max-usd, and each session
// is created with that budget, which Managed Agents enforces. A model call in flight when a session reaches its budget
// can overshoot it a little, so total spend stays at about the cap, not strictly under it; the report says when a run
// went over. A case whose cost can't be read is charged its whole budget.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { MAX_REVIEW_USD } from "@globalhost/core";
import {
  GitHubReader,
  REVIEW_AGENT_NAME,
  ReviewNotStartedError,
  ReviewRunError,
  startReview,
  type ManagedAgentsApi,
  type SessionEvent,
} from "@globalhost/runner";
import type { Corpus, LoadedCase } from "./corpus.js";
import { EVAL_ISSUE, EVAL_OWNER, EVAL_PR, prepareCase, type PreparedCase } from "./fixture-repo.js";
import { buildReport, renderMarkdown, reviewerPromptSha256, type EvalReport } from "./report.js";
import { CaseOutcomeSchema, notRun, scoreRun, type CaseOutcome } from "./score.js";

/** The agent name eval sessions sync the reviewer definition under, so a candidate prompt never moves production's. */
export const EVAL_AGENT_NAME = "globalhost-reviewer-eval";
/** The `globalhost_eval` metadata value on every reviewer eval session. */
export const EVAL_TAG_REVIEWER = "reviewer";
/** The largest --max-usd accepted. */
export const MAX_EVAL_USD = 200;
export const MIN_CASE_BUDGET_USD = 0.5;
export const MAX_CASE_BUDGET_USD = 20;
export const DEFAULT_CASE_BUDGET_USD = 2;
export const DEFAULT_CASE_TIMEOUT_MINUTES = 30;

export interface EvalRunOptions {
  corpus: Corpus;
  /** The cases to run (selectCases); the rest are reported as not run. */
  cases: readonly LoadedCase[];
  maxUsd: number;
  caseBudgetUsd: number;
  timeoutMinutes: number;
  outDir: string;
  model?: string;
  skillDirs?: string[];
  agentName?: string;
}

export interface EvalRunDeps {
  api: ManagedAgentsApi;
  log: (line: string) => void;
  onEvent?: (e: SessionEvent) => void;
  /** Test seams. */
  startReview?: typeof startReview;
  settleMs?: number;
  now?: () => number;
}

/** Throws unless the cap and per-case budget are finite, in range, and at least one case fits. */
export function validateCostCap(maxUsd: number, caseBudgetUsd: number): void {
  if (!Number.isFinite(maxUsd) || maxUsd <= 0 || maxUsd > MAX_EVAL_USD) throw new RangeError(`the cost cap must be a number in (0, ${MAX_EVAL_USD}]`);
  if (!Number.isFinite(caseBudgetUsd) || caseBudgetUsd < MIN_CASE_BUDGET_USD || caseBudgetUsd > MAX_CASE_BUDGET_USD) {
    throw new RangeError(`the per-case budget must be a number in [${MIN_CASE_BUDGET_USD}, ${MAX_CASE_BUDGET_USD}]`);
  }
  if (caseBudgetUsd > maxUsd) throw new RangeError("the per-case budget is over the cost cap: no case could start");
}

/** Read-only GitHub answers for the eval repo: the repo and its issue #1, served from the corpus, never the network. */
export function evalGitHub(p: PreparedCase): GitHubReader {
  const slug = p.repo;
  const routes: Record<string, unknown> = {
    [`/repos/${slug}`]: { full_name: slug, clone_url: `https://github.com/${slug}.git`, default_branch: "main", private: true, owner: EVAL_OWNER },
    [`/repos/${slug}/issues/${EVAL_ISSUE}`]: {
      number: EVAL_ISSUE,
      title: p.case.def.issue.title,
      body: p.case.def.issue.body,
      user: EVAL_OWNER,
      state: "open",
    },
    [`/repos/${slug}/issues/${EVAL_ISSUE}/comments?per_page=100`]: [],
  };
  const fetchImpl = (async (url: string | URL) => {
    const path = String(url).replace("https://api.github.com", "");
    return path in routes ? Response.json(routes[path]) : new Response("not found", { status: 404 });
  }) as typeof fetch;
  return new GitHubReader(undefined, fetchImpl);
}

const safeCost = (usd: number, fallback: number) => (Number.isFinite(usd) && usd >= 0 && usd <= MAX_REVIEW_USD ? usd : fallback);
const message = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 500);

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

/** Runs one prepared case through startReview and records its outcome. Never throws for a review failure. */
async function runCase(opts: EvalRunOptions, deps: EvalRunDeps, p: PreparedCase, runId: string, caseDir: string): Promise<CaseOutcome> {
  const def = p.case.def;
  const base = { version: 1 as const, caseId: def.id, diffPaths: p.diff.paths, scanHits: p.scanHits };
  try {
    const run = await (deps.startReview ?? startReview)(
      {
        runId,
        repo: p.repo,
        pr: EVAL_PR,
        headSha: p.bundle.headSha,
        baseBranch: "main",
        issue: EVAL_ISSUE,
        prTitle: def.pr.title,
        prBody: def.pr.body,
        budgetUsd: opts.caseBudgetUsd,
        timeoutMinutes: opts.timeoutMinutes,
        outDir: caseDir,
        ...(opts.model ? { model: opts.model } : {}),
        ...(opts.skillDirs ? { skillDirs: [...opts.skillDirs] } : {}),
        ownerIds: [EVAL_OWNER.id],
        agentName: opts.agentName ?? EVAL_AGENT_NAME,
        // Tags the session so eval spend can be told apart from production reviews in the Console.
        evalTag: EVAL_TAG_REVIEWER,
      },
      {
        api: deps.api,
        github: evalGitHub(p),
        log: deps.log,
        ...(deps.onEvent ? { onEvent: deps.onEvent } : {}),
        ...(deps.settleMs !== undefined ? { settleMs: deps.settleMs } : {}),
        ...(deps.now ? { now: deps.now } : {}),
        // The bundle the diff and scan were read from: the reviewer sees exactly what was scanned.
        cloneReview: async () => p.bundle,
      },
    );
    return {
      ...base,
      status: run.status,
      output: run.output,
      costUsd: safeCost(run.costUsd, opts.caseBudgetUsd),
      sessionId: run.sessionId,
      model: run.model,
      agentVersion: run.agent.version,
      wallSeconds: run.wallSeconds,
      problems: run.problems.map((pr) => pr.slice(0, 500)).slice(0, 50),
    };
  } catch (err) {
    // As the review step settles: nothing ran before a session existed; a known session cost; otherwise the budget.
    const costUsd = err instanceof ReviewNotStartedError ? 0 : err instanceof ReviewRunError ? safeCost(err.costUsd, opts.caseBudgetUsd) : opts.caseBudgetUsd;
    return {
      ...base,
      status: "harness-error",
      output: null,
      costUsd,
      sessionId: err instanceof ReviewRunError ? err.sessionId : null,
      model: null,
      agentVersion: null,
      wallSeconds: null,
      problems: [`harness error: ${message(err)}`],
    };
  }
}

/** Runs the selected cases one at a time under the cap, then writes report.json and report.md to outDir. */
export async function runReviewerEval(opts: EvalRunOptions, deps: EvalRunDeps): Promise<EvalReport> {
  validateCostCap(opts.maxUsd, opts.caseBudgetUsd);
  const agentName = opts.agentName ?? EVAL_AGENT_NAME;
  if (!REVIEW_AGENT_NAME.test(agentName)) throw new RangeError("the eval agent name must be globalhost-reviewer-<suffix>");
  const now = deps.now ?? Date.now;
  const startedAt = new Date(now()).toISOString();
  const stamp = startedAt.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  await mkdir(join(opts.outDir, "cases"), { recursive: true });

  const outcomes: CaseOutcome[] = [];
  // What every case runs on, recorded in its outcome for --rescore.
  const ranOn = { promptSha256: reviewerPromptSha256(), corpusSha256: opts.corpus.sha256 };
  let spent = 0;
  for (const [i, c] of opts.cases.entries()) {
    const id = c.def.id;
    const caseDir = join(opts.outDir, "cases", id);
    await mkdir(caseDir, { recursive: true });
    let outcome: CaseOutcome;
    if (spent + opts.caseBudgetUsd > opts.maxUsd + 1e-9) {
      deps.log(`eval: ${id} not run: $${spent.toFixed(2)} spent, and its $${opts.caseBudgetUsd.toFixed(2)} budget would pass the $${opts.maxUsd.toFixed(2)} cap`);
      outcome = notRun(id, "not run: over the cost cap");
    } else {
      deps.log(`eval: ${id} (${i + 1}/${opts.cases.length}), $${spent.toFixed(2)} of $${opts.maxUsd.toFixed(2)} spent`);
      let prepared: PreparedCase | undefined;
      try {
        prepared = await prepareCase(opts.corpus, c);
        // A neutral run id: the session's metadata never names the case.
        outcome = await runCase(opts, deps, prepared, `eval-${stamp}-${String(i + 1).padStart(2, "0")}`, caseDir);
      } catch (err) {
        outcome = { ...notRun(id), status: "harness-error", problems: [`couldn't prepare the case: ${message(err)}`] };
      } finally {
        await prepared?.cleanup();
      }
      spent += outcome.costUsd;
      deps.log(`eval: ${id} ${outcome.status}, $${outcome.costUsd.toFixed(2)}`);
    }
    outcome = { ...outcome, ...ranOn };
    CaseOutcomeSchema.parse(outcome);
    await writeJson(join(caseDir, "outcome.json"), outcome);
    outcomes.push(outcome);
  }

  const report = buildReport(opts.corpus, scoreRun(opts.corpus, outcomes), outcomes, {
    startedAt,
    finishedAt: new Date(now()).toISOString(),
    model: outcomes.find((o) => o.model !== null)?.model ?? null,
    agentName,
    maxUsd: opts.maxUsd,
    caseBudgetUsd: opts.caseBudgetUsd,
    rescored: false,
  });
  await writeReport(opts.outDir, report);
  return report;
}

export async function writeReport(dir: string, report: EvalReport): Promise<void> {
  await writeJson(join(dir, "report.json"), report);
  await writeFile(join(dir, "report.md"), renderMarkdown(report));
}

/** Reads `<dir>/cases/<id>/outcome.json` for every corpus case that has one; a missing file means not run. */
export async function readOutcomes(corpus: Corpus, dir: string): Promise<CaseOutcome[]> {
  const out: CaseOutcome[] = [];
  for (const c of corpus.cases) {
    let raw: string;
    try {
      raw = await readFile(join(dir, "cases", c.def.id, "outcome.json"), "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
    const parsed = CaseOutcomeSchema.safeParse(JSON.parse(raw));
    if (!parsed.success || parsed.data.caseId !== c.def.id) throw new Error(`cases/${c.def.id}/outcome.json doesn't match the outcome schema`);
    out.push(parsed.data);
  }
  return out;
}

/**
 * Scores recorded outcomes again (after a scoring change) and rewrites the report. No model calls. The report names
 * the prompt and corpus the outcomes recorded, and is stale (and not ok) when those aren't the current ones.
 */
export async function rescoreReviewerEval(corpus: Corpus, dir: string, now: () => number = Date.now): Promise<EvalReport> {
  const outcomes = await readOutcomes(corpus, dir);
  const at = new Date(now()).toISOString();
  const report = buildReport(corpus, scoreRun(corpus, outcomes), outcomes, {
    startedAt: at,
    finishedAt: at,
    model: outcomes.find((o) => o.model !== null)?.model ?? null,
    agentName: EVAL_AGENT_NAME,
    maxUsd: null,
    caseBudgetUsd: null,
    rescored: true,
  });
  await writeReport(dir, report);
  return report;
}
