// Cloudflare Access in front of app.globalhost.ai (ADR-0024 §3, ADR-0027 §4). Access already admits only the owner;
// the Worker checks the JWT again, as the access-guard does for previews (ADR-0016), so a missing or mis-scoped Access
// application (the previews' wildcard one, say) fails closed instead of serving the owner's factory. Same verification
// as packages/preview-router's verifyAccessJwt (RS256 under the team's certs), plus this application's AUD, the
// team issuer and the owner's email.
import { fromB64url, type FetchLike, type WebKey } from "./util.js";

const JWKS_TTL_S = 300;
const JWKS_REFETCH_S = 30;
const JWKS_FAIL_S = 10;
const CLOCK_SKEW_S = 60;
const JWT = /^[A-Za-z0-9_-]{1,4000}\.[A-Za-z0-9_-]{1,12000}\.[A-Za-z0-9_-]{1,1000}$/;

const jwksCache = new Map<string, { at: number; keys: Map<string, WebKey> }>();
const jwksFailed = new Map<string, number>();

/** Forget cached keys (tests). */
export function resetAccessCache(): void {
  jwksCache.clear();
  jwksFailed.clear();
}

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

async function fetchJwks(team: string, fetchImpl: FetchLike): Promise<Map<string, WebKey> | null> {
  let body: unknown;
  try {
    const res = await fetchImpl(`https://${team}/cdn-cgi/access/certs`, { method: "GET", redirect: "manual" });
    if (res.status !== 200) return null;
    const text = await res.text();
    if (text.length > 64 * 1024) return null;
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(body) || !Array.isArray(body.keys)) return null;
  const keys = new Map<string, WebKey>();
  for (const k of body.keys.slice(0, 20)) {
    if (!isObject(k) || k.kty !== "RSA" || typeof k.kid !== "string" || typeof k.n !== "string" || typeof k.e !== "string") continue;
    try {
      keys.set(k.kid, await crypto.subtle.importKey("jwk", { kty: "RSA", n: k.n, e: k.e, alg: "RS256", ext: true }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]));
    } catch {
      continue;
    }
  }
  return keys;
}

async function accessKey(team: string, kid: string, fetchImpl: FetchLike, now: number): Promise<WebKey | null> {
  const cached = jwksCache.get(team);
  const fresh = cached !== undefined && now - cached.at < JWKS_TTL_S;
  const hit = fresh ? cached.keys.get(kid) : undefined;
  if (hit) return hit;
  // An unknown kid refetches, at most every JWKS_REFETCH_S, so junk tokens can't hammer the certs URL.
  if (fresh && now - cached.at < JWKS_REFETCH_S) return null;
  const failedAt = jwksFailed.get(team);
  if (failedAt !== undefined && now - failedAt < JWKS_FAIL_S) return null;
  const keys = await fetchJwks(team, fetchImpl);
  if (keys === null) {
    jwksFailed.set(team, now);
    return null;
  }
  jwksFailed.delete(team);
  jwksCache.set(team, { at: now, keys });
  return keys.get(kid) ?? null;
}

/** Lowercase ASCII letters only (as the guard does): `toLowerCase` would fold e.g. the Kelvin sign into `k`. */
export const asciiLower = (s: string): string => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

export interface AccessCheck {
  team: string;
  aud: string;
  owners: ReadonlySet<string>;
  /** Seconds. */
  now: number;
  fetchImpl: FetchLike;
}

export type AccessVerdict = { ok: true } | { ok: false; reason: "missing" | "malformed" | "key" | "signature" | "expired" | "issuer" | "audience" | "not_owner" };

/** Checks the `Cf-Access-Jwt-Assertion` header: RS256 under the team's keys, exp/nbf, iss, this app's AUD, the owner. */
export async function verifyAccess(token: string | null, o: AccessCheck): Promise<AccessVerdict> {
  if (token === null || token === "") return { ok: false, reason: "missing" };
  if (!JWT.test(token)) return { ok: false, reason: "malformed" };
  const [h, p, s] = token.split(".") as [string, string, string];
  let header: unknown;
  let claims: unknown;
  let sig: Uint8Array;
  try {
    header = JSON.parse(new TextDecoder().decode(fromB64url(h)));
    claims = JSON.parse(new TextDecoder().decode(fromB64url(p)));
    sig = fromB64url(s);
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (!isObject(header) || header.alg !== "RS256" || typeof header.kid !== "string" || !isObject(claims)) return { ok: false, reason: "malformed" };
  const key = await accessKey(o.team, header.kid, o.fetchImpl, o.now);
  if (key === null) return { ok: false, reason: "key" };
  let good: boolean;
  try {
    good = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, sig as Uint8Array<ArrayBuffer>, new TextEncoder().encode(`${h}.${p}`));
  } catch {
    good = false;
  }
  if (!good) return { ok: false, reason: "signature" };
  if (typeof claims.exp !== "number" || o.now >= claims.exp + CLOCK_SKEW_S) return { ok: false, reason: "expired" };
  if (claims.nbf !== undefined && (typeof claims.nbf !== "number" || claims.nbf > o.now + CLOCK_SKEW_S)) return { ok: false, reason: "expired" };
  if (claims.iss !== `https://${o.team}`) return { ok: false, reason: "issuer" };
  const aud = claims.aud;
  const audOk = typeof aud === "string" ? aud === o.aud : Array.isArray(aud) && aud.includes(o.aud);
  if (!audOk) return { ok: false, reason: "audience" };
  // A service token's JWT has no email: nothing but the owner's own sign-in opens the app.
  const email = claims.email;
  if (typeof email !== "string" || /[^\x21-\x7e]/.test(email) || !o.owners.has(asciiLower(email))) return { ok: false, reason: "not_owner" };
  return { ok: true };
}
