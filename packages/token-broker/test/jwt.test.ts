import { describe, expect, it } from "vitest";
import { MAX_TOKEN_LENGTH, verifyGitHubOidc } from "../src/jwt.js";
import { AUD, ISSUER, NOW, claims, makeKey, sign, signHs256WithPublicKey, staticKeys, unsigned } from "./helpers.js";

const key = makeKey("gh-1");
const attacker = makeKey("gh-1"); // same kid, different key
const keys = staticKeys(key);
const verify = (token: string | undefined, now = NOW) => verifyGitHubOidc(token, { issuer: ISSUER, audience: AUD, keys, now: () => now });

async function reason(token: string | undefined, now = NOW) {
  const r = await verify(token, now);
  return r.ok ? "ok" : r.reason;
}

describe("verifyGitHubOidc", () => {
  it("accepts a well-formed GitHub token and returns its claims", async () => {
    const r = await verify(sign(key));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.claims.repository_id).toBe("338675328");
  });

  it("accepts a one-element aud array", async () => {
    expect(await reason(sign(key, claims({ aud: [AUD] })))).toBe("ok");
  });

  describe("algorithm confusion", () => {
    it("refuses HS256 keyed with the RSA public key", async () => {
      expect(await reason(signHs256WithPublicKey(key))).toBe("unsupported_alg");
    });
    it("refuses alg none, with or without a signature", async () => {
      expect(await reason(unsigned(key))).toBe("malformed"); // empty signature part
      expect(await reason(`${unsigned(key).slice(0, -1)}.c2ln`)).toBe("unsupported_alg");
      expect(await reason(unsigned(key, claims(), "None").replace(/\.$/, ".c2ln"))).toBe("unsupported_alg");
    });
    it("refuses other RSA/EC algorithms even when signed", async () => {
      for (const alg of ["RS384", "RS512", "PS256", "ES256", "rs256"]) {
        expect(await reason(sign(key, claims(), { alg }))).toBe("unsupported_alg");
      }
    });
    it("refuses a token that carries its own key or key URL", async () => {
      for (const h of [{ jwk: key.jwk }, { jku: "https://evil.example/jwks" }, { x5u: "https://evil.example/x" }, { x5c: ["AAAA"] }]) {
        expect(await reason(sign(key, claims(), h))).toBe("bad_header");
      }
    });
    it("refuses crit extensions", async () => {
      expect(await reason(sign(key, claims(), { crit: ["exp"] }))).toBe("bad_header");
    });
  });

  it("refuses a signature from a different key under a known kid", async () => {
    expect(await reason(sign(attacker))).toBe("bad_signature");
  });

  it("refuses a tampered payload", async () => {
    const [h, , s] = sign(key).split(".");
    const forged = Buffer.from(JSON.stringify(claims({ repository_id: "900000001" }))).toString("base64url");
    expect(await reason(`${h}.${forged}.${s}`)).toBe("bad_signature");
  });

  it("refuses an unknown or missing kid", async () => {
    expect(await reason(sign(makeKey("other")))).toBe("unknown_kid");
    expect(await reason(sign(key, claims(), { kid: undefined }))).toBe("missing_kid");
    expect(await reason(sign(key, claims(), { kid: 7 }))).toBe("missing_kid");
    expect(await reason(sign(key, claims(), { kid: "k".repeat(300) }))).toBe("missing_kid");
  });

  it("refuses a wrong issuer", async () => {
    for (const iss of ["https://token.actions.githubusercontent.com/", "https://evil.example", undefined, ["https://token.actions.githubusercontent.com"]]) {
      expect(await reason(sign(key, claims({ iss })))).toBe("bad_issuer");
    }
  });

  it("refuses a wrong, missing or multi-valued audience", async () => {
    for (const aud of ["sts.amazonaws.com", "https://github.com/anlinguist", "", undefined, [AUD, "other"], [], ["other"], 1, [1], { aud: AUD }, null]) {
      expect(await reason(sign(key, claims({ aud })))).toBe("bad_audience");
    }
  });

  it("refuses expired tokens beyond the skew, and accepts within it", async () => {
    const exp = NOW + 290;
    expect(await reason(sign(key), exp + 59)).toBe("ok");
    expect(await reason(sign(key), exp + 60)).toBe("expired");
  });

  it("refuses tokens not yet valid or issued in the future", async () => {
    expect(await reason(sign(key, claims({ nbf: NOW + 120, iat: NOW - 10 })))).toBe("not_yet_valid");
    expect(await reason(sign(key, claims({ nbf: 99_999_999_999, iat: NOW - 10 })))).toBe("not_yet_valid");
    expect(await reason(sign(key, claims({ iat: NOW + 120, nbf: NOW - 10, exp: NOW + 400 })))).toBe("issued_in_future");
  });

  it("refuses a token claiming a lifetime over an hour", async () => {
    expect(await reason(sign(key, claims({ iat: NOW - 10, exp: NOW + 3600 })))).toBe("lifetime_too_long");
  });

  it("refuses missing or non-numeric times", async () => {
    expect(await reason(sign(key, claims({ exp: undefined })))).toBe("bad_payload");
    expect(await reason(sign(key, claims({ iat: undefined })))).toBe("bad_payload");
    expect(await reason(sign(key, claims({ exp: "9999999999" })))).toBe("bad_payload");
    expect(await reason(sign(key, claims({ nbf: "0" })))).toBe("bad_payload");
  });

  describe("malformed input", () => {
    it("refuses empty, oversized and wrongly shaped tokens", async () => {
      expect(await reason(undefined)).toBe("missing_token");
      expect(await reason("")).toBe("missing_token");
      expect(await reason("a".repeat(MAX_TOKEN_LENGTH + 1))).toBe("token_too_large");
      expect(await reason(sign(key, claims({ pad: "x".repeat(MAX_TOKEN_LENGTH) })))).toBe("token_too_large");
      expect(await reason("a.b")).toBe("malformed");
      expect(await reason("a.b.c.d")).toBe("malformed");
      expect(await reason(`${sign(key)}=`)).toBe("malformed");
      expect(await reason(sign(key).replace(".", ".+"))).toBe("malformed");
    });
    it("refuses non-JSON or non-object headers and payloads", async () => {
      const s = sign(key).split(".")[2];
      const b = (v: string) => Buffer.from(v).toString("base64url");
      expect(await reason(`${b("not json")}.${b("{}")}.${s}`)).toBe("bad_header");
      expect(await reason(`${b("[1]")}.${b("{}")}.${s}`)).toBe("bad_header");
      // A valid signature over a non-object payload.
      const { createSign } = await import("node:crypto");
      const input = `${b(JSON.stringify({ alg: "RS256", kid: key.kid }))}.${b('"str"')}`;
      const sig = createSign("RSA-SHA256").update(input).sign(key.privateKey).toString("base64url");
      expect(await reason(`${input}.${sig}`)).toBe("bad_payload");
    });
  });
});
