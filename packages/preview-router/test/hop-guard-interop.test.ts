// The router signs hop assertions and the access-guard verifies them (ADR-0026 §4–6). These are two packages with two
// copies of the message format (the router must stay import-free), so this test runs a header the router actually
// produced through the guard's real verifier. The guard is imported by relative path: a test-only reach, not a dependency.
import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { checkGuestRequest, shareHopMessage as guardMessage } from "../../access-guard/src/share-hop.js";
import { hopHeader, shareHopMessage as routerMessage, type Env } from "../src/index.js";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const env = { SHARE_HOP_KEY: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64") } as Env;
const ORIGIN = "pr-58---numu-know-web-preview-123456789.us-central1.run.app";
const NOW = 1_800_000_000;

describe("router hop → guard", () => {
  it("formats the message identically", () => {
    for (const [h, e, x] of [[ORIGIN, "guest@example.com", NOW], ["pr-1---a.b.run.app", "a.b+c@d.co", 1]] as const) {
      expect(routerMessage(h, e, x)).toBe(guardMessage(h, e, x));
    }
  });

  it("a header the router signs passes the guard for that host and email", async () => {
    const header = await hopHeader(env, ORIGIN, "guest@example.com", NOW);
    expect(header).not.toBeNull();
    expect(checkGuestRequest({ hops: [header!], hosts: [ORIGIN], claims: { email: "Guest@Example.com" }, publicKey, now: NOW })).toEqual({ ok: true });
  });

  it("and fails it for another revision host or another email", async () => {
    const header = (await hopHeader(env, ORIGIN, "guest@example.com", NOW))!;
    const other = ORIGIN.replace("pr-58", "pr-59");
    expect(checkGuestRequest({ hops: [header], hosts: [other], claims: { email: "guest@example.com" }, publicKey, now: NOW }).ok).toBe(false);
    expect(checkGuestRequest({ hops: [header], hosts: [ORIGIN.replace("pr-58---", "")], claims: { email: "guest@example.com" }, publicKey, now: NOW }).ok).toBe(false);
    expect(checkGuestRequest({ hops: [header], hosts: [ORIGIN], claims: { email: "other@example.com" }, publicKey, now: NOW }).ok).toBe(false);
  });

  it("stays inside the guard's lifetime window", async () => {
    const header = (await hopHeader(env, ORIGIN, "guest@example.com", NOW))!;
    const ok = (now: number) => checkGuestRequest({ hops: [header], hosts: [ORIGIN], claims: { email: "guest@example.com" }, publicKey, now }).ok;
    expect(ok(NOW)).toBe(true);
    expect(ok(NOW + 119)).toBe(true); // exp = now + 60, plus the guard's 60 s skew
    expect(ok(NOW + 120)).toBe(false);
  });
});
