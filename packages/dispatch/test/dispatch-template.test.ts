// The installed dispatcher workflow (templates/.github/workflows/globalhost.yml) against packages/dispatch and core:
// what actionlint and zizmor can't check. Focused on the fix-review path (ADR-0027).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { FIX_REVIEW_LABEL } from "@globalhost/core";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const workflow = readFileSync(`${root}templates/.github/workflows/globalhost.yml`, "utf8");

function job(name: string): string {
  const start = workflow.indexOf(`\n  ${name}:\n`);
  if (start < 0) throw new Error(`no job ${name}`);
  const rest = workflow.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z-]+:\n/);
  return next < 0 ? rest : rest.slice(0, next + 1);
}

describe("globalhost.yml template", () => {
  it("triggers on PR labels for factory:fix-review, pre-filtered to a User sender, with no workflow-level permissions", () => {
    expect(workflow).toMatch(/pull_request_target:.*\n {4}types: \[labeled\]/);
    expect(job("gate")).toContain(`github.event.label.name == '${FIX_REVIEW_LABEL}'\n          && github.event.sender.type == 'User'`);
    expect(workflow).toMatch(/\npermissions: \{\}\n/);
  });

  it("runs the dispatch job for a fix round, one at a time per PR, and only the dispatch job queues", () => {
    const dispatch = job("dispatch");
    expect(dispatch).toContain("needs.gate.outputs.action == 'fix-review'");
    expect(dispatch).toContain("group: globalhost-${{ github.event.issue.number || github.event.pull_request.number }}");
    expect(dispatch).toContain("cancel-in-progress: false");
    // No workflow-level group: gated-out runs (any other label or comment) must not queue or displace a waiting run.
    expect(workflow.slice(0, workflow.indexOf("\njobs:\n"))).not.toContain("concurrency:");
  });

  it("requires the global budget in the dispatch step, as a literal, not a repo variable (ADR-0032)", () => {
    expect(job("dispatch")).toMatch(/\n {10}GLOBALHOST_GLOBAL_BUDGET: required\n/);
    expect(workflow).not.toContain("vars.GLOBALHOST_GLOBAL_BUDGET");
  });

  it("never interpolates event data into a shell step or checks out code", () => {
    for (const l of workflow.split("\n").filter((x) => /^\s+(-\s+)?run:/.test(x))) expect(l).not.toContain("${{");
    expect(workflow).not.toMatch(/actions\/checkout/);
  });
});
