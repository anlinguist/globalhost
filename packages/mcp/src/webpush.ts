// Web Push from the Worker (ADR-0027 §2), with WebCrypto only: no dependency.
//
//   - Payload encryption: RFC 8291 (Message Encryption for Web Push) over RFC 8188's aes128gcm content coding. One
//     record, an ephemeral ECDH P-256 key per message, HKDF-SHA-256 written out as HMACs (each output is one block).
//   - Sender identity: RFC 8292 VAPID, an ES256 JWT for the push service's origin, signed with VAPID_PRIVATE_KEY.
//
// The push service (Apple, Google, Mozilla, Microsoft) sees the endpoint, the size and the timing, never the text.
import { b64url, fromB64url, type FetchLike } from "./util.js";

const enc = new TextEncoder();
type WebKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

/** RFC 8188 record size we declare. Our payloads are a few hundred bytes, so there is always exactly one record. */
export const RECORD_SIZE = 4096;
/** Push services must accept at least 4096 bytes of body (RFC 8030 §7.2); stay under it. */
export const MAX_PLAINTEXT = 3000;

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

const buf = (b: Uint8Array) => b as Uint8Array<ArrayBuffer>;

async function hmac(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", buf(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, buf(data)));
}

/** HKDF (RFC 5869) with an output of at most one SHA-256 block: Extract, then T(1) truncated to `length`. */
async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array> {
  const prk = await hmac(salt, ikm);
  return (await hmac(prk, concat(info, new Uint8Array([1])))).slice(0, length);
}

/** A P-256 public key in uncompressed form (0x04 || x || y), 65 bytes. */
export function isUncompressedP256(b: Uint8Array): boolean {
  return b.length === 65 && b[0] === 0x04;
}

export interface EncryptOptions {
  /** Test seam: the sender's ECDH key pair (RFC 8291 §5's example). Default: a fresh one per message. */
  senderKey?: { privateKey: WebKey; publicRaw: Uint8Array };
  /** Test seam: the 16-byte salt. Default: random. */
  salt?: Uint8Array;
}

/**
 * Encrypts `plaintext` for a subscription (RFC 8291 §3-4): returns the aes128gcm body, header included.
 * `uaPublic` is the subscription's `p256dh` (65 bytes), `authSecret` its `auth` (16 bytes).
 */
export async function encryptPayload(plaintext: Uint8Array, uaPublic: Uint8Array, authSecret: Uint8Array, opts: EncryptOptions = {}): Promise<Uint8Array> {
  if (!isUncompressedP256(uaPublic)) throw new Error("p256dh must be an uncompressed P-256 point");
  if (authSecret.length !== 16) throw new Error("auth must be 16 bytes");
  if (plaintext.length > MAX_PLAINTEXT) throw new Error("payload too large");
  const salt = opts.salt ?? crypto.getRandomValues(new Uint8Array(16));
  if (salt.length !== 16) throw new Error("salt must be 16 bytes");

  let sender = opts.senderKey;
  if (!sender) {
    const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as { privateKey: WebKey; publicKey: WebKey };
    sender = { privateKey: pair.privateKey, publicRaw: new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)) };
  }
  const uaKey = await crypto.subtle.importKey("raw", buf(uaPublic), { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdhSecret = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, sender.privateKey, 256));

  // RFC 8291 §3.4: IKM = HKDF(auth_secret, ecdh_secret, "WebPush: info" || 0x00 || ua_public || as_public, 32).
  const keyInfo = concat(enc.encode("WebPush: info\0"), uaPublic, sender.publicRaw);
  const ikm = await hkdf(authSecret, ecdhSecret, keyInfo, 32);
  // RFC 8188 §2.2-2.3: the content-encryption key and nonce from the salt.
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);

  // One record, so the delimiter is 0x02 (last record) with no further padding (RFC 8188 §2).
  const key = await crypto.subtle.importKey("raw", buf(cek), { name: "AES-GCM" }, false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: buf(nonce) }, key, buf(concat(plaintext, new Uint8Array([2])))));

  // Header: salt (16) || rs (uint32 BE) || idlen (1) || keyid = as_public (65).
  const header = new Uint8Array(16 + 4 + 1);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, RECORD_SIZE);
  header[20] = sender.publicRaw.length;
  return concat(header, sender.publicRaw, ct);
}

// ---- VAPID -----------------------------------------------------------------------------------------------------

export interface VapidKey {
  privateKey: WebKey;
  /** The application server key: uncompressed P-256 public key, base64url (what the page passes to subscribe()). */
  publicKey: string;
}

/** The secret's JSON: a P-256 private JWK. x and y are kept so the public key needn't be configured separately. */
export interface VapidJwk {
  kty: "EC";
  crv: "P-256";
  d: string;
  x: string;
  y: string;
}

const vapidCache = new Map<string, Promise<VapidKey>>();

/**
 * Imports VAPID_PRIVATE_KEY once per isolate. Throws if it isn't a usable P-256 key, or if its x and y aren't the
 * private key's own public point (checked by signing a probe and verifying it with them): the browser subscribes with
 * x and y, so a mismatch would make every push fail.
 */
export function loadVapidKey(jwk: VapidJwk): Promise<VapidKey> {
  const cacheKey = `${jwk.d}.${jwk.x}.${jwk.y}`;
  let p = vapidCache.get(cacheKey);
  if (!p) {
    p = (async () => {
      const privateKey = await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", d: jwk.d, x: jwk.x, y: jwk.y, ext: false }, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
      const x = fromB64url(jwk.x);
      const y = fromB64url(jwk.y);
      if (x.length !== 32 || y.length !== 32) throw new Error("VAPID key coordinates");
      const publicRaw = concat(new Uint8Array([4]), x, y);
      const publicKey = await crypto.subtle.importKey("raw", buf(publicRaw), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
      const probe = enc.encode("globalhost-vapid-probe");
      const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, buf(probe));
      if (!(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, publicKey, sig, buf(probe)))) throw new Error("VAPID public key doesn't match");
      return { privateKey, publicKey: b64url(publicRaw) };
    })();
    p.catch(() => vapidCache.delete(cacheKey));
    if (vapidCache.size > 4) vapidCache.clear();
    vapidCache.set(cacheKey, p);
  }
  return p;
}

/** VAPID JWTs last 12 hours (RFC 8292 §2 allows at most 24). */
export const VAPID_TTL_S = 12 * 3600;

/**
 * The `Authorization` header for one push (RFC 8292 §3): `vapid t=<ES256 JWT for the endpoint's origin>, k=<public key>`.
 * `subject` is the sender's contact, an https URL (the Worker's origin): no person's address goes to the push service.
 */
export async function vapidAuthorization(endpoint: string, key: VapidKey, subject: string, nowS: number): Promise<string> {
  const header = b64url(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64url(enc.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: nowS + VAPID_TTL_S, sub: subject })));
  // WebCrypto's ECDSA signature is already r || s (IEEE P1363), the form JWS ES256 uses.
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key.privateKey, buf(enc.encode(`${header}.${claims}`))));
  return `vapid t=${header}.${claims}.${b64url(sig)}, k=${key.publicKey}`;
}

// ---- push services ---------------------------------------------------------------------------------------------

/**
 * The push services a subscription may point at (ADR-0027 §2). The endpoint comes from the browser, but only the
 * owner can register one and the Worker POSTs to it, so it's held to the services browsers actually use: anything
 * else would make this a request forwarder.
 */
const PUSH_HOSTS_EXACT = new Set(["fcm.googleapis.com", "updates.push.services.mozilla.com", "web.push.apple.com"]);
const PUSH_HOST_SUFFIXES = [".push.apple.com", ".notify.windows.com"];

export function isAllowedPushEndpoint(endpoint: string): boolean {
  if (endpoint.length > 1000) return false;
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.username || u.password || u.port || u.hash) return false;
  const host = u.hostname;
  return PUSH_HOSTS_EXACT.has(host) || PUSH_HOST_SUFFIXES.some((s) => host.endsWith(s) && /^[a-z0-9-]+$/.test(host.slice(0, -s.length)));
}

export interface PushTarget {
  endpoint: string;
  p256dh: string;
  auth: string;
}

export type PushResult = { ok: true; status: number } | { ok: false; status?: number; gone: boolean };

const PUSH_TIMEOUT_MS = 10_000;

/**
 * Sends one encrypted message. `gone` means the push service says the subscription no longer exists (404/410): the
 * caller deletes it. Never retried here; a failed notification is logged, not queued.
 */
export async function sendPush(
  fetchImpl: FetchLike,
  target: PushTarget,
  payload: unknown,
  o: { vapid: VapidKey; subject: string; nowS: number; ttlS: number; urgency: "high" | "normal"; topic?: string },
): Promise<PushResult> {
  if (!isAllowedPushEndpoint(target.endpoint)) return { ok: false, gone: true };
  const body = await encryptPayload(enc.encode(JSON.stringify(payload)), fromB64url(target.p256dh), fromB64url(target.auth));
  let resp: Response;
  try {
    resp = await fetchImpl(target.endpoint, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
      headers: {
        authorization: await vapidAuthorization(target.endpoint, o.vapid, o.subject, o.nowS),
        "content-encoding": "aes128gcm",
        "content-type": "application/octet-stream",
        ttl: String(o.ttlS),
        urgency: o.urgency,
        ...(o.topic ? { topic: o.topic } : {}),
      },
      body: buf(body),
    });
  } catch {
    return { ok: false, gone: false };
  }
  await resp.body?.cancel().catch(() => undefined);
  if (resp.status >= 200 && resp.status < 300) return { ok: true, status: resp.status };
  return { ok: false, status: resp.status, gone: resp.status === 404 || resp.status === 410 };
}
