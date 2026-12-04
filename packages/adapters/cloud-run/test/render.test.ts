// The rendered release workflow, checked statically: the build job can't reach any credential (no id-token, no
// secrets, no environment, no vars, no registry login), the deploy job runs no product code and gets the build's
// output only as an artifact plus its digest, and the owner-merge check gates both. The committed sample under
// templates/cloud-run/ is exactly what the renderer produces, so CI's zizmor and actionlint lint the real output.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { cloudRunConfigSchema } from "../src/config.js";
import { RELEASE_WORKFLOW, ROLLBACK_STEP_MINUTES, TEMPLATE_DIR, deployTimeouts, renderReleaseWorkflow } from "../src/render.js";
import { ROLLBACK_ATTEMPTS } from "../src/rollout.js";
import { OPERATION_TIMEOUT_MS } from "../src/run-api.js";
import { SAMPLE } from "./sample.js";

interface Step {
  id?: string;
  if?: string;
  "timeout-minutes"?: number;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
}
interface Job {
  needs?: string | string[];
  "timeout-minutes"?: number;
  if?: string;
  environment?: string;
  permissions?: Record<string, string>;
  outputs?: Record<string, string>;
  steps: Step[];
}
interface Workflow {
  on: unknown;
  permissions: unknown;
  jobs: Record<string, Job>;
}

const text = renderReleaseWorkflow(SAMPLE);
const wf = parse(text) as Workflow;
const job = (name: string) => wf.jobs[name]!;
const needs = (j: Job) => (j.needs === undefined ? [] : Array.isArray(j.needs) ? j.needs : [j.needs]);
const GLOBALHOST_ACTION = /^anlinguist\/globalhost\/packages\/action@[0-9a-f]{40}$/;

describe("rendered workflow", () => {
  it("matches the committed sample byte for byte (what CI lints)", () => {
    expect(readFileSync(`${TEMPLATE_DIR}${RELEASE_WORKFLOW}`, "utf8")).toBe(text);
  });

  it("refuses values that could break out of the file", () => {
    expect(() => renderReleaseWorkflow({ ...SAMPLE, defaultBranch: "main]\n  x" })).toThrow();
    expect(() => renderReleaseWorkflow({ ...SAMPLE, prodProject: "x'; rm" })).toThrow();
    expect(() => renderReleaseWorkflow({ ...SAMPLE, ownerIds: ["1\n2"] })).toThrow();
    expect(() => renderReleaseWorkflow({ ...SAMPLE, config: { ...SAMPLE.config, build: { dockerfile: "Dockerfile; curl x" } } })).toThrow();
    expect(() => renderReleaseWorkflow({ ...SAMPLE, config: { ...SAMPLE.config, build: { context: "../.." } } })).toThrow();
    expect(() => renderReleaseWorkflow({ ...SAMPLE, config: { ...SAMPLE.config, health: { path: "/x?y='z'" } } })).toThrow();
    expect(() => renderReleaseWorkflow({ ...SAMPLE, config: { ...SAMPLE.config, image: "docker.io/evil/x" } })).toThrow();
  });

  it("never interpolates github.event into a run: step", () => {
    for (const j of Object.values(wf.jobs)) for (const s of j.steps) expect(s.run ?? "").not.toMatch(/\$\{\{/);
  });
});

describe("release workflow", () => {
  it("runs on push to the default branch only, with no default permissions", () => {
    expect(wf.on).toEqual({ push: { branches: ["main"], "tags-ignore": ["**"] } });
    expect(wf.permissions).toEqual({});
    expect(Object.keys(wf.jobs)).toEqual(["verify", "build", "deploy", "observe"]);
  });

  it("checks the owner merge first, with the owner ID written in the file", () => {
    const v = job("verify");
    expect(needs(v)).toEqual([]);
    expect(v.permissions).toEqual({ contents: "read", "pull-requests": "read" });
    expect(v.steps[0]!.uses).toMatch(GLOBALHOST_ACTION);
    expect(v.steps[0]!.with).toEqual({ step: "verify-owner-merge", "owner-ids": "47403803" });
  });

  describe("build job: trying to reach prod credentials finds none", () => {
    const b = job("build");
    const body = JSON.stringify(b);

    it("has only contents: read: no id-token, so it can't mint a WIF token for any provider", () => {
      expect(needs(b)).toEqual(["verify"]);
      expect(b.permissions).toEqual({ contents: "read" });
    });

    it("has no environment (the deployer's WIF binding requires `release`)", () => {
      expect(b.environment).toBeUndefined();
    });

    it("references no secret, variable, token or cloud auth action", () => {
      expect(body).not.toMatch(/secrets\.|vars\.|github\.token|GITHUB_TOKEN|id-token|google-github-actions|docker login|gcloud|ACTIONS_ID_TOKEN/);
    });

    it("doesn't persist the checkout token, and builds with a digest-pinned BuildKit, exporting a layout rather than pushing", () => {
      expect(b.steps[0]!.with).toEqual({ "persist-credentials": false });
      const build = b.steps.find((s) => s.id === "image")!;
      expect(build.env!.BUILDKIT_IMAGE).toMatch(/^moby\/buildkit:v[0-9.]+@sha256:[0-9a-f]{64}$/);
      expect(build.run).toMatch(/--output "type=oci,dest=\$RUNNER_TEMP\/image,tar=false"/);
      expect(build.run).toMatch(/--provenance=false --sbom=false/);
      expect(build.run).not.toMatch(/--push|type=registry|type=image/);
    });

    it("exposes only the digest as an output", () => {
      expect(b.outputs).toEqual({ digest: "${{ steps.image.outputs.digest }}" });
    });
  });

  describe("deploy job: runs no product code", () => {
    const d = job("deploy");

    it("needs both the owner check and the build, and is the only job in the release environment", () => {
      expect(needs(d).sort()).toEqual(["build", "verify"]);
      expect(d.environment).toBe("release");
      expect(Object.entries(wf.jobs).filter(([, j]) => j.environment !== undefined).map(([n]) => n)).toEqual(["deploy"]);
      expect(d.permissions).toEqual({ contents: "read", "id-token": "write" });
    });

    it("never checks out the repo or runs a shell step", () => {
      expect(d.steps.some((s) => s.uses?.startsWith("actions/checkout"))).toBe(false);
      expect(d.steps.some((s) => s.run !== undefined)).toBe(false);
      expect(d.steps.map((s) => s.uses!.split("@")[0])).toEqual(["actions/download-artifact", "google-github-actions/auth", "anlinguist/globalhost/packages/action", "anlinguist/globalhost/packages/action"]);
    });

    it("takes the build's output only as the artifact and its digest; the target comes from the reviewed file", () => {
      const step = d.steps[2]!;
      expect(step.with).toEqual({ step: "cloud-run-deploy" });
      expect(step.env!.GLOBALHOST_IMAGE_DIGEST).toBe("${{ needs.build.outputs.digest }}");
      expect(step.env!.GLOBALHOST_PROD_PROJECT).toBe("example-prod");
      expect(JSON.parse(step.env!.GLOBALHOST_CLOUD_RUN_CONFIG!)).toMatchObject({ service: "example", rollout: { steps: [10, 50, 100] } });
    });
  });

  describe("rollback when the deploy job fails, is cancelled or times out", () => {
    const d = job("deploy");
    const rb = d.steps[3]!;

    it("ends with an idempotent rollback step on cancelled() || failure(), same job, same identity, no product code", () => {
      expect(rb.if).toBe("cancelled() || failure()");
      expect(rb.uses).toMatch(GLOBALHOST_ACTION);
      expect(rb.uses).toBe(d.steps[2]!.uses);
      expect(rb.with).toEqual({ step: "cloud-run-rollback" });
      // Only the target, from the reviewed file: nothing from the build, no artifact, no GitHub token.
      expect(Object.keys(rb.env!).sort()).toEqual(["GLOBALHOST_CLOUD_RUN_CONFIG", "GLOBALHOST_PROD_PROJECT"]);
      expect(rb.env!.GLOBALHOST_CLOUD_RUN_CONFIG).toBe(d.steps[2]!.env!.GLOBALHOST_CLOUD_RUN_CONFIG);
      // The auth step before it has no condition, so it ran (or the job failed before any write).
      expect(d.steps[1]!.if).toBeUndefined();
    });

    it("the deploy step's timeout covers its worst case, and the job's leaves the rollback step its full budget", () => {
      const { stepMinutes, jobMinutes } = deployTimeouts(cloudRunConfigSchema.parse(SAMPLE.config));
      expect(d.steps[2]!["timeout-minutes"]).toBe(stepMinutes);
      expect(rb["timeout-minutes"]).toBe(ROLLBACK_STEP_MINUTES);
      expect(d["timeout-minutes"]).toBe(jobMinutes);
      expect(jobMinutes).toBeGreaterThanOrEqual(stepMinutes + ROLLBACK_STEP_MINUTES + 10);
      expect(jobMinutes).toBeLessThanOrEqual(360);
      // Every rollback attempt waiting out its operation fits in the rollback step.
      expect(ROLLBACK_STEP_MINUTES * 60_000).toBeGreaterThan(ROLLBACK_ATTEMPTS * OPERATION_TIMEOUT_MS);
    });

    it("the deploy step's budget includes every soak and every write at its limit", () => {
      const cfg = cloudRunConfigSchema.parse({ ...SAMPLE.config, rollout: { steps: [10, 50, 100], soakSeconds: 600 } });
      const { stepMinutes } = deployTimeouts(cfg);
      expect(stepMinutes * 60_000).toBeGreaterThan(3 * 600_000 + 5 * OPERATION_TIMEOUT_MS + ROLLBACK_ATTEMPTS * OPERATION_TIMEOUT_MS);
    });

    it("refuses a rollout whose worst case can't fit in GitHub's 6-hour job limit", () => {
      const config = { ...SAMPLE.config, health: { probes: 60, intervalSeconds: 60 }, rollout: { steps: [10, 50, 100], soakSeconds: 1800 } };
      expect(() => renderReleaseWorkflow({ ...SAMPLE, config })).toThrow(/6-hour/);
    });
  });

  it("observes after the deploy whatever its result (only once the owner check passed), with the read-only observer identity", () => {
    const o = job("observe");
    expect(needs(o).sort()).toEqual(["deploy", "verify"]);
    expect(o.if).toBe("always() && needs.verify.result == 'success'");
    expect(JSON.stringify(o)).toContain("needs.deploy.result");
    expect(o.environment).toBeUndefined();
    expect(JSON.stringify(o)).toMatch(/GLOBALHOST_RELEASE_SA/);
    expect(JSON.stringify(o)).not.toMatch(/RUN_DEPLOY/);
  });
});
