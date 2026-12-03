// ADR-0026 decisions 3 and 4: the share record, its challenge and the router-side verifier, against real ES256 WebAuthn
// assertions made by a software passkey, plus the adversarial cases the ADR names.
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  derToRawP256,
  parseGuestHost,
  shareChallenge,
  shareChallengeMessage,
  shareRecordKey,
  ShareRecordSchema,
  shipChallenge,
  verifyShareRecord,
  type OwnerPasskey,
  type ShareFields,
  type ShareRecord,
} from "../src/index.js";

const NOW = 1_796_212_800;
const RP = "ship.globalhost.ai";
const HOST = "numu-know-web-pr-58-share.globalhost.ai";
const API_HOST = "numu-know-api-pr-58-share.globalhost.ai";
const REPOS = new Map([
  ["numu-know", "anlinguist/numu-know"],
  ["related", "anlinguist/related"],
]);

interface Tamper {
  origin?: string;
  type?: string;
  flags?: number;
  rpId?: string;
  challenge?: string;
  crossOrigin?: boolean;
  topOrigin?: string;
  signWith?: KeyObject;
}

class SoftPasskey {
  readonly id = randomBytes(32).toString("base64url");
  readonly priv: KeyObject;
  readonly config: OwnerPasskey;
  constructor() {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    this.priv = privateKey;
    const j = publicKey.export({ format: "jwk" });
    this.config = { id: this.id, jwk: { kty: "EC", crv: "P-256", x: j.x!, y: j.y! } };
  }

  assert(challenge: string, t: Tamper = {}): ShareRecord["assertion"] {
    const clientData = Buffer.from(
      JSON.stringify({
        type: t.type ?? "webauthn.get",
        challenge: t.challenge ?? challenge,
        origin: t.origin ?? `https://${RP}`,
        crossOrigin: t.crossOrigin ?? false,
        ...(t.topOrigin ? { topOrigin: t.topOrigin } : {}),
      }),
    );
    const authData = Buffer.concat([createHash("sha256").update(t.rpId ?? RP).digest(), Buffer.from([t.flags ?? 0x05]), Buffer.from([0, 0, 0, 7])]);
    const signed = Buffer.concat([authData, createHash("sha256").update(clientData).digest()]);
    return {
      credentialId: this.id,
      authenticatorData: authData.toString("base64url"),
      clientDataJSON: clientData.toString("base64url"),
      signature: sign("sha256", signed, t.signWith ?? this.priv).toString("base64url"),
    };
  }

  async share(over: Partial<ShareFields> = {}, t: Tamper = {}): Promise<ShareRecord> {
    const f: ShareFields = {
      epoch: 3,
      repo: "anlinguist/numu-know",
      pr: 58,
      hosts: [API_HOST, HOST],
      email: "guest@example.com",
      iat: NOW - 60,
      exp: NOW - 60 + 3 * 86_400,
      nonce: randomBytes(16).toString("base64url"),
      ...over,
    };
    return { v: 1, ...f, assertion: this.assert(await shareChallenge(f), t) };
  }
}

const pk = new SoftPasskey();
const opts = (over: Partial<Parameters<typeof verifyShareRecord>[1]> = {}) => ({ passkeys: [pk.config], epoch: 3, now: NOW, repos: REPOS, ...over });
const reason = async (r: unknown, over: Partial<Parameters<typeof verifyShareRecord>[1]> = {}) => {
  const v = await verifyShareRecord(r, opts(over));
  return v.ok ? "ok" : v.reason;
};

describe("parseGuestHost", () => {
  it("parses <product>-<part>-pr-<n>-share", () => {
    expect(parseGuestHost(HOST)).toEqual({ product: "numu-know", part: "web", key: "numu-know-web", pr: 58 });
  });
  it("refuses -dev-share, other -share shapes, owner hosts, uppercase, punycode and long labels", () => {
    for (const h of [
      "numu-know-web-dev-share.globalhost.ai",
      "numu-know-web-share.globalhost.ai",
      "numu-know-web-pr-58.globalhost.ai",
      "numu-know-web-pr-058-share.globalhost.ai",
      "numu-know-web-pr-58-share.globalhost.ai.evil.com",
      "a.numu-know-web-pr-58-share.globalhost.ai",
      "Numu-know-web-pr-58-share.globalhost.ai",
      "xn--numu-web-pr-1-share.globalhost.ai",
      `${"a".repeat(50)}-web-pr-58-share.globalhost.ai`,
      "-web-pr-1-share.globalhost.ai",
    ])
      expect(parseGuestHost(h), h).toBeNull();
  });
});

describe("shareChallengeMessage", () => {
  it("is the ADR's lines, hosts sorted, no trailing newline", () => {
    const f: ShareFields = { epoch: 0, repo: "a/b", pr: 1, hosts: ["z-web-pr-1-share.globalhost.ai", "a-web-pr-1-share.globalhost.ai"], email: "x@y.io", iat: 10, exp: 20, nonce: "n".repeat(22) };
    expect(shareChallengeMessage(f)).toBe(
      `globalhost-share:v1\n0\na/b\n1\na-web-pr-1-share.globalhost.ai,z-web-pr-1-share.globalhost.ai\nx@y.io\n10\n20\n${"n".repeat(22)}`,
    );
  });
  it("has a fixed challenge for a fixed message (a vector for the page and the router)", async () => {
    const f: ShareFields = { epoch: 1, repo: "anlinguist/numu-know", pr: 58, hosts: [HOST], email: "guest@example.com", iat: 1796212800, exp: 1796472000, nonce: "AAAAAAAAAAAAAAAAAAAAAA" };
    const expected = createHash("sha256").update(shareChallengeMessage(f)).digest("base64url");
    expect(await shareChallenge(f)).toBe(expected);
  });
});

describe("ShareRecordSchema", () => {
  it("accepts a well-formed record and refuses unknown fields, unsorted or repeated hosts, bad emails", async () => {
    const r = await pk.share();
    expect(ShareRecordSchema.safeParse(r).success).toBe(true);
    expect(ShareRecordSchema.safeParse({ ...r, extra: 1 }).success).toBe(false);
    expect(ShareRecordSchema.safeParse({ ...r, hosts: [HOST, API_HOST] }).success).toBe(false);
    expect(ShareRecordSchema.safeParse({ ...r, hosts: [HOST, HOST] }).success).toBe(false);
    expect(ShareRecordSchema.safeParse({ ...r, hosts: [] }).success).toBe(false);
    for (const email of ["Guest@example.com", "Guest <g@example.com>", "g@localhost", "g@[127.0.0.1]", "g:x@example.com", `${"a".repeat(65)}@example.com`, `a@${"b".repeat(250)}.io`, "gü@example.com", "a..b@example.com"])
      expect(ShareRecordSchema.safeParse({ ...r, email }).success, email).toBe(false);
    expect(ShareRecordSchema.safeParse({ ...r, nonce: "short" }).success).toBe(false);
    expect(ShareRecordSchema.safeParse({ ...r, repo: "Anlinguist/numu-know" }).success).toBe(false);
  });
  it("keys a record by host and email", () => {
    expect(shareRecordKey(HOST, "g@example.com")).toBe(`v1:${HOST}:g@example.com`);
  });
});

describe("verifyShareRecord", () => {
  it("accepts a real assertion, with and without host and email", async () => {
    const r = await pk.share();
    expect(await reason(r)).toBe("ok");
    expect(await reason(r, { host: HOST, email: "guest@example.com" })).toBe("ok");
    expect(await reason(r, { host: API_HOST })).toBe("ok");
  });

  it("refuses the wrong origin, RP ID, type, frames, and missing UP or UV", async () => {
    expect(await reason(await pk.share({}, { origin: "https://mcp.globalhost.ai" }))).toBe("wrong-origin");
    expect(await reason(await pk.share({}, { origin: "https://ship.globalhost.ai:443" }))).toBe("wrong-origin");
    expect(await reason(await pk.share({}, { crossOrigin: true }))).toBe("wrong-origin");
    expect(await reason(await pk.share({}, { topOrigin: "https://ship.globalhost.ai" }))).toBe("wrong-origin");
    expect(await reason(await pk.share({}, { rpId: "mcp.globalhost.ai" }))).toBe("wrong-rp");
    expect(await reason(await pk.share({}, { type: "webauthn.create" }))).toBe("wrong-type");
    expect(await reason(await pk.share({}, { flags: 0x04 }))).toBe("no-user-presence");
    expect(await reason(await pk.share({}, { flags: 0x01 }))).toBe("no-user-verification");
  });

  it("refuses a challenge over a ship message, and a valid ship assertion presented as a share", async () => {
    const f = { repo: "anlinguist/numu-know", pr: 58, sha: "a".repeat(40), iat: NOW - 60, nonce: randomBytes(16).toString("base64url") };
    expect(await reason(await pk.share({ iat: f.iat, nonce: f.nonce }, { challenge: await shipChallenge(f) }))).toBe("wrong-challenge");
    // A real ship assertion (as the ship page makes it) can't be wrapped into a share record.
    const shipAssertion = pk.assert(await shipChallenge(f));
    const r = await pk.share({ iat: f.iat, nonce: f.nonce });
    expect(await reason({ ...r, assertion: shipAssertion })).toBe("wrong-challenge");
  });

  it("refuses a record whose fields differ from what was signed", async () => {
    const r = await pk.share();
    expect(await reason({ ...r, email: "other@example.com" })).toBe("wrong-challenge");
    expect(await reason({ ...r, hosts: [HOST] })).toBe("wrong-challenge");
    expect(await reason({ ...r, exp: r.exp + 1 })).toBe("wrong-challenge");
    expect(await reason({ ...r, nonce: randomBytes(16).toString("base64url") })).toBe("wrong-challenge");
    const pr59 = { ...r, pr: 59, hosts: ["numu-know-api-pr-59-share.globalhost.ai", "numu-know-web-pr-59-share.globalhost.ai"] };
    expect(await reason(pr59)).toBe("wrong-challenge");
    const sig = Buffer.from(r.assertion.signature, "base64url");
    sig[sig.length - 1]! ^= 1;
    expect(await reason({ ...r, assertion: { ...r.assertion, signature: sig.toString("base64url") } })).toBe("bad-signature");
    expect(await reason({ ...r, assertion: { ...r.assertion, signature: "AAAA" } })).toBe("bad-signature");
    const other = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;
    expect(await reason(await pk.share({}, { signWith: other }))).toBe("bad-signature");
  });

  it("refuses another host, another email, a malformed record", async () => {
    const r = await pk.share();
    expect(await reason(r, { host: "numu-know-web-pr-59-share.globalhost.ai" })).toBe("host-not-shared");
    expect(await reason(r, { host: "numu-know-web-pr-58.globalhost.ai" })).toBe("host-not-shared");
    expect(await reason(r, { email: "other@example.com" })).toBe("wrong-email");
    expect(await reason(null)).toBe("malformed");
    expect(await reason("x")).toBe("malformed");
    expect(await reason({ ...r, v: 2 })).toBe("malformed");
  });

  it("checks epoch and times", async () => {
    expect(await reason(await pk.share({ epoch: 2 }))).toBe("stale-epoch");
    expect(await reason(await pk.share({ iat: NOW - 4 * 86_400, exp: NOW }))).toBe("expired");
    expect(await reason(await pk.share({ iat: NOW - 86_400, exp: NOW - 1 }))).toBe("expired");
    expect(await reason(await pk.share({ iat: NOW, exp: NOW + 30 * 86_400 + 1 }))).toBe("too-long");
    // The 30-day cap (owner, 2026-12-03): exactly 30 days passes, one second more fails.
    expect(await reason(await pk.share({ iat: NOW, exp: NOW + 30 * 86_400 }))).toBe("ok");
    expect(await reason(await pk.share({ iat: NOW + 301, exp: NOW + 86_400 }))).toBe("iat-in-future");
    expect(await reason(await pk.share({ iat: NOW + 300, exp: NOW + 86_400 }))).toBe("ok");
    expect(await reason(await pk.share({ iat: NOW + 100, exp: NOW + 100 }))).toBe("bad-times");
  });

  it("requires every host to name the record's PR and a product of its repo", async () => {
    expect(await reason(await pk.share({ hosts: ["numu-know-web-pr-57-share.globalhost.ai", HOST] }))).toBe("host-wrong-pr");
    expect(await reason(await pk.share({ hosts: [HOST, "related-web-pr-58-share.globalhost.ai"] }))).toBe("host-wrong-repo");
    expect(await reason(await pk.share({ hosts: ["unknown-web-pr-58-share.globalhost.ai"] }))).toBe("host-wrong-repo");
    expect(await reason(await pk.share(), { repos: new Map() })).toBe("host-wrong-repo");
  });

  it("refuses an unknown credential and non-P-256 passkeys", async () => {
    const r = await pk.share();
    expect(await reason(r, { passkeys: [new SoftPasskey().config] })).toBe("unknown-credential");
    expect(await reason(r, { passkeys: [] })).toBe("unknown-credential");
    const ed = generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" });
    expect(await reason(r, { passkeys: [{ id: pk.id, jwk: { kty: "OKP", crv: "Ed25519", x: ed.x! } }] })).toBe("unsupported-key-type");
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ format: "jwk" });
    expect(await reason(r, { passkeys: [{ id: pk.id, jwk: { kty: "RSA", n: rsa.n!, e: rsa.e! } }] })).toBe("unsupported-key-type");
  });
});

describe("derToRawP256", () => {
  it("converts DER and refuses malformed encodings", () => {
    const sig = sign("sha256", Buffer.from("x"), pk.priv);
    const raw = derToRawP256(new Uint8Array(sig));
    expect(raw?.length).toBe(64);
    expect(derToRawP256(new Uint8Array([0x30, 0x06, 0x02, 0x01, 0x01, 0x02, 0x01, 0x01]))?.length).toBe(64);
    expect(derToRawP256(new Uint8Array([0x30, 0x06, 0x02, 0x01, 0x81, 0x02, 0x01, 0x01]))).toBeNull(); // negative
    expect(derToRawP256(new Uint8Array([0x30, 0x07, 0x02, 0x02, 0x00, 0x01, 0x02, 0x01, 0x01]))).toBeNull(); // non-minimal
    expect(derToRawP256(new Uint8Array([0x30, 0x07, 0x02, 0x01, 0x01, 0x02, 0x01, 0x01, 0x00]))).toBeNull(); // trailing
    expect(derToRawP256(new Uint8Array([...sig, 0]))).toBeNull();
  });
});
