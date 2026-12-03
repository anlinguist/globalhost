// `globalhost dispatch tests-first` (P2-02, ADR-0027): the job's conclusion is the check, so the exit code must be 0
// only for a pass or nothing to check.
import { describe, expect, it, vi } from "vitest";
import { TESTS_FIRST_CODES } from "@globalhost/core";

const step = vi.hoisted(() => vi.fn());
vi.mock("@globalhost/dispatch", async (original) => ({ ...(await original<typeof import("@globalhost/dispatch")>()), testsFirstStep: step }));

const { dispatchCommand } = await import("../src/dispatch-command.js");

async function run(argv = ["dispatch", "tests-first"]) {
  let err = "";
  const code = await dispatchCommand(argv, {}, (t) => (err += t));
  return { code, err };
}

describe("globalhost dispatch tests-first", () => {
  it.each(TESTS_FIRST_CODES)("maps %s to its exit code", async (code) => {
    step.mockResolvedValueOnce({ report: { code }, summary: "" });
    const out = await run();
    expect(out.code).toBe(code === "pass" || code === "not-applicable" ? 0 : 1);
    expect(out.err).toContain(`tests-first: ${code}`);
  });

  it("exits 1 when the step throws", async () => {
    step.mockRejectedValueOnce(new Error("GLOBALHOST_PR_BASE_SHA and GLOBALHOST_PR_HEAD_SHA must be commit SHAs"));
    expect((await run()).code).toBe(1);
  });

  it("refuses extra arguments", async () => {
    const before = step.mock.calls.length;
    expect((await run(["dispatch", "tests-first", "x"])).code).toBe(2);
    expect(step.mock.calls.length).toBe(before);
  });
});
