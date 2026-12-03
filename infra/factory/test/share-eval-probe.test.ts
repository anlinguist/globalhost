import { describe, expect, it } from "vitest";
import { PROBE_SCRIPT } from "../src/share-eval-probe.js";
import { parseFactoryConfig } from "../src/config.js";

// The probe is temporary (ADR-0026 §2). What matters while it exists: it is off unless asked for, it never logs an
// identity, and it only ever answers for tokens Access signed.
describe("share-eval probe", () => {
  it("is off by default", () => {
    const cfg = parseFactoryConfig({
      project: "globalhost-factory",
      region: "us-central1",
      githubOwnerId: "47403803",
      dispatchRepos: [{ name: "anlinguist/numu-know", id: "338675328", defaultBranch: "main" }],
      factoryRepoId: "1",
    });
    expect(cfg.shareEvalProbe).toBe(false);
  });

  it("logs claim shapes, never identity values, and verifies Access's signature first", () => {
    // Values are kept only for host-like keys, and never when they contain an @.
    expect(PROBE_SCRIPT).toMatch(/HOSTISH\.test\(k\) && typeof v === "string" && !v\.includes\("@"\)/);
    expect(PROBE_SCRIPT).not.toMatch(/console\.log\([^)]*(email|identity|token)/i);
    const verifyAt = PROBE_SCRIPT.indexOf("await verifyAccess(");
    const successAt = PROBE_SCRIPT.indexOf("success: true");
    expect(verifyAt).toBeGreaterThan(0);
    expect(successAt).toBeGreaterThan(verifyAt);
    expect(PROBE_SCRIPT).toContain('header.alg !== "RS256"');
  });
});
