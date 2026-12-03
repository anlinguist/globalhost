// `globalhost dispatch tests-first` (P2-02, ADR-0027) against real git histories in temp repos. The fixture profile's
// test command is a tiny shell runner, so these tests exercise the real git reads, worktree and process handling
// without naming a test framework.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createRegistry, z, type Profile, type ProfileDescriptor, type TestsFirstSpec } from "@globalhost/core";
import { commandEnv, phaseMinutes, testsFirstExitCode, testsFirstStep, type CommandResult, type RunCommandOptions } from "../src/index.js";

const descriptor: ProfileDescriptor = {
  id: "shell",
  configSchema: z.object({ noTests: z.boolean().optional(), install: z.string().optional() }).strict(),
  preview: { kinds: ["url"], outputs: ["url"], inputs: [] },
  release: { allowedAdapters: [] },
  guardrails: { immutable: [] },
};
const registry = createRegistry([descriptor], []);

const shellProfile = {
  ...descriptor,
  detect: async () => ({ confidence: 1, evidence: [], suggestedConfig: {} }),
  testsFirst: (part: { config: { noTests?: boolean; install?: string } }): TestsFirstSpec | undefined =>
    part.config.noTests ? undefined : { testGlobs: ["tests/**"], install: part.config.install ?? "true", test: "sh run-tests.sh" },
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

async function check(repo: Repo, prBase: string, head: string, opts: { runCommand?: (c: string, o: RunCommandOptions) => Promise<CommandResult>; env?: Record<string, string> } = {}) {
  const lines: string[] = [];
  const summaryFile = join(repo.dir, "..", `${repo.dir.split("/").pop()}-summary.md`);
  dirs.push(summaryFile);
  const out = await testsFirstStep({
    env: { PATH: process.env.PATH, HOME: process.env.HOME, GITHUB_WORKSPACE: repo.dir, GLOBALHOST_PR_BASE_SHA: prBase, GLOBALHOST_PR_HEAD_SHA: head, GITHUB_STEP_SUMMARY: summaryFile, ...opts.env },
    log: (l) => lines.push(l),
    registry,
    profiles: [shellProfile],
    ...(opts.runCommand ? { runCommand: opts.runCommand } : {}),
  });
  return { ...out, lines, written: readFileSync(summaryFile, "utf8") };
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
    expect(out.lines.some((l) => l.startsWith("::notice title=tests-first::globalhost/tests-first pass:"))).toBe(true);
    expect(out.lines).toContain(`tests-first: tests-on-base (${repo.git("rev-parse", "HEAD~1").slice(0, 12)}), part web: failed`);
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
    expect(out.lines.some((l) => l.startsWith("::error title=tests-first::globalhost/tests-first first-commit-not-tests:"))).toBe(true);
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
    expect(out.written).toContain("Part `web`, on the first commit");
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
});
