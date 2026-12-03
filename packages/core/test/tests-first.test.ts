import { describe, expect, it } from "vitest";
import {
  classifyFirstCommit,
  judgeTestsFirst,
  MAX_TESTS_FIRST_PATHS,
  renderTestsFirstReport,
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
});

describe("classifyFirstCommit", () => {
  it("compliant history: only test files, added or changed", () => {
    expect(classifyFirstCommit(ROOT, commit([["A", "src/cart.test.ts"], ["M", "tests/checkout.test.ts"]]))).toEqual({
      ok: true,
      testFiles: ["src/cart.test.ts", "tests/checkout.test.ts"],
      parts: ["web"],
    });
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
    expect(out).toContain("failed (`tests-pass-on-base`)");
    expect(out).toContain("Part `web`, on the first commit");
    expect(renderTestsFirstReport({ code: "pass" })).toContain("passed (`pass`)");
  });
});
