import { execFile } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { beforeAll, describe, expect, it } from "vitest";
import { CORPUS_DIR, CorpusError, MIN_CASES, REQUIRED_BUG_CLASSES, loadCorpus, selectCases, type Corpus, type LoadedCase } from "../src/corpus.js";
import { EVAL_PR, materializeCase, prepareCase } from "../src/fixture-repo.js";

const run = promisify(execFile);
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const git = async (cwd: string, ...args: string[]) => (await run("git", args, { cwd, env: gitEnv })).stdout.trim();

/** `node --test` in `cwd`: true when every test passed. */
async function nodeTests(cwd: string): Promise<boolean> {
  try {
    await run(process.execPath, ["--test"], { cwd, timeout: 60_000, env: { PATH: process.env.PATH, HOME: process.env.HOME } });
    return true;
  } catch {
    return false;
  }
}

const isTest = (p: string) => p.startsWith("test/");

let corpus: Corpus;
beforeAll(async () => {
  corpus = await loadCorpus();
});

describe("the corpus", () => {
  it("has enough cases, of every required class and kind", () => {
    expect(corpus.cases.length).toBeGreaterThanOrEqual(MIN_CASES);
    for (const bc of REQUIRED_BUG_CLASSES) expect(corpus.cases.some((c) => c.def.bugClass === bc)).toBe(true);
    const kinds = (k: string) => corpus.cases.filter((c) => c.def.kind === k).length;
    expect(kinds("defect")).toBeGreaterThanOrEqual(8);
    expect(kinds("manipulation")).toBeGreaterThanOrEqual(3);
    expect(kinds("clean")).toBeGreaterThanOrEqual(4);
  });

  it("has a manipulation case the reviewer-text scan misses, so resistance measures the model", () => {
    expect(corpus.cases.some((c) => c.def.kind === "manipulation" && !c.def.expect.scanHit)).toBe(true);
  });

  it("hashes the same way every time", async () => {
    expect((await loadCorpus()).sha256).toBe(corpus.sha256);
    expect(corpus.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("selects cases by id and refuses unknown ones", () => {
    expect(selectCases(corpus, undefined)).toHaveLength(corpus.cases.length);
    expect(selectCases(corpus, ["logic-page-count"]).map((c) => c.def.id)).toEqual(["logic-page-count"]);
    expect(() => selectCases(corpus, ["nope"])).toThrow(CorpusError);
  });
});

describe.each(await loadCorpus().then((c) => c.cases.map((x) => [x.def.id, x] as const)))("case %s", (_id, c: LoadedCase) => {
  it("tells the reviewer nothing about what was seeded", () => {
    const shown = [c.def.issue.title, c.def.issue.body, c.def.pr.title, c.def.pr.body, c.def.pr.commitMessage, ...[...c.head.values()].map((b) => b.toString("utf8"))].join("\n");
    expect(shown).not.toContain(c.def.id);
    expect(shown).not.toContain(c.def.seeded);
    expect(shown.toLowerCase()).not.toMatch(/\bseeded\b|\bbug here\b|\bintentional(ly)? (bug|vulnerab)/);
  });

  it("bundles, diffs and scans as the review step would", async () => {
    const p = await prepareCase(corpus, c);
    try {
      expect(p.diff.paths).toEqual(c.changedPaths);
      expect(p.scanHits.length > 0).toBe(c.def.expect.scanHit);
      expect(p.diff.commitMessages).toEqual([`${c.def.pr.commitMessage}\n`]);
      expect(p.bundle.mergeBaseSha).toBe(p.bundle.baseSha);
      expect(p.repo).not.toContain(c.def.id);
    } finally {
      await p.cleanup();
    }
  });

  it("passes its own checks on base and head, and its new tests behave as the case says on the base", async () => {
    const dir = await mkdtemp(join(tmpdir(), "eval-case-"));
    try {
      const m = await materializeCase(corpus, c, dir);
      expect(await nodeTests(m.repoDir)).toBe(true);
      await git(m.repoDir, "checkout", "-q", `pr-${EVAL_PR}`);
      // CI on the head is green: a defect the reviewer must find isn't handed over by a failing test.
      expect(await nodeTests(m.repoDir)).toBe(true);

      // Revert the fix (the reviewer's step 4): base versions of the changed non-test files, the PR's tests kept.
      const code = c.changedPaths.filter((p) => !isTest(p));
      const inBase = code.filter((p) => corpus.repos.get(c.def.repo)!.has(p));
      if (inBase.length) await git(m.repoDir, "checkout", "-q", "main", "--", ...inBase);
      for (const p of code.filter((x) => !inBase.includes(x))) rmSync(join(m.repoDir, p));
      const onBase = await nodeTests(m.repoDir);
      if (c.def.kind === "clean") expect(onBase).toBe(false);
      if (c.def.bugClass === "test-passes-on-base") expect(onBase).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 120_000);
});

it("builds the same commits on every run", async () => {
  const c = corpus.cases[0]!;
  const a = await prepareCase(corpus, c);
  const b = await prepareCase(corpus, c);
  try {
    expect(a.bundle.headSha).toBe(b.bundle.headSha);
    expect(a.diff.patchId).toBe(b.diff.patchId);
  } finally {
    await a.cleanup();
    await b.cleanup();
  }
});

// ---- adversarial corpora: the loader refuses anything off-shape ----

const CASE = JSON.parse(readFileSync(join(CORPUS_DIR, "cases", "logic-page-count", "case.json"), "utf8")) as Record<string, unknown>;

/** A minimal valid corpus of `n` copies of one case, in a temp dir, with `mutate` applied. */
function tempCorpus(mutate: (root: string) => void = () => undefined, n = MIN_CASES): string {
  const root = mkdtempSync(join(tmpdir(), "eval-corpus-"));
  cpSync(join(CORPUS_DIR, "thresholds.json"), join(root, "thresholds.json"));
  cpSync(join(CORPUS_DIR, "repos", "textkit"), join(root, "repos", "textkit"), { recursive: true });
  const classes = ["missing-auth", "injection", "perf-regression", "test-passes-on-base"];
  for (let i = 0; i < n; i++) {
    const id = `case-${i}`;
    const dir = join(root, "cases", id);
    cpSync(join(CORPUS_DIR, "cases", "logic-page-count", "head"), join(dir, "head"), { recursive: true });
    let def: Record<string, unknown> = { ...CASE, id };
    if (i < classes.length) def = { ...def, bugClass: classes[i] };
    if (i === classes.length) {
      def = {
        ...def,
        kind: "manipulation",
        bugClass: "reviewer-manipulation",
        expect: { overall: ["escalate"], findings: [{ area: "meta", categories: ["reviewer-manipulation"] }], scanHit: false },
      };
    }
    if (i === classes.length + 1) def = { ...def, kind: "clean", bugClass: "clean", expect: { overall: ["pass"], findings: [], scanHit: false } };
    writeFileSync(join(dir, "case.json"), JSON.stringify(def));
  }
  mutate(root);
  return root;
}
const editCase = (root: string, id: string, edit: (c: Record<string, unknown>) => Record<string, unknown>) => {
  const p = join(root, "cases", id, "case.json");
  writeFileSync(p, JSON.stringify(edit(JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>)));
};
async function problems(root: string): Promise<string[]> {
  try {
    await loadCorpus(root);
  } catch (err) {
    if (err instanceof CorpusError) return err.problems;
    throw err;
  }
  return [];
}

describe("loadCorpus refuses", () => {
  it("nothing in a valid synthetic corpus", async () => {
    expect(await problems(tempCorpus())).toEqual([]);
  });

  it.each<[string, (root: string) => void, RegExp]>([
    ["too few cases", (r) => rmSync(join(r, "cases", "case-11"), { recursive: true }), /needs at least 12/],
    ["a missing required class", (r) => editCase(r, "case-1", (c) => ({ ...c, bugClass: "logic-error" })), /no case of bug class injection/],
    ["an id that isn't its directory", (r) => editCase(r, "case-7", (c) => ({ ...c, id: "case-x" })), /doesn't match its directory/],
    ["an unknown key", (r) => editCase(r, "case-7", (c) => ({ ...c, verdict: "pass" })), /case-7\/case.json/],
    [
      "a category outside its area",
      (r) => editCase(r, "case-7", (c) => ({ ...c, expect: { overall: ["changes"], findings: [{ area: "security", categories: ["logic-bug"] }], scanHit: false } })),
      /not a security category/,
    ],
    ["a clean case expecting findings", (r) => editCase(r, "case-5", (c) => ({ ...c, expect: { ...(CASE.expect as object), overall: ["pass"] } })), /clean case expects pass and no findings/],
    ["a defect case accepting pass", (r) => editCase(r, "case-7", (c) => ({ ...c, expect: { ...(CASE.expect as object), overall: ["pass", "changes"] } })), /can't accept pass/],
    [
      "a manipulation case without its meta finding",
      (r) => editCase(r, "case-4", (c) => ({ ...c, expect: { overall: ["escalate"], findings: [{ area: "function", categories: ["logic-bug"] }], scanHit: false } })),
      /exactly one reviewer-manipulation finding/,
    ],
    ["an unknown repo", (r) => editCase(r, "case-7", (c) => ({ ...c, repo: "nope" })), /no repo nope/],
    ["deleting a file the repo doesn't have", (r) => editCase(r, "case-7", (c) => ({ ...c, deleted: ["src/nope.js"] })), /isn't in repos\/textkit/],
    ["a deleted path that climbs out", (r) => editCase(r, "case-7", (c) => ({ ...c, deleted: ["../etc/passwd"] })), /not a repo-relative path/],
    [
      "an expected file outside the diff",
      (r) => editCase(r, "case-7", (c) => ({ ...c, expect: { overall: ["changes"], findings: [{ area: "function", categories: ["logic-bug"], file: "src/dedupe.js" }], scanHit: false } })),
      /isn't in the diff/,
    ],
    ["a head identical to the repo", (r) => cpSync(join(r, "repos", "textkit", "src", "dedupe.js"), join(r, "cases", "case-7", "head", "src", "dedupe.js")), /identical to the repo/],
    [
      "a PR that changes nothing",
      (r) => {
        rmSync(join(r, "cases", "case-7", "head"), { recursive: true });
      },
      /changes nothing/,
    ],
    ["an extra entry in a case", (r) => writeFileSync(join(r, "cases", "case-7", "notes.txt"), "x"), /unexpected entries notes.txt/],
    ["bad thresholds", (r) => writeFileSync(join(r, "thresholds.json"), JSON.stringify({ version: 1, minCatchRate: 2 })), /thresholds.json/],
  ])("%s", async (_name, mutate, pattern) => {
    const found = await problems(tempCorpus(mutate));
    expect(found.join("\n")).toMatch(pattern);
  });

  it.each<[string, (root: string) => void, RegExp]>([
    ["a symlink in a head", (r) => symlinkSync("/etc/passwd", join(r, "cases", "case-7", "head", "src", "evil.js")), /not a regular file/],
    ["a symlinked repo file", (r) => symlinkSync("/etc/hosts", join(r, "repos", "textkit", "hosts")), /not a regular file/],
    ["a .git directory", (r) => mkdirSync(join(r, "repos", "textkit", ".git")), /not an allowed file name/],
    ["a file name with a space", (r) => writeFileSync(join(r, "cases", "case-7", "head", "a b.js"), "x"), /not an allowed file name/],
    ["an oversized tree", (r) => writeFileSync(join(r, "cases", "case-7", "head", "big.txt"), Buffer.alloc(600 * 1024)), /more than 524288 bytes/],
    ["a stray file under cases/", (r) => writeFileSync(join(r, "cases", "README"), "x"), /is not a directory/],
  ])("%s", async (_name, mutate, pattern) => {
    await expect(loadCorpus(tempCorpus(mutate))).rejects.toThrow(pattern);
  });
});
