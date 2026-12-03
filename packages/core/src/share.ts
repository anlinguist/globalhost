// Sharing one PR's preview with a guest (ADR-0026 decisions 3 and 4). Pure, Web Crypto only, so the MCP Worker, the
// ship page's tests and Node agree on one definition. The preview router (packages/preview-router) keeps an
// import-free copy of the message, the record checks and the verifier; a test there holds the two equal on shared
// vectors.
//
// A share record is what the MCP Worker writes to KV after the owner confirms a share on the ship page with the ship
// passkey. The router trusts nothing in it until verifyShareRecord passes: the WebAuthn assertion must be the ship
// passkey's, for the ship page's RP ID and origin, with user presence and verification, over a challenge recomputed
// from the record's own fields. A record the Worker wrote without the owner's passkey, or with a longer life than the
// page allows, fails here.
import { z } from "zod";
import type { OwnerPasskey } from "./ship.js";

/** The ship page's RP ID; shares use the ship passkey (ADR-0025 §4, ADR-0026 §3). */
export const SHARE_RP_ID = "ship.globalhost.ai";
export const SHARE_ORIGIN = `https://${SHARE_RP_ID}`;
/** The zone guest hosts live under. */
export const SHARE_ZONE = "globalhost.ai";
/** A share lives at most 30 days (`exp − iat`): the cap on a share that otherwise lasts until its PR closes (owner, 2026-12-03). */
export const SHARE_MAX_LIFETIME_S = 30 * 24 * 60 * 60;
/** How far in the future `iat` may be. */
export const SHARE_MAX_FUTURE_IAT_S = 5 * 60;
/** At most this many guest hosts (one per hosted preview part) in one record. */
export const SHARE_MAX_HOSTS = 16;

const REPO = /^[a-z0-9-]{1,39}\/[a-z0-9._-]{1,100}$/;
const B64URL = /^[A-Za-z0-9_-]+$/;
const NONCE = /^[A-Za-z0-9_-]{22,128}$/;
const PRODUCT = /^[a-z][a-z0-9-]*$/;
const GUEST_HOST = /^(.+)-([a-z][a-z0-9]*)-pr-([1-9][0-9]{0,6})-share\.globalhost\.ai$/;
// A plain lowercase ASCII address: no display name, no quotes, no comments, no IP literal. The domain has at least two
// labels. `:` and `,` can't appear, so neither the KV key nor the challenge's host list can be confused.
const EMAIL = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const MAX_TIME = 100_000_000_000;
const MAX_EPOCH = 1_000_000_000;

export interface GuestHost {
  product: string;
  part: string;
  /** `<product>-<part>`, the service map key. */
  key: string;
  pr: number;
}

/**
 * Parse a guest host `<product>-<part>-pr-<n>-share.globalhost.ai` (ADR-0026 §1). Null for anything else, including
 * `-dev-share`, uppercase, punycode or any `--`, and labels over 63 characters.
 */
export function parseGuestHost(host: string): GuestHost | null {
  const suffix = `.${SHARE_ZONE}`;
  if (!host.endsWith(suffix)) return null;
  const label = host.slice(0, -suffix.length);
  if (label.length === 0 || label.length > 63 || label.includes(".") || label.includes("--")) return null;
  const m = GUEST_HOST.exec(host);
  if (!m) return null;
  const [, product, part, n] = m as unknown as [string, string, string, string];
  if (!PRODUCT.test(product)) return null;
  return { product, part, key: `${product}-${part}`, pr: Number(n) };
}

/** A plain ASCII email address, lowercase, at most 254 characters (local part at most 64). */
export function isShareEmail(email: unknown): email is string {
  if (typeof email !== "string" || email.length > 254 || !EMAIL.test(email)) return false;
  return email.indexOf("@") <= 64;
}

const b64 = (max: number) => z.string().regex(B64URL).max(max);

export const ShareAssertionSchema = z.strictObject({
  credentialId: b64(1500),
  authenticatorData: b64(5000),
  clientDataJSON: b64(5000),
  signature: b64(1000),
});

export const ShareRecordSchema = z.strictObject({
  v: z.literal(1),
  epoch: z.number().int().min(0).max(MAX_EPOCH),
  /** `owner/name`, lowercase. */
  repo: z.string().regex(REPO),
  pr: z.number().int().min(1).max(9_999_999),
  /** The guest hosts, sorted and unique. */
  hosts: z
    .array(z.string().max(253).refine((h) => parseGuestHost(h) !== null, "not a guest host"))
    .min(1)
    .max(SHARE_MAX_HOSTS)
    .refine((hs) => hs.every((h, i) => i === 0 || hs[i - 1]! < h), "hosts must be sorted and unique"),
  email: z.string().refine(isShareEmail, "not a plain lowercase address"),
  /** Unix seconds. */
  iat: z.number().int().min(1).max(MAX_TIME),
  exp: z.number().int().min(1).max(MAX_TIME),
  nonce: z.string().regex(NONCE),
  assertion: ShareAssertionSchema,
});
export type ShareRecord = z.infer<typeof ShareRecordSchema>;
export type ShareFields = Pick<ShareRecord, "epoch" | "repo" | "pr" | "hosts" | "email" | "iat" | "exp" | "nonce">;

/** The KV key for one guest host's record (ADR-0026 §3). */
export function shareRecordKey(host: string, email: string): string {
  return `v1:${host}:${email}`;
}

/** The KV key for one email's host index, merged by the MCP Worker after it writes the records (router README). */
export function shareIndexKey(email: string): string {
  return `e1:${email}`;
}

/**
 * The guest host for one product part and PR, `<product>-<part>-pr-<n>-share.globalhost.ai`, or null when it isn't one
 * the router serves (a label over 63 characters, any `--`, a malformed name).
 */
export function guestHostFor(product: string, part: string, pr: number): string | null {
  const host = `${product}-${part}-pr-${pr}-share.${SHARE_ZONE}`;
  const g = parseGuestHost(host);
  return g !== null && g.product === product && g.part === part && g.pr === pr ? host : null;
}

// ---- the share link (ADR-0026 §3) -----------------------------------------------------------------------------------
//
// `share_preview` hands the owner `https://ship.globalhost.ai/share/#<fragment>`. The fragment carries every field the
// passkey signs, and the share page (`ship-page/share/share-core.js`, a plain-JS copy that a test holds equal to this)
// parses it with exactly these rules before it shows anything. A browser never sends a fragment to a server.

/** A share link can be confirmed for 10 minutes, like a ship link (the MCP Worker's SHARE_CONFIRM_TTL_S). */
export const SHARE_LINK_MAX_AGE_S = 600;
export const SHARE_MIN_DAYS = 1;
export const SHARE_MAX_DAYS = 30;
/** With no `days`, a share lasts until its PR closes, enforced as this cap (the hourly cleanup ends it sooner). */
export const SHARE_DEFAULT_DAYS = SHARE_MAX_DAYS;

/** The fragment's fields, in the order the builder writes them. `cred` is optional and not signed. */
export const SHARE_LINK_KEYS = ["v", "epoch", "repo", "pr", "hosts", "email", "iat", "exp", "nonce", "cred"] as const;
const LINK_MAX_LENGTH = 4000;
const LINK_EPOCH = /^(?:0|[1-9][0-9]{0,9})$/;
const LINK_PR = /^[1-9][0-9]{0,6}$/;
const LINK_TIME = /^[1-9][0-9]{0,11}$/;
const LINK_CRED = /^[A-Za-z0-9_-]{16,1500}$/;

/** A parsed share link: the signed fields, and the credential the page should ask for (null: any discoverable one). */
export interface ShareLink extends ShareFields {
  credentialId: string | null;
}

/**
 * The share page's fragment for these fields: `v=1&epoch=…&repo=…&pr=…&hosts=<sorted, comma-joined>&email=…&iat=…&exp=…
 * &nonce=…`, plus `cred` when the server names the ship passkey (as ship links do with one passkey configured).
 */
export function buildShareLinkFragment(f: ShareFields, credentialId: string | null = null): string {
  const q = new URLSearchParams({
    v: "1",
    epoch: String(f.epoch),
    repo: f.repo,
    pr: String(f.pr),
    hosts: [...f.hosts].sort().join(","),
    email: f.email,
    iat: String(f.iat),
    exp: String(f.exp),
    nonce: f.nonce,
  });
  if (credentialId !== null) q.set("cred", credentialId);
  return q.toString();
}

export type ShareLinkResult = { ok: true; value: ShareLink } | { ok: false; error: string };

/**
 * Parses a share link's fragment strictly: every field at most once, no unknown field, every shape exact, the hosts
 * sorted, unique, each a guest host naming this PR, `exp` after `iat` by at most 30 days. Errors are fixed text and
 * never echo a value. Freshness (10 minutes) is the caller's check, against its own clock.
 */
export function parseShareLink(raw: string): ShareLinkResult {
  const no = (error: string): ShareLinkResult => ({ ok: false, error });
  if (raw.length > LINK_MAX_LENGTH) return no("The link is too long.");
  const q = new URLSearchParams(raw);
  for (const k of new Set(q.keys())) {
    if (!(SHARE_LINK_KEYS as readonly string[]).includes(k)) return no("The link has an unexpected field.");
    if (q.getAll(k).length > 1) return no("The link repeats a field.");
  }
  const get = (k: string): string => q.get(k) ?? "";
  if (get("v") !== "1") return no("The link is for another version of this page.");
  const epoch = get("epoch");
  if (!LINK_EPOCH.test(epoch) || Number(epoch) > MAX_EPOCH) return no("The link's share epoch is malformed.");
  const repo = get("repo");
  if (!REPO.test(repo)) return no("The link's repository is malformed.");
  const prText = get("pr");
  if (!LINK_PR.test(prText)) return no("The link's PR number is malformed.");
  const pr = Number(prText);
  const hosts = get("hosts").split(",");
  if (hosts.length > SHARE_MAX_HOSTS) return no("The link's guest hosts are malformed.");
  for (let i = 0; i < hosts.length; i++) {
    const g = hosts[i]!.length <= 253 ? parseGuestHost(hosts[i]!) : null;
    if (g === null) return no("The link's guest hosts are malformed.");
    if (g.pr !== pr) return no("A guest host in the link names another PR.");
    if (i > 0 && !(hosts[i - 1]! < hosts[i]!)) return no("The link's guest hosts aren't sorted and unique.");
  }
  const email = get("email");
  if (!isShareEmail(email)) return no("The link's email isn't a plain lowercase address.");
  const iatText = get("iat");
  const expText = get("exp");
  if (!LINK_TIME.test(iatText) || !LINK_TIME.test(expText) || Number(iatText) > MAX_TIME || Number(expText) > MAX_TIME) return no("The link's times are malformed.");
  const iat = Number(iatText);
  const exp = Number(expText);
  if (exp <= iat || exp - iat > SHARE_MAX_LIFETIME_S) return no("The link's expiry is out of range (at most 30 days).");
  const nonce = get("nonce");
  if (!NONCE.test(nonce)) return no("The link's nonce is malformed.");
  const cred = q.get("cred");
  if (cred !== null && !LINK_CRED.test(cred)) return no("The link's credential ID is malformed.");
  return { ok: true, value: { epoch: Number(epoch), repo, pr, hosts, email, iat, exp, nonce, credentialId: cred } };
}

/**
 * The text whose SHA-256 is the WebAuthn challenge (ADR-0026 §3): `globalhost-share:v1`, epoch, repo, PR, the hosts
 * sorted and joined by `,`, email, iat, exp and nonce, one per line, no trailing newline. The prefix keeps a share
 * assertion from ever verifying as a ship (`globalhost-ship:v1`) and the reverse.
 */
export function shareChallengeMessage(f: ShareFields): string {
  const hosts = [...f.hosts].sort().join(",");
  return ["globalhost-share:v1", String(f.epoch), f.repo, String(f.pr), hosts, f.email, String(f.iat), String(f.exp), f.nonce].join("\n");
}

function b64url(bytes: Uint8Array): string {
  let bin = "";
  for (const x of bytes) bin += String.fromCharCode(x);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(s: string): Uint8Array {
  const b = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b + "=".repeat((4 - (b.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes));
}

/** The challenge: base64url SHA-256 of the message. */
export async function shareChallenge(f: ShareFields): Promise<string> {
  return b64url(await sha256(new TextEncoder().encode(shareChallengeMessage(f))));
}

/** A DER ECDSA signature (SEQUENCE of two INTEGERs) as the 64-byte r‖s Web Crypto takes, or null if malformed. */
export function derToRawP256(der: Uint8Array): Uint8Array | null {
  if (der.length < 8 || der.length > 72 || der[0] !== 0x30 || der[1] !== der.length - 2) return null;
  const out = new Uint8Array(64);
  let at = 2;
  for (let k = 0; k < 2; k++) {
    if (der[at] !== 0x02) return null;
    const len = der[at + 1];
    if (len === undefined || len < 1 || len > 33 || at + 2 + len > der.length) return null;
    let int = der.subarray(at + 2, at + 2 + len);
    if ((int[0]! & 0x80) !== 0) return null; // negative
    if (int[0] === 0 && int.length > 1) {
      if ((int[1]! & 0x80) === 0) return null; // non-minimal
      int = int.subarray(1);
    }
    if (int.length > 32) return null;
    out.set(int, k * 32 + (32 - int.length));
    at += 2 + len;
  }
  return at === der.length ? out : null;
}

export const SHARE_FAILURES = [
  "malformed",
  "stale-epoch",
  "bad-times",
  "expired",
  "iat-in-future",
  "too-long",
  "host-wrong-pr",
  "host-wrong-repo",
  "host-not-shared",
  "wrong-email",
  "unknown-credential",
  "unsupported-key-type",
  "bad-client-data",
  "wrong-type",
  "wrong-challenge",
  "wrong-origin",
  "bad-authenticator-data",
  "wrong-rp",
  "no-user-presence",
  "no-user-verification",
  "bad-signature",
] as const;
export type ShareFailure = (typeof SHARE_FAILURES)[number];
export type ShareVerdict = { ok: true; record: ShareRecord } | { ok: false; reason: ShareFailure };

export interface VerifyShareOptions {
  /** The ship passkeys (`SHIP_PASSKEYS`). Only EC P-256 keys verify (ADR-0026 §4); others are refused. */
  passkeys: readonly OwnerPasskey[];
  /** The configured share epoch; only this one is accepted. */
  epoch: number;
  /** Now, Unix seconds. */
  now: number;
  /** Product → `owner/name`: every host's product must belong to the record's repo. */
  repos: ReadonlyMap<string, string>;
  /** When given, the requested host must be one of the record's. */
  host?: string;
  /** When given (the Access JWT's email, lowercased), the record's email must equal it. */
  email?: string;
}

/**
 * Every check in ADR-0026 decision 4. Cheap checks first; the signature last. `record` is untrusted (parsed JSON from
 * KV), so it is schema-checked here.
 */
export async function verifyShareRecord(record: unknown, o: VerifyShareOptions): Promise<ShareVerdict> {
  const no = (reason: ShareFailure): ShareVerdict => ({ ok: false, reason });
  const parsed = ShareRecordSchema.safeParse(record);
  if (!parsed.success) return no("malformed");
  const r = parsed.data;
  if (r.epoch !== o.epoch) return no("stale-epoch");
  if (r.exp <= r.iat) return no("bad-times");
  if (r.exp <= o.now) return no("expired");
  if (r.iat > o.now + SHARE_MAX_FUTURE_IAT_S) return no("iat-in-future");
  if (r.exp - r.iat > SHARE_MAX_LIFETIME_S) return no("too-long");
  for (const h of r.hosts) {
    const g = parseGuestHost(h)!;
    if (g.pr !== r.pr) return no("host-wrong-pr");
    if (o.repos.get(g.product) !== r.repo) return no("host-wrong-repo");
  }
  if (o.host !== undefined && !r.hosts.includes(o.host)) return no("host-not-shared");
  if (o.email !== undefined && r.email !== o.email) return no("wrong-email");

  const a = r.assertion;
  const passkey = o.passkeys.find((p) => p.id === a.credentialId);
  if (!passkey) return no("unknown-credential");
  if (passkey.jwk.kty !== "EC" || passkey.jwk.crv !== "P-256") return no("unsupported-key-type");

  let clientDataRaw: Uint8Array;
  let authData: Uint8Array;
  let sig: Uint8Array;
  try {
    clientDataRaw = fromB64url(a.clientDataJSON);
    authData = fromB64url(a.authenticatorData);
    sig = fromB64url(a.signature);
  } catch {
    return no("bad-client-data");
  }
  let cd: unknown;
  try {
    cd = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(clientDataRaw));
  } catch {
    return no("bad-client-data");
  }
  if (typeof cd !== "object" || cd === null || Array.isArray(cd)) return no("bad-client-data");
  const c = cd as Record<string, unknown>;
  if (c.type !== "webauthn.get") return no("wrong-type");
  if (c.challenge !== (await shareChallenge(r))) return no("wrong-challenge");
  // Made on the ship page itself, never inside another site's frame.
  if (c.origin !== SHARE_ORIGIN || c.crossOrigin === true || c.topOrigin !== undefined) return no("wrong-origin");

  if (authData.length < 37) return no("bad-authenticator-data");
  const rpIdHash = await sha256(new TextEncoder().encode(SHARE_RP_ID));
  for (let i = 0; i < 32; i++) if (authData[i] !== rpIdHash[i]) return no("wrong-rp");
  const flags = authData[32]!;
  if ((flags & 0x01) === 0) return no("no-user-presence");
  if ((flags & 0x04) === 0) return no("no-user-verification");

  const raw = derToRawP256(sig);
  if (raw === null) return no("bad-signature");
  const signed = new Uint8Array(authData.length + 32);
  signed.set(authData, 0);
  signed.set(await sha256(clientDataRaw), authData.length);
  let good: boolean;
  try {
    const key = await globalThis.crypto.subtle.importKey(
      "jwk",
      { kty: "EC", crv: "P-256", x: passkey.jwk.x, y: passkey.jwk.y, ext: true },
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    good = await globalThis.crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, raw, signed);
  } catch {
    good = false;
  }
  return good ? { ok: true, record: r } : no("bad-signature");
}
