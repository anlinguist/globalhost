// The app Worker's configuration: plain vars from wrangler.jsonc and secrets the owner sets with Wrangler. Checked on
// every request (cheap), so a missing or bad value fails closed with a 500 instead of half-working.
import { z } from "zod";
import { asciiLower } from "./access.js";
import { fromB64 } from "./util.js";

/** A service binding or the assets binding: just `fetch`. */
export interface Fetcher {
  fetch(req: Request): Promise<Response>;
}

/** The Durable Object namespace binding, typed to what the Worker uses. */
export interface StateNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(req: Request): Promise<Response> };
}

export interface Env {
  STATE: StateNamespace;
  /** Workers static assets (`dist/public`), served only after the Access check (`run_worker_first`). */
  ASSETS?: Fetcher;
  /** Service binding to the MCP Worker (`globalhost-mcp`). Unset: public fetch to MCP_ORIGIN. */
  MCP?: Fetcher;
  APP_ORIGIN?: string;
  MCP_ORIGIN?: string;
  /** This app's OAuth client ID on the MCP server: its entry in MCP_CLIENTS (packages/mcp/wrangler.jsonc). */
  OAUTH_CLIENT_ID?: string;
  /** The Access team domain, `<team>.cloudflareaccess.com`. */
  ACCESS_TEAM_DOMAIN?: string;
  /** The app.globalhost.ai Access application's AUD tag (Pulumi output `ghostAppAccessAud`). Empty: every request 403s. */
  ACCESS_AUD?: string;
  /** Secret: comma-separated owner emails the Access JWT must name. */
  OWNER_EMAILS?: string;
  /** Secret: 32 random bytes, base64. Seals the MCP grant at rest in the Durable Object. */
  GRANT_ENC_KEY?: string;
  /** G.Host chat (ADR-0024, src/worker/ghost-proxy.ts): "on" forwards /api/ghost/* to GHOST_BACKEND_URL. Default off. */
  GHOST_CHAT?: string;
  /** The globalhost-ghost Cloud Run URL (Pulumi output `ghostServiceUrl`). */
  GHOST_BACKEND_URL?: string;
  /** `{"<repo id>": "<bucket>"}`: each product's public preview-screenshot bucket (src/worker/shots.ts). */
  GHOST_SHOT_BUCKETS?: string;
}

export class ConfigError extends Error {
  override name = "ConfigError";
}

/** The redirect path registered for this client on the MCP server. */
export const CALLBACK_PATH = "/oauth/callback";

export interface Config {
  appOrigin: string;
  mcpOrigin: string;
  clientId: string;
  redirectUri: string;
  /** `<mcp origin>/mcp`, the resource (RFC 8707) the grant is for. */
  resource: string;
  team: string;
  aud: string;
  owners: ReadonlySet<string>;
  grantKey: Uint8Array;
}

const httpsOrigin = z
  .string()
  .regex(/^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)+$/, "an https origin with no path or port");

export function loadConfig(env: Env): Config {
  const field = <T>(name: string, schema: z.ZodType<T>, value: unknown): T => {
    const r = schema.safeParse(value);
    if (!r.success) throw new ConfigError(name);
    return r.data;
  };
  const appOrigin = field("APP_ORIGIN", httpsOrigin, env.APP_ORIGIN);
  const mcpOrigin = field("MCP_ORIGIN", httpsOrigin, env.MCP_ORIGIN);
  if (appOrigin === mcpOrigin) throw new ConfigError("MCP_ORIGIN");
  const clientId = field("OAUTH_CLIENT_ID", z.string().regex(/^[A-Za-z0-9._-]{1,64}$/), env.OAUTH_CLIENT_ID);
  const team = field("ACCESS_TEAM_DOMAIN", z.string().regex(/^[a-z0-9-]+\.cloudflareaccess\.com$/), env.ACCESS_TEAM_DOMAIN);
  const aud = field("ACCESS_AUD", z.string().regex(/^[a-f0-9]{64}$/), env.ACCESS_AUD);
  const owners = field(
    "OWNER_EMAILS",
    z
      .string()
      .max(1000)
      .transform((s) => s.split(",").map((e) => asciiLower(e.trim())).filter(Boolean))
      .pipe(z.array(z.email()).min(1).max(5)),
    env.OWNER_EMAILS,
  );
  let grantKey: Uint8Array;
  try {
    grantKey = fromB64(env.GRANT_ENC_KEY ?? "");
  } catch {
    throw new ConfigError("GRANT_ENC_KEY");
  }
  if (grantKey.length !== 32) throw new ConfigError("GRANT_ENC_KEY");
  return {
    appOrigin,
    mcpOrigin,
    clientId,
    redirectUri: `${appOrigin}${CALLBACK_PATH}`,
    resource: `${mcpOrigin}/mcp`,
    team,
    aud,
    owners: new Set(owners),
    grantKey,
  };
}
