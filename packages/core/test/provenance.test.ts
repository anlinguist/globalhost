// The taint rule (ADR-0015 §7 as amended by ADR-0021 §5): runs made through an App acting for the owner, or
// without recorded provenance, are never L3-eligible.
import { describe, expect, it } from "vitest";
import { RunProvenanceSchema, taintAllowsAutoMerge } from "../src/index.js";

describe("taintAllowsAutoMerge", () => {
  const clean = { provenance: { viaOwnerApp: false, sources: [] } };

  it("allows a chain of clean runs", () => {
    expect(taintAllowsAutoMerge([clean])).toBe(true);
  });

  it.each([
    ["a label through the App", { viaOwnerApp: true, sources: ["label"] }],
    ["an issue through the App", { viaOwnerApp: true, sources: ["issue"] }],
    ["a steering comment through the App", { viaOwnerApp: true, sources: ["comment"] }],
    ["unverifiable provenance", { viaOwnerApp: true, sources: ["unverified"] }],
    // Inconsistent on purpose: any source taints, whatever the flag says.
    ["a source with the flag off", { viaOwnerApp: false, sources: ["earlier-run"] }],
  ] as const)("refuses %s anywhere in the chain", (_n, provenance) => {
    expect(taintAllowsAutoMerge([clean, { provenance: { ...provenance, sources: [...provenance.sources] } }, clean])).toBe(false);
  });

  it("refuses missing provenance and an empty chain", () => {
    expect(taintAllowsAutoMerge([clean, {}])).toBe(false);
    expect(taintAllowsAutoMerge([])).toBe(false);
  });

  it("rejects unknown sources and extra fields", () => {
    expect(RunProvenanceSchema.safeParse({ viaOwnerApp: false, sources: ["whatever"] }).success).toBe(false);
    expect(RunProvenanceSchema.safeParse({ viaOwnerApp: false, sources: [], extra: 1 }).success).toBe(false);
  });
});
