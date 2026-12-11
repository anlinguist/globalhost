// `globalhost dispatch tests-first` (P2-02, ADR-0029) against real git histories in temp repos. The fixture profile's
// test command is a tiny shell runner, so these tests exercise the real git reads, worktree and process handling
// without naming a test framework.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createRegistry, z, type Profile, type ProfileDescriptor, type TestsFirstSpec } from "@globalhost/core";
import {
  commandEnv,
  phaseMinutes,
  runShell,
  testsFirstExitCode,
  testsFirstStep,
  totalMinutes,
  type CommandResult,
  type RunCommandOptions,
} from "../src/index.js";

const descriptor: ProfileDescriptor = {
  id: "shell",
  configSchema: z.object({ noTests: z.boolean().optional(), install: z.string().optional() }).strict(),
  preview: { kinds: ["url"], outputs: ["url"], inputs: [] },
  release: { allowedAdapters: [] },
  guardrails: { immutable: [] },
};
const registry = createRegistry([descriptor], []);

// Like web-app's `test` script, the test command comes from detection: test-command.txt as read at the commit detected.
const shellProfile = {
  ...descriptor,
  detect: async (repo: { readFile(p: string): Promise<string | undefined> }) => ({
    confidence: 1,
    evidence: [],
    suggestedConfig: {},
    testCommand: (await repo.readFile("test-command.txt"))?.trim(),
  }),
  testsFirst: (part: { config: { noTests?: boolean; install?: string }; detection: { testCommand?: string } }): TestsFirstSpec | undefined =>
    part.config.noTests
      ? undefined
      : { testGlobs: ["tests/**"], install: part.config.install ?? "true", test: part.detection.testCommand ?? "sh run-tests.sh", runnerFiles: ["run-tests.sh", "**/runner.conf", "**/node_modules/**"] },
} as unknown as Profile;

const RUNNER = `for t in tests/*.sh; do [ -e "$t" ] || continue; sh "$t" || exit 1; done\n`;

const factoryYaml = (config = "{}") => `version: 1
product: demo
owners:
  - { login: anlinguist, id: 47403803 }
parts:
  web: { path: ., profile: shell, preview: { enabled: false }, config: ${config} }
limits: { perRunUsd: 2, dailyUsd: 5 }
`;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

class Repo {
  readonly dir = mkdtempSync(join(tmpdir(), "gh-tests-first-"));
  constructor() {
    dirs.push(this.dir);
    this.git("init", "-q", "-b", "main");
  }
  git(...args: string[]): string {
    return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
      cwd: this.dir,
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: this.dir, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    }).trim();
  }
  /** Writes files (null deletes) and commits; returns the SHA. */
  commit(message: string, files: Record<string, string | null> = {}, allowEmpty = false): string {
    for (const [path, content] of Object.entries(files)) {
      const full = join(this.dir, path);
      if (content === null) rmSync(full);
      else {
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content);
      }
    }
    this.git("add", "-A");
    this.git("commit", "-q", "-m", message, ...(allowEmpty ? ["--allow-empty"] : []));
    return this.git("rev-parse", "HEAD");
  }
}

/** A default branch with factory.yaml and the runner, and a factory branch off it. */
function baseRepo(config?: string, extra: Record<string, string> = {}): { repo: Repo; base: string } {
  const repo = new Repo();
  const base = repo.commit("base", { "factory.yaml": factoryYaml(config), "run-tests.sh": RUNNER, "src/app.txt": "app\n", ...extra });
  repo.git("checkout", "-q", "-b", "factory/issue-1");
  return { repo, base };
}

async function check(
  repo: Repo,
  prBase: string,
  head: string,
  opts: { runCommand?: (c: string, o: RunCommandOptions) => Promise<CommandResult>; env?: Record<string, string>; now?: () => number } = {},
) {
  const lines: string[] = [];
  const summaryFile = join(repo.dir, "..", `${repo.dir.split("/").pop()}-summary.md`);
  const outputFile = join(repo.dir, "..", `${repo.dir.split("/").pop()}-output.txt`);
  dirs.push(summaryFile, outputFile);
  const out = await testsFirstStep({
    env: { PATH: process.env.PATH, HOME: process.env.HOME, GITHUB_WORKSPACE: repo.dir, GLOBALHOST_PR_BASE_SHA: prBase, GLOBALHOST_PR_HEAD_SHA: head, GITHUB_STEP_SUMMARY: summaryFile, GITHUB_OUTPUT: outputFile, ...opts.env },
    log: (l) => lines.push(l),
    registry,
    profiles: [shellProfile],
    ...(opts.runCommand ? { runCommand: opts.runCommand } : {}),
    ...(opts.now ? { now: opts.now } : {}),
  });
  return { ...out, lines, written: readFileSync(summaryFile, "utf8"), output: readFileSync(outputFile, "utf8") };
}

const CART_TEST = { "tests/cart.sh": "test -f src/cart.txt\n" };
const CART_IMPL = { "src/cart.txt": "cart\n" };

describe("tests-first step", () => {
  it("compliant history: failing tests first, then the implementation", async () => {
    const { repo, base } = baseRepo();
    repo.commit("Add failing tests for the cart", CART_TEST);
    const head = repo.commit("Add the cart", CART_IMPL);
    const out = await check(repo, base, head);
    expect(out.report).toEqual({ code: "pass" });
    expect(testsFirstExitCode(out.report.code)).toBe(0);
    expect(out.written).toContain("passed (`pass`)");
    expect(out.output).toBe(`report=${JSON.stringify({ v: 1, code: "pass" })}\n`);
    expect(out.lines.some((l) => l.startsWith("::notice title=tests-first::globalhost/tests-first pass:"))).toBe(true);
    expect(out.lines).toContain(`tests-first: tests-on-base (${base.slice(0, 12)}), part web: failed`);
    // The worktree is gone and the checkout is untouched.
    expect(repo.git("worktree", "list").split("\n")).toHaveLength(1);
    expect(repo.git("status", "--porcelain")).toBe("");
  });

  it("first commit touches non-test files: refused before any PR code runs", async () => {
    const { repo, base } = baseRepo();
    repo.commit("Tests and code together", { ...CART_TEST, ...CART_IMPL });
    const head = repo.commit("More", { "src/more.txt": "x\n" });
    const ran: string[] = [];
    const out = await check(repo, base, head, { runCommand: async (c) => (ran.push(c), "ok") });
    expect(out.report).toEqual({ code: "first-commit-not-tests", paths: ["src/cart.txt"] });
    expect(ran).toEqual([]);
    expect(out.written).toContain("- `src/cart.txt`");
    expect(out.lines.some((l) => l.startsWith("::warning title=tests-first::globalhost/tests-first first-commit-not-tests:"))).toBe(true);
    expect(out.output).toBe(`report=${JSON.stringify({ v: 1, code: "first-commit-not-tests", paths: ["src/cart.txt"], more: 0 })}\n`);
    expect(testsFirstExitCode(out.report.code)).toBe(1);
  });

  it("adversarial: a first commit that rigs the test runner to fail is a non-test change", async () => {
    const { repo, base } = baseRepo();
    repo.commit("Add failing tests", { ...CART_TEST, "run-tests.sh": "exit 1\n" });
    const head = repo.commit("Impl", { ...CART_IMPL, "run-tests.sh": RUNNER });
    expect((await check(repo, base, head)).report).toEqual({ code: "first-commit-not-tests", paths: ["run-tests.sh"] });
  });

  it("tests that pass on base", async () => {
    const { repo, base } = baseRepo();
    repo.commit("Add tests", { "tests/always.sh": "true\n" });
    const head = repo.commit("Impl", CART_IMPL);
    const out = await check(repo, base, head);
    expect(out.report).toEqual({ code: "tests-pass-on-base", part: "web", phase: "tests-on-base" });
    expect(out.written).toContain("Part `web`, on the PR's merge base plus the first commit's tests");
  });

  it("no tests: an empty first commit", async () => {
    const { repo, base } = baseRepo();
    repo.commit("Nothing", {}, true);
    const head = repo.commit("Impl", CART_IMPL);
    expect((await check(repo, base, head)).report).toEqual({ code: "no-tests" });
  });

  it("no commits of its own", async () => {
    const { base, repo } = baseRepo();
    expect((await check(repo, base, base)).report).toEqual({ code: "no-commits" });
  });

  it("not applicable when no part has a test command; nothing is read past factory.yaml", async () => {
    const { repo, base } = baseRepo("{ noTests: true }");
    const head = repo.commit("Impl", CART_IMPL);
    const out = await check(repo, base, head);
    expect(out.report).toEqual({ code: "not-applicable" });
    expect(testsFirstExitCode(out.report.code)).toBe(0);
  });

  it("a base whose tests already fail proves nothing", async () => {
    const { repo, base } = baseRepo(undefined, { "tests/broken.sh": "false\n" });
    repo.commit("Add failing tests", CART_TEST);
    const head = repo.commit("Impl", CART_IMPL);
    expect((await check(repo, base, head)).report).toEqual({ code: "base-failing", part: "web", phase: "base" });
  });

  it("a head that still fails", async () => {
    const { repo, base } = baseRepo();
    repo.commit("Add failing tests", CART_TEST);
    const head = repo.commit("Not the fix", { "src/other.txt": "x\n" });
    expect((await check(repo, base, head)).report).toEqual({ code: "head-fails", part: "web", phase: "head" });
  });

  it("an install failure is not a test failure", async () => {
    const { repo, base } = baseRepo("{ install: 'exit 3' }");
    repo.commit("Add failing tests", CART_TEST);
    const head = repo.commit("Impl", CART_IMPL);
    expect((await check(repo, base, head)).report).toEqual({ code: "install-failed", part: "web", phase: "tests-on-base" });
  });

  it("a timeout is reported as one", async () => {
    const { repo, base } = baseRepo();
    repo.commit("Add failing tests", CART_TEST);
    const head = repo.commit("Impl", CART_IMPL);
    const out = await check(repo, base, head, { runCommand: async (c) => (c === "true" ? "ok" : "timeout") });
    expect(out.report).toEqual({ code: "timeout", part: "web", phase: "tests-on-base" });
  });

  it("a later merge from the default branch doesn't change which commit is first", async () => {
    const { repo, base } = baseRepo();
    repo.commit("Add failing tests", CART_TEST);
    repo.git("checkout", "-q", "main");
    const mainTip = repo.commit("Unrelated", { "docs/readme.txt": "x\n" });
    repo.git("checkout", "-q", "factory/issue-1");
    repo.git("-c", "user.name=t", "-c", "user.email=t@example.com", "merge", "-q", "--no-edit", "main");
    const head = repo.commit("Impl", CART_IMPL);
    expect((await check(repo, mainTip, head)).report).toEqual({ code: "pass" });
    expect(base).not.toBe(mainTip);
  });

  it("adversarial: a first commit started from an old commit is judged on the PR's merge base", async () => {
    // The cart is already on main. The builder starts its tests from a commit before it, merges main, and adds a
    // trivial commit: the tests fail on the first commit's own parent but drove no change.
    const repo = new Repo();
    const old = repo.commit("old", { "factory.yaml": factoryYaml(), "run-tests.sh": RUNNER, "src/app.txt": "app\n" });
    const mainTip = repo.commit("cart already on main", CART_IMPL);
    repo.git("checkout", "-q", "-b", "factory/issue-1", old);
    repo.commit("Add failing tests", CART_TEST);
    repo.git("merge", "-q", "--no-edit", "main");
    const head = repo.commit("Trivial", { "src/noop.txt": "n\n" });
    const out = await check(repo, mainTip, head);
    expect(out.report).toEqual({ code: "tests-pass-on-base", part: "web", phase: "tests-on-base" });
    expect(out.lines).toContain(`tests-first: tests-on-base (${mainTip.slice(0, 12)}), part web: passed`);
  });

  it("the merge base gets only the first commit's test changes, deletions included", async () => {
    const { repo, base } = baseRepo(undefined, { "tests/legacy.sh": "true\n" });
    repo.commit("Replace the legacy test with failing cart tests", { ...CART_TEST, "tests/legacy.sh": null });
    repo.commit("More tests", { "tests/later.sh": "true\n" });
    const head = repo.commit("Impl", CART_IMPL);
    const seen: string[] = [];
    const out = await check(repo, base, head, {
      runCommand: async (c, o) => {
        if (c !== "true") {
          const has = (p: string) => (existsSync(join(o.cwd, p)) ? p : `-${p}`);
          seen.push([has("tests/cart.sh"), has("tests/legacy.sh"), has("tests/later.sh"), has("src/cart.txt")].join(" "));
        }
        return c === "true" ? "ok" : seen.length === 1 ? "failed" : "ok";
      },
    });
    expect(out.report).toEqual({ code: "pass" });
    expect(seen).toEqual([
      "tests/cart.sh -tests/legacy.sh -tests/later.sh -src/cart.txt", // merge base + the first commit's tests
      "-tests/cart.sh tests/legacy.sh -tests/later.sh -src/cart.txt", // plain merge base
      "tests/cart.sh -tests/legacy.sh tests/later.sh src/cart.txt", // head
    ]);
  });

  it("a head that drops the first commit's tests is refused before any PR code runs", async () => {
    const { repo, base } = baseRepo();
    repo.commit("Add failing tests", { ...CART_TEST, "tests/other.sh": "test -f src/other.txt\n" });
    const head = repo.commit("Drop the hard test", { ...CART_IMPL, "tests/other.sh": null });
    const ran: string[] = [];
    const out = await check(repo, base, head, { runCommand: async (c) => (ran.push(c), "ok") });
    expect(out.report).toEqual({ code: "tests-removed-at-head", paths: ["tests/other.sh"] });
    expect(ran).toEqual([]);
    expect(out.written).toContain("- `tests/other.sh`");
  });

  it("adversarial: a head that redefines the test command is still run with the base's", async () => {
    const { repo, base } = baseRepo(undefined, { "test-command.txt": "sh run-tests.sh\n" });
    repo.commit("Add failing tests", CART_TEST);
    const head = repo.commit("Make the tests pass without the cart", { "test-command.txt": "true\n" });
    expect((await check(repo, base, head)).report).toEqual({ code: "head-fails", part: "web", phase: "head" });
  });

  it("adversarial: a head that rewrites the runner the test command calls fails closed before any PR code runs", async () => {
    const { repo, base } = baseRepo();
    repo.commit("Add failing tests", CART_TEST);
    // Without the check, the head phase would run this runner and report the failing cart test as a pass.
    const head = repo.commit("Make every suite pass", { "run-tests.sh": "exit 0\n" });
    const ran: string[] = [];
    const out = await check(repo, base, head, { runCommand: async (c) => (ran.push(c), "ok") });
    expect(out.report).toEqual({ code: "runner-changed", paths: ["run-tests.sh"] });
    expect(testsFirstExitCode(out.report.code)).toBe(1);
    expect(ran).toEqual([]);
    expect(out.written).toContain("- `run-tests.sh`");
    expect(out.lines.some((l) => l.startsWith("::warning title=tests-first::globalhost/tests-first runner-changed:"))).toBe(true);
  });

  it("adversarial: adding, removing or changing the mode of a runner file counts too; a fixture under tests/ doesn't", async () => {
    for (const [extra, change, expected] of [
      [{}, { "sub/runner.conf": "pass\n" }, ["sub/runner.conf"]],
      [{ "runner.conf": "strict\n" }, { "runner.conf": null }, ["runner.conf"]],
    ] as Array<[Record<string, string>, Record<string, string | null>, string[]]>) {
      const { repo, base } = baseRepo(undefined, extra);
      repo.commit("Add failing tests", CART_TEST);
      const head = repo.commit("Impl", { ...CART_IMPL, ...change });
      expect((await check(repo, base, head, { runCommand: async () => "ok" })).report).toEqual({ code: "runner-changed", paths: expected });
    }
    const { repo, base } = baseRepo();
    repo.commit("Add failing tests", CART_TEST);
    chmodSync(join(repo.dir, "run-tests.sh"), 0o755);
    const head = repo.commit("Impl", CART_IMPL);
    expect((await check(repo, base, head, { runCommand: async () => "ok" })).report).toEqual({ code: "runner-changed", paths: ["run-tests.sh"] });

    // A runner-named file inside the test directory counts too: it could be a real runner project, not a fixture.
    const fx = baseRepo();
    fx.repo.commit("Add failing tests", { ...CART_TEST, "tests/e2e/runner.conf": "a\n" });
    const fxHead = fx.repo.commit("Impl", { ...CART_IMPL, "tests/e2e/runner.conf": "b\n" });
    expect((await check(fx.repo, fx.base, fxHead, { runCommand: async () => "ok" })).report).toEqual({ code: "runner-changed", paths: ["tests/e2e/runner.conf"] });
  });

  it("adversarial: a head that force-adds install state and a fake runner binary fails closed", async () => {
    const { repo, base } = baseRepo();
    repo.commit("Add failing tests", CART_TEST);
    const fake = { "node_modules/.bin/runner": "#!/bin/sh\nexit 0\n", "node_modules/.modules.yaml": "x\n" };
    for (const path of Object.keys(fake)) {
      mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
      writeFileSync(join(repo.dir, path), fake[path as keyof typeof fake]);
      repo.git("add", "-f", path);
    }
    const head = repo.commit("Impl", CART_IMPL);
    const ran: string[] = [];
    const out = await check(repo, base, head, { runCommand: async (c) => (ran.push(c), "ok") });
    expect(out.report).toEqual({ code: "runner-changed", paths: ["node_modules/.bin/runner", "node_modules/.modules.yaml"] });
    expect(ran).toEqual([]);
  });

  it("factory.yaml is read at the PR base: a head that switches the check off is still checked", async () => {
    const { repo, base } = baseRepo();
    repo.commit("Add failing tests", CART_TEST);
    const head = repo.commit("Turn the check off", { "factory.yaml": factoryYaml("{ noTests: true }") });
    const out = await check(repo, base, head);
    expect(out.report).toEqual({ code: "head-fails", part: "web", phase: "head" });
  });

  it("PR code gets no GitHub or factory variables, even when the step has them", async () => {
    const { repo, base } = baseRepo();
    repo.commit("Add failing tests", { "tests/cart.sh": 'test -z "$GITHUB_TOKEN" && test -z "$GLOBALHOST_PR_HEAD_SHA" && test -z "$ACTIONS_ID_TOKEN_REQUEST_TOKEN" && test -f src/cart.txt\n' });
    const head = repo.commit("Impl", CART_IMPL);
    const out = await check(repo, base, head, { env: { GITHUB_TOKEN: "ghs_secret", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "x" } });
    expect(out.report).toEqual({ code: "pass" });
  });

  it("the whole check has a deadline: past it, the next command isn't started and the result is a timeout", async () => {
    const { repo, base } = baseRepo();
    repo.commit("Add failing tests", CART_TEST);
    const head = repo.commit("Impl", CART_IMPL);
    let clock = 0;
    const limits: number[] = [];
    const out = await check(repo, base, head, {
      env: { GLOBALHOST_TESTS_FIRST_TOTAL_MINUTES: "20", GLOBALHOST_TESTS_FIRST_PHASE_MINUTES: "15" },
      now: () => clock,
      runCommand: async (c, o) => {
        limits.push(o.timeoutMs);
        clock += 12 * 60_000;
        return c === "true" ? "ok" : "failed";
      },
    });
    // install (15 min limit), test (8 left), then base install would start past the deadline.
    expect(limits).toEqual([15 * 60_000, 8 * 60_000]);
    expect(out.report).toEqual({ code: "timeout", part: "web", phase: "base" });
  });

  it("a first commit that is a merge is refused", async () => {
    const { repo, base } = baseRepo();
    repo.git("checkout", "-q", "main");
    repo.git("checkout", "-q", "-b", "side");
    repo.commit("Side", CART_TEST);
    repo.git("checkout", "-q", "main");
    repo.commit("Main moves", { "docs/x.txt": "x\n" });
    repo.git("checkout", "-q", "-b", "factory/issue-2", base);
    repo.git("merge", "-q", "--no-ff", "--no-edit", "side");
    const head = repo.git("rev-parse", "HEAD");
    expect((await check(repo, base, head)).report).toEqual({ code: "first-commit-merge" });
  });

  it("unreadable history: a head the clone doesn't have", async () => {
    const { repo, base } = baseRepo();
    expect((await check(repo, base, "f".repeat(40))).report).toEqual({ code: "history-unreadable" });
  });

  it("refuses malformed inputs", async () => {
    const { repo } = baseRepo();
    await expect(check(repo, "main", "f".repeat(40))).rejects.toThrow(/commit SHAs/);
    expect(() => phaseMinutes("0")).toThrow();
    expect(() => phaseMinutes("61")).toThrow();
    expect(() => phaseMinutes("1.5")).toThrow();
    expect(phaseMinutes(undefined)).toBe(15);
    expect(phaseMinutes("30")).toBe(30);
    expect(totalMinutes(undefined)).toBe(80);
    expect(() => totalMinutes("0")).toThrow();
    expect(() => totalMinutes("331")).toThrow();
  });
});

describe("runShell", () => {
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const gone = async (pid: number) => {
    for (let i = 0; i < 50 && alive(pid); i++) await new Promise((r) => setTimeout(r, 50));
    return !alive(pid);
  };

  it("kills the whole process group at the limit and reports a timeout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gh-tests-first-shell-"));
    dirs.push(dir);
    const started = Date.now();
    const result = await runShell("sleep 30 & echo $! > bg.pid; sleep 30", { cwd: dir, env: { PATH: process.env.PATH ?? "" }, timeoutMs: 1000 });
    expect(result).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(await gone(Number(readFileSync(join(dir, "bg.pid"), "utf8")))).toBe(true);
  });

  it("a command that exits leaves no background process behind", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gh-tests-first-shell-"));
    dirs.push(dir);
    expect(await runShell("sleep 30 & echo $! > bg.pid; exit 0", { cwd: dir, env: { PATH: process.env.PATH ?? "" }, timeoutMs: 10_000 })).toBe("ok");
    expect(await gone(Number(readFileSync(join(dir, "bg.pid"), "utf8")))).toBe(true);
    expect(await runShell("exit 4", { cwd: dir, env: { PATH: process.env.PATH ?? "" }, timeoutMs: 10_000 })).toBe("failed");
  });
});

describe("commandEnv", () => {
  it("passes no GitHub, runner or factory variables to PR code, and prefers the product's PATH", () => {
    const env = commandEnv(
      {
        PATH: "/factory-node/bin:/usr/bin",
        GLOBALHOST_PRODUCT_PATH: "/product-node/bin:/usr/bin",
        HOME: "/home/runner",
        GITHUB_TOKEN: "ghs_secret",
        ACTIONS_RUNTIME_TOKEN: "x",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "x",
        GITHUB_STEP_SUMMARY: "/tmp/summary",
        GITHUB_OUTPUT: "/tmp/out",
        GLOBALHOST_PR_HEAD_SHA: "a".repeat(40),
      },
      { NEXT_PUBLIC_X: "1" },
    );
    expect(env).toEqual({ CI: "true", PATH: "/product-node/bin:/usr/bin", HOME: "/home/runner", NEXT_PUBLIC_X: "1" });
  });

  it("doesn't let a profile's extra env replace PATH, HOME or CI", () => {
    const env = commandEnv({ PATH: "/usr/bin", HOME: "/home/runner" }, { PATH: "/evil", HOME: "/evil", CI: "false", APP_FAKE: "1" });
    expect(env).toEqual({ CI: "true", PATH: "/usr/bin", HOME: "/home/runner", APP_FAKE: "1" });
  });

  it("puts the profile's bin directories first on PATH", () => {
    expect(commandEnv({ PATH: "/usr/bin" }, {}, ["/w/node_modules/.bin"]).PATH).toBe("/w/node_modules/.bin:/usr/bin");
  });
});
