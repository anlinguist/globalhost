// The installed guardrails workflow (templates/.github/workflows/globalhost-guardrails.yml) against the step's
// contracts. actionlint and zizmor check syntax and the usual hazards in `pnpm lint`; this checks what they can't.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const workflow = readFileSync(`${root}templates/.github/workflows/globalhost-guardrails.yml`, "utf8");
const action = readFileSync(`${root}packages/action/action.yml`, "utf8");

describe("globalhost-guardrails.yml template", () => {
  it("triggers on new heads and label changes of PRs, and by hand, with no workflow-level permissions", () => {
    expect(workflow).toMatch(/pull_request_target:.*\n {4}types: \[opened, synchronize, reopened, labeled, unlabeled\]/);
    expect(workflow).toMatch(/\npermissions: \{\}\n/);
    expect(workflow).toContain("workflow_dispatch:");
  });

  it("runs from the default branch, for same-repo factory PRs, and only approved:* label changes", () => {
    expect(workflow).toContain("github.ref == format('refs/heads/{0}', github.event.repository.default_branch)");
    expect(workflow).toContain("github.event.pull_request.head.repo.full_name == github.repository");
    expect(workflow).toContain("startsWith(github.event.pull_request.head.ref, 'factory/issue-')");
    expect(workflow).toContain("startsWith(github.event.label.name, 'approved:')");
  });

  it("holds only read permissions plus checks: write, and runs nothing but the pinned factory action", () => {
    const perms = /\n {4}permissions:\n((?: {6}.*\n)+)/.exec(workflow)![1]!;
    const granted = [...perms.matchAll(/^ {6}([a-z-]+): ([a-z]+)/gm)].map((m) => `${m[1]}: ${m[2]}`);
    expect(granted).toEqual(["contents: read", "pull-requests: read", "issues: read", "checks: write"]);
    expect(workflow).not.toContain("id-token");
    expect(workflow).not.toMatch(/actions\/checkout/);
    expect(workflow).not.toMatch(/^\s+(-\s+)?run:/m);
    expect(workflow).not.toContain("secrets.");
    expect(workflow).not.toContain("environment:");
    expect(workflow).toContain("step: guardrails");
    expect(workflow).toMatch(/uses: anlinguist\/globalhost\/packages\/action@[0-9a-f]{40} # globalhost-action-sha/);
  });

  it("writes the trusted identities in the file, never in repo variables", () => {
    expect(workflow).toMatch(/\n {10}owner-ids: "[1-9][0-9]*"\n/);
    expect(workflow).toMatch(/\n {10}factory-app-slug: [a-z0-9-]+\n/);
    expect(workflow).not.toMatch(/\$\{\{ vars\./);
    for (const input of ["owner-ids", "factory-app-slug"]) expect(action).toContain(`\n  ${input}:\n`);
    expect(action).toMatch(/gate \| run \| observe \| review-gate \| review \| verify-owner-merge \| ship \| guardrails/);
  });

  it("serializes runs per PR at job level, so an event the job's `if` skips can't cancel a live run", () => {
    // Workflow-level concurrency is applied before the job's `if`: a skipped labeled event would cancel the live run.
    expect(workflow).not.toMatch(/^concurrency:/m);
    const job = workflow.slice(workflow.indexOf("\n  guardrails:\n"));
    const ifAt = job.indexOf("\n    if: >-");
    const concurrencyAt = job.indexOf("\n    concurrency:\n");
    expect(ifAt).toBeGreaterThan(0);
    expect(concurrencyAt).toBeGreaterThan(ifAt);
    expect(job).toMatch(/\n {4}concurrency:\n {6}group: globalhost-guardrails-\$\{\{ github\.event\.pull_request\.number \|\| inputs\.pr \}\}\n {6}cancel-in-progress: true\n/);
  });
});
