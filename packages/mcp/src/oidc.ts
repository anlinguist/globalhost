// GitHub Actions OIDC tokens, verified in the Worker with WebCrypto (ADR-0027 §3). The same rules as the token broker
// (packages/token-broker jwt.ts, jwks.ts), which runs on Node and so can't be shared as code:
//   - compact JWS, `alg` exactly RS256, a `kid` naming a key in GitHub's JWKS, no `crit`, no key material taken from
//     the token (`jwk`, `jku`, `x5u`, `x5c` are refused); the algorithm never picks the verifier;
//   - `iss` exactly GitHub's, exactly one audience and it's ours, `exp`/`iat`/`nbf` with 60 s skew, at most an hour's
//     life;
//   - JWKS cached for 10 minutes; an unknown `kid` refetches at most every 30 s; a failed refetch fails closed.
import type { FetchLike } from "./util.js";
import { fromB64url } from "./util.js";

export const GITHUB_OIDC_ISSUER = "https://token.actions.githubusercontent.com";
export const GITHUB_OIDC_JWKS_URL = `${GITHUB_OIDC_ISSUER}/.well-known/jwks`;
const MAX_TOKEN_LENGTH = 8 * 1024;
const CLOCK_SKEW_S = 60;
const MAX_LIFETIME_S = 3600;
const JWKS_TTL_MS = 10 * 60_000;
const JWKS_MIN_REFRESH_MS = 30_000;
const MAX_JWKS_BYTES = 256 * 1024;
const MAX_KEYS = 32;

export type OidcReject =
  | "malformed"
  | "bad_header"
  | "unsupported_alg"
  | "missing_kid"
  | "unknown_kid"
  | "jwks_unavailable"
  | "bad_signature"
  | "bad_payload"
  | "bad_issuer"
  | "bad_audience"
  | "expired"
  | "not_yet_valid"
  | "issued_in_future"
  | "lifetime_too_long";

export type OidcResult = { ok: true; claims: Record<string, unknown> } | { ok: false; reason: OidcReject };

type WebKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

let cache: { keys: Map<string, WebKey>; at: number } | undefined;
let lastAttempt: number | undefined;
let inflight: Promise<void> | undefined;

/** Tests only: forget the cached keys. */
export function resetOidcKeys(): void {
  cache = undefined;
  lastAttempt = undefined;
  inflight = undefined;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

async function refresh(fetchImpl: FetchLike, nowMs: number): Promise<void> {
  try {
    const res = await fetchImpl(GITHUB_OIDC_JWKS_URL, { redirect: "manual", signal: AbortSignal.timeout(5000), headers: { accept: "application/json" } });
    if (res.status !== 200) return;
    const text = await res.text();
    if (text.length > MAX_JWKS_BYTES) return;
    const doc: unknown = JSON.parse(text);
    if (!isRecord(doc) || !Array.isArray(doc.keys)) return;
    const keys = new Map<string, WebKey>();
    for (const jwk of doc.keys.slice(0, MAX_KEYS)) {
      if (!isRecord(jwk)) continue;
      const { kty, kid, alg, use, n, e } = jwk;
      if (kty !== "RSA" || typeof kid !== "string" || kid === "" || kid.length > 256) continue;
      if (alg !== undefined && alg !== "RS256") continue;
      if (use !== undefined && use !== "sig") continue;
      if (typeof n !== "string" || typeof e !== "string") continue;
      // At least 2048-bit moduli.
      try {
        if (fromB64url(n).length < 256) continue;
        keys.set(kid, await crypto.subtle.importKey("jwk", { kty: "RSA", n, e, alg: "RS256", ext: true }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]));
      } catch {
        continue;
      }
    }
    if (keys.size === 0) return;
    cache = { keys, at: nowMs };
  } catch {
    // Network, timeout or JSON error: keep whatever was cached; it stops counting once stale.
  }
}

async function keyFor(kid: string, fetchImpl: FetchLike, nowMs: number): Promise<WebKey | OidcReject> {
  const fresh = () => cache !== undefined && nowMs - cache.at < JWKS_TTL_MS;
  if (fresh()) {
    const k = cache!.keys.get(kid);
    if (k) return k;
  }
  if (inflight) await inflight;
  else if (lastAttempt === undefined || nowMs - lastAttempt >= JWKS_MIN_REFRESH_MS) {
    lastAttempt = nowMs;
    inflight = refresh(fetchImpl, nowMs).finally(() => {
      inflight = undefined;
    });
    await inflight;
  }
  if (!fresh()) return "jwks_unavailable";
  return cache!.keys.get(kid) ?? "unknown_kid";
}

function decodeJson(part: string): Record<string, unknown> | undefined {
  try {
    const v: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(fromB64url(part)));
    return isRecord(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

const isTime = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const B64URL = /^[A-Za-z0-9_-]+$/;

export async function verifyGitHubOidc(token: string, o: { audience: string; fetchImpl: FetchLike; nowMs: number }): Promise<OidcResult> {
  if (token.length === 0 || token.length > MAX_TOKEN_LENGTH) return { ok: false, reason: "malformed" };
  const parts = token.split(".");
  if (parts.length !== 3 || !parts.every((p) => B64URL.test(p))) return { ok: false, reason: "malformed" };
  const [h, p, s] = parts as [string, string, string];
  const header = decodeJson(h);
  if (!header) return { ok: false, reason: "bad_header" };
  if (header.alg !== "RS256") return { ok: false, reason: "unsupported_alg" };
  if (header.crit !== undefined || ["jwk", "jku", "x5u", "x5c"].some((k) => k in header)) return { ok: false, reason: "bad_header" };
  if (typeof header.kid !== "string" || header.kid === "" || header.kid.length > 256) return { ok: false, reason: "missing_kid" };

  const key = await keyFor(header.kid, o.fetchImpl, o.nowMs);
  if (typeof key === "string") return { ok: false, reason: key };
  let good: boolean;
  try {
    good = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, fromB64url(s) as Uint8Array<ArrayBuffer>, new TextEncoder().encode(`${h}.${p}`));
  } catch {
    good = false;
  }
  if (!good) return { ok: false, reason: "bad_signature" };

  const claims = decodeJson(p);
  if (!claims) return { ok: false, reason: "bad_payload" };
  if (claims.iss !== GITHUB_OIDC_ISSUER) return { ok: false, reason: "bad_issuer" };
  const aud = Array.isArray(claims.aud) && claims.aud.length === 1 ? claims.aud[0] : claims.aud;
  if (aud !== o.audience) return { ok: false, reason: "bad_audience" };
  const now = o.nowMs / 1000;
  if (!isTime(claims.exp) || !isTime(claims.iat)) return { ok: false, reason: "bad_payload" };
  if (now >= claims.exp + CLOCK_SKEW_S) return { ok: false, reason: "expired" };
  if (claims.iat > now + CLOCK_SKEW_S) return { ok: false, reason: "issued_in_future" };
  if (claims.exp - claims.iat > MAX_LIFETIME_S) return { ok: false, reason: "lifetime_too_long" };
  if (claims.nbf !== undefined) {
    if (!isTime(claims.nbf)) return { ok: false, reason: "bad_payload" };
    if (now < claims.nbf - CLOCK_SKEW_S) return { ok: false, reason: "not_yet_valid" };
  }
  return { ok: true, claims };
}
