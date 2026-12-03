/**
 * The guest path's hop assertion (ADR-0026 §4, §6).
 *
 * On a `-share` host the preview router checks the guest's share and then calls the
 * tagged revision with one `X-Globalhost-Share` header:
 *
 *   v1.<base64url email>.<exp>.<base64url Ed25519 signature>
 *
 * signed over `shareHopMessage(<origin host>, <email>, <exp>)`. The origin host is the
 * `pr-<n>---<service host>` the router calls, which is the `Host` this guard receives,
 * so an assertion for one revision fails on every other one (another PR, the untagged
 * URL, another service).
 *
 * Pure functions only: no I/O, no logging. The guard decides what to do with a reason.
 */
import { verify, type KeyObject } from "node:crypto";
import { CLOCK_SKEW_SECONDS } from "./jwt.js";

export const SHARE_HOP_HEADER = "x-globalhost-share";
export const SHARE_HOP_PREFIX = "globalhost-share-hop:v1";
/**
 * Latest `exp` accepted, in seconds from now. The router signs `now + 60`; anything
 * much later is a router bug or a forged lifetime, so it's refused rather than trusted.
 */
export const MAX_HOP_LIFETIME_SECONDS = 300;
const MAX_HEADER_LENGTH = 1024;
const MAX_EMAIL_LENGTH = 254;
const ED25519_SIGNATURE_BYTES = 64;

/**
 * The exact bytes the router signs (as UTF-8): four lines joined by "\n", no trailing
 * newline. `host` and `email` are lowercase; `exp` is Unix seconds.
 *
 * KEEP IN SYNC: packages/preview-router has an import-free copy of this function
 * (the Worker bundles no workspace packages). A test there must hold the two equal;
 * changing one without the other locks every guest out (fail closed).
 */
export function shareHopMessage(host: string, email: string, exp: number): string {
  return [SHARE_HOP_PREFIX, host, email, String(exp)].join("\n");
}

export interface ShareHop {
  /** The email as signed (not lowercased here; the router signs it lowercased). */
  email: string;
  exp: number;
  signature: Buffer;
}

const B64URL = /^[A-Za-z0-9_-]+$/;
// Decimal Unix seconds, no sign, no leading zero, no exponent: one spelling per value.
const EXP = /^[1-9][0-9]{0,10}$/;
// Printable ASCII without space. ADR-0026 §3 only issues shares to plain ASCII addresses.
const EMAIL = /^[\x21-\x7e]+$/;
// A bare DNS name. Cloud Run's front end sends the tag host without a port, and so
// does the router's origin URL; a port (or anything else) here means the request
// didn't come the way a hop assertion was made for, so it's refused outright.
const HOST = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;

/**
 * Lowercase A-Z only. `String#toLowerCase` folds some non-ASCII letters into ASCII
 * (U+212A KELVIN SIGN becomes "k"), which would let a different address compare equal.
 */
export function asciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/** Canonical base64url only: decodes and re-encodes to the same text. */
function b64url(part: string): Buffer | undefined {
  if (!B64URL.test(part)) return undefined;
  const bytes = Buffer.from(part, "base64url");
  return bytes.toString("base64url") === part ? bytes : undefined;
}

/** Strict parse of one header value; undefined for anything not exactly the v1 form. */
export function parseShareHop(value: string): ShareHop | undefined {
  if (value.length > MAX_HEADER_LENGTH) return undefined;
  const parts = value.split(".");
  if (parts.length !== 4) return undefined;
  const [version, emailPart, expPart, sigPart] = parts as [string, string, string, string];
  if (version !== "v1") return undefined;

  const emailBytes = b64url(emailPart);
  if (!emailBytes) return undefined;
  const email = emailBytes.toString("latin1");
  if (email.length > MAX_EMAIL_LENGTH || !EMAIL.test(email)) return undefined;

  if (!EXP.test(expPart)) return undefined;
  const exp = Number(expPart);

  const signature = b64url(sigPart);
  if (!signature || signature.length !== ED25519_SIGNATURE_BYTES) return undefined;

  return { email, exp, signature };
}

/** The request's single Host value, lowercased, if it is a bare DNS name. */
export function originHost(hosts: readonly string[] | undefined): string | undefined {
  if (!hosts || hosts.length !== 1) return undefined;
  const host = asciiLower(hosts[0]!);
  return HOST.test(host) ? host : undefined;
}

export type GuestRejectReason =
  | "guest_no_email"
  | "guest_no_hop"
  | "guest_multiple_hops"
  | "guest_bad_hop"
  | "guest_bad_host"
  | "guest_hop_expired"
  | "guest_hop_too_far"
  | "guest_bad_hop_signature"
  | "guest_email_mismatch";

export interface GuestCheck {
  /** Every `X-Globalhost-Share` value received (Node's `headersDistinct`). */
  hops: readonly string[] | undefined;
  /** Every `Host` value received. */
  hosts: readonly string[] | undefined;
  /** The verified guest JWT's claims. */
  claims: Record<string, unknown>;
  publicKey: KeyObject;
  /** Seconds since epoch. */
  now: number;
}

/**
 * Whether a request carrying a verified guest-audience JWT may pass. Every check must
 * hold; the first failure is the reason.
 *
 * A host mismatch can't be told apart from a forgery: the header doesn't carry the
 * host, the signature covers it, so either shows up as `guest_bad_hop_signature`.
 */
export function checkGuestRequest(c: GuestCheck): { ok: true } | { ok: false; reason: GuestRejectReason } {
  const claimed = c.claims.email;
  if (typeof claimed !== "string" || claimed === "") return { ok: false, reason: "guest_no_email" };

  if (!c.hops || c.hops.length === 0) return { ok: false, reason: "guest_no_hop" };
  if (c.hops.length > 1) return { ok: false, reason: "guest_multiple_hops" };
  const hop = parseShareHop(c.hops[0]!);
  if (!hop) return { ok: false, reason: "guest_bad_hop" };

  const host = originHost(c.hosts);
  if (!host) return { ok: false, reason: "guest_bad_host" };

  // Same skew rule as the JWT's `exp` (jwt.ts).
  if (c.now >= hop.exp + CLOCK_SKEW_SECONDS) return { ok: false, reason: "guest_hop_expired" };
  if (hop.exp > c.now + MAX_HOP_LIFETIME_SECONDS) return { ok: false, reason: "guest_hop_too_far" };

  let valid: boolean;
  try {
    valid = verify(null, Buffer.from(shareHopMessage(host, hop.email, hop.exp), "utf8"), c.publicKey, hop.signature);
  } catch {
    valid = false;
  }
  if (!valid) return { ok: false, reason: "guest_bad_hop_signature" };

  if (asciiLower(hop.email) !== asciiLower(claimed)) return { ok: false, reason: "guest_email_mismatch" };
  return { ok: true };
}
