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
    ["pages permission (the ship page, ADR-0025 §4)", withJob({ permissions: { contents: "read", pages: "write" } })],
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
  const FILE = "/secrets/github-app-key.pem";
  const files = (content: string) => (path: string) => {
    if (path !== FILE) throw new Error("ENOENT");
    return content;
  };
  const env = (over: Record<string, string> = {}) => ({ TOKEN_BROKER_CONFIG: JSON.stringify(base), GITHUB_APP_PRIVATE_KEY_FILE: FILE, ...over });

  it("reads config, port, and the key from the secret file (not the environment)", () => {
    const r = loadRuntimeConfig(env({ PORT: "9000" }), files(PEM));
    expect(r.port).toBe(9000);
    expect(r.appPrivateKey).toBe(PEM);
    expect(r.broker.repositories).toHaveLength(2);
  });

  it("refuses to start without valid config or a readable PEM key file, and never echoes the key", () => {
    expect(() => loadRuntimeConfig({ GITHUB_APP_PRIVATE_KEY_FILE: FILE }, files(PEM))).toThrow(/TOKEN_BROKER_CONFIG is not set/);
    expect(() => loadRuntimeConfig(env({ TOKEN_BROKER_CONFIG: "{" }), files(PEM))).toThrow(/not JSON/);
    expect(() => loadRuntimeConfig(env({ GITHUB_APP_PRIVATE_KEY_FILE: "" }), files(PEM))).toThrow(/absolute path/);
    expect(() => loadRuntimeConfig(env({ GITHUB_APP_PRIVATE_KEY_FILE: "relative.pem" }), files(PEM))).toThrow(/absolute path/);
    expect(() => loadRuntimeConfig(env({ GITHUB_APP_PRIVATE_KEY_FILE: "/nope" }), files(PEM))).toThrow(/can't be read/);
    try {
      loadRuntimeConfig(env(), files("s3cret-not-a-pem"));
      expect.unreachable();
    } catch (err) {
      expect((err as Error).message).toMatch(/not a PEM/);
      expect((err as Error).message).not.toContain("s3cret");
    }
    expect(() => loadRuntimeConfig(env({ PORT: "0" }), files(PEM))).toThrow(/PORT/);
  });
});
