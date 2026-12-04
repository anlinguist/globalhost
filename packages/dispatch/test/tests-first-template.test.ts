// The installed tests-first workflow (templates/.github/workflows/globalhost-tests-first.yml) against the step's
// contracts. actionlint and zizmor check syntax and the usual hazards in `pnpm lint`; this checks what they can't.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { TESTS_FIRST_CHECK } from "@globalhost/core";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const workflow = readFileSync(`${root}templates/.github/workflows/globalhost-tests-first.yml`, "utf8");
const action = readFileSync(`${root}packages/action/action.yml`, "utf8");

describe("globalhost-tests-first.yml template", () => {
  it("runs on pull_request (never pull_request_target), with no workflow-level permissions", () => {
    expect(workflow).toMatch(/\non:\n {2}pull_request:\n/);
    expect(workflow).not.toContain("pull_request_target");
    expect(workflow).not.toContain("workflow_run");
    expect(workflow).toMatch(/\npermissions: \{\}\n/);
  });

  it("names the job after the check, for same-repo factory PRs into the default branch", () => {
    expect(workflow).toContain(`name: ${TESTS_FIRST_CHECK}\n`);
    expect(workflow).toContain("startsWith(github.event.pull_request.head.ref, 'factory/issue-')");
    expect(workflow).toContain("github.event.pull_request.head.repo.full_name == github.repository");
    expect(workflow).toContain("github.event.pull_request.base.ref == github.event.repository.default_branch");
  });

  it("holds no credential: contents read only, no secrets, OIDC, environment, variables or token", () => {
    expect(workflow).toMatch(/permissions:\n {6}contents: read #/);
    expect(workflow).not.toContain("id-token");
    expect(workflow).not.toContain("environment:");
    expect(workflow).not.toContain("secrets.");
    expect(workflow).not.toContain("vars.");
    expect(workflow).not.toContain("github.token");
    expect(workflow).not.toContain("GITHUB_TOKEN");
    expect(workflow).toContain("persist-credentials: false");
    expect(workflow).toContain("package-manager-cache: false");
  });

  it("checks out the head with full history and passes event values through env, never into run:", () => {
    expect(workflow).toContain("ref: ${{ github.event.pull_request.head.sha }}");
    expect(workflow).toContain("fetch-depth: 0");
    const runBlocks = [...workflow.matchAll(/run: \|\n((?: {10}.*\n)+)/g)].map((m) => m[1]!);
    expect(runBlocks.length).toBeGreaterThan(0);
    for (const block of runBlocks) expect(block).not.toContain("${{");
    expect(workflow).toContain("GLOBALHOST_PR_BASE_SHA: ${{ github.event.pull_request.base.sha }}");
    expect(workflow).toContain("GLOBALHOST_PR_HEAD_SHA: ${{ github.event.pull_request.head.sha }}");
    expect(workflow).toContain("GLOBALHOST_PRODUCT_PATH: ${{ steps.toolchain.outputs.path }}");
  });

  it("runs the pinned factory action's tests-first step with an input the action declares", () => {
    expect(workflow).toMatch(/uses: anlinguist\/globalhost\/packages\/action@[0-9a-f]{40} # globalhost-action-sha/);
    expect(workflow).toContain("step: tests-first");
    expect(action).toContain("\n  phase-minutes:\n");
    expect(action).toContain("GLOBALHOST_TESTS_FIRST_PHASE_MINUTES: ${{ inputs.phase-minutes }}");
    expect(action).toMatch(/\| vm-release-publish \| cloud-run-deploy \| cloud-run-rollback \| tests-first\n/);
    expect(action).toContain("\n  total-minutes:\n");
    expect(action).toContain("GLOBALHOST_TESTS_FIRST_TOTAL_MINUTES: ${{ inputs.total-minutes }}");
  });

  it("leaves room for the step's own deadline under the job's timeout, so a slow suite is reported, not cancelled", () => {
    const num = (re: RegExp) => Number(re.exec(workflow)?.[1]);
    const job = num(/\n {4}timeout-minutes: (\d+)\n/);
    const total = num(/\n {10}total-minutes: "(\d+)"\n/);
    const phase = num(/\n {10}phase-minutes: "(\d+)"\n/);
    expect(total).toBeGreaterThanOrEqual(phase);
    expect(job).toBeGreaterThanOrEqual(total + 10);
  });
});
