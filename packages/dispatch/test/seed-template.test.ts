// The dev seed workflow template (templates/.github/workflows/globalhost-seed.yml, ADR-0036). actionlint and zizmor
// check syntax and the usual hazards in `pnpm lint`; this checks what the factory's WIF provider relies on.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const text = readFileSync(`${root}templates/.github/workflows/globalhost-seed.yml`, "utf8");
const workflow = parseYaml(text) as {
  on: Record<string, unknown>;
  permissions: unknown;
  concurrency?: unknown;
  jobs: Record<string, { if?: string; concurrency?: unknown; permissions: Record<string, string>; env?: Record<string, string>; environment?: unknown; steps: { uses?: string; run?: string; name?: string; with?: Record<string, unknown> }[] }>;
};

describe("globalhost-seed.yml template", () => {
  it("runs on a push to main touching the seed, or by hand; nothing a PR or another workflow can start", () => {
    expect(Object.keys(workflow.on).sort()).toEqual(["push", "workflow_dispatch"]);
    expect(workflow.on.push).toEqual({ branches: ["main"], paths: ["seed/**", ".github/workflows/globalhost-seed.yml"] });
    expect(workflow.on.workflow_dispatch).toBeNull();
    expect(text).not.toMatch(/pull_request|workflow_run|workflow_call|repository_dispatch/);
  });

  it("has one job, on the default branch only, with contents: read and id-token: write and nothing at the top", () => {
    expect(workflow.permissions).toEqual({});
    expect(Object.keys(workflow.jobs)).toEqual(["seed"]);
    const job = workflow.jobs.seed!;
    expect(job.if).toBe("github.ref == format('refs/heads/{0}', github.event.repository.default_branch)");
    expect(job.permissions).toEqual({ "contents": "read", "id-token": "write" });
    // Job-level, so a run the `if` skips never takes the group's waiting slot from a default-branch run.
    expect(workflow.concurrency).toBeUndefined();
    expect(job.concurrency).toEqual({ group: "globalhost-seed", "cancel-in-progress": false });
  });

  it("pins every action by SHA, keeps no checkout credentials and writes no cache", () => {
    const steps = workflow.jobs.seed!.steps;
    for (const s of steps.filter((x) => x.uses)) expect(s.uses).toMatch(/^[a-z0-9-]+\/[a-z0-9-]+@[0-9a-f]{40}$/);
    expect(steps.find((s) => s.uses?.startsWith("actions/checkout@"))!.with).toEqual({ "persist-credentials": false });
    expect(steps.find((s) => s.uses?.startsWith("actions/setup-node@"))!.with).toMatchObject({ "package-manager-cache": false });
  });

  it("installs without scripts before authenticating, then seeds the dev project without touching users", () => {
    const steps = workflow.jobs.seed!.steps;
    const install = steps.findIndex((s) => s.run === "npm ci --ignore-scripts");
    const auth = steps.findIndex((s) => s.uses?.startsWith("google-github-actions/auth@"));
    const seed = steps.findIndex((s) => s.run === "npm run seed:dev -- --skip-users");
    expect(install).toBeGreaterThan(-1);
    expect(auth).toBeGreaterThan(install);
    expect(seed).toBe(steps.length - 1);
    expect(seed).toBeGreaterThan(auth);
    expect(steps[auth]!.with).toEqual({
      project_id: "example-dev",
      workload_identity_provider: "${{ vars.GLOBALHOST_SEED_WIF_PROVIDER }}",
      service_account: "${{ vars.GLOBALHOST_SEED_SA }}",
    });
    expect(workflow.jobs.seed!.env).toEqual({ SEED_PROJECT: "example-dev" });
  });

  it("interpolates no expression into a run step and reads no secrets", () => {
    for (const s of workflow.jobs.seed!.steps.filter((x) => x.run)) expect(s.run).not.toContain("${{");
    expect(text).not.toContain("secrets.");
  });
});
