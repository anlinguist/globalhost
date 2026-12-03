// The share page's logic, without the DOM (ADR-0026 §3). Plain ES module, no build step and no dependencies beyond the
// ship page's own ship-core.js: the page loads it as-is from https://ship.globalhost.ai/share/, and
// packages/mcp/test/share-page.test.ts imports the same file to hold its link parser and challenge equal to core's
// (packages/core/src/share.ts parseShareLink, shareChallengeMessage) on shared vectors.
//
// Why here: a share lets someone outside open running agent-written code, so it needs the owner's ship passkey, and
// only a page on this origin can ask for it (RP ID ship.globalhost.ai; this site publishes no related-origins file).
// The page computes the challenge itself from exactly the fields it shows, so the MCP Worker that relays the result
// can't choose what the passkey signs. It doesn't depend on Claude or on whoever opened it: no window.opener, no return
// URL. A future G.Host app (app.globalhost.ai) opens this same page in an in-app sheet.

import { b64url, CEREMONY_TIMEOUT_MS, CLOCK_SKEW_S, fromB64url, plainText, SHIP_ORIGIN, SHIP_RP_ID } from "../ship-core.js";

export { b64url, plainText, SHIP_ORIGIN, SHIP_RP_ID };

/** Where a confirmation is sent. Baked in: the link can't name another endpoint. */
export const SHARE_CONFIRM_ENDPOINT = "https://mcp.globalhost.ai/share/confirm";
/** A share link lasts 10 minutes (core SHARE_LINK_MAX_AGE_S, the Worker's SHARE_CONFIRM_TTL_S). */
export const LINK_MAX_AGE_S = 600;
/** A share lasts at most 30 days (core SHARE_MAX_LIFETIME_S). */
export const SHARE_MAX_LIFETIME_S = 30 * 24 * 60 * 60;
export const SHARE_MAX_HOSTS = 16;
export { CLOCK_SKEW_S };

// The same shapes core's share.ts accepts.
const ZONE = "globalhost.ai";
const REPO = /^[a-z0-9-]{1,39}\/[a-z0-9._-]{1,100}$/;
const NONCE = /^[A-Za-z0-9_-]{22,128}$/;
const PRODUCT = /^[a-z][a-z0-9-]*$/;
const GUEST_HOST = /^(.+)-([a-z][a-z0-9]*)-pr-([1-9][0-9]{0,6})-share\.globalhost\.ai$/;
const EMAIL = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const MAX_TIME = 100_000_000_000;
const MAX_EPOCH = 1_000_000_000;
const KEYS = ["v", "epoch", "repo", "pr", "hosts", "email", "iat", "exp", "nonce", "cred"];
const LINK_MAX_LENGTH = 4000;
const LINK_EPOCH = /^(?:0|[1-9][0-9]{0,9})$/;
const LINK_PR = /^[1-9][0-9]{0,6}$/;
const LINK_TIME = /^[1-9][0-9]{0,11}$/;
const LINK_CRED = /^[A-Za-z0-9_-]{16,1500}$/;

/**
 * @typedef {{ epoch: number, repo: string, pr: number, hosts: string[], email: string, iat: number, exp: number, nonce: string }} ShareFields
 * @typedef {ShareFields & { credentialId: string | null }} ShareLink
 */

/** Parses a guest host `<product>-<part>-pr-<n>-share.globalhost.ai` (core parseGuestHost), or null. */
export function parseGuestHost(host) {
  const suffix = `.${ZONE}`;
  if (typeof host !== "string" || !host.endsWith(suffix)) return null;
  const label = host.slice(0, -suffix.length);
  if (label.length === 0 || label.length > 63 || label.includes(".") || label.includes("--")) return null;
  const m = GUEST_HOST.exec(host);
  if (!m) return null;
  if (!PRODUCT.test(m[1])) return null;
  return { product: m[1], part: m[2], key: `${m[1]}-${m[2]}`, pr: Number(m[3]) };
}

/** A plain ASCII email address, lowercase, at most 254 characters (core isShareEmail). */
export function isShareEmail(email) {
  if (typeof email !== "string" || email.length > 254 || !EMAIL.test(email)) return false;
  return email.indexOf("@") <= 64;
}

/** The fragment, without its `#`. A share link carries its fields only there, never in the query. */
export function fragmentOf(hash) {
  return hash.startsWith("#") ? hash.slice(1) : hash;
}

/**
 * Parses a share link exactly as core's parseShareLink does (tested on shared vectors): every field at most once, no
 * unknown field, strict shapes, hosts sorted and unique and each naming this PR, `exp` after `iat` by at most 30 days.
 * @param {string} raw
 * @returns {{ ok: true, value: ShareLink } | { ok: false, error: string }}
 */
export function parseShareLink(raw) {
  const no = (error) => ({ ok: false, error });
  if (raw.length > LINK_MAX_LENGTH) return no("The link is too long.");
  const q = new URLSearchParams(raw);
  for (const k of new Set(q.keys())) {
    if (!KEYS.includes(k)) return no("The link has an unexpected field.");
    if (q.getAll(k).length > 1) return no("The link repeats a field.");
  }
  const get = (k) => q.get(k) ?? "";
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
    const g = hosts[i].length <= 253 ? parseGuestHost(hosts[i]) : null;
    if (g === null) return no("The link's guest hosts are malformed.");
    if (g.pr !== pr) return no("A guest host in the link names another PR.");
    if (i > 0 && !(hosts[i - 1] < hosts[i])) return no("The link's guest hosts aren't sorted and unique.");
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
 * Whether a link issued at `iat` can still be confirmed at `nowS`: not older than LINK_MAX_AGE_S, not in the future.
 * @returns {"ok" | "expired" | "future"}
 */
export function freshness(iat, nowS) {
  if (iat > nowS + CLOCK_SKEW_S) return "future";
  if (nowS - iat > LINK_MAX_AGE_S) return "expired";
  return "ok";
}

/**
 * The text whose SHA-256 is the WebAuthn challenge (core shareChallengeMessage, tested): `globalhost-share:v1`, epoch,
 * repo, PR, the hosts sorted and joined by `,`, email, iat, exp and nonce, one per line.
 * @param {ShareFields} f
 */
export function shareChallengeMessage(f) {
  const hosts = [...f.hosts].sort().join(",");
  return ["globalhost-share:v1", String(f.epoch), f.repo, String(f.pr), hosts, f.email, String(f.iat), String(f.exp), f.nonce].join("\n");
}

/** @param {ShareFields} f */
export async function shareChallengeBytes(f) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(shareChallengeMessage(f))));
}

/** The challenge as base64url: what clientDataJSON carries, and what core's shareChallenge returns. */
export async function shareChallenge(f) {
  return b64url(await shareChallengeBytes(f));
}

/** The email split at its `@`, so the page can set the domain apart. */
export function splitEmail(email) {
  const at = email.lastIndexOf("@");
  return { local: email.slice(0, at), domain: email.slice(at + 1) };
}

/** How long the share lasts, from the link's own times: "3 days", or hours when it isn't whole days. */
export function lifetimeText(iat, exp) {
  const s = exp - iat;
  if (s % 86400 === 0) return s === 86400 ? "1 day" : `${s / 86400} days`;
  const h = Math.round(s / 3600);
  return h === 1 ? "about 1 hour" : `about ${h} hours`;
}

/** The URLs the guest opens, built here from the hosts the passkey signs (never from the server's reply). */
export function guestLinks(hosts) {
  return hosts.map((h) => `https://${h}/`);
}

/**
 * The confirmation: asks for the ship passkey over the challenge this page computed, then posts the assertion and the
 * link's fields to the baked-in endpoint. The Worker re-checks everything; this page decides only what is signed.
 * @param {{ link: ShareLink, nowS: number, credentials: { get(o: unknown): Promise<any> }, fetch: typeof fetch }} deps
 * @returns {Promise<{ status: number, done: boolean, message: string }>}
 */
export async function confirmShare({ link, nowS, credentials, fetch }) {
  const fresh = freshness(link.iat, nowS);
  if (fresh !== "ok") return { status: 0, done: false, message: fresh === "expired" ? "This share link has expired. Ask for the share again." : "This share link's time is in the future. Check this device's clock." };
  const challenge = await shareChallengeBytes(link);
  const cred = await credentials.get({
    publicKey: {
      challenge,
      rpId: SHIP_RP_ID,
      timeout: CEREMONY_TIMEOUT_MS,
      userVerification: "required",
      allowCredentials: link.credentialId ? [{ type: "public-key", id: fromB64url(link.credentialId) }] : [],
    },
  });
  const r = cred.response;
  const body = {
    v: 1,
    epoch: link.epoch,
    repo: link.repo,
    pr: link.pr,
    hosts: link.hosts,
    email: link.email,
    iat: link.iat,
    exp: link.exp,
    nonce: link.nonce,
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
  const resp = await fetch(SHARE_CONFIRM_ENDPOINT, {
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
