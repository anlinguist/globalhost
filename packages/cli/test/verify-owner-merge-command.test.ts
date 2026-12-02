// `globalhost dispatch verify-owner-merge` (ADR-0022 §1): a release job relies on the exit code, so every refusal and
// every unexpected error must exit non-zero, and the log must not quote anything but the step's fixed text.
import { describe, expect, it, vi } from "vitest";
import { OwnerMergeError } from "@globalhost/dispatch";

const step = vi.hoisted(() => vi.fn());
vi.mock("@globalhost/dispatch", async (original) => ({ ...(await original<typeof import("@globalhost/dispatch")>()), verifyOwnerMergeStep: step }));

const { dispatchCommand } = await import("../src/dispatch-command.js");

async function run(argv = ["dispatch", "verify-owner-merge"]) {
  let err = "";
  const code = await dispatchCommand(argv, {}, (t) => (err += t));
  return { code, err };
}

describe("globalhost dispatch verify-owner-merge", () => {
  it("exits 0 when the commit is an owner's merge", async () => {
    step.mockResolvedValueOnce({ pr: 42, sha: "a".repeat(40) });
    expect((await run()).code).toBe(0);
  });

  it("exits 1 on a refusal, with its fixed text", async () => {
    step.mockRejectedValueOnce(new OwnerMergeError("not-merged-by-owner", "verify-owner-merge: refused (not-merged-by-owner): x"));
    const { code, err } = await run();
    expect(code).toBe(1);
    expect(err).toContain("verify-owner-merge: refused (not-merged-by-owner)");
  });

  it("exits 1 on anything else, naming only the error's type", async () => {
    step.mockRejectedValueOnce(new TypeError("GET /repos/anlinguist/related/pulls/3 exploded"));
    const { code, err } = await run();
    expect(code).toBe(1);
    expect(err).toContain("refused on an unexpected TypeError");
    expect(err).not.toContain("related");
  });

  it("refuses extra arguments", async () => {
    const before = step.mock.calls.length;
    expect((await run(["dispatch", "verify-owner-merge", "abc"])).code).toBe(2);
    expect(step.mock.calls.length).toBe(before);
  });
});
