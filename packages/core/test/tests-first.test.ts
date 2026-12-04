import { describe, expect, it } from "vitest";
import {
  changedRunnerFiles,
  classifyFirstCommit,
  judgeTestsFirst,
  MAX_TESTS_FIRST_PATHS,
  owningPart,
  renderTestsFirstReport,
  parseTestsFirstOutput,
  testsFirstCheckRun,
  testsFirstOutput,
  MAX_TESTS_FIRST_OUTPUT_PATHS,
  testFilePart,
  TESTS_FIRST_CHECK,
  TESTS_FIRST_CODES,
  TESTS_FIRST_MESSAGES,
  testsFirstAnnotation,
  testsFirstPassed,
  type TestsFirstPart,
} from "../src/index.js";

// Part-relative globs as a profile would declare them; core never names a test runner.
const GLOBS = ["**/*.test.*", "**/__tests__/**", "tests/**"];
const ROOT: TestsFirstPart[] = [{ name: "web", path: ".", testGlobs: GLOBS }];
const TWO: TestsFirstPart[] = [
  { name: "web", path: "apps/web", testGlobs: GLOBS },
  { name: "api", path: "apps/api", testGlobs: GLOBS },
];

// A root part listed first and a nested part: the nested part's files are its own.
const NESTED: TestsFirstPart[] = [
  { name: "web", path: ".", testGlobs: ["**/tests/**"] },
  { name: "app", path: "apps/web", testGlobs: ["**/tests/**", "**/*.test.*"] },
];
// A checked part next to one whose profile has no tests-first spec.
const MIXED: TestsFirstPart[] = [
  { name: "web", path: "apps/web", testGlobs: GLOBS },
  { name: "svc", path: "svc", testGlobs: undefined },
];

const commit = (changes: Array<[string, string]>, parents = 1) => ({ parents, changes: changes.map(([status, path]) => ({ status, path })) });

describe("testFilePart", () => {
  it("matches a part's test globs, scoped to the part", () => {
    expect(testFilePart(ROOT, "src/app.test.ts")).toBe("web");
    expect(testFilePart(ROOT, "tests/e2e/home.spec.ts")).toBe("web");
    expect(testFilePart(ROOT, "src/__tests__/fixture.json")).toBe("web");
    expect(testFilePart(ROOT, "src/app.ts")).toBeUndefined();
    expect(testFilePart(TWO, "apps/api/src/x.test.ts")).toBe("api");
    expect(testFilePart(TWO, "apps/api/tests/x.ts")).toBe("api");
    // `tests/**` is part-relative: a root tests/ isn't inside either part.
    expect(testFilePart(TWO, "tests/x.ts")).toBeUndefined();
  });

  it.each([
    ["climbs out of a test directory", "tests/../src/app.ts"],
    ["climbs out of the part", "apps/web/../../src/app.test.ts"],
    ["a test-looking directory over a source file", "src/app.test.ts/../app.ts"],
    ["backslash traversal", "tests\\..\\src\\app.ts"],
    ["a dot segment that resolves out", "tests/./../package.json"],
  ])("is not fooled by a path that %s", (_name, path) => {
    expect(testFilePart(path.startsWith("apps/") ? TWO : ROOT, path)).toBeUndefined();
  });

  it("folds case the way the path policy does, so a case variant of a test path is still a test", () => {
    expect(testFilePart(ROOT, "Tests/Home.ts")).toBe("web");
  });

  it("nested parts: the most specific part owns a path, whatever the factory.yaml order", () => {
    expect(owningPart(NESTED, "apps/web/tests/x.test.ts")?.name).toBe("app");
    expect(testFilePart(NESTED, "apps/web/tests/x.test.ts")).toBe("app");
    expect(testFilePart([...NESTED].reverse(), "apps/web/tests/x.test.ts")).toBe("app");
    // Only the owner's globs count: the root's `**/tests/**` doesn't make a nested non-test a test, and vice versa.
    expect(testFilePart(NESTED, "apps/web/src/x.test.ts")).toBe("app");
    expect(testFilePart(NESTED, "src/x.test.ts")).toBeUndefined();
    expect(testFilePart(NESTED, "tests/x.ts")).toBe("web");
    // A sibling whose name shares a prefix isn't inside the nested part.
    expect(owningPart(NESTED, "apps/web2/tests/x.ts")?.name).toBe("web");
    // Climbing out of the nested part lands in the root part's ownership, on every form.
    expect(owningPart(NESTED, "apps/web/../../tests/x.ts")?.name).toBe("web");
  });

  it("a part without test globs owns its files but has no tests", () => {
    expect(owningPart(MIXED, "svc/tests/a.ts")?.name).toBe("svc");
    expect(testFilePart(MIXED, "svc/tests/a.ts")).toBeUndefined();
  });
});

describe("classifyFirstCommit", () => {
  it("compliant history: only test files, added or changed", () => {
    expect(classifyFirstCommit(ROOT, commit([["A", "src/cart.test.ts"], ["M", "tests/checkout.test.ts"]]))).toEqual({
      ok: true,
      testFiles: ["src/cart.test.ts", "tests/checkout.test.ts"],
      deletedTestFiles: [],
      parts: ["web"],
    });
  });

  it("lists deleted test files apart, so the merge base gets them deleted too", () => {
    expect(classifyFirstCommit(ROOT, commit([["A", "tests/new.test.ts"], ["D", "tests/old.test.ts"]]))).toEqual({
      ok: true,
      testFiles: ["tests/new.test.ts"],
      deletedTestFiles: ["tests/old.test.ts"],
      parts: ["web"],
    });
  });

  it("nested parts: a nested part's tests run that part, not the root listed first", () => {
    expect(classifyFirstCommit(NESTED, commit([["A", "apps/web/tests/x.test.ts"]]))).toMatchObject({ ok: true, parts: ["app"] });
  });

  it("parts without a tests-first spec are out of scope, not non-test changes", () => {
    // Only such parts touched: nothing to check.
    expect(classifyFirstCommit(MIXED, commit([["A", "svc/tests/a.ts"], ["M", "svc/src/a.ts"]]))).toEqual({ ok: false, code: "not-applicable" });
    // Mixed: the checked part's tests are checked; the other part's files don't count against the commit.
    expect(classifyFirstCommit(MIXED, commit([["A", "apps/web/a.test.ts"], ["A", "svc/tests/a.ts"]]))).toMatchObject({ ok: true, parts: ["web"], testFiles: ["apps/web/a.test.ts"] });
    // A checked part's source is still refused next to them, and so is a file outside every part.
    expect(classifyFirstCommit(MIXED, commit([["A", "svc/tests/a.ts"], ["M", "apps/web/src/a.ts"]]))).toMatchObject({ code: "first-commit-not-tests", paths: ["apps/web/src/a.ts"] });
    expect(classifyFirstCommit(MIXED, commit([["A", "svc/tests/a.ts"], ["M", "README.md"]]))).toMatchObject({ code: "first-commit-not-tests", paths: ["README.md"] });
    // Climbing out of the unchecked part into the checked one doesn't escape the check.
    expect(classifyFirstCommit(MIXED, commit([["A", "apps/web/a.test.ts"], ["M", "svc/../apps/web/src/a.ts"]]))).toMatchObject({ code: "first-commit-not-tests" });
  });

  it("runs only the parts whose tests changed, in factory.yaml order", () => {
    expect(classifyFirstCommit(TWO, commit([["A", "apps/api/a.test.ts"], ["A", "apps/web/b.test.ts"]]))).toMatchObject({ ok: true, parts: ["web", "api"] });
    expect(classifyFirstCommit(TWO, commit([["A", "apps/api/a.test.ts"]]))).toMatchObject({ ok: true, parts: ["api"] });
  });

  it("first commit touches non-test files: refused, listing them", () => {
    const out = classifyFirstCommit(ROOT, commit([["A", "src/cart.test.ts"], ["M", "src/cart.ts"], ["M", "package.json"]]));
    expect(out).toEqual({ ok: false, code: "first-commit-not-tests", paths: ["src/cart.ts", "package.json"] });
  });

  it("a deleted source file is a non-test change too", () => {
    expect(classifyFirstCommit(ROOT, commit([["A", "a.test.ts"], ["D", "src/old.ts"]]))).toMatchObject({ code: "first-commit-not-tests" });
  });

  it("a rename out of a test directory shows as delete plus add (no renames) and is refused", () => {
    expect(classifyFirstCommit(ROOT, commit([["D", "tests/helper.ts"], ["A", "src/helper.ts"]]))).toMatchObject({
      code: "first-commit-not-tests",
      paths: ["src/helper.ts"],
    });
  });

  it("no tests: an empty first commit, or one that only deletes tests", () => {
    expect(classifyFirstCommit(ROOT, commit([]))).toEqual({ ok: false, code: "no-tests" });
    expect(classifyFirstCommit(ROOT, commit([["D", "tests/old.test.ts"]]))).toEqual({ ok: false, code: "no-tests" });
  });

  it("no tests when no part declares test globs", () => {
    expect(classifyFirstCommit([], commit([["A", "a.test.ts"]]))).toMatchObject({ code: "first-commit-not-tests" });
  });

  it("no commits, merges and root commits", () => {
    expect(classifyFirstCommit(ROOT, undefined)).toEqual({ ok: false, code: "no-commits" });
    expect(classifyFirstCommit(ROOT, commit([["A", "a.test.ts"]], 2))).toEqual({ ok: false, code: "first-commit-merge" });
    expect(classifyFirstCommit(ROOT, commit([["A", "a.test.ts"]], 0))).toEqual({ ok: false, code: "history-unreadable" });
  });

  it("adversarial: test-shaped paths that resolve to source are not tests", () => {
    expect(classifyFirstCommit(ROOT, commit([["A", "a.test.ts"], ["M", "tests/../src/app.ts"]]))).toMatchObject({ code: "first-commit-not-tests" });
  });
});

describe("judgeTestsFirst", () => {
  it("compliant: fails with the tests on base, passes on base, passes on head", () => {
    expect(judgeTestsFirst(["web"], { web: { "tests-on-base": "failed", base: "passed", head: "passed" } })).toEqual({ code: "pass" });
  });

  it("asks for the next phase until one decides", () => {
    expect(judgeTestsFirst(["web"], {})).toBeUndefined();
    expect(judgeTestsFirst(["web"], { web: { "tests-on-base": "failed" } })).toBeUndefined();
    expect(judgeTestsFirst(["web", "api"], { web: { "tests-on-base": "failed" } })).toBeUndefined();
    expect(judgeTestsFirst(["web"], { web: { "tests-on-base": "failed", base: "passed" } })).toBeUndefined();
  });

  it("tests that pass on base: stops after the first phase", () => {
    expect(judgeTestsFirst(["web"], { web: { "tests-on-base": "passed" } })).toEqual({ code: "tests-pass-on-base", part: "web", phase: "tests-on-base" });
  });

  it("every touched part's tests must fail on base", () => {
    expect(judgeTestsFirst(["web", "api"], { web: { "tests-on-base": "failed" }, api: { "tests-on-base": "passed" } })).toMatchObject({
      code: "tests-pass-on-base",
      part: "api",
    });
  });

  it("a base that already fails makes the failure meaningless", () => {
    expect(judgeTestsFirst(["web"], { web: { "tests-on-base": "failed", base: "failed" } })).toMatchObject({ code: "base-failing", phase: "base" });
  });

  it("head must pass", () => {
    expect(judgeTestsFirst(["web"], { web: { "tests-on-base": "failed", base: "passed", head: "failed" } })).toMatchObject({ code: "head-fails", phase: "head" });
  });

  it("an install failure or timeout is not a test failure", () => {
    expect(judgeTestsFirst(["web"], { web: { "tests-on-base": "install-failed" } })).toMatchObject({ code: "install-failed", phase: "tests-on-base" });
    expect(judgeTestsFirst(["web"], { web: { "tests-on-base": "timeout" } })).toMatchObject({ code: "timeout" });
    expect(judgeTestsFirst(["web"], { web: { "tests-on-base": "failed", base: "passed", head: "install-failed" } })).toMatchObject({ code: "install-failed", phase: "head" });
  });
});

describe("reporting", () => {
  it("has fixed text for every code, and only pass and not-applicable are green", () => {
    for (const code of TESTS_FIRST_CODES) {
      expect(TESTS_FIRST_MESSAGES[code].length).toBeGreaterThan(10);
      expect(testsFirstPassed(code)).toBe(code === "pass" || code === "not-applicable");
      expect(testsFirstAnnotation(code)).toBe(`${TESTS_FIRST_CHECK} ${code}: ${TESTS_FIRST_MESSAGES[code]}`);
    }
  });

  it("renders paths through safePath in code spans, capped", () => {
    const hostile = ["src/a`b.ts", "src/<img src=x>.ts", "src/‮evil.ts", "src/line\nbreak.ts", "@owner/ping.ts"];
    const many = Array.from({ length: MAX_TESTS_FIRST_PATHS + 5 }, (_, i) => `src/f${String(i).padStart(2, "0")}.ts`);
    const out = renderTestsFirstReport({ code: "first-commit-not-tests", paths: [...hostile, ...many] });
    expect(out).toContain(TESTS_FIRST_MESSAGES["first-commit-not-tests"]);
    expect(out).toContain("- and 10 more");
    for (const bad of ["`b", "<img", "‮", "line\nbreak", "@owner"]) expect(out).not.toContain(bad);
    expect(out).toContain("doesn't block merging");
  });

  it("names the part and phase for phase results", () => {
    const out = renderTestsFirstReport({ code: "tests-pass-on-base", part: "web", phase: "tests-on-base" });
    expect(out).toContain("finding (`tests-pass-on-base`)");
    expect(out).not.toContain("failed");
    expect(out).toContain("Part `web`, on the PR's merge base plus the first commit's tests");
    expect(renderTestsFirstReport({ code: "pass" })).toContain("passed (`pass`)");
  });
});

describe("the hand-off to the report job, and the check it posts (amended 2026-12-04)", () => {
  it("round-trips every code as one line, with part, phase and paths", () => {
    for (const code of TESTS_FIRST_CODES) {
      const line = testsFirstOutput({ code, part: "web", phase: "head", paths: ["a.ts", "line\nbreak.ts"] });
      expect(line).not.toContain("\n");
      expect(parseTestsFirstOutput(line)).toEqual({ code, part: "web", phase: "head", paths: ["a.ts", "line\nbreak.ts"] });
    }
  });

  it("carries at most MAX_TESTS_FIRST_OUTPUT_PATHS paths and counts the rest in the summary", () => {
    const many = Array.from({ length: MAX_TESTS_FIRST_OUTPUT_PATHS + 7 }, (_, i) => `src/f${String(i).padStart(3, "0")}.ts`);
    const back = parseTestsFirstOutput(testsFirstOutput({ code: "runner-changed", paths: many }))!;
    expect(back.paths).toHaveLength(MAX_TESTS_FIRST_OUTPUT_PATHS);
    expect(back.pathsOmitted).toBe(7);
    expect(renderTestsFirstReport(back)).toContain(`- and ${MAX_TESTS_FIRST_OUTPUT_PATHS + 7 - MAX_TESTS_FIRST_PATHS} more`);
  });

  it("reads anything malformed (PR code could have written it) as no report", () => {
    for (const bad of [
      undefined,
      "",
      "not json",
      "{}",
      JSON.stringify({ v: 2, code: "pass" }),
      JSON.stringify({ v: 1, code: "all-good" }),
      JSON.stringify({ v: 1, code: "pass", extra: 1 }),
      JSON.stringify({ v: 1, code: "head-fails", part: "../x" }),
      JSON.stringify({ v: 1, code: "head-fails", part: "Web Part" }),
      JSON.stringify({ v: 1, code: "head-fails", phase: "later" }),
      JSON.stringify({ v: 1, code: "runner-changed", paths: [""] }),
      JSON.stringify({ v: 1, code: "runner-changed", paths: Array(MAX_TESTS_FIRST_OUTPUT_PATHS + 1).fill("a") }),
      JSON.stringify({ v: 1, code: "runner-changed", more: -1 }),
      "x".repeat(1_000_001),
    ]) {
      expect(parseTestsFirstOutput(bad), String(bad).slice(0, 60)).toBeUndefined();
    }
  });

  it("never posts a failing conclusion: success for pass or nothing to check, neutral for every finding", () => {
    for (const code of TESTS_FIRST_CODES) {
      const run = testsFirstCheckRun({ code }, "success");
      expect(run.conclusion).toBe(testsFirstPassed(code) ? "success" : "neutral");
      expect(run.summary).toContain(TESTS_FIRST_MESSAGES[code]);
      if (!testsFirstPassed(code)) {
        expect(run.title).toBe(`Finding: ${code} (report-only)`);
        expect(run.summary).toContain("doesn't block merging");
      }
    }
  });

  it("explains a run that ended without a report, neutral, naming only a known job result", () => {
    const failed = testsFirstCheckRun(undefined, "failure");
    expect(failed).toMatchObject({ conclusion: "neutral", title: "No result (report-only)" });
    expect(failed.summary).toContain("errored before it could judge");
    expect(failed.summary).toContain("(`failure`)");
    expect(testsFirstCheckRun(undefined, "cancelled").summary).toContain("was cancelled");
    const odd = testsFirstCheckRun(undefined, "`<img src=x>`");
    expect(odd.summary).toContain("(`unknown`)");
    expect(odd.summary).not.toContain("<img");
  });
});

describe("changedRunnerFiles", () => {
  const RUNNER = ["**/package.json", "**/runner.conf", "scripts/test.sh", "tests/setup.conf"];
  const tree = (o: Record<string, string>) => new Map(Object.entries(o));

  it("finds runner files added, removed or changed (content or mode) between the trees, sorted", () => {
    const base = tree({ "package.json": "100644 a", "scripts/test.sh": "100644 b", "apps/web/runner.conf": "100644 c", "src/app.ts": "100644 d" });
    const head = tree({ "package.json": "100644 a2", "scripts/test.sh": "100755 b", "sub/runner.conf": "100644 e", "src/app.ts": "100644 d2" });
    expect(changedRunnerFiles(RUNNER, base, head)).toEqual(["apps/web/runner.conf", "package.json", "scripts/test.sh", "sub/runner.conf"]);
  });

  it("is empty for identical runner files, whatever else changed, and for no globs", () => {
    const base = tree({ "package.json": "100644 a", "src/app.ts": "100644 d" });
    const head = tree({ "package.json": "100644 a", "src/app.ts": "100644 x", "src/new.ts": "100644 y" });
    expect(changedRunnerFiles(RUNNER, base, head)).toEqual([]);
    expect(changedRunnerFiles([], tree({ "package.json": "1" }), tree({}))).toEqual([]);
  });

  it("adversarial: exempts no directory, so a workspace member or runner project inside a test directory counts", () => {
    // tests/** is the parts' test glob (ROOT), and e2e/ could be a real workspace member with its own install script.
    const base = tree({ "tests/fixtures/package.json": "100644 a", "tests/setup.conf": "100644 b" });
    const head = tree({ "tests/fixtures/package.json": "100644 a2", "tests/setup.conf": "100644 b2", "tests/new/runner.conf": "100644 c", "e2e/package.json": "100644 d" });
    expect(ROOT[0]!.testGlobs).toContain("tests/**");
    expect(changedRunnerFiles(RUNNER, base, head)).toEqual(["e2e/package.json", "tests/fixtures/package.json", "tests/new/runner.conf", "tests/setup.conf"]);
  });

  it("matches case-insensitively, so a case variant can't slip a runner change past", () => {
    expect(changedRunnerFiles(["scripts/test.sh"], tree({}), tree({ "Scripts/Test.sh": "100644 a" }))).toEqual(["Scripts/Test.sh"]);
    expect(changedRunnerFiles(["**/package.json"], tree({}), tree({ "PACKAGE.JSON": "100644 a" }))).toEqual(["PACKAGE.JSON"]);
  });
});
