// `globalhost dispatch tests-first-report` (P2-02, ADR-0029, amended 2026-12-04): posts the `globalhost/tests-first`
// check for the installed workflow's run job, which runs the PR's code and so holds no write token. This job runs no PR
// code and checks nothing out; its GITHUB_TOKEN has `checks: write` only.
//
// The check reports and doesn't block (ADR-0029 §5), so it's never `failure`: `success` for a pass or nothing to check,
// `neutral` for any finding, and `neutral` with an explanation when the run job left no report (it errored, timed out or
// was cancelled). The report it reads was written in the run job, where PR code ran: core parseTestsFirstOutput checks it
// field by field, and the summary is fixed text plus safePath'd paths, as before.
import { COMMIT_SHA, parseTestsFirstOutput, testsFirstCheckRun, TESTS_FIRST_CHECK, type TestsFirstCheckRun } from "@globalhost/core";
import { z } from "zod";
import type { Env } from "./dispatch.js";
import { GitHubClient } from "./github.js";

export interface TestsFirstReportDeps {
  env: Env;
  log: (line: string) => void;
  fetchImpl?: typeof fetch;
}

export interface TestsFirstReportOutcome {
  sha: string;
  run: TestsFirstCheckRun;
  /** Whether the run job's report was there and well formed. */
  reported: boolean;
}

const REPO = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const RUN_ID = /^[1-9][0-9]{0,19}$/;
const CheckRun = z.object({ id: z.number().int() });

export async function testsFirstReportStep(deps: TestsFirstReportDeps): Promise<TestsFirstReportOutcome> {
  const { env, log } = deps;
  const token = env.GITHUB_TOKEN;
  const repo = env.GITHUB_REPOSITORY ?? "";
  const sha = env.GLOBALHOST_PR_HEAD_SHA ?? "";
  if (!token) throw new Error("GITHUB_TOKEN is not set");
  if (!REPO.test(repo)) throw new Error("GITHUB_REPOSITORY must be owner/name");
  if (!COMMIT_SHA.test(sha)) throw new Error("GLOBALHOST_PR_HEAD_SHA must be a commit SHA");
  const report = parseTestsFirstOutput(env.GLOBALHOST_TESTS_FIRST_REPORT);
  const run = testsFirstCheckRun(report, env.GLOBALHOST_TESTS_FIRST_RESULT);
  // Details: this run, where the run job's log and summary are. Built from the runner's own variables only.
  const runId = env.GITHUB_RUN_ID ?? "";
  const details = RUN_ID.test(runId) ? `https://github.com/${repo}/actions/runs/${runId}` : undefined;
  await new GitHubClient(token, deps.fetchImpl).request(
    "POST",
    `/repos/${repo}/check-runs`,
    {
      name: TESTS_FIRST_CHECK,
      head_sha: sha,
      status: "completed",
      conclusion: run.conclusion,
      ...(details ? { details_url: details } : {}),
      output: { title: run.title, summary: run.summary },
    },
    CheckRun,
  );
  log(`tests-first-report: ${sha.slice(0, 12)}: ${run.conclusion} (${report ? report.code : "no report"})`);
  return { sha, run, reported: report !== undefined };
}
