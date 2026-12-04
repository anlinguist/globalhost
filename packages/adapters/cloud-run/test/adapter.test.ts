import { describe, expect, it } from "vitest";
import { createRegistry, validateFactoryConfig } from "@globalhost/core";
import { cloudRunConfigSchema } from "../src/config.js";
import { cloudRun, cloudRunReleaseSafety, createCloudRunAdapter } from "../src/index.js";
import { isRevisionUrl } from "../src/health.js";
import { COMMIT_LABEL } from "../src/rollout.js";
import { FakeRun, IMAGE, IMAGE_REF, SHA } from "./fakes.js";

const cfg = { service: "example", region: "us-central1", image: IMAGE };

describe("config", () => {
  it("applies the ADR-0032 defaults", () => {
    expect(cloudRunConfigSchema.parse(cfg)).toMatchObject({
      build: { context: ".", dockerfile: "Dockerfile" },
      health: { path: "/api/health", expectCommit: true, probes: 10, intervalSeconds: 6, maxLatencyMs: 2000, maxFailureRatio: 0 },
      rollout: { steps: [10, 50, 100], soakSeconds: 180 },
    });
  });

  it.each([
    [{ rollout: { steps: [50, 10, 100] } }, "steps out of order"],
    [{ rollout: { steps: [10, 50] } }, "steps that never reach 100"],
    [{ image: `${IMAGE}:latest` }, "an image with a tag"],
    [{ image: `${IMAGE}@sha256:${"0".repeat(64)}` }, "an image with a digest"],
    [{ image: "gcr.io/example-prod/example" }, "a registry that isn't Artifact Registry"],
    [{ health: { maxFailureRatio: 0.9 } }, "a failure budget over half"],
    [{ unknown: 1 }, "an unknown key"],
  ])("rejects %j (%s)", (over, why) => {
    expect(why).toBeTruthy();
    expect(cloudRunConfigSchema.safeParse({ ...cfg, ...over }).success).toBe(false);
  });
});

describe("ADR-0015 §9 declaration", () => {
  it("declares all three for a staged config", () => {
    expect(cloudRunReleaseSafety(cloudRunConfigSchema.parse(cfg))).toEqual({ buildDeploySplit: true, stagedRollout: true, autoRollback: true });
  });

  it("a straight-to-100% rollout isn't staged", () => {
    expect(cloudRunReleaseSafety(cloudRunConfigSchema.parse({ ...cfg, rollout: { steps: [100] } })).stagedRollout).toBe(false);
  });

  it("an invalid config declares nothing", () => {
    expect(cloudRunReleaseSafety({ service: "x" })).toEqual({ buildDeploySplit: false, stagedRollout: false, autoRollback: false });
  });

  it("lets validate accept L3 through cloud-run, and refuse it for [100]", () => {
    const registry = createRegistry(
      [{ id: "web", configSchema: cloudRunConfigSchema.pick({}), preview: { kinds: [], outputs: [], inputs: [] }, release: { allowedAdapters: ["cloud-run"] } }],
      [cloudRun],
    );
    const y = (release: unknown) => ({ version: 1, product: "demo", owners: [{ login: "o", id: 1 }], autonomy: "L3", parts: { web: { path: ".", profile: "web", release: [release] } } });
    expect(validateFactoryConfig(y({ adapter: "cloud-run", config: cfg }), registry)).toMatchObject({ ok: true });
    const r = validateFactoryConfig(y({ adapter: "cloud-run", config: { ...cfg, rollout: { steps: [100] } } }), registry);
    expect(r.ok ? [] : r.errors.map((e) => e.code)).toEqual(["l3_release_unsafe"]);
  });

  it("puts only the release workflow (plus releaseInputs) in the execution set", () => {
    expect(cloudRun.releaseExecutionSet!({ name: "web", path: "." }, cloudRunConfigSchema.parse(cfg))).toEqual({ globs: [".github/workflows/globalhost-release.yml"] });
    expect(cloudRun.releaseExecutionSet!({ name: "web", path: "." }, cloudRunConfigSchema.parse({ ...cfg, releaseInputs: ["deploy/**"] }))).toEqual({
      globs: [".github/workflows/globalhost-release.yml", "deploy/**"],
    });
  });
});

describe("observer view", () => {
  const ctx = { product: "p", part: "web", sha: SHA, environment: { gcpProject: "example-prod", region: "us-central1" } };

  it("is live only when one ready revision serves 100%, labelled with the commit, running a digest of the configured image", async () => {
    const fake = new FakeRun();
    const adapter = createCloudRunAdapter({ accessToken: async () => "t", api: () => fake });
    const handle = await adapter.release(ctx, cloudRunConfigSchema.parse(cfg));
    expect(await adapter.verifyLive!(handle)).toEqual({ state: "not-live", reason: "not-updated", final: false });

    fake.revisions.set("example-new", { labels: { [COMMIT_LABEL]: SHA }, containers: [{ image: IMAGE_REF }], conditions: [{ type: "Ready", state: "CONDITION_SUCCEEDED" }] });
    fake.service.trafficStatuses = [{ revision: "example-prev", percent: 90 }, { revision: "example-new", percent: 10 }];
    expect(await adapter.verifyLive!(handle)).toEqual({ state: "not-live", reason: "split-traffic", final: false });

    fake.service.trafficStatuses = [{ revision: "example-new", percent: 100 }];
    expect(await adapter.verifyLive!(handle)).toEqual({ state: "live", via: "digest" });
    expect(await adapter.status(handle)).toMatchObject({ state: "succeeded" });

    // A tag-only image, or another repository, is not this release even with the right label.
    fake.revisions.get("example-new")!.containers = [{ image: `${IMAGE}:${SHA}` }];
    expect((await adapter.verifyLive!(handle)).state).toBe("not-live");
    fake.revisions.get("example-new")!.containers = [{ image: `us-central1-docker.pkg.dev/other/app/example@sha256:${"c".repeat(64)}` }];
    expect((await adapter.verifyLive!(handle)).state).toBe("not-live");
  });

  it("needs a prod project", async () => {
    await expect(cloudRun.release({ ...ctx, environment: { gcpProject: "", region: "" } }, cloudRunConfigSchema.parse(cfg))).rejects.toThrow(/environments.prod/);
  });
});

describe("isRevisionUrl", () => {
  it.each([
    ["https://ctag---example-abc123-uc.a.run.app", true],
    ["https://example-abc123-uc.a.run.app/", true],
    ["https://ctag---example-123456789012.us-central1.run.app", true],
    ["https://x.evil.example.run.app", false],
    ["http://ctag---example.a.run.app", false],
    ["https://run.app.evil.example", false],
    ["https://user:pw@x.a.run.app", false],
    ["https://x.a.run.app:8443", false],
    ["https://x.a.run.app/?q=1", false],
    ["https://169.254.169.254/", false],
  ])("%s → %s", (url, ok) => expect(isRevisionUrl(url)).toBe(ok));
});
