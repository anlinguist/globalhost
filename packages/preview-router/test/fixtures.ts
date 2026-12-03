// Test fixtures for the guest path: a software ship passkey making real ES256 WebAuthn assertions, the Access team's
// RS256 signing key and JWKS, the hop and evaluator keys, a fake KV namespace and a fake fetch.
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, sign, verify, type KeyObject } from "node:crypto";
import { shareChallenge, type Env, type FetchLike, type KvLike, type Passkey, type ShareFields, type ShareRecord } from "../src/index.js";

export const NOW = 1_796_212_800;
export const TEAM = "globalhost.cloudflareaccess.com";
export const GUEST_AUD = "a1".repeat(32);
export const OWNER_AUD = "b2".repeat(32);
export const BASE = "numu-know-web-preview-414694776649.us-central1.run.app";
export const API_BASE = "numu-know-api-preview-414694776649.us-central1.run.app";
export const RELATED_BASE = "related-web-preview-414694776649.us-central1.run.app";
export const HOST = "numu-know-web-pr-58-share.globalhost.ai";
export const API_HOST = "numu-know-api-pr-58-share.globalhost.ai";
export const HOST_59 = "numu-know-web-pr-59-share.globalhost.ai";
export const ORIGIN = `pr-58---${BASE}`;
export const GUEST = "guest@example.com";
export const OWNER = "owner@example.com";
export const ACCOUNT = "0123456789abcdef0123456789abcdef";
export const REPOS = { "numu-know": "anlinguist/numu-know", related: "anlinguist/related" };

export interface Tamper {
  origin?: string;
  type?: string;
  flags?: number;
  rpId?: string;
  challenge?: string;
  crossOrigin?: boolean;
  topOrigin?: string;
  signWith?: KeyObject;
}

export class SoftPasskey {
  readonly id = randomBytes(32).toString("base64url");
  readonly priv: KeyObject;
  readonly config: Passkey & { jwk: { kty: "EC"; crv: "P-256"; x: string; y: string } };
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
        origin: t.origin ?? "https://ship.globalhost.ai",
        crossOrigin: t.crossOrigin ?? false,
        ...(t.topOrigin ? { topOrigin: t.topOrigin } : {}),
      }),
    );
    const authData = Buffer.concat([createHash("sha256").update(t.rpId ?? "ship.globalhost.ai").digest(), Buffer.from([t.flags ?? 0x05]), Buffer.from([0, 0, 0, 9])]);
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
      email: GUEST,
      iat: NOW - 60,
      exp: NOW - 60 + 3 * 86_400,
      nonce: randomBytes(16).toString("base64url"),
      ...over,
    };
    return { v: 1, ...f, assertion: this.assert(await shareChallenge(f), t) };
  }
}

export const passkey = new SoftPasskey();

// ---- the Access team's signing key ----------------------------------------------------------------------------------

function rsaKey(): { priv: KeyObject; jwk: { n: string; e: string } } {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const j = publicKey.export({ format: "jwk" });
  return { priv: privateKey, jwk: { n: j.n!, e: j.e! } };
}

export const team = { kid: "team-kid-1", ...rsaKey() };
export const stranger = rsaKey();

export function jwt(claims: Record<string, unknown>, opts: { kid?: string; key?: KeyObject; alg?: string } = {}): string {
  const h = Buffer.from(JSON.stringify({ alg: opts.alg ?? "RS256", kid: opts.kid ?? team.kid, typ: "JWT" })).toString("base64url");
  const p = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const s = sign("sha256", Buffer.from(`${h}.${p}`), opts.key ?? team.priv).toString("base64url");
  return `${h}.${p}.${s}`;
}

/** A guest application JWT, as Access issues it on a guest host. */
export const guestJwt = (over: Record<string, unknown> = {}, opts: Parameters<typeof jwt>[1] = {}) =>
  jwt({ aud: [GUEST_AUD], email: GUEST, exp: NOW + 3600, iat: NOW - 10, nbf: NOW - 10, iss: `https://${TEAM}`, sub: "u1", type: "app", ...over }, opts);

/** Access's signed External Evaluation call. */
export const evalToken = (over: Record<string, unknown> = {}, opts: Parameters<typeof jwt>[1] = {}) =>
  jwt({ aud: [GUEST_AUD], exp: NOW + 60, iat: NOW, nonce: "n0nce-123", identity: { email: GUEST }, request_url: `${HOST}/`, iss: `https://${TEAM}`, ...over }, opts);

// ---- hop and evaluator keys -------------------------------------------------------------------------------------------

const hop = generateKeyPairSync("ed25519");
export const HOP_KEY = hop.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
export const verifyHop = (message: string, sig: Buffer) => verify(null, Buffer.from(message), hop.publicKey, sig);

const evalKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
export const EVAL_KEY = JSON.stringify(evalKey.privateKey.export({ format: "jwk" }));

/** Verify an RS256 JWT against a public JWK; the claims and header, or null. */
export function verifyRs256(token: string, jwk: { n: string; e: string }): { header: Record<string, unknown>; claims: Record<string, unknown> } | null {
  const [h, p, s] = token.split(".") as [string, string, string];
  const key = createPublicKey({ key: { kty: "RSA", n: jwk.n, e: jwk.e }, format: "jwk" });
  if (!verify("sha256", Buffer.from(`${h}.${p}`), key, Buffer.from(s, "base64url"))) return null;
  return { header: JSON.parse(Buffer.from(h, "base64url").toString()), claims: JSON.parse(Buffer.from(p, "base64url").toString()) };
}

// ---- fake KV ---------------------------------------------------------------------------------------------------------

export class FakeKv implements KvLike {
  readonly data = new Map<string, { value: string; expiration?: number }>();
  gets = 0;
  pageSize = 1000;
  failList = false;
  failGet = false;
  /** A listing that claims more pages but gives no cursor. */
  brokenCursor = false;

  async get(key: string): Promise<string | null> {
    this.gets++;
    if (this.failGet) throw new Error("kv down");
    return this.data.get(key)?.value ?? null;
  }
  async put(key: string, value: string, options?: { expiration?: number }): Promise<void> {
    this.data.set(key, { value, ...(options?.expiration ? { expiration: options.expiration } : {}) });
  }
  async delete(key: string): Promise<void> {
    this.data.delete(key);
  }
  async list(o: { prefix: string; cursor?: string; limit?: number }) {
    if (this.failList) throw new Error("kv down");
    const all = [...this.data.keys()].filter((k) => k.startsWith(o.prefix)).sort();
    const start = o.cursor === undefined ? 0 : Number(o.cursor);
    const page = all.slice(start, start + Math.min(this.pageSize, o.limit ?? 1000));
    const done = start + page.length >= all.length;
    return {
      keys: page.map((name) => ({ name, ...(this.data.get(name)!.expiration ? { expiration: this.data.get(name)!.expiration } : {}) })),
      list_complete: done,
      ...(done || this.brokenCursor ? {} : { cursor: String(start + page.length) }),
    };
  }
  async putRecord(r: ShareRecord, host = r.hosts[0]!, email = r.email): Promise<void> {
    await this.put(`v1:${host}:${email}`, JSON.stringify(r), { expiration: r.exp });
  }
  async putAll(r: ShareRecord): Promise<void> {
    for (const h of r.hosts) await this.putRecord(r, h);
    await this.put(`e1:${r.email}`, JSON.stringify(r.hosts), { expiration: r.exp });
  }
}

export function env(kv: KvLike | undefined, over: Partial<Env> = {}): Env {
  return {
    PREVIEW_SERVICES: JSON.stringify({ "numu-know-web": BASE, "numu-know-api": API_BASE, "related-web": RELATED_BASE }),
    SHARES: kv,
    SHARE_HOP_KEY: HOP_KEY,
    GUEST_ACCESS_AUD: GUEST_AUD,
    ACCESS_TEAM_DOMAIN: TEAM,
    SHARE_EPOCH: "3",
    SHIP_PASSKEYS: JSON.stringify([passkey.config]),
    PREVIEW_REPOS: JSON.stringify(REPOS),
    EVAL_SIGNING_KEY: EVAL_KEY,
    ...over,
  };
}

// ---- fake fetch ------------------------------------------------------------------------------------------------------

export type Call = { url: string; init: RequestInit };

export function fakeFetch(respond: (url: string, init: RequestInit) => Response | Promise<Response> = () => new Response("ok")): { fetch: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    fetch: async (url, init) => {
      calls.push({ url, init });
      if (url === `https://${TEAM}/cdn-cgi/access/certs`) {
        return new Response(JSON.stringify({ keys: [{ kty: "RSA", alg: "RS256", use: "sig", kid: team.kid, ...team.jwk }], public_cert: {}, public_certs: [] }));
      }
      return respond(url, init);
    },
  };
}
