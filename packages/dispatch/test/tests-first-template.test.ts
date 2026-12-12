// The installed tests-first workflow (templates/.github/workflows/globalhost-tests-first.yml) against the step's
// contracts. actionlint and zizmor check syntax and the usual hazards in `pnpm lint`; this checks what they can't.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { TESTS_FIRST_CHECK } from "@globalhost/core";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const workflow = readFileSync(`${root}templates/.github/workflows/globalhost-tests-first.yml`, "utf8");
const action = readFileSync(`${root}packages/action/action.yml`, "utf8");
/** The two jobs' blocks: the run job (PR code, no write token) and the report job (posts the check, no PR code). */
const runJob = workflow.slice(workflow.indexOf("\n  tests-first:\n"), workflow.indexOf("\n  report:\n"));
const reportJob = workflow.slice(workflow.indexOf("\n  report:\n"));

describe("globalhost-tests-first.yml template", () => {
  it("runs on pull_request (never pull_request_target), with no workflow-level permissions", () => {
    expect(workflow).toMatch(/\non:\n {2}pull_request:\n/);
    expect(workflow).not.toContain("pull_request_target");
    expect(workflow).not.toContain("workflow_run");
    expect(workflow).toMatch(/\npermissions: \{\}\n/);
  });

  it("runs both jobs only for same-repo factory PRs into the default branch; no job is named after the check", () => {
    // The report job posts globalhost/tests-first through the API; a job of that name would be a second, failing copy.
    expect(workflow).not.toContain(`name: ${TESTS_FIRST_CHECK}\n`);
    for (const job of [runJob, reportJob]) {
      expect(job).toContain("startsWith(github.event.pull_request.head.ref, 'factory/issue-')");
      expect(job).toContain("github.event.pull_request.head.repo.full_name == github.repository");
      expect(job).toContain("github.event.pull_request.base.ref == github.event.repository.default_branch");
    }
  });

  it("doesn't re-run on ready_for_review: marking a draft ready changes no commit (the ship action does it, ADR-0025)", () => {
    expect(workflow).toMatch(/\n {4}types: \[opened, synchronize, reopened\]\n/);
    expect(workflow).not.toMatch(/types: \[[^\]]*ready_for_review/);
  });

  it("the run job holds no credential: contents read only, no secrets, OIDC, environment, variables or token", () => {
    expect(runJob).toMatch(/permissions:\n {6}contents: read #/);
    expect(workflow).not.toContain("id-token");
    expect(workflow).not.toContain("environment:");
    expect(workflow).not.toContain("secrets.");
    expect(workflow).not.toContain("vars.");
    expect(runJob).not.toContain("github.token");
    expect(runJob).not.toContain("GITHUB_TOKEN");
    expect(runJob).not.toContain("checks:");
    expect(runJob).toContain("persist-credentials: false");
    expect(runJob).toContain("package-manager-cache: false");
  });

  it("the run job never goes red on a finding and hands its report and outcome to the report job", () => {
    expect(runJob).toMatch(/- id: check\n {8}uses: anlinguist\/globalhost\/packages\/action@[0-9a-f]{40} # globalhost-action-sha.*\n(?: {8}#.*\n)* {8}continue-on-error: true\n/);
    expect(runJob).toContain("report: ${{ steps.check.outputs.report }}");
    expect(runJob).toContain("outcome: ${{ steps.check.outcome }}");
    expect(action).toContain("value: ${{ steps.dispatch.outputs.report }}");
  });

  it("the report job runs no PR code: checks write only, no checkout, the report passed through env", () => {
    expect(reportJob).toContain("needs: tests-first");
    expect(reportJob).toContain("!cancelled()");
    expect(reportJob).toMatch(/permissions:\n {6}checks: write #[^\n]*\n {4}steps:/);
    expect(reportJob).not.toContain("actions/checkout");
    expect(reportJob).not.toContain("run:");
    expect(reportJob).toContain("step: tests-first-report");
    expect(reportJob).toContain("GITHUB_TOKEN: ${{ github.token }}");
    expect(reportJob).toContain("GLOBALHOST_PR_HEAD_SHA: ${{ github.event.pull_request.head.sha }}");
    expect(reportJob).toContain("GLOBALHOST_TESTS_FIRST_REPORT: ${{ needs.tests-first.outputs.report }}");
    expect(reportJob).toContain("GLOBALHOST_TESTS_FIRST_RESULT: ${{ needs.tests-first.outputs.outcome || needs.tests-first.result }}");
    expect(action).toMatch(/\| tests-first \| tests-first-report\n/);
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
    expect(action).toMatch(/\| vm-release-publish \| cloud-run-deploy \| cloud-run-rollback \| worker-release-deploy \| worker-preview-deploy \| worker-preview-delete \| tests-first \| tests-first-report\n/);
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
