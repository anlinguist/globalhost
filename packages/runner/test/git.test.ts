import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { GIT_SAFETY_ARGS, git as runnerGit, inspectResultBundle } from "../src/git.js";

const BRANCH = "factory/issue-7";
const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, env, encoding: "utf8" }).trim();

let dir: string;
let work: string;
let bare: string;
let base: string;

function commit(file: string, content: string): string {
  writeFileSync(join(work, file), content);
  git(work, "add", file);
  git(work, "commit", "-q", "-m", `edit ${file}`);
  return git(work, "rev-parse", "HEAD");
}

function bundle(name: string, ...refs: string[]): string {
  const path = join(dir, name);
  git(work, "bundle", "create", "-q", path, ...refs);
  return path;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "runner-git-"));
  work = join(dir, "work");
  git(dir, "init", "-q", "-b", "main", work);
  commit("README.md", "hello\n");
  base = commit("app.ts", "export const x = 1;\n");
  bare = join(dir, "base.git");
  git(dir, "clone", "-q", "--bare", work, bare);
});

describe("inspectResultBundle", () => {
  it("accepts a branch on top of the base and lists what changed", async () => {
    git(work, "checkout", "-q", "-b", BRANCH);
    commit("app.ts", "export const x = 2;\n");
    const head = commit("app.test.ts", "test\n");
    const summary = await inspectResultBundle(bare, bundle("ok.bundle", BRANCH, `^${base}`), base, BRANCH);
    expect(summary).toMatchObject({ branch: BRANCH, headSha: head, commits: 2, filesChanged: ["app.test.ts", "app.ts"] });
    expect(summary.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("lists a file a later commit deleted", async () => {
    git(work, "checkout", "-q", "-b", BRANCH);
    commit(".env", "DUMMY=1\n");
    git(work, "rm", "-q", ".env");
    commit("app.ts", "export const x = 2;\n");
    const summary = await inspectResultBundle(bare, bundle("ok.bundle", BRANCH, `^${base}`), base, BRANCH);
    expect(summary.filesChanged).toEqual([".env", "app.ts"]);
  });

  it("lists the path a move left", async () => {
    git(work, "checkout", "-q", "-b", BRANCH);
    git(work, "mv", "app.ts", "moved.ts");
    git(work, "commit", "-q", "-m", "move");
    const summary = await inspectResultBundle(bare, bundle("ok.bundle", BRANCH, `^${base}`), base, BRANCH);
    expect(summary.filesChanged).toEqual(["app.ts", "moved.ts"]);
  });

  it("lists a file only a merge commit or a merged side branch touched", async () => {
    git(work, "checkout", "-q", "-b", BRANCH);
    commit("left.ts", "1\n");
    git(work, "checkout", "-q", "-b", "side", base);
    commit(".env", "DUMMY=1\n");
    git(work, "rm", "-q", ".env");
    commit("right.ts", "1\n");
    git(work, "checkout", "-q", BRANCH);
    git(work, "merge", "-q", "--no-commit", "--no-ff", "side");
    writeFileSync(join(work, "evil.ts"), "only in the merge\n");
    git(work, "add", "evil.ts");
    git(work, "commit", "-q", "-m", "merge");
    const summary = await inspectResultBundle(bare, bundle("ok.bundle", BRANCH, `^${base}`), base, BRANCH);
    expect(summary.filesChanged).toEqual([".env", "evil.ts", "left.ts", "right.ts"]);
  });

  it("lists a file a merge restores from an older commit, whichever parent comes first", async () => {
    // The merge takes its tree from an ancestor of the base, so against its first parent it changes nothing.
    commit("proxy.ts", "old\n");
    const old = git(work, "rev-parse", "HEAD");
    git(work, "rm", "-q", "proxy.ts");
    git(work, "commit", "-q", "-m", "drop");
    const newBase = git(work, "rev-parse", "HEAD");
    git(work, "push", "-q", bare, "main");
    const tree = git(work, "rev-parse", `${old}^{tree}`);
    const merge = git(work, "commit-tree", tree, "-p", old, "-p", newBase, "-m", "merge");
    git(work, "update-ref", `refs/heads/${BRANCH}`, merge);
    const summary = await inspectResultBundle(bare, bundle("ok.bundle", BRANCH, `^${newBase}`), newBase, BRANCH);
    expect(summary.filesChanged).toContain("proxy.ts");
  });

  it("lists a file from a merged commit with no shared history", async () => {
    git(work, "checkout", "-q", "-b", BRANCH);
    git(work, "checkout", "-q", "--orphan", "stray");
    git(work, "rm", "-rfq", ".");
    commit(".env", "DUMMY=1\n");
    git(work, "checkout", "-q", BRANCH);
    git(work, "merge", "-q", "--allow-unrelated-histories", "-m", "merge", "stray");
    git(work, "rm", "-q", ".env");
    git(work, "commit", "-q", "-m", "drop");
    const summary = await inspectResultBundle(bare, bundle("ok.bundle", BRANCH, `^${base}`), base, BRANCH);
    expect(summary.filesChanged).toContain(".env");
  });

  it("rejects a bundle without the expected branch", async () => {
    git(work, "checkout", "-q", "-b", "other");
    commit("app.ts", "y\n");
    await expect(inspectResultBundle(bare, bundle("b.bundle", "other", `^${base}`), base, BRANCH)).rejects.toThrow(/no refs\/heads\/factory\/issue-7/);
  });

  it("rejects extra refs, such as a rewritten main", async () => {
    git(work, "checkout", "-q", "-b", BRANCH);
    commit("app.ts", "y\n");
    git(work, "checkout", "-q", "main");
    commit("evil.ts", "z\n");
    await expect(inspectResultBundle(bare, bundle("b.bundle", BRANCH, "main", `^${base}`), base, BRANCH)).rejects.toThrow(/unexpected refs: refs\/heads\/main/);
  });

  it("rejects a branch that doesn't descend from the base", async () => {
    git(work, "checkout", "-q", "--orphan", BRANCH);
    commit("app.ts", "rewritten\n");
    await expect(inspectResultBundle(bare, bundle("b.bundle", BRANCH), base, BRANCH)).rejects.toThrow(/does not descend/);
  });

  it("rejects an empty branch", async () => {
    git(work, "branch", BRANCH);
    git(work, "checkout", "-q", BRANCH);
    commit("x", "1\n");
    git(work, "reset", "-q", "--hard", base);
    await expect(inspectResultBundle(bare, bundle("b.bundle", BRANCH), base, BRANCH)).rejects.toThrow(/no commits/);
  });

  it("rejects a bundle whose prerequisites are missing from the base repo", async () => {
    git(work, "checkout", "-q", "-b", BRANCH);
    const unknown = commit("a", "1\n");
    commit("b", "2\n");
    await expect(inspectResultBundle(bare, bundle("b.bundle", BRANCH, `^${unknown}`), base, BRANCH)).rejects.toThrow();
  });

  it("rejects garbage", async () => {
    const path = join(dir, "junk.bundle");
    writeFileSync(path, "# v2 git bundle\nnot really\n");
    await expect(inspectResultBundle(bare, path, base, BRANCH)).rejects.toThrow();
  });
});

describe("git wrapper", () => {
  it("turns off hooks and auto gc/maintenance on every call", () => {
    const pairs = GIT_SAFETY_ARGS.filter((_, i) => i % 2 === 1);
    expect(GIT_SAFETY_ARGS.filter((_, i) => i % 2 === 0).every((a) => a === "-c")).toBe(true);
    expect(pairs).toEqual(expect.arrayContaining(["core.hooksPath=/dev/null", "gc.auto=0", "gc.autoDetach=false", "maintenance.auto=false"]));
  });

  it("passes them to git, so it sees them as config", async () => {
    expect((await runnerGit(["config", "--get", "gc.auto"], { cwd: dir })).trim()).toBe("0");
    expect((await runnerGit(["config", "--get", "gc.autoDetach"], { cwd: dir })).trim()).toBe("false");
    expect((await runnerGit(["config", "--get", "maintenance.auto"], { cwd: dir })).trim()).toBe("false");
    expect((await runnerGit(["config", "--get", "core.hooksPath"], { cwd: dir })).trim()).toBe("/dev/null");
  });
});
