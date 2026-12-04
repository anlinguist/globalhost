// The installed ship workflow (templates/.github/workflows/globalhost-ship.yml) against the ship step's contracts.
// actionlint and zizmor check syntax and the usual hazards in `pnpm lint`; this checks what they can't.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { SHIP_LABEL } from "@globalhost/core";
import { CI_WORKFLOW_NAME } from "../src/index.js";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const workflow = readFileSync(`${root}templates/.github/workflows/globalhost-ship.yml`, "utf8");
const action = readFileSync(`${root}packages/action/action.yml`, "utf8");

describe("globalhost-ship.yml template", () => {
  it("triggers on the ship label, pushes to labelled PRs, CI completing and a manual dispatch, with no workflow-level permissions", () => {
    expect(workflow).toMatch(/pull_request_target:.*\n {4}types: \[labeled, synchronize\]/);
    expect(workflow).toContain(`workflows: [${CI_WORKFLOW_NAME}, globalhost-review]`);
    expect(workflow).toContain("github.event.workflow_run.name == 'globalhost-review'");
    expect(workflow).toContain(`github.event.label.name == '${SHIP_LABEL}'`);
    expect(workflow).toMatch(/\npermissions: \{\}\n/);
  });

  it("is one job per repo at a time, never cancelled, from the default branch only", () => {
    expect(workflow).toMatch(/concurrency:\n {2}group: globalhost-ship\n {2}cancel-in-progress: false\n/);
    expect(workflow).toContain("github.ref == format('refs/heads/{0}', github.event.repository.default_branch)");
    expect(workflow).toContain("github.event.workflow_run.head_repository.full_name == github.repository");
    // The job id matches the broker's job name for this workflow.
    expect(workflow).toMatch(/\njobs:\n(?: {2}#.*\n)* {2}merge:\n/);
  });

  it("runs only the pinned factory action in the globalhost-merge environment, with OIDC and nothing else", () => {
    expect(workflow).toContain("environment: globalhost-merge");
    expect(workflow).toMatch(/permissions:\n {6}id-token: write #/);
    expect(workflow).not.toMatch(/actions\/checkout/);
    // The only other step: GCP for the ledger read, pinned, and skipped until the owner sets its variable (ADR-0032).
    const uses = [...workflow.matchAll(/uses: ([^\s]+)/g)].map((m) => m[1]!.split("@")[0]);
    expect(uses).toEqual(["google-github-actions/auth", "anlinguist/globalhost/packages/action"]);
    expect(workflow).toMatch(/- if: vars\.GLOBALHOST_MERGE_POLICY_WIF_PROVIDER != ''\n {8}uses: google-github-actions\/auth@[0-9a-f]{40} #/);
    expect(workflow).not.toContain("service_account");
    expect(workflow).not.toMatch(/^\s+(-\s+)?run:/m);
    expect(workflow).not.toContain("github.token");
    expect(workflow).not.toContain("secrets.");
    expect(workflow).toContain("step: ship");
    expect(workflow).toMatch(/uses: anlinguist\/globalhost\/packages\/action@[0-9a-f]{40} # globalhost-action-sha/);
  });

  it("writes the trusted identities in the file, never in repo variables", () => {
    expect(workflow).toMatch(/owner-ids: "[1-9][0-9]*"/);
    expect(workflow).toMatch(/factory-app-slug: [a-z0-9-]+\n/);
    expect(workflow).toMatch(/owner-passkeys: /);
    const vars = [...workflow.matchAll(/\$\{\{ vars\.([A-Z_]+) \}\}/g)].map((m) => m[1]);
    expect(vars).toEqual(["GLOBALHOST_MERGE_POLICY_WIF_PROVIDER", "GLOBALHOST_TOKEN_BROKER_URL"]);
  });

  it("uses inputs the action declares", () => {
    for (const input of ["owner-ids", "factory-app-slug", "owner-passkeys", "passkey-rp-id", "ci-checks", "require-attestation", "merge-policy"]) {
      expect(action).toContain(`\n  ${input}:\n`);
      expect(workflow).toMatch(new RegExp(`\\n {10}${input}: `));
    }
    expect(workflow).toContain('require-attestation: "true"');
    // Shadow by default, in the file and the action (ADR-0032): the policy never merges until the owner writes acting.
    expect(workflow).toMatch(/\n {10}merge-policy: shadow\n/);
    expect(action).toMatch(/merge-policy:\n(?: {4}.*\n)* {4}default: "shadow"/);
    // The ship page's RP ID (ADR-0025 §4), written in the file and the action's default; never the MCP Worker's.
    expect(workflow).toMatch(/\n {10}passkey-rp-id: ship\.globalhost\.ai\n/);
    expect(action).toMatch(/passkey-rp-id:\n(?: {4}.*\n)* {4}default: "ship\.globalhost\.ai"/);
    expect(workflow).not.toMatch(/passkey-rp-id: .*mcp\.globalhost\.ai/);
    expect(action).toMatch(/require-attestation:\n(?: {4}.*\n)* {4}default: "true"/);
    expect(action).toMatch(/gate \| run \| observe \| review-gate \| review \| verify-owner-merge \| ship/);
  });
});
