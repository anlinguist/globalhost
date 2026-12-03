// `globalhost dispatch tests-first` (P2-02, ADR-0027): checks that a factory PR's first commit holds only tests that
// fail on the commit it started from, and that the PR head passes them. Runs in the installed
// `globalhost-tests-first.yml` job, which has no secrets, no environment and a `contents: read` token it never hands
// to this step: the commands it runs are agent-written code.
//
// What is trusted: factory.yaml and the profiles' detection are read at the PR's base commit (the default branch, where
// agents can't change factory.yaml or workflows); the history is read with git before any PR code runs; the verdict
// comes from exit codes this process sees. What isn't: the test files, the implementation, and every path and log line
// they produce. Reports are fixed text plus safePath'd paths (core: tests-first.ts).
//
// It reports and doesn't block (ADR-0027): the job's conclusion is the check, and no ruleset requires it yet.
import { spawn } from "node:child_process";
import { mkdtemp, stat, appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyFirstCommit,
  COMMIT_SHA,
  judgeTestsFirst,
  MAX_TESTS_FIRST_COMMITS,
  parseFactoryYaml,
  renderTestsFirstReport,
  TESTS_FIRST_PHASES,
  testsFirstAnnotation,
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
}

export interface TestsFirstOutcome {
  report: TestsFirstReport;
  /** Markdown, as written to the job summary. */
  summary: string;
}

/** A part the check runs, with what its profile said at the PR base. */
interface RunnablePart extends TestsFirstPart {
  spec: TestsFirstSpec;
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

/** Each part whose profile can run tests-first, in factory.yaml order, detected at `sha`. */
async function runnableParts(repoDir: string, sha: string, deps: TestsFirstDeps): Promise<RunnablePart[]> {
  const config = await readConfig(repoDir, sha, deps.registry);
  const byId = new Map(deps.profiles.map((p) => [p.id, p]));
  const snapshot = await gitSnapshot(repoDir, sha);
  const parts: RunnablePart[] = [];
  for (const [name, part] of Object.entries(config.parts)) {
    const profile = byId.get(part.profile);
    if (!profile) throw new Error(`parts.${name}: profile ${part.profile} is not registered`);
    if (!profile.testsFirst) continue;
    const detection = await profile.detect(snapshot, part.path);
    const spec = profile.testsFirst({ name, path: part.path, config: part.config, detection });
    if (spec) parts.push({ name, path: part.path, testGlobs: spec.testGlobs, spec });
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

/** The commands' environment: no GitHub, runner or factory variables, only what a test run needs. */
export function commandEnv(env: Env, extra: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = { CI: "true" };
  const path = env.GLOBALHOST_PRODUCT_PATH || env.PATH;
  if (path) out.PATH = path;
  for (const key of ["HOME", "LANG", "LC_ALL", "TMPDIR", "TZ"]) {
    const value = env[key];
    if (value) out[key] = value;
  }
  return { ...out, ...extra };
}

export function phaseMinutes(raw: string | undefined): number {
  if (raw === undefined || raw === "") return TESTS_FIRST_DEFAULT_PHASE_MINUTES;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > TESTS_FIRST_MAX_PHASE_MINUTES) {
    throw new Error(`GLOBALHOST_TESTS_FIRST_PHASE_MINUTES must be a whole number from 1 to ${TESTS_FIRST_MAX_PHASE_MINUTES}`);
  }
  return n;
}

const PHASE_COMMIT: Record<TestsFirstPhase, "first" | "base" | "head"> = { "tests-on-base": "first", base: "base", head: "head" };

/** Runs the check and writes the job summary. The caller turns `report.code` into the exit code. */
export async function testsFirstStep(deps: TestsFirstDeps): Promise<TestsFirstOutcome> {
  const { env, log } = deps;
  const repoDir = env.GITHUB_WORKSPACE ?? "";
  const prBase = env.GLOBALHOST_PR_BASE_SHA ?? "";
  const head = env.GLOBALHOST_PR_HEAD_SHA ?? "";
  if (!repoDir) throw new Error("GITHUB_WORKSPACE is not set");
  if (!COMMIT_SHA.test(prBase) || !COMMIT_SHA.test(head)) throw new Error("GLOBALHOST_PR_BASE_SHA and GLOBALHOST_PR_HEAD_SHA must be commit SHAs");
  const timeoutMs = phaseMinutes(env.GLOBALHOST_TESTS_FIRST_PHASE_MINUTES) * 60_000;
  const run = deps.runCommand ?? runShell;

  const finish = async (report: TestsFirstReport): Promise<TestsFirstOutcome> => {
    const summary = renderTestsFirstReport(report);
    if (env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY, summary);
    // Workflow-command annotation: fixed text only, so nothing agent-written can inject another command.
    log(`${testsFirstPassed(report.code) ? "::notice" : "::error"} title=tests-first::${testsFirstAnnotation(report.code)}`);
    return { report, summary };
  };

  const parts = await runnableParts(repoDir, prBase, deps);
  if (parts.length === 0) return finish({ code: "not-applicable" });

  let history: { first: string | undefined; base: string | undefined; classified: ReturnType<typeof classifyFirstCommit> };
  try {
    const first = (await prCommits(repoDir, prBase, head))[0];
    const read = first ? await readFirstCommit(repoDir, first) : undefined;
    history = { first, base: read?.parent, classified: classifyFirstCommit(parts, read?.commit) };
  } catch (e) {
    if (e instanceof HistoryError) return finish({ code: "history-unreadable" });
    throw e;
  }
  const { classified } = history;
  if (!classified.ok) return finish(classified.code === "first-commit-not-tests" ? { code: classified.code, paths: classified.paths } : { code: classified.code });
  if (!history.first || !history.base) return finish({ code: "history-unreadable" });
  const touched = classified.parts;
  log(`tests-first: first commit ${history.first.slice(0, 12)} adds or changes ${classified.testFiles.length} test file(s) in ${touched.join(", ")}`);

  const toRun = parts.filter((p) => touched.includes(p.name));
  const commits = { first: history.first, base: history.base, head };
  const results: Record<string, PartPhases> = Object.fromEntries(toRun.map((p) => [p.name, {}]));
  const workRoot = await mkdtemp(join(env.RUNNER_TEMP || tmpdir(), "globalhost-tests-first-"));
  const work = join(workRoot, "tree");
  try {
    await readGit(repoDir, ["worktree", "add", "--detach", work, commits.first]);
    for (const phase of TESTS_FIRST_PHASES) {
      const sha = commits[PHASE_COMMIT[phase]];
      await readGit(work, ["checkout", "--detach", "--force", sha]);
      await readGit(work, ["clean", "-ffdx", "--quiet"]);
      for (const part of toRun) {
        results[part.name]![phase] = await runPhase(part, join(work, part.path), env, run, timeoutMs);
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

async function runPhase(
  part: RunnablePart,
  cwd: string,
  env: Env,
  run: NonNullable<TestsFirstDeps["runCommand"]>,
  timeoutMs: number,
): Promise<PhaseOutcome> {
  // The part's directory is a non-test path, so the first commit can't remove it; a head that does fails its tests.
  if (!(await stat(cwd).then((s) => s.isDirectory(), () => false))) return "failed";
  const opts = { cwd, env: commandEnv(env, part.spec.env), timeoutMs };
  const installed = await run(part.spec.install, opts);
  if (installed !== "ok") return installed === "timeout" ? "timeout" : "install-failed";
  const tested = await run(part.spec.test, opts);
  return tested === "ok" ? "passed" : tested === "timeout" ? "timeout" : "failed";
}

/** The step's exit code: 0 for a pass or nothing to check, 1 for anything else. */
export const testsFirstExitCode = (code: TestsFirstCode): number => (testsFirstPassed(code) ? 0 : 1);
