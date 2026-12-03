import { describe, expect, it } from "vitest";
import {
  ADAPTER_ID,
  HealthCheckError,
  createGceVmPullAdapter,
  gceVmPull,
  gceVmPullConfigSchema,
  isHealthUrl,
  readHealthCommit,
  type GceVmPullConfig,
} from "../src/index.js";
import { SAMPLE } from "./sample.js";

const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const HEALTH = "https://app.example.com/api/health";
const config: GceVmPullConfig = gceVmPullConfigSchema.parse(SAMPLE.config);
const ctx = { product: "example", part: "web", sha: SHA, environment: { gcpProject: "example-prod", region: "us-central1" } };

function healthFetch(answer: () => Response | Promise<Response>) {
  const seen: Array<{ url: string; init: RequestInit }> = [];
  const f = (async (input: string | URL, init: RequestInit = {}) => {
    seen.push({ url: String(input), init });
    return answer();
  }) as typeof fetch;
  return { f, seen };
}

describe("config", () => {
  it("accepts the sample and fills defaults", () => {
    expect(config.build.nodeVersion).toBe("24");
    expect(config.nodePath).toBe("/usr/bin/node");
  });

  it.each([
    ["an http health URL", { healthUrl: "http://app.example.com/api/health" }],
    ["another health path", { healthUrl: "https://app.example.com/healthz" }],
    ["a health URL with a query", { healthUrl: "https://app.example.com/api/health?x=1" }],
    ["a health URL with credentials", { healthUrl: "https://u:p@app.example.com/api/health" }],
    ["a bucket with uppercase", { bucket: "Releases" }],
    ["a key without a version", { signingKey: "projects/example-prod/locations/us-central1/keyRings/r/cryptoKeys/k" }],
    ["no post-quantum key", { pqSigningKey: undefined }],
    ["a post-quantum key without a version", { pqSigningKey: "projects/example-prod/locations/us-central1/keyRings/r/cryptoKeys/k" }],
    [
      "the classical key as the post-quantum one",
      { pqSigningKey: "projects/example-prod/locations/us-central1/keyRings/example-release/cryptoKeys/release-signing/cryptoKeyVersions/2" },
    ],
    ["a privileged port", { port: 80 }],
    ["an unknown field", { deployCommand: "ssh vm" }],
  ])("refuses %s", (_name, over) => {
    expect(gceVmPullConfigSchema.safeParse({ ...SAMPLE.config, ...over }).success).toBe(false);
  });
});

describe("release execution set", () => {
  it("is the release workflow and everything under deploy/", () => {
    expect(gceVmPull.releaseExecutionSet!({ name: "web", path: "." }, config)).toEqual({ globs: [".github/workflows/globalhost-release.yml", "deploy/**"] });
  });

  it("adds configured release inputs", () => {
    const set = gceVmPull.releaseExecutionSet!({ name: "web", path: "." }, { ...config, releaseInputs: ["scripts/release/**"] });
    expect(set.globs).toContain("scripts/release/**");
  });
});

describe("observer view", () => {
  it("records only the health URL, with no I/O", async () => {
    const { f, seen } = healthFetch(() => Response.json({ commit: SHA }));
    const adapter = createGceVmPullAdapter({ fetch: f });
    expect(await adapter.release(ctx, config)).toEqual({ adapter: ADAPTER_ID, sha: SHA, data: { healthUrl: HEALTH } });
    expect(seen).toEqual([]);
  });

  it("is live only when the app reports the merged commit", async () => {
    let commit = OTHER;
    const { f, seen } = healthFetch(() => Response.json({ commit }));
    const adapter = createGceVmPullAdapter({ fetch: f });
    const handle = await adapter.release(ctx, config);
    expect(await adapter.status(handle)).toMatchObject({ state: "running" });
    expect(await adapter.verifyLive!(handle)).toEqual({ state: "not-live", reason: "not-updated", final: false });
    commit = SHA;
    expect(await adapter.status(handle)).toMatchObject({ state: "succeeded" });
    expect(await adapter.verifyLive!(handle)).toEqual({ state: "live", via: "health" });
    expect(seen.every((s) => s.url === HEALTH && s.init.redirect === "manual")).toBe(true);
  });

  it("treats an unreadable health endpoint as not yet, and throws a HealthCheckError from verifyLive", async () => {
    const { f } = healthFetch(() => new Response("bad gateway", { status: 502 }));
    const adapter = createGceVmPullAdapter({ fetch: f });
    const handle = await adapter.release(ctx, config);
    expect(await adapter.status(handle)).toMatchObject({ state: "running" });
    await expect(adapter.verifyLive!(handle)).rejects.toMatchObject({ name: "HealthCheckError", reason: "http", httpStatus: 502 });
  });

  it("refuses a handle that isn't its own or points somewhere else", async () => {
    const adapter = createGceVmPullAdapter({ fetch: healthFetch(() => Response.json({ commit: SHA })).f });
    await expect(adapter.status({ adapter: "cloud-build-trigger", sha: SHA, data: {} })).rejects.toThrow(/belongs to adapter/);
    await expect(adapter.status({ adapter: ADAPTER_ID, sha: SHA, data: { healthUrl: "https://evil.example/steal" } })).rejects.toThrow(/healthUrl/);
  });
});

describe("health contract", () => {
  it("accepts only https://<host>/api/health", () => {
    expect(isHealthUrl(HEALTH)).toBe(true);
    expect(isHealthUrl("https://app.example.com/api/health/")).toBe(false);
    expect(isHealthUrl("https://app.example.com/api/health#x")).toBe(false);
    expect(isHealthUrl("https://APP.example.com/api/health")).toBe(false); // not canonical
  });

  it.each([
    ["extra fields", () => Response.json({ commit: SHA, version: "1.2.3" }), "malformed"],
    ["a short commit", () => Response.json({ commit: "abc123" }), "malformed"],
    ["not JSON", () => new Response("ok"), "malformed"],
    ["an oversized body", () => new Response(JSON.stringify({ commit: SHA, pad: "x".repeat(2000) })), "malformed"],
    ["a redirect", () => new Response(null, { status: 302, headers: { location: "https://elsewhere/" } }), "http"],
    ["a network error", () => Promise.reject(new TypeError("fetch failed")), "unreachable"],
  ] as const)("refuses %s", async (_name, answer, reason) => {
    const { f } = healthFetch(answer);
    const e = await readHealthCommit(HEALTH, f).catch((err: unknown) => err);
    expect(e).toBeInstanceOf(HealthCheckError);
    expect((e as HealthCheckError).reason).toBe(reason);
  });
});
