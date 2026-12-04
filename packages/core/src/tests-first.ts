// Acceptance-tests-first (P2-02, ADR-0029): the builder's first commit on a factory branch holds only tests, and those
// tests fail on the PR's merge base and pass on the PR head. Trusted code checks it, not the agent: the
// installed `globalhost-tests-first.yml` job (no secrets, `contents: read`) runs `globalhost dispatch tests-first`.
//
// This file is the pure part: which commit is "first", whether it touches only test files, and what the phase results
// mean. Running commands is the dispatch step's job. Which files are tests and which command runs them come from each
// part's profile (Profile.testsFirst), so nothing here names a test runner or language.
//
// Everything the history holds is agent-written: paths go out only through safePath, and every message is fixed text.
import { globMatch, scopeGlobToPart } from "./path-policy.js";
import { pathForms, safePath } from "./guardrails.js";

/** The check-run name: the installed workflow's job name. */
export const TESTS_FIRST_CHECK = "globalhost/tests-first";

/** Paths listed in a report; the rest are counted. */
export const MAX_TESTS_FIRST_PATHS = 20;

/** Commits read from a PR's history. A longer first-parent chain is refused as unreadable. */
export const MAX_TESTS_FIRST_COMMITS = 500;

/**
 * What the check found. `pass` and `not-applicable` are green; everything else is red, with its own fixed text.
 * - `not-applicable`: no part's profile has a test command, or the first commit only touches parts without one.
 * - `no-commits`: the PR has no commits of its own.
 * - `first-commit-merge`: the first commit is a merge.
 * - `first-commit-not-tests`: the first commit changes a file that isn't a test file.
 * - `no-tests`: the first commit adds or changes no test file.
 * - `tests-pass-on-base`: the merge base with only the first commit's tests applied still passes the test command.
 * - `base-failing`: the test command already fails on the merge base, so failing tests prove nothing.
 * - `tests-removed-at-head`: a test file the first commit added or changed is gone at the PR head.
 * - `runner-changed`: a file that decides how the tests run (TestsFirstSpec.runnerFiles) differs between the merge base
 *   and the PR head, so the head's result can't be trusted.
 * - `head-fails`: the test command fails on the PR head.
 * - `install-failed`, `timeout`: a phase couldn't run to a result.
 * - `history-unreadable`: the commits couldn't be read or the history is malformed.
 */
export const TESTS_FIRST_CODES = [
  "pass",
  "not-applicable",
  "no-commits",
  "first-commit-merge",
  "first-commit-not-tests",
  "no-tests",
  "tests-pass-on-base",
  "base-failing",
  "tests-removed-at-head",
  "runner-changed",
  "head-fails",
  "install-failed",
  "timeout",
  "history-unreadable",
] as const;
export type TestsFirstCode = (typeof TESTS_FIRST_CODES)[number];

/**
 * The phases, in the order they run: the PR's merge base (`git merge-base <PR base> <head>`, what the PR actually
 * merges into) with only the first commit's test changes applied, the plain merge base, then the PR head. Not the
 * first commit's own parent: a builder could start the first commit from an old commit that predates behaviour already
 * on the default branch, and tests of that behaviour would fail there.
 */
export const TESTS_FIRST_PHASES = ["tests-on-base", "base", "head"] as const;
export type TestsFirstPhase = (typeof TESTS_FIRST_PHASES)[number];

/** One phase's result for one part: the test command's outcome, or why it didn't get one. */
export type PhaseOutcome = "passed" | "failed" | "install-failed" | "timeout";

/** A factory.yaml part: its name and path, and the profile's part-relative test globs if the check can run it. */
export interface TestsFirstPart {
  name: string;
  /** Repo-relative; "." for the root. */
  path: string;
  /** Undefined when the part's profile has no tests-first spec: the check leaves the part's files alone. */
  testGlobs: readonly string[] | undefined;
}

/** One changed path from `git diff-tree --no-renames --name-status`: A, M, D, T (type change) and the rest. */
export interface CommitChange {
  status: string;
  path: string;
}

export interface FirstCommit {
  parents: number;
  changes: readonly CommitChange[];
}

export type FirstCommitClass =
  | { ok: false; code: "no-commits" | "first-commit-merge" | "history-unreadable" | "no-tests" }
  | { ok: false; code: "first-commit-not-tests"; paths: string[] }
  | { ok: false; code: "not-applicable" }
  | {
      ok: true;
      /** Added, modified or type-changed test files: what the merge base gets from the first commit. */
      testFiles: string[];
      /** Test files the first commit deletes; deleted on the merge base too. */
      deletedTestFiles: string[];
      parts: string[];
    };

const depth = (partPath: string) => (partPath === "." ? 0 : partPath.split("/").length);

/**
 * The part a path belongs to: the most specific (deepest) part that contains every form of it (as written, lexically
 * resolved, case- and trailing-dot-folded); factory.yaml order breaks ties. So a nested part's files belong to it, not
 * to a root part listed first. Undefined when no part contains it.
 */
export function owningPart(parts: readonly TestsFirstPart[], path: string): TestsFirstPart | undefined {
  const forms = pathForms(path);
  let best: TestsFirstPart | undefined;
  for (const part of parts) {
    const all = scopeGlobToPart(part.path, "**");
    if (!forms.every((form) => globMatch(all, form))) continue;
    if (!best || depth(part.path) > depth(best.path)) best = part;
  }
  return best;
}

/**
 * A path is a test file of a part only if that part owns it (owningPart), the part is checked, and every form of the
 * path matches one of the part's test globs. So `tests/../src/app.ts` is not a test.
 */
export function testFilePart(parts: readonly TestsFirstPart[], path: string): string | undefined {
  const part = owningPart(parts, path);
  if (!part?.testGlobs) return undefined;
  const globs = part.testGlobs.map((g) => scopeGlobToPart(part.path, g));
  return pathForms(path).every((form) => globs.some((g) => globMatch(g, form))) ? part.name : undefined;
}

/**
 * Classifies the PR's first commit (the oldest on the head's first-parent chain that the PR base can't reach).
 * Undefined `first` means the PR has no commits of its own.
 */
export function classifyFirstCommit(parts: readonly TestsFirstPart[], first: FirstCommit | undefined): FirstCommitClass {
  if (!first) return { ok: false, code: "no-commits" };
  if (first.parents > 1) return { ok: false, code: "first-commit-merge" };
  if (first.parents !== 1) return { ok: false, code: "history-unreadable" };
  const nonTests: string[] = [];
  const tests: string[] = [];
  const deleted: string[] = [];
  const touched = new Set<string>();
  let unchecked = 0;
  for (const change of first.changes) {
    const owner = owningPart(parts, change.path);
    // A part the check can't run (its profile has no test command): its files are out of scope, test or not.
    if (owner && !owner.testGlobs) {
      unchecked += 1;
      continue;
    }
    const part = testFilePart(parts, change.path);
    if (part === undefined) {
      nonTests.push(change.path);
      continue;
    }
    // A deleted test is a test change, but it isn't an acceptance test.
    if (change.status === "D") {
      deleted.push(change.path);
      continue;
    }
    tests.push(change.path);
    touched.add(part);
  }
  if (nonTests.length > 0) return { ok: false, code: "first-commit-not-tests", paths: nonTests };
  if (tests.length === 0) return unchecked > 0 && deleted.length === 0 ? { ok: false, code: "not-applicable" } : { ok: false, code: "no-tests" };
  // Factory.yaml order, so runs and reports are stable.
  return { ok: true, testFiles: tests, deletedTestFiles: deleted, parts: parts.filter((p) => touched.has(p.name)).map((p) => p.name) };
}

/**
 * Runner files (repo-relative globs, TestsFirstSpec.runnerFiles) that differ between two trees, each a map from path to
 * an identity of its content (git's mode and object id). Added, removed and changed files all count. Sorted.
 *
 * A wildcard match among the parts' test files (a fixture named like a manifest, inside a test directory) belongs to the tests, which the
 * head may change anyway, so it doesn't count. A glob with no wildcard names one file on purpose (a config or script the
 * test command names), and always counts, test directory or not.
 */
export function changedRunnerFiles(
  globs: readonly string[],
  base: ReadonlyMap<string, string>,
  head: ReadonlyMap<string, string>,
  parts: readonly TestsFirstPart[] = [],
): string[] {
  if (globs.length === 0) return [];
  const literal = new Set(globs.filter((g) => !/[*?]/.test(g)).map((g) => g.toLowerCase()));
  const isRunner = (path: string) => {
    if (literal.has(path.toLowerCase())) return true;
    return globs.some((g) => globMatch(g, path)) && testFilePart(parts, path) === undefined;
  };
  const out = new Set<string>();
  for (const [path, id] of base) if (isRunner(path) && head.get(path) !== id) out.add(path);
  for (const path of head.keys()) if (!base.has(path) && isRunner(path)) out.add(path);
  return [...out].sort();
}

/** One part's results so far; a phase that didn't run is absent. */
export type PartPhases = Partial<Record<TestsFirstPhase, PhaseOutcome>>;

export interface TestsFirstJudgement {
  code: TestsFirstCode;
  /** The part and phase the code is about, when it is about one. */
  part?: string;
  phase?: TestsFirstPhase;
}

const phaseProblem = (outcome: PhaseOutcome | undefined): "install-failed" | "timeout" | undefined =>
  outcome === "install-failed" || outcome === "timeout" ? outcome : undefined;

/**
 * Judges the phases run so far, in phase order and then part order. Returns `undefined` while the next phase still
 * needs running, so the caller stops at the first result that decides the check:
 * - tests-on-base must fail for every touched part (each part's new tests fail), or it's `tests-pass-on-base`;
 * - base must pass for every touched part, or the failure on the first commit proves nothing (`base-failing`);
 * - head must pass for every touched part.
 */
export function judgeTestsFirst(parts: readonly string[], results: Readonly<Record<string, PartPhases>>): TestsFirstJudgement | undefined {
  const expected: Record<TestsFirstPhase, "passed" | "failed"> = { "tests-on-base": "failed", base: "passed", head: "passed" };
  const wrong: Record<TestsFirstPhase, TestsFirstCode> = { "tests-on-base": "tests-pass-on-base", base: "base-failing", head: "head-fails" };
  for (const phase of TESTS_FIRST_PHASES) {
    for (const part of parts) {
      const outcome = results[part]?.[phase];
      if (outcome === undefined) return undefined;
      const problem = phaseProblem(outcome);
      if (problem) return { code: problem, part, phase };
      if (outcome !== expected[phase]) return { code: wrong[phase], part, phase };
    }
  }
  return { code: "pass" };
}

export const testsFirstPassed = (code: TestsFirstCode): boolean => code === "pass" || code === "not-applicable";

/** Fixed text per code. No part of it comes from the repo. */
export const TESTS_FIRST_MESSAGES: Readonly<Record<TestsFirstCode, string>> = {
  pass: "The first commit holds only tests; they fail on the PR's merge base and pass on the PR head.",
  "not-applicable": "No part this PR's first commit touches has a test command the check can run, so acceptance-tests-first isn't checked.",
  "no-commits": "The PR has no commits of its own.",
  "first-commit-merge": "The PR's first commit is a merge. The first commit must hold only the new failing tests.",
  "first-commit-not-tests": "The PR's first commit changes files that aren't tests. It must hold only the new failing tests; implementation, fixtures outside test directories, config and dependency changes come in later commits.",
  "no-tests": "The PR's first commit adds or changes no test file. It must hold the new failing tests.",
  "tests-pass-on-base": "The first commit's tests pass on the PR's merge base, so they don't test the change. Acceptance tests must fail before the implementation and run under the part's test command.",
  "base-failing": "The test command already fails on the PR's merge base, so the first commit's failing tests prove nothing. Fix the base first.",
  "tests-removed-at-head": "A test file the first commit added or changed is missing at the PR head. Later commits may fix tests but not drop them.",
  "runner-changed": "The PR changes files that decide how the tests run (the test runner's config, a script the test command calls, dependency manifests or lockfiles), so the check can't trust the head's result. Change those in a PR of their own, without the factory.",
  "head-fails": "The test command fails on the PR head.",
  "install-failed": "Installing dependencies failed, so the tests couldn't run.",
  timeout: "A phase ran past its time limit.",
  "history-unreadable": "The PR's commits couldn't be read.",
};

const PHASE_LABEL: Readonly<Record<TestsFirstPhase, string>> = {
  "tests-on-base": "the PR's merge base plus the first commit's tests",
  base: "the PR's merge base",
  head: "the PR head",
};

export interface TestsFirstReport extends TestsFirstJudgement {
  /** Paths the code is about (non-test files in the first commit, tests missing at the head, changed runner files), raw; the renderer makes them safe. */
  paths?: readonly string[];
}

/**
 * The check's job summary, Markdown. Fixed text plus owner-authored part names (factory.yaml keys, a closed
 * character set) and paths through safePath in code spans, at most MAX_TESTS_FIRST_PATHS of them.
 */
export function renderTestsFirstReport(report: TestsFirstReport): string {
  const ok = testsFirstPassed(report.code);
  const lines = [`### ${TESTS_FIRST_CHECK}: ${ok ? "passed" : "failed"} (\`${report.code}\`)`, "", TESTS_FIRST_MESSAGES[report.code]];
  if (report.part !== undefined && report.phase !== undefined) {
    lines.push("", `Part \`${safePath(report.part)}\`, on ${PHASE_LABEL[report.phase]}.`);
  }
  const paths = report.paths ?? [];
  if (paths.length > 0) {
    const all = [...new Set(paths.map(safePath))].sort();
    const shown = all.slice(0, MAX_TESTS_FIRST_PATHS);
    lines.push("", ...shown.map((p) => `- \`${p}\``));
    if (all.length > shown.length) lines.push(`- and ${all.length - shown.length} more`);
  }
  if (!ok) lines.push("", "This check reports; it doesn't block merging (ADR-0029).");
  return `${lines.join("\n")}\n`;
}

/** A one-line annotation: fixed text and the code only. */
export function testsFirstAnnotation(code: TestsFirstCode): string {
  return `${TESTS_FIRST_CHECK} ${code}: ${TESTS_FIRST_MESSAGES[code]}`;
}
