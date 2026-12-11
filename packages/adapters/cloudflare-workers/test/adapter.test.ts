import { describe, expect, it } from "vitest";
import { HealthCheckError } from "@globalhost/adapter-gce-vm-pull";
import { ADAPTER_ID, cloudflareWorkers, cloudflareWorkersConfigSchema, createCloudflareWorkersAdapter, type CloudflareWorkersConfig } from "../src/index.js";

const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const HEALTH = "https://example.com/api/health";
const SAMPLE = { worker: "example-site", healthUrl: HEALTH };
const config: CloudflareWorkersConfig = cloudflareWorkersConfigSchema.parse(SAMPLE);
const ctx = { product: "example", part: "site", sha: SHA, environment: { gcpProject: "", region: "" } };

function healthFetch(answer: () => Response | Promise<Response>) {
  const seen: Array<{ url: string; init: RequestInit }> = [];
  const f = (async (input: string | URL, init: RequestInit = {}) => {
    seen.push({ url: String(input), init });
    return answer();
  }) as typeof fetch;
  return { f, seen };
}

describe("config", () => {
  it("accepts the sample and defaults the Wrangler file", () => {
    expect(config.wranglerConfig).toBe("wrangler.jsonc");
  });

  it.each([
    ["an http health URL", { healthUrl: "http://example.com/api/health" }],
    ["another health path", { healthUrl: "https://example.com/healthz" }],
    ["a health URL with a query", { healthUrl: "https://example.com/api/health?x=1" }],
    ["a health URL with credentials", { healthUrl: "https://u:p@example.com/api/health" }],
    ["a Worker name with uppercase", { worker: "Example" }],
    ["a Worker name that is a flag", { worker: "--name" }],
    ["a Worker name with shell syntax", { worker: "a$(id)" }],
    ["a Worker name of 64 characters", { worker: "a".repeat(64) }],
    ["a Wrangler file outside the part", { wranglerConfig: "../wrangler.jsonc" }],
    ["an absolute Wrangler file", { wranglerConfig: "/etc/wrangler.toml" }],
    ["a Wrangler file that is some other file", { wranglerConfig: "deploy.sh" }],
    ["a Wrangler file name with a suffix", { wranglerConfig: "wrangler.jsonc.sh" }],
    ["a release input that isn't a glob", { releaseInputs: ["a\nb"] }],
    ["an unknown field", { apiToken: "cfat_x" }],
  ])("refuses %s", (_name, over) => {
    expect(cloudflareWorkersConfigSchema.safeParse({ ...SAMPLE, ...over }).success).toBe(false);
  });
});

describe("release execution set", () => {
  const set = (path: string, cfg: CloudflareWorkersConfig = config) => cloudflareWorkers.releaseExecutionSet!({ name: "site", path }, cfg).globs;

  it("is the release workflow and the part's Wrangler configuration", () => {
    expect(set(".")).toEqual([".github/workflows/globalhost-release.yml", "wrangler.jsonc"]);
    expect(set("packages/site")).toEqual([".github/workflows/globalhost-release.yml", "packages/site/wrangler.jsonc"]);
    expect(set("./packages/site/")).toContain("packages/site/wrangler.jsonc");
  });

  it("follows a configured Wrangler file and adds release inputs", () => {
    const cfg = cloudflareWorkersConfigSchema.parse({ ...SAMPLE, wranglerConfig: "deploy/wrangler.toml", releaseInputs: ["scripts/release/**"] });
    expect(set("apps/web", cfg)).toEqual([".github/workflows/globalhost-release.yml", "apps/web/deploy/wrangler.toml", "scripts/release/**"]);
  });
});

describe("release safety", () => {
  it("declares nothing until the release workflow exists, so L3 is refused", () => {
    expect(cloudflareWorkers.releaseSafety!(config)).toEqual({ buildDeploySplit: false, stagedRollout: false, autoRollback: false });
  });
});

describe("observer view", () => {
  it("records only the health URL, with no I/O", async () => {
    const { f, seen } = healthFetch(() => Response.json({ commit: SHA }));
    const adapter = createCloudflareWorkersAdapter({ fetch: f });
    expect(await adapter.release(ctx, config)).toEqual({ adapter: ADAPTER_ID, sha: SHA, data: { healthUrl: HEALTH } });
    expect(seen).toEqual([]);
  });

  it("refuses a sha that isn't 40 lowercase hex characters", async () => {
    await expect(cloudflareWorkers.release({ ...ctx, sha: "main" }, config)).rejects.toThrow(/40 lowercase hex/);
  });

  it("is live only when the Worker reports exactly the merged commit", async () => {
    const live = createCloudflareWorkersAdapter({ fetch: healthFetch(() => Response.json({ commit: SHA })).f });
    const stale = createCloudflareWorkersAdapter({ fetch: healthFetch(() => Response.json({ commit: OTHER })).f });
    const handle = await live.release(ctx, config);
    expect(await live.verifyLive!(handle)).toEqual({ state: "live", via: "health" });
    expect(await stale.verifyLive!(handle)).toEqual({ state: "not-live", reason: "not-updated", final: false });
    expect(await live.status(handle)).toMatchObject({ state: "succeeded" });
    expect(await stale.status(handle)).toMatchObject({ state: "running" });
  });

  it("never follows a redirect and sends no credentials", async () => {
    const { f, seen } = healthFetch(() => Response.json({ commit: SHA }));
    const adapter = createCloudflareWorkersAdapter({ fetch: f });
    await adapter.verifyLive!(await adapter.release(ctx, config));
    expect(seen[0]!.url).toBe(HEALTH);
    expect(seen[0]!.init.redirect).toBe("manual");
    expect(Object.keys(seen[0]!.init.headers as Record<string, string>)).toEqual(["accept"]);
  });

  it.each([
    ["an Access login redirect", () => new Response(null, { status: 302, headers: { location: "https://example.cloudflareaccess.com/" } })],
    ["an error page", () => new Response("<html>1101</html>", { status: 500 })],
    ["a body with extra fields", () => Response.json({ commit: SHA, ok: true })],
    ["a short commit", () => Response.json({ commit: SHA.slice(0, 7) })],
    ["an oversized body", () => new Response(JSON.stringify({ commit: SHA }) + " ".repeat(2000))],
  ])("fails closed on %s", async (_name, answer) => {
    const adapter = createCloudflareWorkersAdapter({ fetch: healthFetch(answer).f });
    const handle = await adapter.release(ctx, config);
    await expect(adapter.verifyLive!(handle)).rejects.toBeInstanceOf(HealthCheckError);
    expect(await adapter.status(handle)).toMatchObject({ state: "running" });
  });

  it("refuses a handle from another adapter or with another URL", async () => {
    await expect(cloudflareWorkers.verifyLive!({ adapter: "gce-vm-pull", sha: SHA, data: { healthUrl: HEALTH } })).rejects.toThrow(/belongs to adapter/);
    await expect(cloudflareWorkers.verifyLive!({ adapter: ADAPTER_ID, sha: SHA, data: { healthUrl: "https://example.com/admin" } })).rejects.toThrow(/healthUrl/);
  });
});
