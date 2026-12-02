// The ship page's logic, without the DOM (ADR-0025 §4). Plain ES module, no build step and no dependencies: the
// page loads it as-is from https://ship.globalhost.ai, and packages/mcp/test/ship-page.test.ts imports the same file
// to hold it to core's challenge (packages/core/src/ship.ts shipChallengeMessage) and to the ship action's verifier.
//
// Why this page exists: the MCP Worker used to serve the ship confirmation and its script, so a compromised Worker
// could choose the WebAuthn challenge and get one passkey use signed for a head the owner never saw. This page is
// published only from the factory repo's reviewed main (GitHub Pages), registers its passkey for its own RP ID
// (`ship.globalhost.ai`, which neither the Worker nor a preview host can claim), and computes the challenge itself
// from exactly the repo, PR and head SHA it displays. The Worker only relays the result.

export const SHIP_ORIGIN = "https://ship.globalhost.ai";
export const SHIP_RP_ID = "ship.globalhost.ai";
/** Where a confirmation may be sent. Baked in: never an arbitrary URL from the link. */
export const CONFIRM_ENDPOINTS = Object.freeze(["https://mcp.globalhost.ai/ship/confirm"]);
/** A ship link lasts 10 minutes (the Worker's SHIP_CONFIRM_TTL_S). */
export const LINK_MAX_AGE_S = 600;
export const CLOCK_SKEW_S = 60;
export const CEREMONY_TIMEOUT_MS = 120_000;

// The same shapes core's ShipAttestationSchema accepts.
const REPO = /^[a-z0-9-]{1,39}\/[a-z0-9._-]{1,100}$/;
const PR = /^[1-9][0-9]{0,9}$/;
const SHA = /^[0-9a-f]{40}$/;
const IAT = /^[1-9][0-9]{0,11}$/;
const NONCE = /^[A-Za-z0-9_-]{22,64}$/;
const CRED = /^[A-Za-z0-9_-]{16,1500}$/;
const KEYS = new Set(["v", "repo", "pr", "sha", "iat", "nonce", "cred", "return"]);

/**
 * @typedef {{ repo: string, pr: number, sha: string, iat: number, nonce: string }} ShipBinding
 * @typedef {ShipBinding & { credentialId: string | null, endpoint: string }} ShipParams
 */

/** The link's parameters: the fragment, or the query if there's no fragment. */
export function linkParams(hash, search) {
  const h = hash.startsWith("#") ? hash.slice(1) : hash;
  if (h !== "") return h;
  return search.startsWith("?") ? search.slice(1) : search;
}

/**
 * Parses and validates a ship link. Every key at most once, no unknown keys, strict shapes. `return` must be one of
 * CONFIRM_ENDPOINTS exactly.
 * @param {string} raw
 * @returns {{ ok: true, value: ShipParams } | { ok: false, error: string }}
 */
export function parseShipParams(raw) {
  if (raw.length > 4000) return { ok: false, error: "The link is too long." };
  const q = new URLSearchParams(raw);
  for (const k of new Set(q.keys())) {
    if (!KEYS.has(k)) return { ok: false, error: `The link has an unexpected field (${k.slice(0, 20)}).` };
    if (q.getAll(k).length > 1) return { ok: false, error: `The link repeats a field (${k}).` };
  }
  const get = (k) => q.get(k) ?? "";
  if (get("v") !== "1") return { ok: false, error: "The link is for another version of this page." };
  const repo = get("repo");
  const pr = get("pr");
  const sha = get("sha");
  const iat = get("iat");
  const nonce = get("nonce");
  if (!REPO.test(repo)) return { ok: false, error: "The link's repository is malformed." };
  if (!PR.test(pr)) return { ok: false, error: "The link's PR number is malformed." };
  if (!SHA.test(sha)) return { ok: false, error: "The link's head SHA is malformed." };
  if (!IAT.test(iat)) return { ok: false, error: "The link's issue time is malformed." };
  if (!NONCE.test(nonce)) return { ok: false, error: "The link's nonce is malformed." };
  const cred = q.get("cred");
  if (cred !== null && !CRED.test(cred)) return { ok: false, error: "The link's credential ID is malformed." };
  const endpoint = q.get("return") ?? CONFIRM_ENDPOINTS[0];
  if (!CONFIRM_ENDPOINTS.includes(endpoint)) return { ok: false, error: "The link names a confirmation endpoint this page doesn't send to." };
  return { ok: true, value: { repo, pr: Number(pr), sha, iat: Number(iat), nonce, credentialId: cred, endpoint } };
}

/**
 * Whether a link issued at `iat` can still be confirmed at `nowS`: not older than LINK_MAX_AGE_S, not in the future.
 * @returns {"ok" | "expired" | "future"}
 */
export function freshness(iat, nowS) {
  if (iat > nowS + CLOCK_SKEW_S) return "future";
  if (nowS - iat > LINK_MAX_AGE_S) return "expired";
  return "ok";
}

/**
 * The text whose SHA-256 is the WebAuthn challenge. Must equal core's shipChallengeMessage (tested).
 * @param {ShipBinding} b
 */
export function shipChallengeMessage(b) {
  return `globalhost-ship:v1\n${b.repo.toLowerCase()}\n${b.pr}\n${b.sha}\n${b.iat}\n${b.nonce}`;
}

async function sha256(bytes) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

/** @param {ShipBinding} b */
export async function shipChallengeBytes(b) {
  return sha256(new TextEncoder().encode(shipChallengeMessage(b)));
}

/** The challenge as base64url: what clientDataJSON carries, and what core's shipChallenge returns. */
export async function shipChallenge(b) {
  return b64url(await shipChallengeBytes(b));
}

/** @param {ArrayBuffer | Uint8Array} buf */
export function b64url(buf) {
  const a = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = "";
  for (const x of a) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** @param {string} s */
export function fromB64url(s) {
  let t = s.replace(/-/g, "+").replace(/_/g, "/");
  while (t.length % 4) t += "=";
  const r = atob(t);
  const a = new Uint8Array(r.length);
  for (let i = 0; i < r.length; i++) a[i] = r.charCodeAt(i);
  return a;
}

/**
 * Replaces control and format characters (Cc, Cf: bidi overrides, zero-width characters, BOM) and line or paragraph
 * separators with spaces, in text shown on the page. It is set as textContent, never as HTML.
 */
export function plainText(s, max = 300) {
  return String(s).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").slice(0, max);
}

/**
 * The confirmation: asks for the ship passkey over the challenge this page computed, then posts the assertion to the
 * baked-in endpoint. The Worker re-checks everything; this page decides only what is signed.
 * @param {{ params: ShipParams, nowS: number, credentials: { get(o: unknown): Promise<any> }, fetch: typeof fetch }} deps
 * @returns {Promise<{ status: number, done: boolean, message: string }>}
 */
export async function confirmShip({ params, nowS, credentials, fetch }) {
  const fresh = freshness(params.iat, nowS);
  if (fresh !== "ok") return { status: 0, done: false, message: fresh === "expired" ? "This ship link has expired. Ask for ship again." : "This ship link's time is in the future. Check this device's clock." };
  if (!CONFIRM_ENDPOINTS.includes(params.endpoint)) return { status: 0, done: false, message: "Refused: unknown confirmation endpoint." };
  const challenge = await shipChallengeBytes(params);
  const cred = await credentials.get({
    publicKey: {
      challenge,
      rpId: SHIP_RP_ID,
      timeout: CEREMONY_TIMEOUT_MS,
      userVerification: "required",
      allowCredentials: params.credentialId ? [{ type: "public-key", id: fromB64url(params.credentialId) }] : [],
    },
  });
  const r = cred.response;
  const body = {
    repo: params.repo,
    pr: params.pr,
    sha: params.sha,
    iat: params.iat,
    nonce: params.nonce,
    response: {
      id: cred.id,
      rawId: b64url(cred.rawId),
      type: cred.type,
      clientExtensionResults: {},
      authenticatorAttachment: cred.authenticatorAttachment || undefined,
      response: {
        clientDataJSON: b64url(r.clientDataJSON),
        authenticatorData: b64url(r.authenticatorData),
        signature: b64url(r.signature),
        userHandle: r.userHandle ? b64url(r.userHandle) : undefined,
      },
    },
  };
  const resp = await fetch(params.endpoint, {
    method: "POST",
    mode: "cors",
    credentials: "omit",
    cache: "no-store",
    referrerPolicy: "no-referrer",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const j = await resp.json().catch(() => ({}));
  const message = typeof j?.message === "string" ? plainText(j.message, 500) : `Refused (HTTP ${resp.status}).`;
  return { status: resp.status, done: resp.ok && j?.done === true, message };
}

// ---- registration ----------------------------------------------------------------------------------------------------

/** WebAuthn algorithms the ship action can verify: ES256, EdDSA (Ed25519), RS256. */
const ALGS = [-7, -8, -257];

/**
 * Options for navigator.credentials.create: this page's RP ID, user verification required, a discoverable credential
 * preferred, no attestation. No server is involved, so the challenge is just random.
 * @param {(a: Uint8Array) => Uint8Array} random
 */
export function registrationOptions(random) {
  return {
    publicKey: {
      challenge: random(new Uint8Array(32)),
      rp: { id: SHIP_RP_ID, name: "globalhost ship" },
      user: { id: random(new Uint8Array(16)), name: "globalhost-ship", displayName: "globalhost ship" },
      pubKeyCredParams: ALGS.map((alg) => ({ type: "public-key", alg })),
      authenticatorSelection: { residentKey: "preferred", requireResidentKey: false, userVerification: "required" },
      attestation: "none",
      timeout: CEREMONY_TIMEOUT_MS,
      excludeCredentials: [],
    },
  };
}

/**
 * A minimal CBOR decoder for WebAuthn's attestation object and COSE keys: unsigned and negative integers, byte and
 * text strings, arrays, maps, false/true/null. Definite lengths only. Returns the value and where it ended.
 * @param {Uint8Array} b
 * @returns {{ value: unknown, end: number }}
 */
export function cborDecode(b, offset = 0, depth = 0) {
  if (depth > 8) throw new Error("cbor: too deep");
  const need = (n) => {
    if (offset + n > b.length) throw new Error("cbor: truncated");
  };
  need(1);
  const ib = b[offset++];
  const major = ib >> 5;
  const info = ib & 31;
  let n;
  if (info < 24) n = info;
  else if (info >= 24 && info <= 26) {
    const size = 1 << (info - 24);
    need(size);
    n = 0;
    for (let i = 0; i < size; i++) n = n * 256 + b[offset + i];
    offset += size;
  } else throw new Error("cbor: unsupported length");
  switch (major) {
    case 0:
      return { value: n, end: offset };
    case 1:
      return { value: -1 - n, end: offset };
    case 2:
      need(n);
      return { value: b.slice(offset, offset + n), end: offset + n };
    case 3:
      need(n);
      return { value: new TextDecoder("utf-8", { fatal: true }).decode(b.slice(offset, offset + n)), end: offset + n };
    case 4: {
      if (n > 64) throw new Error("cbor: array too long");
      const out = [];
      for (let i = 0; i < n; i++) {
        const r = cborDecode(b, offset, depth + 1);
        out.push(r.value);
        offset = r.end;
      }
      return { value: out, end: offset };
    }
    case 5: {
      if (n > 64) throw new Error("cbor: map too long");
      const out = new Map();
      for (let i = 0; i < n; i++) {
        const k = cborDecode(b, offset, depth + 1);
        const v = cborDecode(b, k.end, depth + 1);
        if (typeof k.value !== "number" && typeof k.value !== "string") throw new Error("cbor: bad map key");
        if (out.has(k.value)) throw new Error("cbor: duplicate map key");
        out.set(k.value, v.value);
        offset = v.end;
      }
      return { value: out, end: offset };
    }
    case 7:
      if (n === 20) return { value: false, end: offset };
      if (n === 21) return { value: true, end: offset };
      if (n === 22) return { value: null, end: offset };
      throw new Error("cbor: unsupported simple value");
    default:
      throw new Error("cbor: unsupported type");
  }
}

const bytesOf = (m, k, len) => {
  const v = m.get(k);
  if (!(v instanceof Uint8Array) || (len !== undefined && v.length !== len)) throw new Error("cose: bad key");
  return v;
};

/**
 * A COSE public key as the JWK the ship action's `owner-passkeys` takes (packages/core OwnerPasskeySchema): ES256
 * P-256, EdDSA Ed25519 or RS256. Ported from the MCP server's passkey-jwk.ts.
 * @param {unknown} cose
 */
export function coseToJwk(cose) {
  if (!(cose instanceof Map)) throw new Error("cose: not a map");
  const kty = cose.get(1);
  const alg = cose.get(3);
  if (kty === 2 && alg === -7 && cose.get(-1) === 1) return { kty: "EC", crv: "P-256", x: b64url(bytesOf(cose, -2, 32)), y: b64url(bytesOf(cose, -3, 32)) };
  if (kty === 1 && alg === -8 && cose.get(-1) === 6) return { kty: "OKP", crv: "Ed25519", x: b64url(bytesOf(cose, -2, 32)) };
  if (kty === 3 && alg === -257) {
    const nb = bytesOf(cose, -1);
    if (nb.length < 256 || nb.length > 1024) throw new Error("cose: unsupported RSA size");
    return { kty: "RSA", n: b64url(nb), e: b64url(bytesOf(cose, -2)) };
  }
  throw new Error("This passkey's algorithm isn't supported (ES256, Ed25519 or RS256 only).");
}

/**
 * The new credential's ID and public key, from the registration response. Checks that it's for this page's RP ID, with
 * user presence and verification, and that the credential ID matches the one the browser reported.
 * @param {ArrayBuffer | Uint8Array} attestationObject
 * @param {ArrayBuffer | Uint8Array} rawId
 * @returns {Promise<{ id: string, jwk: Record<string, string> }>}
 */
export async function passkeyFromRegistration(attestationObject, rawId) {
  const att = cborDecode(attestationObject instanceof Uint8Array ? attestationObject : new Uint8Array(attestationObject)).value;
  if (!(att instanceof Map)) throw new Error("The registration response is malformed.");
  const authData = att.get("authData");
  if (!(authData instanceof Uint8Array) || authData.length < 55) throw new Error("The registration response is malformed.");
  const rpHash = await sha256(new TextEncoder().encode(SHIP_RP_ID));
  if (b64url(authData.slice(0, 32)) !== b64url(rpHash)) throw new Error(`The passkey isn't for ${SHIP_RP_ID}.`);
  const flags = authData[32];
  if ((flags & 0x01) === 0 || (flags & 0x04) === 0) throw new Error("The authenticator didn't verify you (user verification is required).");
  if ((flags & 0x40) === 0) throw new Error("The registration response has no credential.");
  const idLen = (authData[53] << 8) | authData[54];
  if (idLen < 16 || idLen > 1023 || 55 + idLen > authData.length) throw new Error("The registration response is malformed.");
  const credId = authData.slice(55, 55 + idLen);
  const reported = rawId instanceof Uint8Array ? rawId : new Uint8Array(rawId);
  if (b64url(credId) !== b64url(reported)) throw new Error("The credential ID doesn't match the browser's.");
  const jwk = coseToJwk(cborDecode(authData, 55 + idLen).value);
  return { id: b64url(credId), jwk };
}
