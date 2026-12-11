// Cloudflare Worker: routes *.globalhost.ai preview hosts to Cloud Run tagged revisions (ADR-0007), and lets a guest
// open one shared PR's preview on its `-share` host (ADR-0026).
//
// This file must stay import-free so `tsc` emits one self-contained ES module that the Pulumi Cloudflare provider
// uploads as the Worker script. Crypto is Web Crypto only. Owner hosts run behind the owner's Cloudflare Access
// application; the access-guard sidecar on Cloud Run re-checks the Access JWT, so for them this Worker only routes.
// A part previewed as a Cloudflare Worker (ADR-0035) has no guard: there this Worker verifies the JWT itself.
// Guest hosts run behind the guest Access application, and here the Worker decides: it verifies the Access JWT, then a
// share record signed with the ship passkey, and only then forwards with a short-lived Ed25519 hop assertion that the
// guard checks for that one revision. The share logic is an import-free copy of packages/core/src/share.ts; a test
// holds the two equal on shared vectors.

/** The subset of a Workers KV namespace this Worker uses. */
export interface KvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expiration?: number }): Promise<void>;
  delete(key: string): Promise<void>;
  list(options: { prefix: string; cursor?: string; limit?: number }): Promise<{
    keys: Array<{ name: string; expiration?: number }>;
    list_complete: boolean;
    cursor?: string;
  }>;
}

/**
 * Worker bindings, all set by Pulumi. Only `PREVIEW_SERVICES` is needed for owner hosts. Every guest binding is
 * optional, and a missing or malformed one closes the guest path (every guest host 403s, the evaluator answers false)
 * without touching owner hosts.
 */
export interface Env {
  /** Plain text: JSON `{ "<product>-<part>": "<Cloud Run base host>" }`. */
  PREVIEW_SERVICES?: string;
  /** KV namespace `globalhost-preview-shares`: `v1:<guest host>:<email>` records and `e1:<email>` host indexes. */
  SHARES?: KvLike;
  /** Secret: the hop key, an Ed25519 private key as base64 PKCS#8 DER. */
  SHARE_HOP_KEY?: string;
  /** Plain text: the guest Access application's AUD tag. */
  GUEST_ACCESS_AUD?: string;
  /** Plain text: the Zero Trust team domain, `<team>.cloudflareaccess.com`. */
  ACCESS_TEAM_DOMAIN?: string;
  /** Plain text: the share epoch, a non-negative integer. Raising it ends every share. */
  SHARE_EPOCH?: string;
  /** Plain text: JSON array of `{ id, jwk }`, the ship passkeys (same format as core's OwnerPasskeySchema). Only EC P-256 keys verify. */
  SHIP_PASSKEYS?: string;
  /** Plain text: JSON `{ "<product>": "<owner>/<name>" }`, which repo each product belongs to. */
  PREVIEW_REPOS?: string;
  /** Secret: the External Evaluation signing key, an RS256 private JWK as JSON. */
  EVAL_SIGNING_KEY?: string;
  /** Plain text: JSON array of the owner's emails (seat cleanup never frees them). */
  OWNER_EMAILS?: string;
  /** Plain text: JSON array of other emails seat cleanup must never free. */
  KEEP_EMAILS?: string;
  /** Secret: Cloudflare API token with Access: Users Read and Zero Trust: Seats Write only. Without it, no seat step. */
  SEAT_TOKEN?: string;
  /** Plain text: `dry-run` (default: log what would be freed) or `apply`. */
  SEAT_CLEANUP?: string;
  /** Plain text: the Cloudflare account ID (32 hex). */
  ACCOUNT_ID?: string;
  /**
   * Plain text: JSON `{ "<product>-<part>": { "host": "<worker>-preview.<subdomain>.workers.dev", "clientId": "<id>.access" } }`,
   * the parts whose previews are Worker Previews (ADR-0035). `clientId` is the Access service token for that Worker's
   * previews.
   */
  PREVIEW_WORKERS?: string;
  /** Secret: JSON `{ "<product>-<part>": "<client secret>" }`, the service tokens' secrets. */
  PREVIEW_WORKER_SECRETS?: string;
  /** Plain text: the owner preview Access application's AUD tag. Without it no Worker preview is served to the owner. */
  OWNER_ACCESS_AUD?: string;
  /** Plain text: the guard's credential-free health path on a tagged revision. Default `/__guard/healthz`. */
  GUARD_HEALTH_PATH?: string;
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export const ZONE = "globalhost.ai";
/** The External Evaluation endpoint's host (behind a bypass Access application, like `mcp`). */
export const EVAL_HOST = `share-eval.${ZONE}`;
/** The guest Access application's host pattern, as Access names it in `request_url` at the login call. */
export const GUEST_APP_PATTERN = `*-share.${ZONE}`;

export type ParsedHost =
  | { kind: "pr"; product: string; part: string; key: string; pr: number }
  | { kind: "dev"; product: string; part: string; key: string }
  | { kind: "share"; product: string; part: string; key: string; pr: number };

const PR_HOST = /^(.+)-([a-z][a-z0-9]*)-pr-([1-9][0-9]{0,6})\.globalhost\.ai$/;
const DEV_HOST = /^(.+)-([a-z][a-z0-9]*)-dev\.globalhost\.ai$/;
const SHARE_HOST = /^(.+)-([a-z][a-z0-9]*)-pr-([1-9][0-9]{0,6})-share\.globalhost\.ai$/;
const PRODUCT = /^[a-z][a-z0-9-]*$/;

/**
 * Parse a public hostname. Returns null for anything that is not exactly one label under the zone shaped like
 * `<product>-<part>-pr-<n>`, `<product>-<part>-dev` or the guest host `<product>-<part>-pr-<n>-share`. `-dev-share`
 * and any other `-share` label are null. Matching is case-sensitive on purpose: Workers hand us a normalized
 * (lowercase) URL, so anything else is not a host we serve.
 */
export function parseHost(hostname: string): ParsedHost | null {
  const label = hostname.endsWith(`.${ZONE}`) ? hostname.slice(0, -(ZONE.length + 1)) : null;
  // One level only; DNS labels are at most 63 octets.
  if (label === null || label.length === 0 || label.length > 63 || label.includes(".")) return null;
  // `--` covers punycode (`xn--`) and products that end in a hyphen.
  if (label.includes("--")) return null;
  const share = SHARE_HOST.exec(hostname);
  if (share) {
    const [, product, part, n] = share as unknown as [string, string, string, string];
    if (!PRODUCT.test(product)) return null;
    return { kind: "share", product, part, key: `${product}-${part}`, pr: Number(n) };
  }
  const pr = PR_HOST.exec(hostname);
  if (pr) {
    const [, product, part, n] = pr as unknown as [string, string, string, string];
    if (!PRODUCT.test(product)) return null;
    return { kind: "pr", product, part, key: `${product}-${part}`, pr: Number(n) };
  }
  const dev = DEV_HOST.exec(hostname);
  if (dev) {
    const [, product, part] = dev as unknown as [string, string, string];
    if (!PRODUCT.test(product)) return null;
    return { kind: "dev", product, part, key: `${product}-${part}` };
  }
  return null;
}

// New-style deterministic URL `<service>-<project-number>.<region>.run.app`, or the old
// `<service>-<hash>-<region-code>.a.run.app`. Neither may already carry a `---` tag.
const NEW_BASE = /^[a-z0-9-]+\.[a-z0-9-]+\.run\.app$/;
const OLD_BASE = /^[a-z0-9-]+-[a-z0-9]+\.a\.run\.app$/;
const KEY = /^[a-z][a-z0-9-]*-[a-z][a-z0-9]*$/;

export function isValidBaseHost(host: unknown): host is string {
  return (
    typeof host === "string" &&
    host.length <= 253 &&
    !host.includes("---") &&
    (NEW_BASE.test(host) || OLD_BASE.test(host))
  );
}

function parseJsonObject(raw: string | undefined): Record<string, unknown> | null {
  if (typeof raw !== "string") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  return parsed as Record<string, unknown>;
}

/**
 * Parse the service map. Invalid entries are dropped; a value that is not a JSON object yields an
 * empty map, so every request 404s (fail closed). Lookups go through a `Map` of own keys, so keys
 * such as `__proto__` or `constructor` can never resolve to anything inherited.
 */
export function parseServiceMap(raw: string | undefined): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  const parsed = parseJsonObject(raw);
  if (parsed === null) return out;
  for (const [key, value] of Object.entries(parsed)) {
    if (KEY.test(key) && !key.includes("--") && isValidBaseHost(value)) out.set(key, value);
  }
  return out;
}

const REPO = /^[a-z0-9-]{1,39}\/[a-z0-9._-]{1,100}$/;

/** Parse `PREVIEW_REPOS` (product → `owner/name`). Invalid entries are dropped; a non-object yields an empty map. */
export function parseRepoMap(raw: string | undefined): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  const parsed = parseJsonObject(raw);
  if (parsed === null) return out;
  for (const [key, value] of Object.entries(parsed)) {
    if (PRODUCT.test(key) && !key.includes("--") && typeof value === "string" && REPO.test(value)) out.set(key, value);
  }
  return out;
}

// Parsed once per isolate; keyed on the raw string so a changed var (new deploy) is re-read.
let cachedRaw: string | undefined;
let cachedMap: ReadonlyMap<string, string> | undefined;
function serviceMap(env: Env): ReadonlyMap<string, string> {
  if (cachedMap === undefined || cachedRaw !== env.PREVIEW_SERVICES) {
    cachedRaw = env.PREVIEW_SERVICES;
    cachedMap = parseServiceMap(env.PREVIEW_SERVICES);
  }
  return cachedMap;
}

// ---- Worker preview origins (ADR-0035 decision 5) -------------------------------------------------------------------------

// `<worker>-preview.<account subdomain>.workers.dev`. The preview is at `pr-<n>-<worker>-preview.…`, one DNS label:
// `pr-` + up to 7 digits + `-` leaves 52 characters for the name. It must end in `-preview`: the service token is
// only ever sent to a preview-only Worker, never to one that could be serving production.
const WORKER_BASE = /^[a-z0-9][a-z0-9-]{0,43}-preview\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.workers\.dev$/;
const CLIENT_ID = /^[a-f0-9]{32}\.access$/;
const CLIENT_SECRET = /^[A-Za-z0-9_-]{32,256}$/;

export interface WorkerOrigin {
  host: string;
  clientId: string;
  clientSecret: string;
}

/**
 * Parse the Worker preview map and its secrets. An entry without a well-formed host, client ID and secret is
 * dropped, so its hosts 404 (fail closed). Own keys only, as in `parseServiceMap`.
 */
export function parseWorkerMap(raw: string | undefined, rawSecrets: string | undefined): ReadonlyMap<string, WorkerOrigin> {
  const out = new Map<string, WorkerOrigin>();
  const parsed = parseJsonObject(raw);
  const secrets = parseJsonObject(rawSecrets);
  if (parsed === null || secrets === null) return out;
  for (const [key, value] of Object.entries(parsed)) {
    if (!KEY.test(key) || key.includes("--") || value === null || typeof value !== "object") continue;
    const { host, clientId } = value as Record<string, unknown>;
    const clientSecret = Object.hasOwn(secrets, key) ? secrets[key] : undefined;
    if (typeof host !== "string" || !WORKER_BASE.test(host) || host.includes("--")) continue;
    if (typeof clientId !== "string" || !CLIENT_ID.test(clientId)) continue;
    if (typeof clientSecret !== "string" || !CLIENT_SECRET.test(clientSecret)) continue;
    out.set(key, { host, clientId, clientSecret });
  }
  return out;
}

let cachedWorkersRaw: string | undefined;
let cachedWorkers: ReadonlyMap<string, WorkerOrigin> | undefined;
function workerMap(env: Env): ReadonlyMap<string, WorkerOrigin> {
  const raw = JSON.stringify([env.PREVIEW_WORKERS, env.PREVIEW_WORKER_SECRETS]);
  if (cachedWorkers === undefined || cachedWorkersRaw !== raw) {
    cachedWorkersRaw = raw;
    cachedWorkers = parseWorkerMap(env.PREVIEW_WORKERS, env.PREVIEW_WORKER_SECRETS);
  }
  return cachedWorkers;
}

/** The Worker preview's origin host for a PR or guest host; null for a `-dev` host (a Worker has no dev preview). */
export function workerOriginHostFor(parsed: ParsedHost, worker: WorkerOrigin): string | null {
  return parsed.kind === "dev" ? null : `pr-${parsed.pr}-${worker.host}`;
}

/** The Cloud Run origin host for a parsed public host, or null when the product/part is unknown. */
export function originHostFor(parsed: ParsedHost, services: ReadonlyMap<string, string>): string | null {
  const base = services.get(parsed.key);
  if (base === undefined) return null;
  const tag = parsed.kind === "dev" ? "dev" : `pr-${parsed.pr}`;
  return `${tag}---${base}`;
}

const NO_STORE = { "cache-control": "no-store", "x-robots-tag": "noindex" };

function notFound(): Response {
  return new Response("No preview for this PR (yet).\n", {
    status: 404,
    headers: { "content-type": "text/plain; charset=utf-8", ...NO_STORE },
  });
}

function plain(status: number, text: string): Response {
  return new Response(`${text}\n`, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", ...NO_STORE },
  });
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...NO_STORE } });
}

/** The fixed answer for a guest without a valid share. Never echoes the email or the reason. */
export const GUEST_FORBIDDEN_TEXT = "This preview hasn't been shared with this account, or the share has ended.";
function forbidden(): Response {
  return plain(403, GUEST_FORBIDDEN_TEXT);
}

/** Rewrite an absolute Location on the origin host back to the public host; leave others alone. */
export function rewriteLocation(location: string, originHost: string, publicHost: string): string {
  let url: URL;
  try {
    url = new URL(location);
  } catch {
    return location; // relative: already resolves against the public host
  }
  if (url.hostname !== originHost || url.port !== "") return location;
  url.protocol = "https:";
  url.hostname = publicHost;
  return url.toString();
}

/** Client-supplied headers that could spoof identity or origin to the preview. */
// Includes Access service-token credentials, which must never reach preview (untrusted) code.
const DROP_REQUEST_HEADERS = [
  "host",
  "forwarded",
  "x-real-ip",
  "cf-access-authenticated-user-email",
  "cf-access-client-id",
  "cf-access-client-secret",
  "cf-access-token",
];

/** Cloudflare Access session cookies, compared lowercase. */
const ACCESS_COOKIES = new Set(["cf_authorization", "cf_appsession", "cf_binding"]);

function cookieName(pair: string): string {
  const eq = pair.indexOf("=");
  return (eq === -1 ? pair : pair.slice(0, eq)).trim().toLowerCase();
}

/** Remove Access session cookies (`CF_Authorization`, `CF_AppSession`, `CF_Binding`) from a request `Cookie` header. */
export function stripAccessCookie(cookie: string): string {
  return cookie
    .split(";")
    .map((p) => p.trim())
    .filter((p) => p !== "" && !ACCESS_COOKIES.has(cookieName(p)))
    .join("; ");
}

/**
 * Make a response cookie host-only (drop any `Domain=`), so one preview can't set cookies for
 * sibling previews or other *.globalhost.ai hosts. Returns null to drop an Access session cookie.
 */
export function rewriteSetCookie(setCookie: string): string | null {
  const [pair = "", ...attrs] = setCookie.split(";");
  if (ACCESS_COOKIES.has(cookieName(pair))) return null;
  const kept = attrs.filter((a) => cookieName(a) !== "domain");
  return [pair, ...kept].join(";");
}

// ---- bytes ----------------------------------------------------------------------------------------------------------

const B64URL = /^[A-Za-z0-9_-]+$/;
type WebKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;
const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

function b64url(bytes: Uint8Array): string {
  let bin = "";
  for (const x of bytes) bin += String.fromCharCode(x);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Decode base64url (or, with `std`, standard base64). Throws on malformed input. */
function fromB64(s: string, std = false): Uint8Array {
  const b = std ? s : s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b + "=".repeat((4 - (b.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function isObject(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

// ---- share records (an import-free copy of packages/core/src/share.ts) ------------------------------------------------

const SHARE_RP_ID = "ship.globalhost.ai";
const SHARE_ORIGIN = `https://${SHARE_RP_ID}`;
const SHARE_MAX_LIFETIME_S = 30 * 24 * 60 * 60;
const SHARE_MAX_FUTURE_IAT_S = 5 * 60;
const SHARE_MAX_HOSTS = 16;
const NONCE = /^[A-Za-z0-9_-]{22,128}$/;
const EMAIL = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const MAX_TIME = 100_000_000_000;
const MAX_EPOCH = 1_000_000_000;

/** A plain ASCII email address, lowercase, at most 254 characters (local part at most 64). */
export function isShareEmail(email: unknown): email is string {
  if (typeof email !== "string" || email.length > 254 || !EMAIL.test(email)) return false;
  return email.indexOf("@") <= 64;
}

const isGuestHost = (h: unknown): h is string => typeof h === "string" && h.length <= 253 && parseHost(h)?.kind === "share";

export interface ShareRecord {
  v: 1;
  epoch: number;
  repo: string;
  pr: number;
  hosts: string[];
  email: string;
  iat: number;
  exp: number;
  nonce: string;
  assertion: { credentialId: string; authenticatorData: string; clientDataJSON: string; signature: string };
}
export type ShareFields = Pick<ShareRecord, "epoch" | "repo" | "pr" | "hosts" | "email" | "iat" | "exp" | "nonce">;

const RECORD_KEYS = ["v", "epoch", "repo", "pr", "hosts", "email", "iat", "exp", "nonce", "assertion"];
const ASSERTION_LIMITS: Record<string, number> = { credentialId: 1500, authenticatorData: 5000, clientDataJSON: 5000, signature: 1000 };

function exactKeys(o: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(o);
  return own.length === keys.length && keys.every((k) => Object.hasOwn(o, k));
}

const intIn = (x: unknown, min: number, max: number): x is number => typeof x === "number" && Number.isInteger(x) && x >= min && x <= max;

/** Core's ShareRecordSchema, by hand: the exact fields, nothing else. Null when malformed. */
export function parseShareRecord(x: unknown): ShareRecord | null {
  if (!isObject(x) || !exactKeys(x, RECORD_KEYS)) return null;
  if (x.v !== 1 || !intIn(x.epoch, 0, MAX_EPOCH) || !intIn(x.pr, 1, 9_999_999)) return null;
  if (typeof x.repo !== "string" || !REPO.test(x.repo)) return null;
  const hosts = x.hosts;
  if (!Array.isArray(hosts) || hosts.length < 1 || hosts.length > SHARE_MAX_HOSTS) return null;
  for (let i = 0; i < hosts.length; i++) {
    if (!isGuestHost(hosts[i])) return null;
    if (i > 0 && !((hosts[i - 1] as string) < (hosts[i] as string))) return null;
  }
  if (!isShareEmail(x.email) || !intIn(x.iat, 1, MAX_TIME) || !intIn(x.exp, 1, MAX_TIME)) return null;
  if (typeof x.nonce !== "string" || !NONCE.test(x.nonce)) return null;
  const a = x.assertion;
  if (!isObject(a) || !exactKeys(a, Object.keys(ASSERTION_LIMITS))) return null;
  for (const [k, max] of Object.entries(ASSERTION_LIMITS)) {
    const v = a[k];
    if (typeof v !== "string" || v.length > max || !B64URL.test(v)) return null;
  }
  return x as unknown as ShareRecord;
}

/** Core's shareChallengeMessage: the ADR-0026 §3 lines, hosts sorted and joined by `,`, no trailing newline. */
export function shareChallengeMessage(f: ShareFields): string {
  const hosts = [...f.hosts].sort().join(",");
  return ["globalhost-share:v1", String(f.epoch), f.repo, String(f.pr), hosts, f.email, String(f.iat), String(f.exp), f.nonce].join("\n");
}

export async function shareChallenge(f: ShareFields): Promise<string> {
  return b64url(await sha256(utf8(shareChallengeMessage(f))));
}

/** A DER ECDSA signature as the 64-byte r‖s Web Crypto takes, or null if malformed. */
export function derToRawP256(der: Uint8Array): Uint8Array | null {
  if (der.length < 8 || der.length > 72 || der[0] !== 0x30 || der[1] !== der.length - 2) return null;
  const out = new Uint8Array(64);
  let at = 2;
  for (let k = 0; k < 2; k++) {
    if (der[at] !== 0x02) return null;
    const len = der[at + 1];
    if (len === undefined || len < 1 || len > 33 || at + 2 + len > der.length) return null;
    let int = der.subarray(at + 2, at + 2 + len);
    if ((int[0]! & 0x80) !== 0) return null;
    if (int[0] === 0 && int.length > 1) {
      if ((int[1]! & 0x80) === 0) return null;
      int = int.subarray(1);
    }
    if (int.length > 32) return null;
    out.set(int, k * 32 + (32 - int.length));
    at += 2 + len;
  }
  return at === der.length ? out : null;
}

/** A ship passkey as `SHIP_PASSKEYS` holds it. */
export interface Passkey {
  id: string;
  jwk: { kty: string; crv?: string; x?: string; y?: string; [k: string]: unknown };
}

/**
 * Parse `SHIP_PASSKEYS` (at most 5). Null when it isn't a well-formed array, so the guest path closes. EC P-256 keys
 * are checked in full; Ed25519 and RSA entries are kept only so a matching credential is refused by name
 * (`unsupported-key-type`): the router verifies P-256 alone (ADR-0026 §4).
 */
export function parsePasskeys(raw: string | undefined): Passkey[] | null {
  if (typeof raw !== "string") return null;
  const parsed = parseJson(raw);
  if (!Array.isArray(parsed) || parsed.length > 5) return null;
  const out: Passkey[] = [];
  for (const p of parsed) {
    if (!isObject(p) || !exactKeys(p, ["id", "jwk"])) return null;
    if (typeof p.id !== "string" || p.id.length < 16 || p.id.length > 1500 || !B64URL.test(p.id)) return null;
    const j = p.jwk;
    if (!isObject(j)) return null;
    if (j.kty === "EC") {
      if (!exactKeys(j, ["kty", "crv", "x", "y"]) || j.crv !== "P-256") return null;
      for (const c of [j.x, j.y]) if (typeof c !== "string" || c.length > 64 || !B64URL.test(c)) return null;
    } else if (j.kty !== "OKP" && j.kty !== "RSA") return null;
    out.push({ id: p.id, jwk: j as Passkey["jwk"] });
  }
  return out;
}

export type ShareFailure =
  | "malformed"
  | "stale-epoch"
  | "bad-times"
  | "expired"
  | "iat-in-future"
  | "too-long"
  | "host-wrong-pr"
  | "host-wrong-repo"
  | "host-not-shared"
  | "wrong-email"
  | "unknown-credential"
  | "unsupported-key-type"
  | "bad-client-data"
  | "wrong-type"
  | "wrong-challenge"
  | "wrong-origin"
  | "bad-authenticator-data"
  | "wrong-rp"
  | "no-user-presence"
  | "no-user-verification"
  | "bad-signature";
export type ShareVerdict = { ok: true; record: ShareRecord } | { ok: false; reason: ShareFailure };

export interface VerifyShareOptions {
  passkeys: readonly Passkey[];
  epoch: number;
  /** Unix seconds. */
  now: number;
  repos: ReadonlyMap<string, string>;
  host?: string;
  email?: string;
}

/** Core's verifyShareRecord: every check in ADR-0026 decision 4, the same reasons in the same order. */
export async function verifyShareRecord(record: unknown, o: VerifyShareOptions): Promise<ShareVerdict> {
  const no = (reason: ShareFailure): ShareVerdict => ({ ok: false, reason });
  const r = parseShareRecord(record);
  if (r === null) return no("malformed");
  if (r.epoch !== o.epoch) return no("stale-epoch");
  if (r.exp <= r.iat) return no("bad-times");
  if (r.exp <= o.now) return no("expired");
  if (r.iat > o.now + SHARE_MAX_FUTURE_IAT_S) return no("iat-in-future");
  if (r.exp - r.iat > SHARE_MAX_LIFETIME_S) return no("too-long");
  for (const h of r.hosts) {
    const g = parseHost(h) as Extract<ParsedHost, { kind: "share" }>;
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
    clientDataRaw = fromB64(a.clientDataJSON);
    authData = fromB64(a.authenticatorData);
    sig = fromB64(a.signature);
  } catch {
    return no("bad-client-data");
  }
  let cd: unknown;
  try {
    cd = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(clientDataRaw));
  } catch {
    return no("bad-client-data");
  }
  if (!isObject(cd)) return no("bad-client-data");
  if (cd.type !== "webauthn.get") return no("wrong-type");
  if (cd.challenge !== (await shareChallenge(r))) return no("wrong-challenge");
  if (cd.origin !== SHARE_ORIGIN || cd.crossOrigin === true || cd.topOrigin !== undefined) return no("wrong-origin");

  if (authData.length < 37) return no("bad-authenticator-data");
  const rpIdHash = await sha256(utf8(SHARE_RP_ID));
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
    const key = await crypto.subtle.importKey(
      "jwk",
      { kty: "EC", crv: "P-256", x: passkey.jwk.x, y: passkey.jwk.y, ext: true },
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    good = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, raw, signed);
  } catch {
    good = false;
  }
  return good ? { ok: true, record: r } : no("bad-signature");
}

// ---- guest configuration ------------------------------------------------------------------------------------------------

const TEAM_DOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/;
const AUD = /^[A-Za-z0-9_-]{16,128}$/;
const EPOCH = /^(0|[1-9][0-9]{0,8})$/;

/** What verifying a record needs: also all the cron needs. */
interface VerifyConfig {
  kv: KvLike;
  epoch: number;
  passkeys: Passkey[];
  repos: ReadonlyMap<string, string>;
}

let cfgKey: string | undefined;
let cfgValue: Omit<VerifyConfig, "kv"> | null = null;

/** The record-verification config, or null when any part is missing or malformed (fail closed). */
function verifyConfig(env: Env): VerifyConfig | null {
  if (env.SHARES === undefined || env.SHARES === null) return null;
  const key = JSON.stringify([env.SHARE_EPOCH, env.SHIP_PASSKEYS, env.PREVIEW_REPOS]);
  if (cfgKey !== key) {
    cfgKey = key;
    cfgValue = null;
    // A removed passkey, a changed repo map or epoch takes effect at once: no verdict survives a config change.
    verified.clear();
    const passkeys = parsePasskeys(env.SHIP_PASSKEYS);
    const repos = parseRepoMap(env.PREVIEW_REPOS);
    if (typeof env.SHARE_EPOCH === "string" && EPOCH.test(env.SHARE_EPOCH) && passkeys !== null && passkeys.length > 0 && repos.size > 0) {
      cfgValue = { epoch: Number(env.SHARE_EPOCH), passkeys, repos };
    }
  }
  return cfgValue === null ? null : { kv: env.SHARES, ...cfgValue };
}

function teamDomain(env: Env): string | null {
  return typeof env.ACCESS_TEAM_DOMAIN === "string" && TEAM_DOMAIN.test(env.ACCESS_TEAM_DOMAIN) ? env.ACCESS_TEAM_DOMAIN : null;
}

function guestAud(env: Env): string | null {
  return typeof env.GUEST_ACCESS_AUD === "string" && AUD.test(env.GUEST_ACCESS_AUD) ? env.GUEST_ACCESS_AUD : null;
}

// ---- verified-share cache and lookup --------------------------------------------------------------------------------

/** Verified shares are cached per isolate for at most this long (ADR-0026 §4). */
export const SHARE_CACHE_S = 60;
const SHARE_CACHE_MAX = 1000;
const verified = new Map<string, number>();

/** The KV key for one guest host's record. */
export function shareRecordKey(host: string, email: string): string {
  return `v1:${host}:${email}`;
}
/** The KV key for one email's host index (written by the MCP Worker alongside records). */
export function shareIndexKey(email: string): string {
  return `e1:${email}`;
}

/** The verified record for `host` and `email`, or null. Never throws. */
async function verifiedShare(cfg: VerifyConfig, host: string, email: string, now: number): Promise<ShareRecord | null> {
  let raw: string | null;
  try {
    raw = await cfg.kv.get(shareRecordKey(host, email));
  } catch {
    return null;
  }
  if (raw === null) return null;
  const v = await verifyShareRecord(parseJson(raw), { passkeys: cfg.passkeys, epoch: cfg.epoch, now, repos: cfg.repos, host, email });
  return v.ok ? v.record : null;
}

/** Whether `email` holds a valid share for `host`, through the per-isolate cache of positive results. */
async function hasShare(cfg: VerifyConfig, host: string, email: string, now: number): Promise<boolean> {
  const key = `${cfg.epoch}\n${host}\n${email}`;
  const until = verified.get(key);
  if (until !== undefined) {
    if (now < until) return true;
    verified.delete(key);
  }
  const record = await verifiedShare(cfg, host, email, now);
  if (record === null) return false;
  if (verified.size >= SHARE_CACHE_MAX) verified.clear();
  verified.set(key, Math.min(now + SHARE_CACHE_S, record.exp));
  return true;
}

// ---- Access JWTs (RS256 against the team's certs) -------------------------------------------------------------------

const JWKS_TTL_S = 300;
const JWKS_REFETCH_S = 30;
const CLOCK_SKEW_S = 60;
const jwksCache = new Map<string, { at: number; keys: Map<string, WebKey> }>();
const JWKS_FAIL_S = 10;
const jwksFailed = new Map<string, number>();

async function fetchJwks(team: string, fetchImpl: FetchLike): Promise<Map<string, WebKey> | null> {
  let body: unknown;
  try {
    const res = await fetchImpl(`https://${team}/cdn-cgi/access/certs`, { method: "GET", redirect: "manual" });
    if (res.status !== 200) return null;
    body = parseJson(await res.text());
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
  // An unknown kid refetches, but at most every JWKS_REFETCH_S, so junk tokens can't hammer the certs URL.
  if (fresh && now - cached.at < JWKS_REFETCH_S) return null;
  // After a failed fetch, wait JWKS_FAIL_S before trying again.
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

const JWT = /^[A-Za-z0-9_-]{1,4000}\.[A-Za-z0-9_-]{1,12000}\.[A-Za-z0-9_-]{1,1000}$/;

/**
 * Verify a Cloudflare Access JWT: RS256 under the team's published keys, `exp` and `nbf` with 60 s skew, and when
 * given, `iss` and an `aud` that includes `aud`. The claims, or null.
 */
export async function verifyAccessJwt(
  token: string,
  o: { team: string; aud?: string; checkIss?: boolean | "if-present"; now: number; fetchImpl: FetchLike },
): Promise<Record<string, unknown> | null> {
  if (!JWT.test(token)) return null;
  const [h, p, s] = token.split(".") as [string, string, string];
  let header: unknown;
  let claims: unknown;
  let sig: Uint8Array;
  try {
    header = JSON.parse(new TextDecoder().decode(fromB64(h)));
    claims = JSON.parse(new TextDecoder().decode(fromB64(p)));
    sig = fromB64(s);
  } catch {
    return null;
  }
  if (!isObject(header) || header.alg !== "RS256" || typeof header.kid !== "string" || !isObject(claims)) return null;
  const key = await accessKey(o.team, header.kid, o.fetchImpl, o.now);
  if (key === null) return null;
  let good: boolean;
  try {
    good = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, sig, utf8(`${h}.${p}`));
  } catch {
    good = false;
  }
  if (!good) return null;
  if (typeof claims.exp !== "number" || o.now >= claims.exp + CLOCK_SKEW_S) return null;
  if (claims.nbf !== undefined && (typeof claims.nbf !== "number" || claims.nbf > o.now + CLOCK_SKEW_S)) return null;
  if (o.checkIss === true && claims.iss !== `https://${o.team}`) return null;
  if (o.checkIss === "if-present" && claims.iss !== undefined && claims.iss !== `https://${o.team}`) return null;
  if (o.aud !== undefined) {
    const aud = claims.aud;
    const ok = typeof aud === "string" ? aud === o.aud : Array.isArray(aud) && aud.includes(o.aud);
    if (!ok) return null;
  }
  return claims;
}

/** The lowercased email, if it is a plain address. */
/** Lowercase ASCII letters only, as the guard does: `String#toLowerCase` maps e.g. the Kelvin sign U+212A to `k`. */
export function asciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

function claimEmail(x: unknown): string | null {
  if (typeof x !== "string" || /[^\x20-\x7e]/.test(x)) return null;
  const e = asciiLower(x);
  return isShareEmail(e) ? e : null;
}

// ---- the hop assertion ------------------------------------------------------------------------------------------------

/** How long a hop assertion lives. */
export const HOP_TTL_S = 60;

/**
 * The bytes the hop key signs (ADR-0026 §4): `globalhost-share-hop:v1`, the origin host the router is about to call
 * (`pr-<n>---<service host>`), the email and `exp`, joined by `\n` with no trailing newline. access-guard verifies the
 * same message.
 */
export function shareHopMessage(host: string, email: string, exp: number): string {
  return `globalhost-share-hop:v1\n${host}\n${email}\n${exp}`;
}

let hopRaw: string | undefined;
let hopKey: Promise<WebKey | null> | undefined;
function hopSigningKey(env: Env): Promise<WebKey | null> {
  if (hopKey === undefined || hopRaw !== env.SHARE_HOP_KEY) {
    hopRaw = env.SHARE_HOP_KEY;
    const raw = env.SHARE_HOP_KEY;
    hopKey = (async () => {
      if (typeof raw !== "string" || raw.trim() === "") return null;
      try {
        return await crypto.subtle.importKey("pkcs8", fromB64(raw.replace(/\s+/g, ""), true), { name: "Ed25519" }, false, ["sign"]);
      } catch {
        return null;
      }
    })();
  }
  return hopKey;
}

/** `x-globalhost-share: v1.<b64url email>.<exp>.<b64url signature>`, or null without a usable hop key. */
export async function hopHeader(env: Env, originHost: string, email: string, now: number): Promise<string | null> {
  const key = await hopSigningKey(env);
  if (key === null) return null;
  const exp = now + HOP_TTL_S;
  try {
    const sig = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, key, utf8(shareHopMessage(originHost, email, exp))));
    return `v1.${b64url(utf8(email))}.${exp}.${b64url(sig)}`;
  } catch {
    return null;
  }
}

/** The guest's email if the request carries a guest Access JWT and a verified share for `host`; else null. */
async function authorizeGuest(request: Request, host: string, env: Env, fetchImpl: FetchLike, now: number): Promise<string | null> {
  const cfg = verifyConfig(env);
  const team = teamDomain(env);
  const aud = guestAud(env);
  if (cfg === null || team === null || aud === null || typeof env.SHARE_HOP_KEY !== "string") return null;
  const token = request.headers.get("cf-access-jwt-assertion");
  if (token === null) return null;
  const claims = await verifyAccessJwt(token, { team, aud, checkIss: true, now, fetchImpl });
  if (claims === null) return null;
  const email = claimEmail(claims.email);
  if (email === null) return null;
  return (await hasShare(cfg, host, email, now)) ? email : null;
}

// ---- External Evaluation (ADR-0026 §2, gate results) ------------------------------------------------------------------

interface EvalSigner {
  kid: string;
  key: WebKey;
  publicJwk: Record<string, string>;
}

let evalRaw: string | undefined;
let evalSigner: Promise<EvalSigner | null> | undefined;

/** The evaluator's RS256 signing key from `EVAL_SIGNING_KEY` (a private JWK), with an RFC 7638 thumbprint as `kid`. */
function evalSigningKey(env: Env): Promise<EvalSigner | null> {
  if (evalSigner === undefined || evalRaw !== env.EVAL_SIGNING_KEY) {
    evalRaw = env.EVAL_SIGNING_KEY;
    const raw = env.EVAL_SIGNING_KEY;
    evalSigner = (async () => {
      const j = parseJsonObject(raw);
      if (j === null || j.kty !== "RSA") return null;
      const fields = ["n", "e", "d", "p", "q", "dp", "dq", "qi"] as const;
      const jwk: Record<string, string> = { kty: "RSA", alg: "RS256" };
      for (const f of fields) {
        const v = j[f];
        if (typeof v !== "string" || !B64URL.test(v)) return null;
        jwk[f] = v;
      }
      try {
        const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
        const kid = b64url(await sha256(utf8(`{"e":"${jwk.e}","kty":"RSA","n":"${jwk.n}"}`)));
        return { kid, key, publicJwk: { kty: "RSA", n: jwk.n!, e: jwk.e!, alg: "RS256", use: "sig", kid } };
      } catch {
        return null;
      }
    })();
  }
  return evalSigner;
}

async function signJwt(s: EvalSigner, payload: Record<string, unknown>): Promise<string> {
  const head = b64url(utf8(JSON.stringify({ alg: "RS256", typ: "JWT", kid: s.kid })));
  const body = b64url(utf8(JSON.stringify(payload)));
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", s.key, utf8(`${head}.${body}`)));
  return `${head}.${body}.${b64url(sig)}`;
}

/** The host named by Access's `request_url` claim (with or without a scheme), lowercased, or null. */
export function requestUrlHost(u: unknown): string | null {
  if (typeof u !== "string" || u.length > 2048) return null;
  const s = u.replace(/^https?:\/\//i, "");
  const end = s.search(/[/?#]/);
  const host = (end === -1 ? s : s.slice(0, end)).toLowerCase();
  return /^[a-z0-9*.-]{1,253}$/.test(host) ? host : null;
}

const MAX_INDEX_HOSTS = 64;

/**
 * The evaluator's decision. At the login call (`request_url` is the guest application's pattern) the email must hold
 * at least one share that passes the full check: its hosts come from `e1:<email>` and each is verified from its own
 * record. At the host call the email must hold one for that exact host. Anything else is false.
 */
async function evaluate(cfg: VerifyConfig, requestHost: string, email: string, now: number): Promise<boolean> {
  if (requestHost === GUEST_APP_PATTERN) {
    let raw: string | null;
    try {
      raw = await cfg.kv.get(shareIndexKey(email));
    } catch {
      return false;
    }
    const hosts = raw === null ? undefined : parseJson(raw);
    if (!Array.isArray(hosts)) return false;
    for (const h of hosts.slice(0, MAX_INDEX_HOSTS)) {
      if (isGuestHost(h) && (await hasShare(cfg, h, email, now))) return true;
    }
    return false;
  }
  if (isGuestHost(requestHost)) return hasShare(cfg, requestHost, email, now);
  return false;
}

const MAX_EVAL_BODY = 16_384;

async function handleEval(request: Request, env: Env, fetchImpl: FetchLike, now: number): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/keys") {
    if (request.method !== "GET") return plain(405, "Method not allowed.");
    const s = await evalSigningKey(env);
    return s === null ? plain(503, "Evaluator not configured.") : json({ keys: [s.publicJwk] });
  }
  if (url.pathname !== "/") return notFound();
  if (request.method !== "POST") return plain(405, "Method not allowed.");
  const signer = await evalSigningKey(env);
  if (signer === null) return plain(503, "Evaluator not configured.");
  const text = await request.text().catch(() => "");
  if (text.length > MAX_EVAL_BODY) return plain(400, "Bad request.");
  const body = parseJson(text);
  const team = teamDomain(env);
  if (!isObject(body) || typeof body.token !== "string" || team === null) return plain(400, "Bad request.");
  // Access's External Evaluation token carries no `iss` (the stage-1 probe logged iat, exp, identity, nonce, aud and
  // request_url only), so `iss` is checked only when present. The team's signature, the guest AUD and the share decide.
  const claims = await verifyAccessJwt(body.token, { team, checkIss: "if-present", now, fetchImpl });
  if (claims === null || typeof claims.nonce !== "string") return plain(400, "Bad request.");

  let success = false;
  const cfg = verifyConfig(env);
  const aud = guestAud(env);
  const audOk = aud !== null && (claims.aud === aud || (Array.isArray(claims.aud) && claims.aud.includes(aud)));
  const identity = claims.identity;
  const email = isObject(identity) ? claimEmail(identity.email) : null;
  const host = requestUrlHost(claims.request_url);
  if (cfg !== null && audOk && email !== null && host !== null) success = await evaluate(cfg, host, email, now);
  return json({ token: await signJwt(signer, { success, nonce: claims.nonce, iat: now, exp: now + 60 }) });
}

// ---- forwarding ---------------------------------------------------------------------------------------------------------

async function forward(
  request: Request,
  incoming: URL,
  originHost: string,
  fetchImpl: FetchLike,
  share: string | null,
  worker: WorkerOrigin | null = null,
): Promise<Response> {
  const headers = new Headers(request.headers);
  for (const name of [...headers.keys()]) {
    const lower = name.toLowerCase();
    if (lower.startsWith("x-globalhost-") || lower.startsWith("x-forwarded-")) headers.delete(name);
    // A Worker preview has no guard behind it to take the visitor's Access JWT off: nothing of Access's goes on.
    if (worker !== null && lower.startsWith("cf-access-")) headers.delete(name);
  }
  for (const name of DROP_REQUEST_HEADERS) headers.delete(name);
  // The owner's Access session cookies must never reach preview (untrusted) code.
  const cookie = headers.get("cookie");
  if (cookie !== null) {
    const kept = stripAccessCookie(cookie);
    if (kept === "") headers.delete("cookie");
    else headers.set("cookie", kept);
  }
  headers.set("x-forwarded-host", incoming.hostname);
  headers.set("x-forwarded-proto", "https");
  if (share !== null) headers.set("x-globalhost-share", share);
  if (worker !== null) {
    // What opens the preview's own Access application. Access takes these off before the preview's code runs.
    headers.set("cf-access-client-id", worker.clientId);
    headers.set("cf-access-client-secret", worker.clientSecret);
  }
  // To Cloud Run, Cf-Access-Jwt-Assertion is carried over by the copy above; access-guard validates and strips it.

  const target = `https://${originHost}${incoming.pathname}${incoming.search}`;
  const init: RequestInit & { cf: Record<string, unknown>; duplex?: "half" } = {
    method: request.method,
    headers,
    body: request.body,
    redirect: "manual",
    // Never serve a preview from Cloudflare's cache: negative TTL means "do not cache".
    cf: { cacheEverything: false, cacheTtlByStatus: { "100-599": -1 } },
  };
  if (request.body !== null) init.duplex = "half"; // required by Node's fetch for streamed bodies

  let upstream: Response;
  try {
    upstream = await fetchImpl(target, init);
  } catch {
    return plain(502, "Preview origin unreachable.");
  }

  // WebSocket upgrades: hand back the upstream response untouched so its socket stays attached.
  if (upstream.status === 101) return worker === null ? upstream : plain(502, "Preview origin unreachable.");

  const response = new Response(upstream.body, upstream);
  const location = response.headers.get("location");
  if (location !== null) {
    response.headers.set("location", rewriteLocation(location, originHost, incoming.hostname));
  }
  const setCookies = response.headers.getSetCookie();
  if (setCookies.length > 0) {
    response.headers.delete("set-cookie");
    for (const sc of setCookies) {
      const rewritten = rewriteSetCookie(sc);
      if (rewritten !== null) response.headers.append("set-cookie", rewritten);
    }
  }
  if (!response.headers.has("x-robots-tag")) response.headers.set("x-robots-tag", "noindex");
  return response;
}

function ownerAud(env: Env): string | null {
  return typeof env.OWNER_ACCESS_AUD === "string" && AUD.test(env.OWNER_ACCESS_AUD) ? env.OWNER_ACCESS_AUD : null;
}

/**
 * A Worker preview. There is no guard at this origin to check the visitor again, so the router does it here: the
 * owner host needs a valid JWT of the owner's Access application, the guest host a guest JWT and a verified share.
 * Only then does the request go on, carrying the service token that the preview's own Access application requires.
 */
async function handleWorkerPreview(
  request: Request,
  incoming: URL,
  parsed: ParsedHost,
  worker: WorkerOrigin,
  env: Env,
  fetchImpl: FetchLike,
  now: number,
): Promise<Response> {
  const originHost = workerOriginHostFor(parsed, worker);
  if (originHost === null) return notFound();
  // A 101 goes back to the visitor untouched (its socket must stay attached), so whatever Access adds to it, such as
  // its session cookie for the preview application, couldn't be taken off. No upgrades to a Worker preview.
  if (request.headers.has("upgrade")) return plain(501, "WebSockets aren't available on this preview.");
  if (parsed.kind === "share") {
    const email = await authorizeGuest(request, incoming.hostname, env, fetchImpl, now);
    if (email === null) return forbidden();
    return forward(request, incoming, originHost, fetchImpl, null, worker);
  }
  const team = teamDomain(env);
  const aud = ownerAud(env);
  const token = request.headers.get("cf-access-jwt-assertion");
  if (team === null || aud === null || token === null) return plain(403, "Forbidden.");
  // The application's AUD is the whole check, as in access-guard: the owner, or the screenshot job's service token,
  // which is a policy of that same application.
  if ((await verifyAccessJwt(token, { team, aud, checkIss: true, now, fetchImpl })) === null) return plain(403, "Forbidden.");
  return forward(request, incoming, originHost, fetchImpl, null, worker);
}

/** Handle one request. `fetchImpl` and `now` (milliseconds) are injectable for tests. */
export async function handle(request: Request, env: Env, fetchImpl: FetchLike = fetch, now: () => number = Date.now): Promise<Response> {
  const incoming = new URL(request.url);
  const nowS = Math.floor(now() / 1000);
  if (incoming.hostname === EVAL_HOST) return handleEval(request, env, fetchImpl, nowS);
  const parsed = parseHost(incoming.hostname);
  if (parsed === null) return notFound();
  const originHost = originHostFor(parsed, serviceMap(env));
  const worker = workerMap(env).get(parsed.key);
  if (worker !== undefined) {
    // A key in both maps is a configuration error; neither origin is guessed.
    if (originHost !== null) return notFound();
    return handleWorkerPreview(request, incoming, parsed, worker, env, fetchImpl, nowS);
  }

  if (parsed.kind === "share") {
    // Decide before anything else, so a guest without a share learns nothing about the host.
    const email = await authorizeGuest(request, incoming.hostname, env, fetchImpl, nowS);
    if (email === null) return forbidden();
    if (originHost === null) return notFound();
    const hop = await hopHeader(env, originHost, email, nowS);
    if (hop === null) return forbidden();
    return forward(request, incoming, originHost, fetchImpl, hop);
  }

  if (originHost === null) return notFound();
  return forward(request, incoming, originHost, fetchImpl, null);
}

// ---- hourly cleanup (ADR-0026 §9) ---------------------------------------------------------------------------------------

export const DEFAULT_GUARD_HEALTH_PATH = "/__guard/healthz";
const HEALTH_PATH = /^\/[A-Za-z0-9._~/-]{0,200}$/;
const MAX_LIST_PAGES = 50;
/** Probes per run: Workers' free plan allows 50 subrequests per invocation, and the seat step needs a few. */
const MAX_PROBES = 35;
const MAX_USER_PAGES = 10;
const USERS_PER_PAGE = 100;
const ACCOUNT = /^[0-9a-f]{32}$/;
const CF_API = "https://api.cloudflare.com/client/v4";

export interface CleanupReport {
  skipped?: "no-config";
  records: number;
  deleted: number;
  invalid: number;
  /** Kept although it fails the check, for a reason a config change could cause. */
  unverified: number;
  gone: number;
  kept: number;
  unprobed: number;
  /** The probe circuit breaker tripped: no record was deleted for a 404 this run. */
  breaker: boolean;
  indexes: number;
  indexesRewritten: number;
  recordsComplete: boolean;
  seats: {
    status: "no-token" | "skipped" | "dry-run" | "applied" | "failed";
    users?: number;
    seated?: number;
    candidates?: number;
    freed?: number;
  };
}

async function listAll(kv: KvLike, prefix: string): Promise<{ keys: Array<{ name: string; expiration?: number }>; complete: boolean }> {
  const keys: Array<{ name: string; expiration?: number }> = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    let res: Awaited<ReturnType<KvLike["list"]>>;
    try {
      res = await kv.list({ prefix, ...(cursor === undefined ? {} : { cursor }), limit: 1000 });
    } catch {
      return { keys, complete: false };
    }
    keys.push(...res.keys);
    if (res.list_complete) return { keys, complete: true };
    if (typeof res.cursor !== "string" || res.cursor === "") return { keys, complete: false };
    cursor = res.cursor;
  }
  return { keys, complete: false };
}

/** Emails as a lowercased set from a JSON array of strings; null when malformed. */
export function parseEmailList(raw: string | undefined): Set<string> | null {
  if (raw === undefined) return null;
  const parsed = parseJson(raw);
  if (!Array.isArray(parsed)) return null;
  const out = new Set<string>();
  for (const e of parsed) {
    if (typeof e !== "string") return null;
    out.add(asciiLower(e.trim()));
  }
  return out;
}

interface SeatUser {
  email: string;
  seatUid: string | null;
  seated: boolean;
}

/** Every Zero Trust user, or null on any error or partial listing. */
async function listUsers(account: string, token: string, fetchImpl: FetchLike): Promise<SeatUser[] | null> {
  const users: SeatUser[] = [];
  let total: number | null = null;
  for (let page = 1; page <= MAX_USER_PAGES; page++) {
    let body: unknown;
    try {
      const res = await fetchImpl(`${CF_API}/accounts/${account}/access/users?page=${page}&per_page=${USERS_PER_PAGE}`, {
        method: "GET",
        headers: { authorization: `Bearer ${token}` },
        redirect: "manual",
      });
      if (res.status !== 200) return null;
      body = parseJson(await res.text());
    } catch {
      return null;
    }
    if (!isObject(body) || body.success !== true || !Array.isArray(body.result) || !isObject(body.result_info)) return null;
    const t = body.result_info.total_count;
    if (!intIn(t, 0, 1_000_000)) return null;
    if (total === null) total = t;
    else if (t !== total) return null; // the list changed under us
    for (const u of body.result) {
      if (!isObject(u) || typeof u.email !== "string") return null;
      const seated = u.access_seat === true || u.gateway_seat === true;
      users.push({ email: asciiLower(u.email.trim()), seatUid: typeof u.seat_uid === "string" && u.seat_uid !== "" ? u.seat_uid : null, seated });
    }
    if (users.length >= total) return users.length === total ? users : null;
    if (body.result.length === 0) return null;
  }
  return null;
}

/**
 * Free the seat of every Zero Trust user who isn't an owner or kept email and has no verified share. Skips on any
 * error, a partial listing, or no owner among the users. `dry-run` (the default) frees nothing.
 */
async function cleanSeats(env: Env, verifiedEmails: ReadonlySet<string>, recordsComplete: boolean, fetchImpl: FetchLike): Promise<CleanupReport["seats"]> {
  if (typeof env.SEAT_TOKEN !== "string" || env.SEAT_TOKEN === "") return { status: "no-token" };
  const account = env.ACCOUNT_ID;
  const owners = parseEmailList(env.OWNER_EMAILS);
  const keep = env.KEEP_EMAILS === undefined ? new Set<string>() : parseEmailList(env.KEEP_EMAILS);
  if (!recordsComplete || typeof account !== "string" || !ACCOUNT.test(account) || owners === null || owners.size === 0 || keep === null) {
    return { status: "skipped" };
  }
  const users = await listUsers(account, env.SEAT_TOKEN, fetchImpl);
  if (users === null || !users.some((u) => owners.has(u.email))) return { status: "skipped" };
  const candidates = users.filter((u) => u.seated && !owners.has(u.email) && !keep.has(u.email) && !verifiedEmails.has(u.email));
  if (candidates.some((u) => u.seatUid === null)) return { status: "skipped", users: users.length };
  const counts = { users: users.length, seated: users.filter((u) => u.seated).length, candidates: candidates.length };
  if (env.SEAT_CLEANUP !== "apply") return { status: "dry-run", ...counts, freed: 0 };
  if (candidates.length === 0) return { status: "applied", ...counts, freed: 0 };
  try {
    const res = await fetchImpl(`${CF_API}/accounts/${account}/access/seats`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${env.SEAT_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify(candidates.map((u) => ({ seat_uid: u.seatUid, access_seat: false, gateway_seat: false }))),
      redirect: "manual",
    });
    const body = parseJson(await res.text());
    if (res.status !== 200 || !isObject(body) || body.success !== true) return { status: "failed", ...counts, freed: 0 };
  } catch {
    return { status: "failed", ...counts, freed: 0 };
  }
  return { status: "applied", ...counts, freed: candidates.length };
}

/**
 * Failures a deploy can't cause, so the cron may delete a record for them. A record that fails for a config-dependent
 * reason (unknown credential or bad signature after a passkey typo, a product missing from PREVIEW_REPOS, a lowered
 * epoch, an `iat` ahead of a skewed clock) is kept, so a bad deploy can't wipe every share; the router still refuses
 * it. `stale-epoch` deletes only when the record's epoch is below the configured one (the owner raised it).
 */
const DELETABLE_FAILURES: ReadonlySet<ShareFailure> = new Set<ShareFailure>(["malformed", "expired", "bad-times", "too-long", "host-wrong-pr"]);

/** The probe circuit breaker: if more than half of at least this many probed tags answer 404, delete none of them. */
const BREAKER_MIN_PROBES = 3;

/**
 * The hourly cron. (a) Deletes records that can never verify again whatever the config: a malformed key or record, a
 * key whose host or email isn't the record's, an expired or over-long record, a host for another PR, or an epoch below
 * the configured one. Records failing for config-dependent reasons are kept (counted as `unverified`). Valid records
 * whose preview tag is gone are deleted: only an HTTP 404 from the tag's guard health path counts, any other answer or
 * error keeps them, and if more than half of the probed tags (at least BREAKER_MIN_PROBES) say 404, e.g. after a wrong
 * base host, none are deleted. Then drops hosts whose record is gone from each `e1:<email>` index. (b) With
 * `SEAT_TOKEN`, frees seats (cleanSeats). Logs counts only.
 */
export async function runCleanup(env: Env, fetchImpl: FetchLike, now: number): Promise<CleanupReport> {
  const report: CleanupReport = {
    records: 0,
    deleted: 0,
    invalid: 0,
    unverified: 0,
    gone: 0,
    kept: 0,
    unprobed: 0,
    breaker: false,
    indexes: 0,
    indexesRewritten: 0,
    recordsComplete: false,
    seats: { status: "skipped" },
  };
  const cfg = verifyConfig(env);
  if (cfg === null) {
    // Without the full config nothing can be checked: delete nothing, and free no seats.
    report.skipped = "no-config";
    console.log(JSON.stringify({ event: "share-cleanup", ...report }));
    return report;
  }
  const services = serviceMap(env);
  const healthPath = typeof env.GUARD_HEALTH_PATH === "string" && HEALTH_PATH.test(env.GUARD_HEALTH_PATH) ? env.GUARD_HEALTH_PATH : DEFAULT_GUARD_HEALTH_PATH;
  const listing = await listAll(cfg.kv, "v1:");
  let complete = listing.complete;
  const verifiedEmails = new Set<string>();
  const removed = new Set<string>();
  const remove = async (name: string): Promise<boolean> => {
    try {
      await cfg.kv.delete(name);
      removed.add(name);
      report.deleted++;
      return true;
    } catch {
      complete = false;
      return false;
    }
  };

  // Valid records, waiting on their tag's probe.
  const valid: Array<{ name: string; email: string; origin: string | null }> = [];
  for (const { name } of listing.keys) {
    report.records++;
    const parts = name.split(":");
    const host = parts[1];
    const email = parts[2];
    if (parts.length !== 3 || host === undefined || email === undefined || !isGuestHost(host) || !isShareEmail(email)) {
      if (await remove(name)) report.invalid++;
      continue;
    }
    let raw: string | null;
    try {
      raw = await cfg.kv.get(name);
    } catch {
      complete = false;
      continue;
    }
    if (raw === null) continue;
    const record = parseShareRecord(parseJson(raw));
    if (record === null || record.email !== email || !record.hosts.includes(host)) {
      if (await remove(name)) report.invalid++;
      continue;
    }
    const v = await verifyShareRecord(record, { passkeys: cfg.passkeys, epoch: cfg.epoch, now, repos: cfg.repos, host, email });
    if (!v.ok) {
      if (DELETABLE_FAILURES.has(v.reason) || (v.reason === "stale-epoch" && record.epoch < cfg.epoch)) {
        if (await remove(name)) report.invalid++;
      } else report.unverified++;
      continue;
    }
    valid.push({ name, email, origin: originHostFor(parseHost(host)!, services) });
  }

  // Probe each origin once, at most MAX_PROBES a run.
  const probes = new Map<string, "gone" | "keep">();
  for (const origin of new Set(valid.map((r) => r.origin))) {
    if (origin === null || probes.size >= MAX_PROBES) continue;
    let verdict: "gone" | "keep";
    try {
      const res = await fetchImpl(`https://${origin}${healthPath}`, { method: "GET", redirect: "manual" });
      verdict = res.status === 404 ? "gone" : "keep";
    } catch {
      verdict = "keep";
    }
    probes.set(origin, verdict);
  }
  const goneCount = [...probes.values()].filter((v) => v === "gone").length;
  report.breaker = probes.size >= BREAKER_MIN_PROBES && goneCount * 2 > probes.size;

  for (const r of valid) {
    const verdict = r.origin === null ? undefined : probes.get(r.origin);
    if (r.origin !== null && verdict === undefined) report.unprobed++;
    if (verdict === "gone" && !report.breaker) {
      if (await remove(r.name)) report.gone++;
      continue;
    }
    report.kept++;
    verifiedEmails.add(r.email);
  }

  // The email indexes: drop a host only when its record is gone (deleted above, or absent). The MCP Worker writes the
  // records before merging a host into the index, and merges rather than overwrites; here the index is re-read just
  // before writing and only the dropped hosts are taken out, so a host added meanwhile survives.
  const indexes = await listAll(cfg.kv, "e1:");
  if (!indexes.complete) complete = false;
  for (const { name, expiration } of indexes.keys) {
    report.indexes++;
    const email = name.slice(3);
    let raw: string | null;
    try {
      raw = await cfg.kv.get(name);
    } catch {
      complete = false;
      continue;
    }
    if (raw === null) continue;
    const hosts = parseJson(raw);
    if (!Array.isArray(hosts) || !isShareEmail(email)) {
      try {
        await cfg.kv.delete(name);
        report.indexesRewritten++;
      } catch {
        complete = false;
      }
      continue;
    }
    const drop = new Set<unknown>();
    for (const h of hosts.slice(0, MAX_INDEX_HOSTS)) {
      if (!isGuestHost(h) || removed.has(shareRecordKey(h, email))) {
        drop.add(h);
        continue;
      }
      try {
        if ((await cfg.kv.get(shareRecordKey(h, email))) === null) drop.add(h);
      } catch {
        complete = false;
      }
    }
    if (drop.size === 0) continue;
    try {
      const fresh = parseJson((await cfg.kv.get(name)) ?? "[]");
      // The MCP Worker writes a host's record before merging it into the index: a dropped host whose record exists
      // again now (a new share since this run read it) stays.
      for (const h of [...drop]) {
        if (isGuestHost(h) && (await cfg.kv.get(shareRecordKey(h, email))) !== null) drop.delete(h);
      }
      if (drop.size === 0) continue;
      const left = Array.isArray(fresh) ? fresh.filter((h) => !drop.has(h)) : [];
      if (left.length === 0) await cfg.kv.delete(name);
      else await cfg.kv.put(name, JSON.stringify(left), expiration !== undefined && expiration > now + 60 ? { expiration } : undefined);
      report.indexesRewritten++;
    } catch {
      complete = false;
    }
  }

  report.recordsComplete = complete;
  report.seats = await cleanSeats(env, verifiedEmails, complete, fetchImpl);
  console.log(JSON.stringify({ event: "share-cleanup", ...report }));
  return report;
}

/** Reset every per-isolate cache (tests). */
export function resetCaches(): void {
  cachedRaw = undefined;
  cachedMap = undefined;
  cachedWorkersRaw = undefined;
  cachedWorkers = undefined;
  cfgKey = undefined;
  cfgValue = null;
  verified.clear();
  jwksCache.clear();
  jwksFailed.clear();
  hopRaw = undefined;
  hopKey = undefined;
  evalRaw = undefined;
  evalSigner = undefined;
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handle(request, env);
  },
  scheduled(_controller: unknown, env: Env, ctx: { waitUntil(p: Promise<unknown>): void }): void {
    ctx.waitUntil(runCleanup(env, fetch, Math.floor(Date.now() / 1000)));
  },
};
