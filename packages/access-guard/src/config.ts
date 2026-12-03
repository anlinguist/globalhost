import { createPublicKey, type KeyObject } from "node:crypto";

/**
 * Startup configuration from the environment. Anything missing or malformed throws
 * ConfigError, and main.ts exits non-zero: a guard that can't say what it checks must
 * not start (Cloud Run then never routes to the revision).
 */

export interface GuardConfig {
  /** Port the guard listens on (Cloud Run's ingress port). */
  port: number;
  /** Port of the app container on 127.0.0.1. */
  upstreamPort: number;
  /** Cloudflare Zero Trust team domain, e.g. `broken-haze-4579.cloudflareaccess.com`. */
  teamDomain: string;
  /** Expected `iss`: `https://<teamDomain>`. */
  issuer: string;
  /** Accepted `aud` values (Access application AUD tags); any one match passes. */
  audiences: string[];
  /** Where the signing keys are published. */
  jwksUrl: string;
  /** Path the guard answers itself with 200, for Cloud Run probes. */
  healthPath: string;
  /**
   * The guest path (ADR-0026 §6). Absent means closed: only owner audiences are
   * accepted, exactly as before the guest path existed.
   */
  guest?: GuestConfig;
}

export interface GuestConfig {
  /** AUD tag of the guest Access application (`*-share.globalhost.ai`). Never one of `audiences`. */
  audience: string;
  /** Ed25519 public key the preview router signs hop assertions with. */
  hopPublicKey: KeyObject;
}

export class ConfigError extends Error {
  override name = "ConfigError";
}

// Access team domains are always `<team>.cloudflareaccess.com`. Being strict here
// catches a pasted URL (`https://...`) or a trailing slash, which would otherwise
// make every token fail the `iss` check at runtime instead of at startup.
const TEAM_DOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/;
// An Access application AUD tag is a 64-character hex string.
const AUD_TAG = /^[0-9a-f]{64}$/;
// Health path: absolute, plain characters, no dot segments, no query/fragment.
const HEALTH_PATH = /^(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)+$/;

// SPKI PEM, as `@pulumi/tls` `PrivateKey.publicKeyPem` writes it (ADR-0026 §7). Only
// a PUBLIC KEY block: createPublicKey would happily derive a public key from a
// private one, and a private hop key must never be handed to a preview's guard.
const PUBLIC_KEY_PEM = /^-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=\n]+\n-----END PUBLIC KEY-----$/;

function hopPublicKey(raw: string): KeyObject {
  const pem = raw.replace(/\r\n/g, "\n").trim();
  if (!PUBLIC_KEY_PEM.test(pem)) throw new ConfigError("SHARE_HOP_PUBLIC_KEY must be an SPKI PEM block (-----BEGIN PUBLIC KEY-----)");
  let key: KeyObject;
  try {
    key = createPublicKey({ key: pem, format: "pem" });
  } catch {
    throw new ConfigError("SHARE_HOP_PUBLIC_KEY does not parse as a public key");
  }
  if (key.type !== "public" || key.asymmetricKeyType !== "ed25519") throw new ConfigError("SHARE_HOP_PUBLIC_KEY must be an Ed25519 key");
  return key;
}

function guestConfig(env: NodeJS.ProcessEnv, audiences: readonly string[]): GuestConfig | undefined {
  const aud = (env.GUEST_ACCESS_AUD ?? "").trim();
  const key = (env.SHARE_HOP_PUBLIC_KEY ?? "").trim();
  if (aud === "" && key === "") return undefined;
  // Half a guest path is a misconfiguration, not a closed one: refuse to start so the
  // owner notices, rather than quietly serving every guest a 403.
  if (aud === "" || key === "") throw new ConfigError("GUEST_ACCESS_AUD and SHARE_HOP_PUBLIC_KEY must be set together, or neither");
  if (!AUD_TAG.test(aud)) throw new ConfigError(`GUEST_ACCESS_AUD must be a 64-character lowercase hex AUD tag, got ${JSON.stringify(aud)}`);
  // The guest application admits people who aren't the owner. Its AUD as an owner
  // audience would let any guest JWT open every preview directly, with no hop assertion.
  if (audiences.includes(aud)) throw new ConfigError("GUEST_ACCESS_AUD must not also appear in ACCESS_AUD");
  return { audience: aud, hopPublicKey: hopPublicKey(key) };
}

function port(env: NodeJS.ProcessEnv, name: string, fallback?: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") {
    if (fallback !== undefined) return fallback;
    throw new ConfigError(`${name} is required`);
  }
  if (!/^[0-9]{1,5}$/.test(raw)) throw new ConfigError(`${name} must be a port number, got ${JSON.stringify(raw)}`);
  const n = Number(raw);
  if (n < 1 || n > 65535) throw new ConfigError(`${name} must be between 1 and 65535, got ${n}`);
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv): GuardConfig {
  const listen = port(env, "PORT", 8080);
  const upstreamPort = port(env, "UPSTREAM_PORT");
  if (listen === upstreamPort) throw new ConfigError("PORT and UPSTREAM_PORT must differ");

  const teamDomain = (env.ACCESS_TEAM_DOMAIN ?? "").trim();
  if (teamDomain === "") throw new ConfigError("ACCESS_TEAM_DOMAIN is required (e.g. my-team.cloudflareaccess.com)");
  if (!TEAM_DOMAIN.test(teamDomain)) {
    throw new ConfigError(
      `ACCESS_TEAM_DOMAIN must be a bare host like my-team.cloudflareaccess.com (no scheme or path), got ${JSON.stringify(teamDomain)}`,
    );
  }

  const audRaw = env.ACCESS_AUD ?? "";
  const audiences = audRaw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
  if (audiences.length === 0) throw new ConfigError("ACCESS_AUD is required (one or more comma-separated AUD tags)");
  for (const aud of audiences) {
    if (!AUD_TAG.test(aud)) throw new ConfigError(`ACCESS_AUD entries must be 64-character lowercase hex AUD tags, got ${JSON.stringify(aud)}`);
  }

  const healthPath = env.HEALTH_PATH === undefined || env.HEALTH_PATH === "" ? "/__guard/healthz" : env.HEALTH_PATH;
  if (!HEALTH_PATH.test(healthPath) || healthPath.split("/").some((seg) => seg === "." || seg === "..")) {
    throw new ConfigError(`HEALTH_PATH must be an absolute path without dot segments, query or encoding, got ${JSON.stringify(healthPath)}`);
  }

  const guest = guestConfig(env, audiences);

  return {
    port: listen,
    upstreamPort,
    teamDomain,
    issuer: `https://${teamDomain}`,
    audiences: [...new Set(audiences)],
    jwksUrl: `https://${teamDomain}/cdn-cgi/access/certs`,
    healthPath,
    ...(guest ? { guest } : {}),
  };
}
