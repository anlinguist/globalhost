import { describe, expect, it } from "vitest";
import { ConfigError, loadRuntimeConfig, parseBrokerConfig, type BrokerConfigInput } from "../src/config.js";
import { CONFIG } from "./helpers.js";

const base = JSON.parse(JSON.stringify(CONFIG)) as BrokerConfigInput;
const withJob = (patch: Record<string, unknown>) => {
  const c = JSON.parse(JSON.stringify(base)) as { repositories: { jobs: Record<string, unknown>[] }[] };
  c.repositories[0]!.jobs[0] = { ...c.repositories[0]!.jobs[0], ...patch };
  return c;
};

describe("broker config", () => {
  it("parses the test allowlist with the default audience", () => {
    expect(CONFIG.audience).toBe("globalhost-token-broker");
    expect(CONFIG.repositories.map((r) => r.jobs.map((j) => j.name))).toEqual([
      ["dispatch", "review"],
      ["dispatch", "review"],
    ]);
  });

  it.each([
    ["workflows permission", withJob({ permissions: { workflows: "write" } })],
    ["administration permission", withJob({ permissions: { contents: "write", administration: "read" } })],
    ["secrets permission", withJob({ permissions: { secrets: "read" } })],
    ["no permissions", withJob({ permissions: {} })],
    ["an admin level", withJob({ permissions: { contents: "admin" } })],
    ["a pull_request event (a PR's own run)", withJob({ events: ["pull_request"] })],
    ["no events", withJob({ events: [] })],
    ["no environment", withJob({ environment: undefined })],
    ["a non-branch ref", withJob({ ref: "refs/pull/1/merge" })],
    ["a workflow ref at another ref", withJob({ workflowRef: "anlinguist/numu-know/.github/workflows/globalhost.yml@refs/heads/dev" })],
    ["a workflow ref in another repository", withJob({ workflowRef: "anlinguist/related/.github/workflows/globalhost.yml@refs/heads/main" })],
    ["an unknown field", withJob({ allowAll: true })],
    ["a duplicate job", (() => {
      const c = withJob({});
      c.repositories[0]!.jobs[1] = { ...c.repositories[0]!.jobs[0] };
      return c;
    })()],
    ["a duplicate repository id", { ...base, repositories: [base.repositories[0], { ...base.repositories[1]!, id: base.repositories[0]!.id }] }],
    ["a non-numeric id", { ...base, repositories: [{ ...base.repositories[0]!, id: "numu" }] }],
  ])("rejects %s", (_name, input) => {
    expect(() => parseBrokerConfig(input)).toThrow(ConfigError);
  });
});

describe("loadRuntimeConfig", () => {
  const PEM = "-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----\n";
  it("reads config, key and port", () => {
    const r = loadRuntimeConfig({ TOKEN_BROKER_CONFIG: JSON.stringify(base), GITHUB_APP_PRIVATE_KEY: PEM, PORT: "9000" });
    expect(r.port).toBe(9000);
    expect(r.broker.repositories).toHaveLength(2);
  });
  it("refuses to start without valid config or a PEM key, and never echoes the key", () => {
    expect(() => loadRuntimeConfig({ GITHUB_APP_PRIVATE_KEY: PEM })).toThrow(/TOKEN_BROKER_CONFIG is not set/);
    expect(() => loadRuntimeConfig({ TOKEN_BROKER_CONFIG: "{", GITHUB_APP_PRIVATE_KEY: PEM })).toThrow(/not JSON/);
    try {
      loadRuntimeConfig({ TOKEN_BROKER_CONFIG: JSON.stringify(base), GITHUB_APP_PRIVATE_KEY: "s3cret-not-a-pem" });
      expect.unreachable();
    } catch (err) {
      expect((err as Error).message).not.toContain("s3cret");
    }
    expect(() => loadRuntimeConfig({ TOKEN_BROKER_CONFIG: JSON.stringify(base), GITHUB_APP_PRIVATE_KEY: PEM, PORT: "0" })).toThrow(/PORT/);
  });
});
