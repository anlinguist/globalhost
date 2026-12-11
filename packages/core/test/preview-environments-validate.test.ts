// A hosted preview (kind `url`) normally deploys into the product's `environments`, so `dev` and `prod` are required.
// A profile whose previews run elsewhere says `needsEnvironments: false` (ADR-0035); only that literal opts out.
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createRegistry, validateFactoryConfig, type ProfileDescriptor } from "../src/index.js";

const hosted = (id: string, needsEnvironments?: unknown): ProfileDescriptor => ({
  id,
  configSchema: z.object({}).passthrough(),
  preview: { kinds: ["url"], outputs: ["url"], inputs: [], ...(needsEnvironments === undefined ? {} : { needsEnvironments: needsEnvironments as boolean }) },
  release: { allowedAdapters: [] },
});
const registry = createRegistry([hosted("in-env"), hosted("elsewhere", false), hosted("falsy", 0), hosted("explicit", true)], []);

const codes = (parts: Record<string, unknown>, environments?: Record<string, unknown>) => {
  const out = validateFactoryConfig({ version: 1, product: "sample", owners: [{ login: "octo-owner", id: 1001 }], ...(environments ? { environments } : {}), parts }, registry);
  return out.ok ? [] : out.errors.map((e) => e.code);
};

describe("hosted previews and environments", () => {
  it("still requires dev and prod for a profile that says nothing, or says true", () => {
    expect(codes({ web: { path: ".", profile: "in-env" } })).toEqual(["env_dev_missing", "env_prod_missing"]);
    expect(codes({ web: { path: ".", profile: "explicit" } })).toEqual(["env_dev_missing", "env_prod_missing"]);
  });

  it("requires none for a profile whose previews run outside the environments", () => {
    expect(codes({ site: { path: ".", profile: "elsewhere" } })).toEqual([]);
  });

  it("treats anything but a literal false as needing them", () => {
    expect(codes({ web: { path: ".", profile: "falsy" } })).toEqual(["env_dev_missing", "env_prod_missing"]);
  });

  it("doesn't let one opted-out part excuse another part's missing environments", () => {
    expect(codes({ site: { path: "site", profile: "elsewhere" }, web: { path: "web", profile: "in-env" } })).toEqual(["env_dev_missing", "env_prod_missing"]);
  });

  it("still checks an opted-out part's preview config against prod when prod is declared", () => {
    const parts = { site: { path: ".", profile: "elsewhere", config: { project: "sample-prod" } } };
    expect(codes(parts, { prod: { gcpProject: "sample-prod", region: "us-central1" } })).toEqual(["preview_config_names_prod"]);
  });
});
