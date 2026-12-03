import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";

const AUD = "f".repeat(64);
const base = { UPSTREAM_PORT: "3000", ACCESS_TEAM_DOMAIN: "broken-haze-4579.cloudflareaccess.com", ACCESS_AUD: AUD };

describe("loadConfig", () => {
  it("derives issuer and JWKS URL and applies defaults", () => {
    expect(loadConfig(base)).toEqual({
      port: 8080,
      upstreamPort: 3000,
      teamDomain: "broken-haze-4579.cloudflareaccess.com",
      issuer: "https://broken-haze-4579.cloudflareaccess.com",
      audiences: [AUD],
      jwksUrl: "https://broken-haze-4579.cloudflareaccess.com/cdn-cgi/access/certs",
      healthPath: "/__guard/healthz",
    });
  });

  it("accepts several audiences and a custom port and health path", () => {
    const other = "0".repeat(64);
    const c = loadConfig({ ...base, PORT: "9090", ACCESS_AUD: ` ${AUD} , ${other},,${AUD}`, HEALTH_PATH: "/_health/live" });
    expect(c.port).toBe(9090);
    expect(c.audiences).toEqual([AUD, other]);
    expect(c.healthPath).toBe("/_health/live");
  });

  const bad: [string, Record<string, string | undefined>][] = [
    ["missing UPSTREAM_PORT", { ...base, UPSTREAM_PORT: undefined }],
    ["non-numeric port", { ...base, UPSTREAM_PORT: "3000abc" }],
    ["port out of range", { ...base, PORT: "70000" }],
    ["port zero", { ...base, PORT: "0" }],
    ["same ports", { ...base, PORT: "3000" }],
    ["missing team domain", { ...base, ACCESS_TEAM_DOMAIN: undefined }],
    ["team domain with scheme", { ...base, ACCESS_TEAM_DOMAIN: "https://broken-haze-4579.cloudflareaccess.com" }],
    ["team domain with path", { ...base, ACCESS_TEAM_DOMAIN: "broken-haze-4579.cloudflareaccess.com/" }],
    ["team domain elsewhere", { ...base, ACCESS_TEAM_DOMAIN: "evil.example.com" }],
    ["lookalike team domain", { ...base, ACCESS_TEAM_DOMAIN: "x.cloudflareaccess.com.evil.com" }],
    ["missing aud", { ...base, ACCESS_AUD: undefined }],
    ["blank aud", { ...base, ACCESS_AUD: " , " }],
    ["short aud", { ...base, ACCESS_AUD: "abc" }],
    ["health path relative", { ...base, HEALTH_PATH: "healthz" }],
    ["health path root", { ...base, HEALTH_PATH: "/" }],
    ["health path dot segment", { ...base, HEALTH_PATH: "/a/../b" }],
    ["health path query", { ...base, HEALTH_PATH: "/h?x=1" }],
    ["health path encoded", { ...base, HEALTH_PATH: "/h%2Fx" }],
  ];
  for (const [name, env] of bad) {
    it(`fails closed: ${name}`, () => {
      expect(() => loadConfig(env)).toThrow(ConfigError);
    });
  }
});

describe("loadConfig: guest path (ADR-0026 §6)", () => {
  const GUEST_AUD = "e".repeat(64);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pem = publicKey.export({ format: "pem", type: "spki" }).toString();
  const guest = { ...base, GUEST_ACCESS_AUD: GUEST_AUD, SHARE_HOP_PUBLIC_KEY: pem };

  it("is closed when neither setting is present", () => {
    expect(loadConfig(base).guest).toBeUndefined();
    expect("guest" in loadConfig({ ...base, GUEST_ACCESS_AUD: "", SHARE_HOP_PUBLIC_KEY: " " })).toBe(false);
  });

  it("opens with both, keeping the guest AUD out of the owner audiences", () => {
    const c = loadConfig(guest);
    expect(c.audiences).toEqual([AUD]);
    expect(c.guest?.audience).toBe(GUEST_AUD);
    expect(c.guest?.hopPublicKey.asymmetricKeyType).toBe("ed25519");
    expect(c.guest?.hopPublicKey.equals(publicKey)).toBe(true);
  });

  it("accepts CRLF line endings and surrounding whitespace in the PEM", () => {
    expect(loadConfig({ ...guest, SHARE_HOP_PUBLIC_KEY: `\n${pem.replace(/\n/g, "\r\n")}  ` }).guest).toBeDefined();
  });

  const rsaPem = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ format: "pem", type: "spki" }).toString();
  const ecPem = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ format: "pem", type: "spki" }).toString();
  const privPem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  const derB64 = publicKey.export({ format: "der", type: "spki" }).toString("base64");
  const bad: [string, Record<string, string | undefined>][] = [
    ["only GUEST_ACCESS_AUD", { ...base, GUEST_ACCESS_AUD: GUEST_AUD }],
    ["only SHARE_HOP_PUBLIC_KEY", { ...base, SHARE_HOP_PUBLIC_KEY: pem }],
    // Adversarial: the guest AUD as an owner audience would let any signed-in guest open every preview.
    ["guest AUD equal to the only ACCESS_AUD", { ...guest, GUEST_ACCESS_AUD: AUD }],
    ["guest AUD equal to one of several ACCESS_AUD", { ...guest, ACCESS_AUD: `${"0".repeat(64)},${GUEST_AUD}` }],
    ["guest AUD not a tag", { ...guest, GUEST_ACCESS_AUD: "guest" }],
    ["guest AUD uppercase", { ...guest, GUEST_ACCESS_AUD: "E".repeat(64) }],
    ["RSA key", { ...guest, SHARE_HOP_PUBLIC_KEY: rsaPem }],
    ["P-256 key", { ...guest, SHARE_HOP_PUBLIC_KEY: ecPem }],
    ["private key", { ...guest, SHARE_HOP_PUBLIC_KEY: privPem }],
    ["base64 DER instead of PEM", { ...guest, SHARE_HOP_PUBLIC_KEY: derB64 }],
    ["PEM with a corrupted body", { ...guest, SHARE_HOP_PUBLIC_KEY: pem.replace(/\n[A-Za-z0-9+/]{8}/, "\nAAAAAAAA") }],
    ["PEM with trailing junk", { ...guest, SHARE_HOP_PUBLIC_KEY: `${pem}x` }],
    ["two PEM blocks", { ...guest, SHARE_HOP_PUBLIC_KEY: `${pem}${pem}` }],
    ["garbage key", { ...guest, SHARE_HOP_PUBLIC_KEY: "not a key" }],
  ];
  for (const [name, env] of bad) {
    it(`fails closed: ${name}`, () => {
      expect(() => loadConfig(env)).toThrow(ConfigError);
    });
  }
});
