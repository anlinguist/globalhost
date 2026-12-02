// Worker configuration: plain vars from wrangler.jsonc and secrets set by the owner. Validated with zod on
// every request (cheap), so a bad value fails closed with a 500 instead of half-working.
import { z } from "zod";
import { fromB64 } from "./util.js";

/** The Durable Object namespace binding, typed to just what the Worker uses. */
export interface StateNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(req: Request): Promise<Response> };
}

export interface Env {
  STATE: StateNamespace;
  PUBLIC_ORIGIN?: string;
  RP_ID?: string;
  OWNER_GITHUB_ID?: string;
  BOT_LOGIN?: string;
  MCP_CLIENTS?: string;
  PAUSE_MIRROR_URL?: string;
  GRANT_NOTIFY_ISSUE?: string;
  // Secrets (wrangler secret put).
  GITHUB_APP_CLIENT_ID?: string;
  GITHUB_APP_CLIENT_SECRET?: string;
  TOKEN_ENC_KEY?: string;
  ADMIN_SECRET?: string;
}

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
  clients: Map<string, ClientConfig>;
  pauseMirrorUrl: string | null;
  notifyIssue: { repo: string; number: number } | null;
  githubClientId: string;
  githubClientSecret: string;
  tokenKey: Uint8Array;
  adminSecret: string;
}

export class ConfigError extends Error {}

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

  return {
    origin: origin.data,
    rpId,
    ownerId,
    botLogin,
    clients,
    pauseMirrorUrl,
    notifyIssue,
    githubClientId,
    githubClientSecret,
    tokenKey,
    adminSecret,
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
