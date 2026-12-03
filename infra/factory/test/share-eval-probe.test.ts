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

  it("logs claim shapes, never identity values", () => {
    // Run the probe's own shape() on a hostile fixture, extracted from the script text.
    const src = (name: string) => {
      const start = PROBE_SCRIPT.indexOf(`function ${name}(`);
      const end = PROBE_SCRIPT.indexOf("\n}\n", start);
      return PROBE_SCRIPT.slice(start, end + 2);
    };
    const hostish = /const HOSTISH = (\/.*\/i);/.exec(PROBE_SCRIPT)![1]!;
    const shape = new Function(`const HOSTISH = ${hostish};\n${src("hostOnly")}\n${src("shape")}\nreturn shape;`)() as (o: unknown) => unknown;
    const out = JSON.stringify(
      shape({
        email: "guest@example.com",
        identity: { email: "guest@example.com", name: "Guest", groups: ["a"] },
        redirect_url: "https://numu-know-web-pr-58-share.globalhost.ai/x?login_hint=guest%40example.com",
        app_domain: "guest%40example.com",
        aud: ["aud-tag"],
        nonce: "n",
      }),
    );
    expect(out).not.toMatch(/guest|example\.com|%40|login_hint/);
    expect(out).toContain('"redirect_url":"url:numu-know-web-pr-58-share.globalhost.ai"');
    expect(out).toContain('"app_domain":"redacted"');
    expect(out).toContain('"email":"string"');
  });

  it("verifies Access's signature before it ever answers yes", () => {
    const verifyAt = PROBE_SCRIPT.indexOf("await verifyAccess(");
    const successAt = PROBE_SCRIPT.indexOf("success: true");
    expect(verifyAt).toBeGreaterThan(0);
    expect(successAt).toBeGreaterThan(verifyAt);
    expect(PROBE_SCRIPT).toContain('header.alg !== "RS256"');
  });
});
