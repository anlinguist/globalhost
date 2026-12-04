// Worker configuration: plain vars from wrangler.jsonc and secrets set by the owner. Validated with zod on
// every request (cheap), so a bad value fails closed with a 500 instead of half-working.
import { parseOwnerPasskeys, SHARE_ORIGIN, type OwnerPasskey } from "@globalhost/core";
import { z } from "zod";
import { fromB64 } from "./util.js";
import type { VapidJwk } from "./webpush.js";

/** The Durable Object namespace binding, typed to just what the Worker uses. */
export interface StateNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(req: Request): Promise<Response> };
}

/** The subset of a Workers KV namespace `SHARES` uses (ADR-0026; the router's KvLike). */
export interface SharesKv {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expiration?: number }): Promise<void>;
  delete(key: string): Promise<void>;
  list(options: { prefix: string; cursor?: string; limit?: number }): Promise<{ keys: Array<{ name: string; expiration?: number }>; list_complete: boolean; cursor?: string }>;
}

export interface Env {
  STATE: StateNamespace;
  /** KV `globalhost-preview-shares` (ADR-0026 §3): the share records the preview router verifies. */
  SHARES?: SharesKv;
  /** The share epoch; must equal the router's (Pulumi `shareEpoch`). Unset: sharing is off. */
  SHARE_EPOCH?: string;
  /** JSON `{ "<product>": { "repo": "owner/name", "parts": ["web", ...] } }`: the products whose previews can be shared. */
  SHARE_PREVIEWS?: string;
  PUBLIC_ORIGIN?: string;
  RP_ID?: string;
  OWNER_GITHUB_ID?: string;
  BOT_LOGIN?: string;
  /** The merge App's slug: its own merge-policy check is ignored when `ship` reads checks. */
  MERGE_APP_SLUG?: string;
  /** This server's own App's slug, for the install link `new_product` returns. Default globalhost-owner. */
  OWNER_APP_SLUG?: string;
  /** The account that holds the template repos and the new products made from them (ADR-0023). Default anlinguist. */
  NEW_PRODUCT_OWNER?: string;
  /** JSON `{ "owner/repo": ["check-run name", ...] }`: each repo's factory CI checks, which `ship` requires (P25-04). */
  SHIP_CI_CHECKS?: string;
  /** The static ship page's origin (ADR-0025 §4); its host is the ship passkey's RP ID. Default https://ship.globalhost.ai. */
  SHIP_ORIGIN?: string;
  /** JSON array of the ship passkey's `{ id, jwk }`, as the ship page's /register prints it: the same value as owner-passkeys. */
  SHIP_PASSKEYS?: string;
  MCP_CLIENTS?: string;
  PAUSE_MIRROR_URL?: string;
  GRANT_NOTIFY_ISSUE?: string;
  /** Comma-separated CIDRs of known MCP client backends (default: Anthropic's egress range). */
  TRUSTED_CLIENT_CIDRS?: string;
  /** Comma-separated browser origins allowed to call /mcp. Requests without an Origin are always allowed. */
  MCP_ALLOWED_ORIGINS?: string;
  /** Push notifications (ADR-0031): exactly "on" turns them on. Anything else, or unset, is off (the kill switch). */
  PUSH_NOTIFY?: string;
  /** JSON `{ "<repository_id>": { "repo": "owner/name", "branch": "main" } }`: the repos whose factory workflows may send. */
  NOTIFY_REPOS?: string;
  // Secrets (wrangler secret put).
  GITHUB_APP_CLIENT_ID?: string;
  GITHUB_APP_CLIENT_SECRET?: string;
  TOKEN_ENC_KEY?: string;
  ADMIN_SECRET?: string;
  SETUP_SECRET?: string;
  /** The VAPID key (ADR-0031): a P-256 private JWK as JSON. Unset: push notifications can't be turned on. */
  VAPID_PRIVATE_KEY?: string;
}

/** Anthropic's published outbound ranges (platform.claude.com/docs/en/api/ip-addresses: outbound, which includes MCP tool calls). */
export const DEFAULT_TRUSTED_CIDRS = "160.79.104.0/21,153.61.208.0/20";

const CLIENT_ID = /^[A-Za-z0-9._-]{1,64}$/;

/** A redirect URI the server accepts: https, or a loopback http URI (matched on any port, RFC 8252 §7.3). */
const redirectUri = z.string().max(500).refine((s) => {
  try {
    const u = new URL(s);
    if (u.hash || u.username || u.password) return false;
    if (u.protocol === "https:") return true;
    return u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]");
  } catch {
    return false;
  }
}, "must be an https URL, or an http loopback URL, without a fragment or credentials");

const ClientSchema = z.strictObject({
  name: z.string().min(1).max(60).regex(/^[\p{L}\p{N} ._()-]+$/u),
  redirect_uris: z.array(redirectUri).min(1).max(10),
  /**
   * Optional hard cap on a grant's whole life, in seconds from the code exchange (ADR-0030 §3): refreshes never extend
   * it, and access and refresh tokens never outlive it. Without it a grant lives while it's refreshed (7-day refresh
   * tokens, rotating).
   */
  max_grant_s: z.number().int().min(600).max(7 * 24 * 3600).optional(),
  /**
   * The client may register and remove the owner's push devices (ADR-0031 §6) through /push/*. Only the G.Host app
   * (`ghost-app`), whose grant lives behind its own Access check; never Claude's connector.
   */
  push_devices: z.boolean().optional(),
});
export type ClientConfig = z.infer<typeof ClientSchema> & { id: string };

const ClientsSchema = z
  .record(z.string().regex(CLIENT_ID), ClientSchema)
  .refine((r) => Object.keys(r).length >= 1 && Object.keys(r).length <= 10, "1 to 10 clients");

const ISSUE_REF = /^([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})#([1-9][0-9]{0,9})$/;

export interface Config {
  origin: string;
  rpId: string;
  ownerId: number;
  botLogin: string;
  mergeAppSlug: string;
  /** This server's App (`globalhost-owner`), for `new_product`'s install link. */
  ownerAppSlug: string;
  /** The account holding `globalhost-template-<profile>` and the products made from them. */
  newProductOwner: string;
  /** Lowercase `owner/repo` -> its factory CI check-run names. A repo not listed can't be shipped from here. */
  shipCiChecks: Map<string, string[]>;
  /** The static ship page's origin; `/ship/confirm` accepts a POST only from it. */
  shipOrigin: string;
  /** Its host: the ship passkey's RP ID. Never this server's own, nor a domain this server could claim. */
  shipRpId: string;
  /** The ship passkey(s) public keys. Empty: `ship` refuses. */
  shipPasskeys: OwnerPasskey[];
  /** The share epoch (ADR-0026 §4), or null when SHARE_EPOCH is unset (sharing off). */
  shareEpoch: number | null;
  /** Lowercase `owner/name` -> its product and hosted preview parts, as the router serves them. */
  sharePreviews: Map<string, SharePreview>;
  clients: Map<string, ClientConfig>;
  pauseMirrorUrl: string | null;
  notifyIssue: { repo: string; number: number } | null;
  githubClientId: string;
  githubClientSecret: string;
  tokenKey: Uint8Array;
  adminSecret: string;
  setupSecret: string;
  trustedCidrs: Array<{ base: number; mask: number }>;
  allowedOrigins: Set<string>;
  /** Push notifications are on: PUSH_NOTIFY is "on" and the VAPID key parses. */
  pushEnabled: boolean;
  /** The VAPID key's JWK, when set and well-formed. */
  vapid: VapidJwk | null;
  /** repository_id -> the repo (lowercase `owner/name`) and its default branch: who may call /notify. */
  notifyRepos: Map<string, NotifyRepo>;
}

export interface NotifyRepo {
  repo: string;
  branch: string;
}

const B64URL_32 = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const VapidSchema = z.object({ kty: z.literal("EC"), crv: z.literal("P-256"), d: B64URL_32, x: B64URL_32, y: B64URL_32 });

const NotifyReposSchema = z
  .record(
    z.string().regex(/^[1-9][0-9]{0,19}$/),
    z.strictObject({
      repo: z.string().regex(/^[a-z0-9-]{1,39}\/[a-z0-9._-]{1,100}$/),
      branch: z.string().regex(/^[A-Za-z0-9._-]{1,100}(?:\/[A-Za-z0-9._-]{1,100}){0,4}$/),
    }),
  )
  .refine((r) => Object.keys(r).length <= 20, "at most 20 repos");

export interface SharePreview {
  product: string;
  repo: string;
  parts: string[];
}

const SharePreviewsSchema = z.record(
  z.string().regex(/^[a-z][a-z0-9-]{0,39}$/).refine((p) => !p.includes("--") && !p.endsWith("-"), "not a product name"),
  z.strictObject({
    // Lowercase, as the router's PREVIEW_REPOS requires.
    repo: z.string().regex(/^[a-z0-9-]{1,39}\/[a-z0-9._-]{1,100}$/),
    parts: z
      .array(z.string().regex(/^[a-z][a-z0-9]{0,19}$/))
      .min(1)
      .max(16)
      .refine((ps) => new Set(ps).size === ps.length, "duplicate part"),
  }),
);

export class ConfigError extends Error {
  override name = "ConfigError";
}

export function loadConfig(env: Env): Config {
  const origin = z.url({ protocol: /^https$/ }).safeParse(env.PUBLIC_ORIGIN ?? "");
  if (!origin.success || new URL(origin.data).origin !== origin.data) throw new ConfigError("PUBLIC_ORIGIN");
  const host = new URL(origin.data).hostname;
  const rpId = env.RP_ID ?? "";
  // WebAuthn requires the RP ID to be the origin's host or a registrable suffix of it; pin it to the host.
  if (rpId !== host) throw new ConfigError("RP_ID");
  const ownerId = Number(env.OWNER_GITHUB_ID);
  if (!Number.isSafeInteger(ownerId) || ownerId <= 0) throw new ConfigError("OWNER_GITHUB_ID");
  const botLogin = env.BOT_LOGIN ?? "globalhost-ai[bot]";
  if (!/^[A-Za-z0-9-]{1,39}\[bot\]$/.test(botLogin)) throw new ConfigError("BOT_LOGIN");
  const mergeAppSlug = env.MERGE_APP_SLUG || "globalhost-merge";
  if (!/^[a-z0-9][a-z0-9-]{0,38}$/.test(mergeAppSlug)) throw new ConfigError("MERGE_APP_SLUG");
  const ownerAppSlug = env.OWNER_APP_SLUG || "globalhost-owner";
  if (!/^[a-z0-9][a-z0-9-]{0,38}$/.test(ownerAppSlug)) throw new ConfigError("OWNER_APP_SLUG");
  const newProductOwner = env.NEW_PRODUCT_OWNER || "anlinguist";
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/.test(newProductOwner)) throw new ConfigError("NEW_PRODUCT_OWNER");
  let shipCiChecks: Map<string, string[]>;
  try {
    const parsed = z
      .record(z.string().regex(/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/), z.array(z.string().min(1).max(100)).min(1).max(20))
      .parse(JSON.parse(env.SHIP_CI_CHECKS || "{}"));
    shipCiChecks = new Map(Object.entries(parsed).map(([k, v]) => [k.toLowerCase(), v]));
  } catch {
    throw new ConfigError("SHIP_CI_CHECKS");
  }

  const shipOriginRaw = env.SHIP_ORIGIN || "https://ship.globalhost.ai";
  const shipUrl = z.url({ protocol: /^https$/ }).safeParse(shipOriginRaw);
  if (!shipUrl.success || new URL(shipUrl.data).origin !== shipOriginRaw) throw new ConfigError("SHIP_ORIGIN");
  const shipRpId = new URL(shipOriginRaw).hostname;
  // The ship ceremony must be on an RP ID this server can't use: not its own host, and not a parent domain of it
  // (WebAuthn lets a page claim any registrable suffix of its host, ADR-0025 §4).
  if (shipRpId === host || host.endsWith(`.${shipRpId}`)) throw new ConfigError("SHIP_ORIGIN");
  let shipPasskeys: OwnerPasskey[];
  try {
    shipPasskeys = parseOwnerPasskeys(env.SHIP_PASSKEYS);
  } catch {
    throw new ConfigError("SHIP_PASSKEYS");
  }

  let shareEpoch: number | null = null;
  if (env.SHARE_EPOCH !== undefined && env.SHARE_EPOCH !== "") {
    if (!/^(?:0|[1-9][0-9]{0,6})$/.test(env.SHARE_EPOCH)) throw new ConfigError("SHARE_EPOCH");
    shareEpoch = Number(env.SHARE_EPOCH);
  }
  const sharePreviews = new Map<string, SharePreview>();
  try {
    const parsed = SharePreviewsSchema.parse(JSON.parse(env.SHARE_PREVIEWS || "{}"));
    for (const [product, p] of Object.entries(parsed)) {
      if (sharePreviews.has(p.repo)) throw new Error("duplicate repo");
      sharePreviews.set(p.repo, { product, repo: p.repo, parts: p.parts });
    }
  } catch {
    throw new ConfigError("SHARE_PREVIEWS");
  }
  // Share records are verified for the ship page's fixed origin (core SHARE_ORIGIN), as the router verifies them.
  if (sharePreviews.size > 0 && shipOriginRaw !== SHARE_ORIGIN) throw new ConfigError("SHARE_PREVIEWS");

  let rawClients: unknown;
  try {
    rawClients = JSON.parse(env.MCP_CLIENTS ?? "");
  } catch {
    throw new ConfigError("MCP_CLIENTS");
  }
  const parsed = ClientsSchema.safeParse(rawClients);
  if (!parsed.success) throw new ConfigError("MCP_CLIENTS");
  const clients = new Map<string, ClientConfig>();
  for (const [id, c] of Object.entries(parsed.data)) clients.set(id, { id, ...c });

  let pauseMirrorUrl: string | null = null;
  if (env.PAUSE_MIRROR_URL) {
    const u = z.url({ protocol: /^https$/ }).safeParse(env.PAUSE_MIRROR_URL);
    if (!u.success) throw new ConfigError("PAUSE_MIRROR_URL");
    pauseMirrorUrl = u.data;
  }

  let notifyIssue: Config["notifyIssue"] = null;
  if (env.GRANT_NOTIFY_ISSUE) {
    const m = ISSUE_REF.exec(env.GRANT_NOTIFY_ISSUE);
    if (!m) throw new ConfigError("GRANT_NOTIFY_ISSUE");
    notifyIssue = { repo: `${m[1]}/${m[2]}`, number: Number(m[3]) };
  }

  const githubClientId = env.GITHUB_APP_CLIENT_ID ?? "";
  if (!/^[A-Za-z0-9.]{1,64}$/.test(githubClientId)) throw new ConfigError("GITHUB_APP_CLIENT_ID");
  const githubClientSecret = env.GITHUB_APP_CLIENT_SECRET ?? "";
  if (githubClientSecret.length < 20) throw new ConfigError("GITHUB_APP_CLIENT_SECRET");
  let tokenKey: Uint8Array;
  try {
    tokenKey = fromB64(env.TOKEN_ENC_KEY ?? "");
  } catch {
    throw new ConfigError("TOKEN_ENC_KEY");
  }
  if (tokenKey.length !== 32) throw new ConfigError("TOKEN_ENC_KEY");
  const adminSecret = env.ADMIN_SECRET ?? "";
  if (adminSecret.length < 32) throw new ConfigError("ADMIN_SECRET");
  const setupSecret = env.SETUP_SECRET ?? "";
  if (setupSecret.length < 32 || setupSecret === adminSecret) throw new ConfigError("SETUP_SECRET");

  const trustedCidrs: Config["trustedCidrs"] = [];
  for (const c of (env.TRUSTED_CLIENT_CIDRS || DEFAULT_TRUSTED_CIDRS).split(",").map((x) => x.trim()).filter(Boolean)) {
    const parsed = parseCidr(c);
    if (!parsed) throw new ConfigError("TRUSTED_CLIENT_CIDRS");
    trustedCidrs.push(parsed);
  }
  const allowedOrigins = new Set<string>([origin.data]);
  for (const o of (env.MCP_ALLOWED_ORIGINS ?? "").split(",").map((x) => x.trim()).filter(Boolean)) {
    let u: URL;
    try {
      u = new URL(o);
    } catch {
      throw new ConfigError("MCP_ALLOWED_ORIGINS");
    }
    if (u.protocol !== "https:" || u.origin !== o) throw new ConfigError("MCP_ALLOWED_ORIGINS");
    allowedOrigins.add(o);
  }

  let notifyRepos: Map<string, NotifyRepo>;
  try {
    notifyRepos = new Map(Object.entries(NotifyReposSchema.parse(JSON.parse(env.NOTIFY_REPOS || "{}"))));
  } catch {
    throw new ConfigError("NOTIFY_REPOS");
  }
  // A malformed VAPID key doesn't take the whole server down: push stays off, and the push pages say it isn't set up.
  let vapid: VapidJwk | null = null;
  if (env.VAPID_PRIVATE_KEY) {
    try {
      const parsed = VapidSchema.safeParse(JSON.parse(env.VAPID_PRIVATE_KEY));
      if (parsed.success) vapid = { kty: "EC", crv: "P-256", d: parsed.data.d, x: parsed.data.x, y: parsed.data.y };
    } catch {
      vapid = null;
    }
  }
  const pushEnabled = env.PUSH_NOTIFY === "on" && vapid !== null;

  return {
    origin: origin.data,
    rpId,
    ownerId,
    botLogin,
    mergeAppSlug,
    ownerAppSlug,
    newProductOwner,
    shipCiChecks,
    shipOrigin: shipOriginRaw,
    shipRpId,
    shipPasskeys,
    shareEpoch,
    sharePreviews,
    clients,
    pauseMirrorUrl,
    notifyIssue,
    githubClientId,
    githubClientSecret,
    tokenKey,
    adminSecret,
    setupSecret,
    trustedCidrs,
    allowedOrigins,
    pushEnabled,
    vapid,
    notifyRepos,
  };
}

/** Whether `uri` exactly matches one of the client's registered redirect URIs (loopback: any port). */
export function redirectAllowed(client: ClientConfig, uri: string): boolean {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.hash || u.username || u.password) return false;
  for (const registered of client.redirect_uris) {
    if (registered === uri) return true;
    const r = new URL(registered);
    if (r.protocol === "http:" && u.protocol === "http:" && r.hostname === u.hostname && r.pathname === u.pathname && r.search === u.search) {
      return true;
    }
  }
  return false;
}

function ipv4ToInt(ip: string): number | undefined {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return undefined;
  const parts = m.slice(1).map(Number);
  if (parts.some((p) => p > 255)) return undefined;
  return ((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0;
}

function parseCidr(c: string): { base: number; mask: number } | undefined {
  const [ip, bits] = c.split("/");
  const base = ipv4ToInt(ip ?? "");
  const n = Number(bits);
  if (base === undefined || !Number.isInteger(n) || n < 8 || n > 32) return undefined;
  const mask = n === 32 ? 0xffffffff : (~((1 << (32 - n)) - 1)) >>> 0;
  return { base: (base & mask) >>> 0, mask };
}

/** Whether an IPv4 address is in one of the trusted client ranges. IPv6 and unknown never are. */
export function isTrustedClient(cfg: Pick<Config, "trustedCidrs">, ip: string): boolean {
  const n = ipv4ToInt(ip);
  if (n === undefined) return false;
  return cfg.trustedCidrs.some((c) => ((n & c.mask) >>> 0) === c.base);
}
