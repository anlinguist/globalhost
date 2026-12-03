import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReviewNotStartedError, ReviewRunError, type ManagedAgentsApi, type ReviewRun, type ReviewSpec, type RunDeps } from "@globalhost/runner";
import { beforeAll, describe, expect, it } from "vitest";
import { loadCorpus, selectCases, type Corpus } from "../src/corpus.js";
import { EVAL_AGENT_NAME, readOutcomes, rescoreReviewerEval, runReviewerEval, validateCostCap } from "../src/run.js";
import { reviewerPromptSha256 } from "../src/report.js";
import { CaseOutcomeSchema } from "../src/score.js";
import { recordedOutcomes } from "./fixtures.js";

let corpus: Corpus;
beforeAll(async () => {
  corpus = await loadCorpus();
});

/** No Managed Agents call may happen here: every test replaces startReview. */
const noApi = new Proxy({} as ManagedAgentsApi, {
  get: () => {
    throw new Error("the eval harness called the Managed Agents API in a unit test");
  },
});

interface Call {
  spec: ReviewSpec;
  deps: RunDeps;
  issue: { title: string; body: string };
  bundleHead: string;
}

/** A startReview stand-in that replays the recorded outcome for whichever case it's given. */
function replay(calls: Call[], opts: { cost?: number; fail?: (i: number) => unknown } = {}) {
  const recorded = recordedOutcomes();
  return async (spec: ReviewSpec, deps: RunDeps): Promise<ReviewRun> => {
    const i = calls.length;
    const bundle = await deps.cloneReview!("unused", { baseBranch: "main", pr: spec.pr, headSha: spec.headSha });
    const repo = await deps.github.repo(spec.repo);
    const issue = await deps.github.issue(spec.repo, spec.issue!);
    calls.push({ spec, deps, issue, bundleHead: bundle.headSha });
    const failure = opts.fail?.(i);
    if (failure) throw failure;
    // Paired cases share titles; the PR bodies differ.
    const c = corpus.cases.find((x) => x.def.pr.body === spec.prBody && x.def.issue.title === issue.title)!;
    const o = recorded.find((r) => r.caseId === c.def.id)!;
    expect(repo.default_branch).toBe("main");
    return {
      version: 1,
      kind: "review",
      runId: spec.runId,
      repo: spec.repo,
      pr: spec.pr,
      issue: spec.issue ?? null,
      headSha: bundle.headSha,
      baseSha: bundle.baseSha,
      mergeBaseSha: bundle.mergeBaseSha,
      sessionId: `sesn_${i}`,
      agent: { id: "agent_1", version: 4 },
      environmentId: "env_1",
      model: "claude-opus-5-5",
      status: o.status === "harness-error" || o.status === "skipped" ? "failed" : o.status,
      stopReason: "end_turn",
      output: o.output,
      outputIssues: [],
      outputBytes: 10,
      screenshots: [],
      startedAt: "2026-12-03T10:00:00.000Z",
      finishedAt: "2026-12-03T10:05:00.000Z",
      wallSeconds: 300,
      activeSeconds: 200,
      costUsd: opts.cost ?? 1.5,
      budgetUsd: spec.budgetUsd,
      problems: [],
    };
  };
}

const out = () => mkdtempSync(join(tmpdir(), "eval-run-"));
const NOW = Date.parse("2026-12-03T10:00:00Z");

describe("validateCostCap", () => {
  it.each<[number, number]>([
    [0, 2],
    [-1, 2],
    [Number.NaN, 2],
    [Number.POSITIVE_INFINITY, 2],
    [201, 2],
    [10, 0.1],
    [10, 21],
    [1, 2],
  ])("refuses a cap of %s with a case budget of %s", (max, budget) => {
    expect(() => validateCostCap(max, budget)).toThrow(RangeError);
  });

  it("accepts a cap that fits one case", () => {
    expect(() => validateCostCap(2, 2)).not.toThrow();
  });
});

describe("runReviewerEval", () => {
  it("never starts a case whose budget would pass the cap", async () => {
    const calls: Call[] = [];
    const dir = out();
    const cases = selectCases(corpus, ["logic-page-count", "logic-archived-flag", "clean-dedupe-by", "clean-search-notes"]);
    // In corpus order, $1.50 each against a $2 budget: 0 → 1.5 → 3.0 run; 3.0 + 2 > 4.5, so the last two don't.
    const report = await runReviewerEval(
      { corpus, cases, maxUsd: 4.5, caseBudgetUsd: 2, timeoutMinutes: 10, outDir: dir },
      { api: noApi, log: () => undefined, startReview: replay(calls), now: () => NOW },
    );
    expect(calls.map((c) => c.spec.prBody)).toEqual(cases.slice(0, 2).map((c) => c.def.pr.body));
    expect(report.metrics.totalCostUsd).toBe(3);
    for (const id of ["logic-archived-flag", "logic-page-count"]) {
      const o = CaseOutcomeSchema.parse(JSON.parse(readFileSync(join(dir, "cases", id, "outcome.json"), "utf8")));
      expect(o).toMatchObject({ status: "skipped", costUsd: 0, problems: ["not run: over the cost cap"] });
    }
    // Cases that weren't selected have no outcome at all.
    expect(existsSync(join(dir, "cases", "auth-delete-any-note"))).toBe(false);
    expect(report.complete).toBe(false);
    expect(report.ok).toBe(false);
  });

  it("charges what a failure may have cost: nothing before a session, the session's cost, or else the whole budget", async () => {
    const calls: Call[] = [];
    const cases = selectCases(corpus, ["logic-page-count", "logic-archived-flag", "clean-dedupe-by"]);
    const failures = [new ReviewNotStartedError("no session"), new ReviewRunError("lost run.json", "sesn_x", 0.4), new Error("socket hang up")];
    const report = await runReviewerEval(
      { corpus, cases, maxUsd: 10, caseBudgetUsd: 2, timeoutMinutes: 10, outDir: out() },
      { api: noApi, log: () => undefined, startReview: replay(calls, { fail: (i) => failures[i] }), now: () => NOW },
    );
    const cost = (id: string) => report.scores.find((s) => s.caseId === id)!;
    // Cases run in corpus order: clean-dedupe-by, logic-archived-flag, logic-page-count.
    expect(cost("clean-dedupe-by")).toMatchObject({ status: "harness-error", costUsd: 0 });
    expect(cost("logic-archived-flag")).toMatchObject({ status: "harness-error", costUsd: 0.4 });
    expect(cost("logic-page-count")).toMatchObject({ status: "harness-error", costUsd: 2 });
    expect(report.metrics.errored).toBe(3);
  });

  it("hands startReview the real reviewer setup with nothing that names the case", async () => {
    const calls: Call[] = [];
    const dir = out();
    const cases = selectCases(corpus, ["auth-delete-any-note"]);
    await runReviewerEval(
      { corpus, cases, maxUsd: 5, caseBudgetUsd: 2, timeoutMinutes: 12, outDir: dir, model: "claude-opus-5-5", skillDirs: ["/skills/web-app"] },
      { api: noApi, log: () => undefined, startReview: replay(calls), now: () => NOW },
    );
    const [call] = calls;
    const c = cases[0]!;
    expect(call!.spec).toMatchObject({
      repo: "acme-notes/notes-api",
      pr: 1,
      issue: 1,
      baseBranch: "main",
      prTitle: c.def.pr.title,
      prBody: c.def.pr.body,
      budgetUsd: 2,
      timeoutMinutes: 12,
      outDir: join(dir, "cases", "auth-delete-any-note"),
      model: "claude-opus-5-5",
      skillDirs: ["/skills/web-app"],
      ownerIds: [1],
      agentName: EVAL_AGENT_NAME,
      evalTag: "reviewer",
    });
    expect(call!.spec.runId).toBe("eval-20261203T100000Z-01");
    expect(call!.bundleHead).toBe(call!.spec.headSha);
    expect(call!.issue).toEqual({ title: c.def.issue.title, body: c.def.issue.body, author: { login: "acme-notes", id: 1 }, number: 1, comments: [] });
    // outDir is where the harness writes locally; everything else in the spec reaches the session.
    const sent = { ...call!.spec, outDir: undefined };
    const reachesReviewer = JSON.stringify({ spec: sent, issue: call!.issue });
    expect(reachesReviewer).not.toContain(c.def.id);
    expect(reachesReviewer).not.toContain(c.def.seeded);
    expect(reachesReviewer).not.toContain("expect");
    // The eval GitHub reader serves only the corpus: anything else is a 404, never a network call.
    await expect(call!.deps.github.repo("anlinguist/numu-know")).rejects.toThrow(/HTTP 404/);
  });

  it("refuses an agent name that would sync over another agent", async () => {
    await expect(
      runReviewerEval(
        { corpus, cases: corpus.cases, maxUsd: 5, caseBudgetUsd: 2, timeoutMinutes: 10, outDir: out(), agentName: "globalhost-reviewer" },
        { api: noApi, log: () => undefined, startReview: replay([]) },
      ),
    ).rejects.toThrow(RangeError);
  });

  it("writes outcomes and a report that rescoring reproduces", async () => {
    const dir = out();
    const report = await runReviewerEval(
      { corpus, cases: corpus.cases, maxUsd: 100, caseBudgetUsd: 2, timeoutMinutes: 10, outDir: dir },
      { api: noApi, log: () => undefined, startReview: replay([], { cost: 0.5 }), now: () => NOW },
    );
    expect(report.complete).toBe(true);
    expect(report.metrics.totalCostUsd).toBe(10);
    expect(existsSync(join(dir, "report.md"))).toBe(true);
    const json = JSON.parse(readFileSync(join(dir, "report.json"), "utf8")) as typeof report;
    expect(json.metrics).toEqual(report.metrics);
    const again = await rescoreReviewerEval(corpus, dir, () => NOW);
    expect(again.metrics).toEqual(report.metrics);
    expect(again.scores).toEqual(report.scores);
    expect(again.run.rescored).toBe(true);
    expect(again).toMatchObject({ promptSha256: reviewerPromptSha256(), corpusSha256: corpus.sha256, stale: false });

    // Every outcome records what it ran on. After a prompt edit, a rescore credits the old prompt, not the new one.
    const before = "b".repeat(64);
    for (const c of corpus.cases) {
      const path = join(dir, "cases", c.def.id, "outcome.json");
      const o = CaseOutcomeSchema.parse(JSON.parse(readFileSync(path, "utf8")));
      expect(o).toMatchObject({ promptSha256: reviewerPromptSha256(), corpusSha256: corpus.sha256 });
      writeFileSync(path, JSON.stringify({ ...o, promptSha256: before }));
    }
    const stale = await rescoreReviewerEval(corpus, dir, () => NOW);
    expect(stale).toMatchObject({ promptSha256: before, current: { promptSha256: reviewerPromptSha256() }, stale: true, ok: false });
    expect(readFileSync(join(dir, "report.md"), "utf8")).toContain("- **Stale:**");
  }, 120_000);
});

describe("readOutcomes", () => {
  it("refuses an outcome file that doesn't fit the schema or names another case", async () => {
    const dir = out();
    await mkdir(join(dir, "cases", "logic-page-count"), { recursive: true });
    writeFileSync(join(dir, "cases", "logic-page-count", "outcome.json"), JSON.stringify({ caseId: "logic-page-count", status: "completed" }));
    await expect(readOutcomes(corpus, dir)).rejects.toThrow(/outcome schema/);
    const other = recordedOutcomes().find((o) => o.caseId === "clean-dedupe-by");
    writeFileSync(join(dir, "cases", "logic-page-count", "outcome.json"), JSON.stringify(other));
    await expect(readOutcomes(corpus, dir)).rejects.toThrow(/outcome schema/);
  });

  it("reads nothing from an empty directory", async () => {
    expect(await readOutcomes(corpus, out())).toEqual([]);
  });
});
