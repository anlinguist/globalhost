// Test doubles for push notifications: a browser's push subscription (and the decryption a browser does), a VAPID
// key, a push service that records what it receives, and a fake GitHub OIDC issuer.
import { b64url } from "../src/util.js";
import type { VapidJwk } from "../src/webpush.js";
import { CLAUDE_CALLBACK, jsonResp, type World } from "./helpers.js";

/** Claude's connector and the G.Host app, as the committed MCP_CLIENTS has them: only the app manages push devices. */
export const CLIENTS = JSON.stringify({
  "claude-ai": { name: "Claude", redirect_uris: [CLAUDE_CALLBACK] },
  "ghost-app": { name: "G.Host app", redirect_uris: ["https://app.globalhost.ai/oauth/callback"], max_grant_s: 28800, push_devices: true },
});

type WebKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;
const buf = (b: Uint8Array) => b as Uint8Array<ArrayBuffer>;

async function hmac(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", buf(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, buf(data)));
}
const concat = (...xs: Uint8Array[]) => {
  const out = new Uint8Array(xs.reduce((n, x) => n + x.length, 0));
  let o = 0;
  for (const x of xs) {
    out.set(x, o);
    o += x.length;
  }
  return out;
};
const hkdf = async (salt: Uint8Array, ikm: Uint8Array, info: string | Uint8Array, len: number) =>
  (await hmac(await hmac(salt, ikm), concat(typeof info === "string" ? new TextEncoder().encode(info) : info, new Uint8Array([1])))).slice(0, len);

/**
 * What a browser does with an aes128gcm push body (RFC 8291 §3, RFC 8188 §2), written independently of the Worker's
 * encryptor: parse the header, derive the keys from the receiver's private key, decrypt, strip the delimiter.
 */
export async function decryptPush(body: Uint8Array, uaPrivate: WebKey, uaPublic: Uint8Array, auth: Uint8Array): Promise<Uint8Array> {
  const salt = body.slice(0, 16);
  const rs = new DataView(body.buffer, body.byteOffset + 16, 4).getUint32(0);
  const idlen = body[20]!;
  const asPublic = body.slice(21, 21 + idlen);
  const ct = body.slice(21 + idlen);
  if (rs < 18 || ct.length > rs) throw new Error("bad record size");
  const asKey = await crypto.subtle.importKey("raw", buf(asPublic), { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: asKey }, uaPrivate, 256));
  const ikm = await hkdf(auth, ecdh, concat(new TextEncoder().encode("WebPush: info\0"), uaPublic, asPublic), 32);
  const cek = await hkdf(salt, ikm, "Content-Encoding: aes128gcm\0", 16);
  const nonce = await hkdf(salt, ikm, "Content-Encoding: nonce\0", 12);
  const key = await crypto.subtle.importKey("raw", buf(cek), { name: "AES-GCM" }, false, ["decrypt"]);
  const padded = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: buf(nonce) }, key, buf(ct)));
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0) end--;
  if (padded[end] !== 2) throw new Error("not a final record");
  return padded.slice(0, end);
}

export interface UserAgent {
  privateKey: WebKey;
  publicRaw: Uint8Array;
  auth: Uint8Array;
}

export async function newUserAgent(): Promise<UserAgent> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as { privateKey: WebKey; publicKey: WebKey };
  return { privateKey: pair.privateKey, publicRaw: new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)), auth: crypto.getRandomValues(new Uint8Array(16)) };
}

/** A browser subscription to a push service, as PushSubscription.toJSON() gives it. */
export async function newSubscription(endpoint = `https://fcm.googleapis.com/fcm/send/${b64url(crypto.getRandomValues(new Uint8Array(12)))}`) {
  const ua = await newUserAgent();
  return { ua, json: { endpoint, keys: { p256dh: b64url(ua.publicRaw), auth: b64url(ua.auth) } } };
}

export async function newVapidJwk(): Promise<VapidJwk> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as { privateKey: WebKey };
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  return { kty: "EC", crv: "P-256", d: jwk.d!, x: jwk.x!, y: jwk.y! };
}

/** A push service: records each POST to a known push host and answers `status` (201 by default). */
export interface PushService {
  received: Array<{ endpoint: string; headers: Headers; body: Uint8Array }>;
  status: number;
}

export function addPushService(world: World): PushService {
  const svc: PushService = { received: [], status: 201 };
  world.routes.push((url, init) => {
    if (!["fcm.googleapis.com", "web.push.apple.com", "updates.push.services.mozilla.com"].includes(url.hostname)) return undefined;
    return (async () => {
      const body = init.body instanceof Uint8Array ? init.body : new Uint8Array(await new Response(init.body as ConstructorParameters<typeof Response>[0]).arrayBuffer());
      svc.received.push({ endpoint: url.toString(), headers: new Headers(init.headers), body });
      return new Response(null, { status: svc.status });
    })();
  });
  return svc;
}

/** Decrypts what the push service received for a subscription, as the browser would, and parses the JSON. */
export async function openPush(ua: UserAgent, body: Uint8Array): Promise<Record<string, unknown>> {
  return JSON.parse(new TextDecoder().decode(await decryptPush(body, ua.privateKey, ua.publicRaw, ua.auth)));
}

// ---- a fake GitHub Actions OIDC issuer -------------------------------------------------------------------------

export class FakeOidc {
  kid = "test-kid-1";
  private keys!: { privateKey: WebKey; publicKey: WebKey };
  jwksFetches = 0;
  jwksStatus = 200;

  async init(): Promise<this> {
    this.keys = (await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    )) as { privateKey: WebKey; publicKey: WebKey };
    return this;
  }

  install(world: World): void {
    world.routes.push((url) => {
      if (url.toString() !== "https://token.actions.githubusercontent.com/.well-known/jwks") return undefined;
      this.jwksFetches++;
      if (this.jwksStatus !== 200) return new Response("no", { status: this.jwksStatus });
      return crypto.subtle.exportKey("jwk", this.keys.publicKey).then((jwk) => jsonResp({ keys: [{ kty: "RSA", kid: this.kid, alg: "RS256", use: "sig", n: jwk.n, e: jwk.e }] }));
    });
  }

  /** The claims of a token from numu-know's dispatcher job on main, at `nowS`. */
  static claims(nowS: number, over: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      iss: "https://token.actions.githubusercontent.com",
      aud: "globalhost-notify",
      iat: nowS - 5,
      nbf: nowS - 5,
      exp: nowS + 300,
      jti: crypto.randomUUID(),
      sub: "repo:anlinguist/numu-know:environment:globalhost",
      repository: "anlinguist/numu-know",
      repository_id: "338675328",
      repository_owner: "anlinguist",
      repository_owner_id: "47403803",
      ref: "refs/heads/main",
      workflow_ref: "anlinguist/numu-know/.github/workflows/globalhost.yml@refs/heads/main",
      job_workflow_ref: "anlinguist/numu-know/.github/workflows/globalhost.yml@refs/heads/main",
      event_name: "issues",
      environment: "globalhost",
      runner_environment: "github-hosted",
      run_id: "123",
      ...over,
    };
  }

  /** Signs a JWT. `header` overrides header fields; `key` signs with another key (a forgery). */
  async sign(claims: Record<string, unknown>, o: { header?: Record<string, unknown>; key?: WebKey } = {}): Promise<string> {
    const enc = (v: unknown) => b64url(new TextEncoder().encode(JSON.stringify(v)));
    const h = enc({ alg: "RS256", typ: "JWT", kid: this.kid, ...o.header });
    const p = enc(claims);
    const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", o.key ?? this.keys.privateKey, new TextEncoder().encode(`${h}.${p}`)));
    return `${h}.${p}.${b64url(sig)}`;
  }

  static async otherKey(): Promise<WebKey> {
    const k = (await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    )) as { privateKey: WebKey };
    return k.privateKey;
  }
}

