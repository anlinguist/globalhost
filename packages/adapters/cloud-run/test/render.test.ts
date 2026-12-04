// The rendered release workflow, checked statically: the build job can't reach any credential (no id-token, no
// secrets, no environment, no vars, no registry login), the deploy job runs no product code and gets the build's
// output only as an artifact plus its digest, and the owner-merge check gates both. The committed sample under
// templates/cloud-run/ is exactly what the renderer produces, so CI's zizmor and actionlint lint the real output.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { RELEASE_WORKFLOW, TEMPLATE_DIR, renderReleaseWorkflow } from "../src/render.js";
import { SAMPLE } from "./sample.js";

interface Step {
  id?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
}
interface Job {
  needs?: string | string[];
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
      expect(d.steps.map((s) => s.uses!.split("@")[0])).toEqual(["actions/download-artifact", "google-github-actions/auth", "anlinguist/globalhost/packages/action"]);
    });

    it("takes the build's output only as the artifact and its digest; the target comes from the reviewed file", () => {
      const step = d.steps[2]!;
      expect(step.with).toEqual({ step: "cloud-run-deploy" });
      expect(step.env!.GLOBALHOST_IMAGE_DIGEST).toBe("${{ needs.build.outputs.digest }}");
      expect(step.env!.GLOBALHOST_PROD_PROJECT).toBe("example-prod");
      expect(JSON.parse(step.env!.GLOBALHOST_CLOUD_RUN_CONFIG!)).toMatchObject({ service: "example", rollout: { steps: [10, 50, 100] } });
    });
  });

  it("observes only after the deploy, with the read-only observer identity", () => {
    const o = job("observe");
    expect(needs(o)).toEqual(["deploy"]);
    expect(o.environment).toBeUndefined();
    expect(JSON.stringify(o)).toMatch(/GLOBALHOST_RELEASE_SA/);
    expect(JSON.stringify(o)).not.toMatch(/RUN_DEPLOY/);
  });
});
