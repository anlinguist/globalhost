// `globalhost dispatch tests-first` (P2-02, ADR-0029): checks that a factory PR's first commit holds only tests that
// fail on the PR's merge base, and that the PR head still has them and passes them. Runs in the installed
// `globalhost-tests-first.yml` job, which has no secrets, no environment and a `contents: read` token it never hands
// to this step: the commands it runs are agent-written code.
//
// What is trusted: factory.yaml and the profiles' detection are read at the PR's base commit (the default branch, where
// agents can't change factory.yaml or workflows); the history is read with git before any PR code runs; the verdict
// comes from exit codes this process sees. What isn't: the test files, the implementation, and every path and log line
// they produce. Reports are fixed text plus safePath'd paths (core: tests-first.ts). The test command is the text the
// profile resolved at the base, so the head can't redefine it; and every file the profile says decides what that text
// runs (runnerFiles: runner config, scripts it calls, manifests, lockfiles) must be identical at the merge base and the
// head, checked from the trees before any PR code runs, or the check fails closed (`runner-changed`). What stays the
// head's is the tests and the implementation they import.
//
// It reports and doesn't block (ADR-0029). Amended 2026-12-04: this job has no write token, so it hands its report to the
// workflow's report job (`report=<json>` in GITHUB_OUTPUT, core testsFirstOutput), which posts `globalhost/tests-first`
// as success or neutral (tests-first-report-step.ts). Its own exit code still says pass (0) or not (1) for older
// workflows whose job is the check; the current template marks the step continue-on-error.
import { spawn } from "node:child_process";
import { mkdtemp, stat, appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, relative, resolve, isAbsolute } from "node:path";
import {
  changedRunnerFiles,
  classifyFirstCommit,
  COMMIT_SHA,
  judgeTestsFirst,
  MAX_TESTS_FIRST_COMMITS,
  parseFactoryYaml,
  renderTestsFirstReport,
  TESTS_FIRST_OUTPUT,
  TESTS_FIRST_PHASES,
  testsFirstAnnotation,
  testsFirstOutput,
  testsFirstPassed,
  validateFactoryConfig,
  type CommitChange,
  type FirstCommit,
  type PartPhases,
  type PhaseOutcome,
  type Profile,
  type Registry,
  type RepoSnapshot,
  type TestsFirstCode,
  type TestsFirstPart,
  type TestsFirstPhase,
  type TestsFirstReport,
  type TestsFirstSpec,
} from "@globalhost/core";
import { git, removeTemp } from "@globalhost/runner";
import type { Env } from "./dispatch.js";
import { MAX_SNAPSHOT_FILE_BYTES } from "./profile-settings.js";

/** Default and bounds for each install or test command's time limit, in minutes. */
export const TESTS_FIRST_DEFAULT_PHASE_MINUTES = 15;
export const TESTS_FIRST_MAX_PHASE_MINUTES = 60;
/**
 * Default and bounds for the whole check, in minutes. Set below the job's timeout-minutes, so a slow suite ends as a
 * reported `timeout` rather than a cancelled job with no summary.
 */
export const TESTS_FIRST_DEFAULT_TOTAL_MINUTES = 80;
export const TESTS_FIRST_MAX_TOTAL_MINUTES = 330;

export type CommandResult = "ok" | "failed" | "timeout";

export interface RunCommandOptions {
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
}

export interface TestsFirstDeps {
  env: Env;
  log: (line: string) => void;
  registry: Registry;
  profiles: readonly Profile[];
  /** Test seam; defaults to `bash -c` in its own process group, output to stderr. */
  runCommand?: (command: string, opts: RunCommandOptions) => Promise<CommandResult>;
  /** Test seam for the overall deadline; defaults to Date.now. */
  now?: () => number;
}

export interface TestsFirstOutcome {
  report: TestsFirstReport;
  /** Markdown, as written to the job summary. */
  summary: string;
}

/** A factory.yaml part, with what its profile said at the PR base; no spec means the check can't run it. */
interface RunnablePart extends TestsFirstPart {
  spec: TestsFirstSpec | undefined;
}

/** A refusal before any phase ran: the history couldn't be read. Its message is fixed text. */
class HistoryError extends Error {
  constructor() {
    super("the PR's commits couldn't be read");
    this.name = "HistoryError";
  }
}

const readGit = async (cwd: string, args: string[]): Promise<string> => {
  try {
    return await git(args, { cwd });
  } catch {
    throw new HistoryError();
  }
};

/** A RepoSnapshot of one commit from the local clone; files over MAX_SNAPSHOT_FILE_BYTES read as absent. */
export async function gitSnapshot(repoDir: string, sha: string): Promise<RepoSnapshot> {
  const listing = await readGit(repoDir, ["ls-tree", "-r", "-z", "-l", sha]);
  const sizes = new Map<string, number>();
  for (const entry of listing.split("\0")) {
    const tab = entry.indexOf("\t");
    if (tab < 0) continue;
    const [, type, , size] = entry.slice(0, tab).split(/ +/);
    if (type === "blob") sizes.set(entry.slice(tab + 1), Number(size));
  }
  return {
    files: [...sizes.keys()],
    readFile: async (path) => {
      const size = sizes.get(path);
      if (size === undefined || !(size <= MAX_SNAPSHOT_FILE_BYTES)) return undefined;
      try {
        return await git(["cat-file", "blob", `${sha}:${path}`], { cwd: repoDir });
      } catch {
        return undefined;
      }
    },
  };
}

/** The first-parent commits on `head` that `base` can't reach, oldest first. Throws HistoryError past the cap. */
export async function prCommits(repoDir: string, base: string, head: string): Promise<string[]> {
  const out = await readGit(repoDir, ["rev-list", "--first-parent", "--reverse", `--max-count=${MAX_TESTS_FIRST_COMMITS + 1}`, `${base}..${head}`]);
  const shas = out.split("\n").filter((l) => l !== "");
  if (shas.length > MAX_TESTS_FIRST_COMMITS || shas.some((s) => !COMMIT_SHA.test(s))) throw new HistoryError();
  return shas;
}

/** A commit's parent count and its changes against its first parent, without rename detection. */
export async function readFirstCommit(repoDir: string, sha: string): Promise<{ commit: FirstCommit; parent: string | undefined }> {
  const parents = (await readGit(repoDir, ["rev-list", "--parents", "-n", "1", sha])).trim().split(" ").slice(1);
  const parent = parents[0];
  if (parents.length !== 1 || !parent) return { commit: { parents: parents.length, changes: [] }, parent };
  const raw = await readGit(repoDir, ["diff-tree", "-r", "-z", "--no-commit-id", "--no-renames", "--name-status", parent, sha]);
  const fields = raw.split("\0");
  if (fields.at(-1) === "") fields.pop();
  if (fields.length % 2 !== 0) throw new HistoryError();
  const changes: CommitChange[] = [];
  for (let i = 0; i < fields.length; i += 2) changes.push({ status: fields[i]!, path: fields[i + 1]! });
  return { commit: { parents: 1, changes }, parent };
}

/** Reads and validates factory.yaml at `sha`. */
async function readConfig(repoDir: string, sha: string, registry: Registry) {
  const text = await readGit(repoDir, ["show", `${sha}:factory.yaml`]);
  const parsed = parseFactoryYaml(Buffer.from(text, "utf8"));
  if (!parsed.ok) throw new Error(`factory.yaml: ${parsed.errors.map((e) => `${e.path} ${e.code}`).join("; ")}`);
  const result = validateFactoryConfig(parsed.value, registry);
  if (!result.ok) throw new Error(`factory.yaml: ${result.errors.map((e) => `${e.path || "(root)"} ${e.code}`).join("; ")}`);
  return result.config;
}

/** Every part, in factory.yaml order, with its tests-first spec (if its profile has one) detected at `sha`. */
async function runnableParts(repoDir: string, sha: string, deps: TestsFirstDeps): Promise<RunnablePart[]> {
  const config = await readConfig(repoDir, sha, deps.registry);
  const byId = new Map(deps.profiles.map((p) => [p.id, p]));
  const snapshot = await gitSnapshot(repoDir, sha);
  const parts: RunnablePart[] = [];
  for (const [name, part] of Object.entries(config.parts)) {
    const profile = byId.get(part.profile);
    if (!profile) throw new Error(`parts.${name}: profile ${part.profile} is not registered`);
    const spec = profile.testsFirst
      ? profile.testsFirst({ name, path: part.path, config: part.config, detection: await profile.detect(snapshot, part.path) })
      : undefined;
    parts.push({ name, path: part.path, testGlobs: spec?.testGlobs, spec });
  }
  return parts;
}

/** `bash -c` in its own process group, so a timeout kills everything it started. Output goes to stderr. */
export function runShell(command: string, opts: RunCommandOptions): Promise<CommandResult> {
  return new Promise((resolve) => {
    const child = spawn("bash", ["-c", command], { cwd: opts.cwd, env: opts.env, stdio: ["ignore", 2, 2], detached: true });
    let timedOut = false;
    const killGroup = () => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, opts.timeoutMs);
    child.on("error", () => {
      clearTimeout(timer);
      resolve("failed");
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      // Leftover background processes (a dev server a test forgot) don't outlive the phase.
      killGroup();
      resolve(timedOut ? "timeout" : code === 0 ? "ok" : "failed");
    });
  });
}

/**
 * The commands' environment: no GitHub, runner or factory variables, only what a test run needs. `binDirs` (absolute)
 * go first on PATH. The profile's `extra` goes first, so it can't replace PATH or the other variables set here.
 */
export function commandEnv(env: Env, extra: Record<string, string> = {}, binDirs: readonly string[] = []): Record<string, string> {
  const out: Record<string, string> = { CI: "true" };
  const path = [...binDirs, env.GLOBALHOST_PRODUCT_PATH || env.PATH].filter((p) => p).join(delimiter);
  if (path) out.PATH = path;
  for (const key of ["HOME", "LANG", "LC_ALL", "TMPDIR", "TZ"]) {
    const value = env[key];
    if (value) out[key] = value;
  }
  return { ...extra, ...out };
}

const minutes = (name: string, raw: string | undefined, fallback: number, max: number): number => {
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > max) throw new Error(`${name} must be a whole number from 1 to ${max}`);
  return n;
};

export const phaseMinutes = (raw: string | undefined): number =>
  minutes("GLOBALHOST_TESTS_FIRST_PHASE_MINUTES", raw, TESTS_FIRST_DEFAULT_PHASE_MINUTES, TESTS_FIRST_MAX_PHASE_MINUTES);

export const totalMinutes = (raw: string | undefined): number =>
  minutes("GLOBALHOST_TESTS_FIRST_TOTAL_MINUTES", raw, TESTS_FIRST_DEFAULT_TOTAL_MINUTES, TESTS_FIRST_MAX_TOTAL_MINUTES);

const PHASE_COMMIT: Record<TestsFirstPhase, "mergeBase" | "head"> = { "tests-on-base": "mergeBase", base: "mergeBase", head: "head" };

/** Paths per git invocation when overlaying the first commit's tests, well under any argv limit. */
const PATHS_PER_GIT_CALL = 200;

const chunks = <T>(items: readonly T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
};

/** The merge base of the PR base and head: what the PR merges into, and where its tests must fail. */
export async function prMergeBase(repoDir: string, base: string, head: string): Promise<string> {
  const sha = (await readGit(repoDir, ["merge-base", base, head])).trim();
  if (!COMMIT_SHA.test(sha)) throw new HistoryError();
  return sha;
}

/** Files of `sha`'s tree among `paths` that are missing. Reads the tree, so no PR code runs. */
export async function missingAt(repoDir: string, sha: string, paths: readonly string[]): Promise<string[]> {
  const listing = await readGit(repoDir, ["ls-tree", "-r", "-z", "--name-only", sha]);
  const present = new Set(listing.split("\0"));
  return paths.filter((p) => !present.has(p));
}

/** Every file of `sha`'s tree with its mode and object id, so two trees compare without reading any content. */
export async function treeIds(repoDir: string, sha: string): Promise<Map<string, string>> {
  const listing = await readGit(repoDir, ["ls-tree", "-r", "-z", "--full-tree", sha]);
  const ids = new Map<string, string>();
  for (const entry of listing.split("\0")) {
    const tab = entry.indexOf("\t");
    if (tab < 0) continue;
    const [mode, , oid] = entry.slice(0, tab).split(" ");
    ids.set(entry.slice(tab + 1), `${mode} ${oid}`);
  }
  return ids;
}

/**
 * Applies only the first commit's test changes to the worktree's (clean) checkout: its added and modified test files
 * as they are in the first commit, and its deleted test files removed. Literal pathspecs, since the paths are
 * agent-written (a leading `:` would otherwise be pathspec magic).
 */
async function overlayTests(work: string, first: string, testFiles: readonly string[], deleted: readonly string[]): Promise<void> {
  for (const batch of chunks(testFiles, PATHS_PER_GIT_CALL)) await readGit(work, ["--literal-pathspecs", "checkout", first, "--", ...batch]);
  for (const batch of chunks(deleted, PATHS_PER_GIT_CALL)) {
    await readGit(work, ["--literal-pathspecs", "rm", "-q", "-r", "--ignore-unmatch", "--", ...batch]);
  }
}

/** Runs the check and writes the job summary. The caller turns `report.code` into the exit code. */
export async function testsFirstStep(deps: TestsFirstDeps): Promise<TestsFirstOutcome> {
  const { env, log } = deps;
  const repoDir = env.GITHUB_WORKSPACE ?? "";
  const prBase = env.GLOBALHOST_PR_BASE_SHA ?? "";
  const head = env.GLOBALHOST_PR_HEAD_SHA ?? "";
  if (!repoDir) throw new Error("GITHUB_WORKSPACE is not set");
  if (!COMMIT_SHA.test(prBase) || !COMMIT_SHA.test(head)) throw new Error("GLOBALHOST_PR_BASE_SHA and GLOBALHOST_PR_HEAD_SHA must be commit SHAs");
  const phaseMs = phaseMinutes(env.GLOBALHOST_TESTS_FIRST_PHASE_MINUTES) * 60_000;
  const now = deps.now ?? Date.now;
  const deadline = now() + totalMinutes(env.GLOBALHOST_TESTS_FIRST_TOTAL_MINUTES) * 60_000;
  const timing: Timing = { phaseMs, deadline, now };
  const run = deps.runCommand ?? runShell;

  const finish = async (report: TestsFirstReport): Promise<TestsFirstOutcome> => {
    const summary = renderTestsFirstReport(report);
    if (env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY, summary);
    // For the report job: one line of JSON, so no path can start another output.
    if (env.GITHUB_OUTPUT) await appendFile(env.GITHUB_OUTPUT, `${TESTS_FIRST_OUTPUT}=${testsFirstOutput(report)}\n`);
    // Workflow-command annotation: fixed text only, so nothing agent-written can inject another command. A finding is a
    // warning: the check reports and doesn't block.
    log(`${testsFirstPassed(report.code) ? "::notice" : "::warning"} title=tests-first::${testsFirstAnnotation(report.code)}`);
    return { report, summary };
  };

  // factory.yaml and detection at the PR base, never the head: a head can't switch the check off or change its command.
  const parts = await runnableParts(repoDir, prBase, deps);
  if (!parts.some((p) => p.spec)) return finish({ code: "not-applicable" });

  let history: { first: string | undefined; mergeBase: string; classified: ReturnType<typeof classifyFirstCommit> };
  try {
    const first = (await prCommits(repoDir, prBase, head))[0];
    const read = first ? await readFirstCommit(repoDir, first) : undefined;
    history = { first, mergeBase: await prMergeBase(repoDir, prBase, head), classified: classifyFirstCommit(parts, read?.commit) };
  } catch (e) {
    if (e instanceof HistoryError) return finish({ code: "history-unreadable" });
    throw e;
  }
  const { classified } = history;
  if (!classified.ok) return finish(classified.code === "first-commit-not-tests" ? { code: classified.code, paths: classified.paths } : { code: classified.code });
  if (!history.first) return finish({ code: "history-unreadable" });
  const first = history.first;
  const touched = classified.parts;
  log(`tests-first: first commit ${first.slice(0, 12)} adds or changes ${classified.testFiles.length} test file(s) in ${touched.join(", ")}`);

  // Later commits may fix a test, but a head without the first commit's tests passes nothing they asked for.
  try {
    const missing = await missingAt(repoDir, head, classified.testFiles);
    if (missing.length > 0) return finish({ code: "tests-removed-at-head", paths: missing });
  } catch (e) {
    if (e instanceof HistoryError) return finish({ code: "history-unreadable" });
    throw e;
  }

  const toRun = parts.filter((p): p is RunnablePart & { spec: TestsFirstSpec } => touched.includes(p.name) && p.spec !== undefined);

  // The head phase runs the head's tree. Its runner (config, the scripts the command calls, what install puts on PATH)
  // must be the merge base's, or a head could make a failing suite report success: fail closed before any PR code runs.
  try {
    const runnerGlobs = [...new Set(toRun.flatMap((p) => p.spec.runnerFiles))];
    const changed = changedRunnerFiles(runnerGlobs, await treeIds(repoDir, history.mergeBase), await treeIds(repoDir, head));
    if (changed.length > 0) return finish({ code: "runner-changed", paths: changed });
  } catch (e) {
    if (e instanceof HistoryError) return finish({ code: "history-unreadable" });
    throw e;
  }
  const commits = { mergeBase: history.mergeBase, head };
  const results: Record<string, PartPhases> = Object.fromEntries(toRun.map((p) => [p.name, {}]));
  const workRoot = await mkdtemp(join(env.RUNNER_TEMP || tmpdir(), "globalhost-tests-first-"));
  const work = join(workRoot, "tree");
  try {
    await readGit(repoDir, ["worktree", "add", "--detach", work, commits.mergeBase]);
    for (const phase of TESTS_FIRST_PHASES) {
      const sha = commits[PHASE_COMMIT[phase]];
      await readGit(work, ["checkout", "--detach", "--force", sha]);
      await readGit(work, ["clean", "-ffdx", "--quiet"]);
      if (phase === "tests-on-base") await overlayTests(work, first, classified.testFiles, classified.deletedTestFiles);
      for (const part of toRun) {
        results[part.name]![phase] = await runPhase(part, work, env, run, timing);
        log(`tests-first: ${phase} (${sha.slice(0, 12)}), part ${part.name}: ${results[part.name]![phase]}`);
      }
      const judged = judgeTestsFirst(touched, results);
      if (judged) return finish(judged);
    }
    // judgeTestsFirst decides once every phase has a result for every part.
    throw new Error("tests-first: phases ran out without a result");
  } catch (e) {
    if (e instanceof HistoryError) return finish({ code: "history-unreadable" });
    throw e;
  } finally {
    try {
      await git(["worktree", "remove", "--force", work], { cwd: repoDir });
    } catch {
      // Left for the job's teardown; the runner is ephemeral.
    }
    await removeTemp(workRoot, { warn: log });
  }
}

interface Timing {
  /** Each command's own limit. */
  phaseMs: number;
  /** When the whole check must have finished (epoch ms). */
  deadline: number;
  now: () => number;
}

/** Part-relative bin directories as absolute paths, keeping only those inside the worktree. */
function resolveBinDirs(work: string, cwd: string, dirs: readonly string[] = []): string[] {
  return dirs
    .map((d) => resolve(cwd, d))
    .filter((d) => {
      const rel = relative(work, d);
      return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
    });
}

async function runPhase(
  part: RunnablePart & { spec: TestsFirstSpec },
  work: string,
  env: Env,
  run: NonNullable<TestsFirstDeps["runCommand"]>,
  timing: Timing,
): Promise<PhaseOutcome> {
  const cwd = join(work, part.path);
  // The part's directory is a non-test path, so the first commit can't remove it; a head that does fails its tests.
  if (!(await stat(cwd).then((s) => s.isDirectory(), () => false))) return "failed";
  const opts = (): RunCommandOptions | undefined => {
    const left = timing.deadline - timing.now();
    if (left <= 0) return undefined;
    return { cwd, env: commandEnv(env, part.spec.env, resolveBinDirs(work, cwd, part.spec.binDirs)), timeoutMs: Math.min(timing.phaseMs, left) };
  };
  const installOpts = opts();
  if (!installOpts) return "timeout";
  const installed = await run(part.spec.install, installOpts);
  if (installed !== "ok") return installed === "timeout" ? "timeout" : "install-failed";
  const testOpts = opts();
  if (!testOpts) return "timeout";
  const tested = await run(part.spec.test, testOpts);
  return tested === "ok" ? "passed" : tested === "timeout" ? "timeout" : "failed";
}

/** The step's exit code: 0 for a pass or nothing to check, 1 for anything else. */
export const testsFirstExitCode = (code: TestsFirstCode): number => (testsFirstPassed(code) ? 0 : 1);
