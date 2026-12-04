// The rendered release workflow, checked statically: the publish job runs no product code, the build job holds no
// credentials, and the owner-merge check gates both. Plus: the committed sample under templates/gce-vm-pull/ is exactly
// what the renderer produces, so CI's zizmor and actionlint lint the real output.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { PULLER_SCRIPT, RELEASE_WORKFLOW, TEMPLATE_DIR, renderReleaseFiles } from "../src/render.js";
import { SAMPLE } from "./sample.js";

interface Step {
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
  steps: Step[];
}
interface Workflow {
  on: unknown;
  permissions: unknown;
  jobs: Record<string, Job>;
}

const files = renderReleaseFiles(SAMPLE);
const text = files[RELEASE_WORKFLOW]!;
const wf = parse(text) as Workflow;
const job = (name: string) => wf.jobs[name]!;
const needs = (j: Job) => (j.needs === undefined ? [] : Array.isArray(j.needs) ? j.needs : [j.needs]);
const GLOBALHOST_ACTION = /^anlinguist\/globalhost\/packages\/action@[0-9a-f]{40}$/;

describe("rendered files", () => {
  it("match the committed sample byte for byte (what CI lints)", () => {
    for (const [path, body] of Object.entries(files)) {
      expect(readFileSync(`${TEMPLATE_DIR}${path}`, "utf8"), path).toBe(body);
    }
    expect(Object.keys(files).sort()).toEqual(
      [RELEASE_WORKFLOW, PULLER_SCRIPT, "deploy/example-pull.service", "deploy/example-pull.timer", "deploy/example.service"].sort(),
    );
  });

  it("refuse values that could break out of the files they're rendered into", () => {
    expect(() => renderReleaseFiles({ ...SAMPLE, product: "Example; rm" })).toThrow();
    expect(() => renderReleaseFiles({ ...SAMPLE, defaultBranch: "main]\n  x" })).toThrow();
    expect(() => renderReleaseFiles({ ...SAMPLE, ownerIds: ["47403803\nfoo"] })).toThrow();
    expect(() => renderReleaseFiles({ ...SAMPLE, config: { ...SAMPLE.config, build: { pack: ["dist; curl x"] } } })).toThrow();
    expect(() => renderReleaseFiles({ ...SAMPLE, config: { ...SAMPLE.config, build: { pack: ["../etc"] } } })).toThrow();
    expect(() => renderReleaseFiles({ ...SAMPLE, config: { ...SAMPLE.config, build: { pack: ["dist"], scripts: ["build && curl"] } } })).toThrow();
    expect(() => renderReleaseFiles({ ...SAMPLE, config: { ...SAMPLE.config, entrypoint: "/etc/passwd.js" } })).toThrow();
  });
});

describe("release workflow", () => {
  it("runs on push to the default branch only, with no default permissions", () => {
    expect(wf.on).toEqual({ push: { branches: ["main"], "tags-ignore": ["**"] } });
    expect(wf.permissions).toEqual({});
    expect(Object.keys(wf.jobs)).toEqual(["verify", "build", "publish", "observe"]);
  });

  it("checks the owner merge first, in its own read-only job, with the owner ID written in the file", () => {
    const v = job("verify");
    expect(needs(v)).toEqual([]);
    expect(v.if).toBe("github.ref == format('refs/heads/{0}', github.event.repository.default_branch)");
    expect(v.permissions).toEqual({ contents: "read", "pull-requests": "read" });
    expect(v.steps).toHaveLength(1);
    expect(v.steps[0]!.uses).toMatch(GLOBALHOST_ACTION);
    expect(v.steps[0]!.with).toEqual({ step: "verify-owner-merge", "owner-ids": "47403803" });
    expect(text).not.toMatch(/owner-ids: .*\$\{\{/);
  });

  it("builds only after the check, with no identity, secrets or environment", () => {
    const b = job("build");
    expect(needs(b)).toEqual(["verify"]);
    expect(b.permissions).toEqual({ contents: "read" });
    expect(b.environment).toBeUndefined();
    const body = JSON.stringify(b);
    expect(body).not.toMatch(/secrets\.|id-token|vars\./);
    expect(b.steps[0]!.uses).toMatch(/^actions\/checkout@[0-9a-f]{40}$/);
    expect(b.steps[0]!.with).toEqual({ "persist-credentials": false });
    const runs = b.steps.flatMap((s) => (s.run ? [s.run] : [])).join("\n");
    expect(runs).toContain("npm ci --omit=dev --ignore-scripts");
    expect(runs).toMatch(/tar -czf "\$RUNNER_TEMP\/release\.tgz" --hard-dereference /);
    expect(runs).toContain("npm run build:server");
  });

  it("publishes with no product code: no checkout, no run steps, only the artifact, WIF and the pinned factory action", () => {
    const p = job("publish");
    expect(needs(p).sort()).toEqual(["build", "verify"]);
    expect(p.environment).toBe("release");
    expect(p.permissions).toEqual({ contents: "read", "id-token": "write" });
    expect(p.steps.every((s) => s.run === undefined)).toBe(true);
    const uses = p.steps.map((s) => s.uses!.replace(/@.*/, ""));
    expect(uses).toEqual(["actions/download-artifact", "google-github-actions/auth", "anlinguist/globalhost/packages/action"]);
    expect(p.steps[2]!.uses).toMatch(GLOBALHOST_ACTION);
    expect(p.steps[2]!.with).toEqual({ step: "vm-release-publish" });
    expect(p.steps[2]!.env).toMatchObject({
      GLOBALHOST_RELEASE_BUCKET: "example-prod-example-releases",
      GLOBALHOST_RELEASE_KMS_KEY: "projects/example-prod/locations/us-central1/keyRings/example-release/cryptoKeys/release-signing/cryptoKeyVersions/1",
      GLOBALHOST_RELEASE_PQ_KMS_KEY: "projects/example-prod/locations/us-central1/keyRings/example-release/cryptoKeys/release-signing-slhdsa/cryptoKeyVersions/1",
    });
    // Nothing from the repo is checked out or executed, and no secret is read.
    expect(JSON.stringify(p)).not.toMatch(/checkout|secrets\.|npm|node |\.\/|working-directory/);
  });

  it("observes after publishing, with no cloud identity", () => {
    const o = job("observe");
    expect(needs(o)).toEqual(["publish"]);
    expect(o.permissions).toEqual({ contents: "read", issues: "write", "pull-requests": "write", checks: "read" });
    expect(o.steps.map((s) => s.with?.step)).toEqual(["observe"]);
  });

  it("pins every action by commit SHA and keeps event data out of shell lines", () => {
    for (const j of Object.values(wf.jobs)) {
      for (const s of j.steps) {
        if (s.uses) expect(s.uses, s.uses).toMatch(/^[A-Za-z0-9-]+\/[A-Za-z0-9._/-]+@[0-9a-f]{40}$/);
        if (s.run) expect(s.run).not.toMatch(/\$\{\{/);
      }
    }
    expect(text).not.toMatch(/\$\{\{\s*github\.event\.(?!repository\.default_branch)/);
  });
});

describe("VM units", () => {
  it("run the puller as a oneshot that can't see the app's data, every minute", () => {
    const svc = files["deploy/example-pull.service"]!;
    expect(svc).toContain("Type=oneshot");
    expect(svc).toContain("ExecStart=/usr/bin/node /usr/local/lib/globalhost/globalhost-pull.mjs check");
    expect(svc).toContain("ReadWritePaths=/opt/example");
    expect(svc).toContain("ProtectSystem=strict");
    expect(svc).toContain("PrivateDevices=yes");
    expect(svc).toContain("RestrictSUIDSGID=yes");
    expect(svc).toMatch(/^CapabilityBoundingSet=~CAP_MKNOD /m);
    expect(svc).toContain("SuccessExitStatus=75");
    expect(svc).toContain("InaccessiblePaths=-/var/lib/example");
    expect(svc).toContain("InaccessiblePaths=-/etc/example/app.env");
    expect(svc).toContain("Environment=GLOBALHOST_HEALTH_URL=http://127.0.0.1:3000/api/health");
    // Both installed public keys: the puller requires a signature from each (ADR-0022 §8a).
    expect(svc).toContain("Environment=GLOBALHOST_PUBLIC_KEY=/etc/example/release-signing.pem");
    expect(svc).toContain("Environment=GLOBALHOST_PQ_PUBLIC_KEY=/etc/example/release-signing-slhdsa.pem");
    expect(files["deploy/example-pull.timer"]).toContain("OnUnitInactiveSec=1min");
  });

  it("run the app from `current` as its own user, with the puller's commit file and the owner's secrets file", () => {
    const app = files["deploy/example.service"]!;
    expect(app).toContain("User=example");
    expect(app).toContain("EnvironmentFile=/opt/example/current/.release.env");
    expect(app).toContain("EnvironmentFile=/etc/example/app.env");
    expect(app).toContain("ExecStart=/usr/bin/node /opt/example/current/dist/server/index.js");
    expect(app).toContain("ReadWritePaths=/var/lib/example");
    expect(app).toContain("PrivateDevices=yes");
    expect(app).toContain("RestrictSUIDSGID=yes");
  });
});
