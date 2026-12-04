// ADR-0015 §9, ADR-0033: `globalhost validate` refuses L3 unless every release target's adapter declares a credential-
// free build split from the deploy, a staged rollout behind health checks, and automatic rollback, for its config.
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createRegistry, validateFactoryConfig, type AdapterDescriptor, type ProfileDescriptor } from "../src/index.js";

const ALL = { buildDeploySplit: true, stagedRollout: true, autoRollback: true };

const profile: ProfileDescriptor = {
  id: "web",
  configSchema: z.object({}),
  preview: { kinds: [], outputs: [], inputs: [] },
  release: { allowedAdapters: ["safe", "unsafe", "silent", "throws", "staged-by-config", "truthy", "parses-to-undefined"] },
};
const adapters: AdapterDescriptor[] = [
  { id: "safe", configSchema: z.object({}), releaseSafety: () => ALL },
  { id: "unsafe", configSchema: z.object({}), releaseSafety: () => ({ ...ALL, autoRollback: false }) },
  { id: "silent", configSchema: z.object({}) },
  {
    id: "throws",
    configSchema: z.object({}),
    releaseSafety: () => {
      throw new Error("boom");
    },
  },
  {
    id: "staged-by-config",
    configSchema: z.strictObject({ steps: z.array(z.number()).default([10, 100]) }),
    releaseSafety: (cfg) => ({ ...ALL, stagedRollout: (cfg as { steps: number[] }).steps.some((s) => s < 100) }),
  },
  // A declaration that is truthy but not `true` is not a guarantee.
  // A schema whose output is `undefined` (e.g. a transform): the L3 check still runs and fails closed, even though this
  // adapter would declare everything for any config.
  { id: "parses-to-undefined", configSchema: z.object({}).transform(() => undefined), releaseSafety: () => ALL },
  { id: "truthy", configSchema: z.object({}), releaseSafety: () => ({ buildDeploySplit: "yes", stagedRollout: 1, autoRollback: true }) as never },
];
const registry = createRegistry([profile], adapters);

const yaml = (autonomy: string, release: unknown[], extra: Record<string, unknown> = {}) => ({
  version: 1,
  product: "demo",
  owners: [{ login: "o", id: 1 }],
  autonomy,
  parts: { web: { path: ".", profile: "web", release }, ...extra },
});
const codes = (r: ReturnType<typeof validateFactoryConfig>) => (r.ok ? [] : r.errors.map((e) => `${e.path} ${e.code}`));

describe("L3 release safety", () => {
  it("accepts L3 when every target declares all three", () => {
    expect(validateFactoryConfig(yaml("L3", [{ adapter: "safe" }]), registry).ok).toBe(true);
  });

  it("accepts L3 with no release targets (nothing reaches prod from this repo)", () => {
    expect(validateFactoryConfig(yaml("L3", []), registry).ok).toBe(true);
  });

  it.each(["L0", "L1", "L2"])("doesn't apply at %s", (level) => {
    expect(validateFactoryConfig(yaml(level, [{ adapter: "silent" }, { adapter: "unsafe" }]), registry).ok).toBe(true);
  });

  it("refuses an adapter that declares nothing, names what's missing", () => {
    const r = validateFactoryConfig(yaml("L3", [{ adapter: "silent" }]), registry);
    expect(codes(r)).toEqual(["parts.web.release[0].adapter l3_release_unsafe"]);
    if (!r.ok) expect(r.errors[0]!.message).toMatch(/lacks buildDeploySplit, stagedRollout, autoRollback/);
  });

  it("refuses an adapter missing one guarantee", () => {
    const r = validateFactoryConfig(yaml("L3", [{ adapter: "unsafe" }]), registry);
    expect(codes(r)).toEqual(["parts.web.release[0].adapter l3_release_unsafe"]);
    if (!r.ok) expect(r.errors[0]!.message).toMatch(/lacks autoRollback$/);
  });

  it("refuses an adapter whose declaration throws (fails closed, doesn't propagate)", () => {
    expect(codes(validateFactoryConfig(yaml("L3", [{ adapter: "throws" }]), registry))).toEqual(["parts.web.release[0].adapter l3_release_unsafe"]);
  });

  it("refuses truthy non-boolean declarations", () => {
    const r = validateFactoryConfig(yaml("L3", [{ adapter: "truthy" }]), registry);
    if (!r.ok) expect(r.errors[0]!.message).toMatch(/lacks buildDeploySplit, stagedRollout$/);
    expect(r.ok).toBe(false);
  });

  it("checks each target: one safe target doesn't cover an unsafe sibling", () => {
    expect(codes(validateFactoryConfig(yaml("L3", [{ adapter: "safe" }, { adapter: "silent" }]), registry))).toEqual([
      "parts.web.release[1].adapter l3_release_unsafe",
    ]);
  });

  it("asks the adapter about the parsed config: a straight-to-100% rollout isn't staged", () => {
    expect(validateFactoryConfig(yaml("L3", [{ adapter: "staged-by-config" }]), registry).ok).toBe(true);
    const r = validateFactoryConfig(yaml("L3", [{ adapter: "staged-by-config", config: { steps: [100] } }]), registry);
    expect(codes(r)).toEqual(["parts.web.release[0].adapter l3_release_unsafe"]);
  });

  it("doesn't skip the check when an adapter's config parses to undefined: fails closed", () => {
    expect(codes(validateFactoryConfig(yaml("L3", [{ adapter: "parses-to-undefined" }]), registry))).toEqual(["parts.web.release[0].adapter l3_release_unsafe"]);
  });

  it("reports a bad adapter config as adapter_config, not as unsafe", () => {
    const r = validateFactoryConfig(yaml("L3", [{ adapter: "staged-by-config", config: { steps: "x" } }]), registry);
    expect(codes(r)).toEqual(["parts.web.release[0].config.steps adapter_config"]);
  });
});
