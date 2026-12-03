// globalhost MCP server (ADR-0021): a Cloudflare Worker at mcp.globalhost.ai. Read tools (P25-02), writes (P25-03), ship (P25-04).
//
//   /.well-known/oauth-protected-resource[/mcp]  RFC 9728 metadata
//   /.well-known/oauth-authorization-server      RFC 8414 metadata
//   /authorize, /github/callback, /consent, /token  OAuth 2.1 + PKCE, GitHub sign-in, passkey consent
//   /setup, /setup/finish                        first (and only) passkey registration
//   /signin                                      renew the GitHub user token
//   /admin/revoke-all, /admin/reopen-registration  admin, Bearer ADMIN_SECRET
//   /ship/confirm                                the ship page's passkey POST, CORS from SHIP_ORIGIN only (P25-04)
//   /share/confirm                               the share page's passkey POST, same rules (ADR-0026 §3)
//   /app/, /app/push/*                           the installable notifications page and device registration (ADR-0031)
//   /notify                                      a factory workflow's notification request, GitHub OIDC (ADR-0031 §3)
//   /admin/push-clear                            admin: forget every push subscription
//   /mcp                                         streamable HTTP MCP, Bearer access token
import { ConfigError, loadConfig, type Env } from "./config.js";
import { handleMcp } from "./mcp.js";
import {
  admin,
  authorizationServerMetadata,
  authorize,
  consent,
  githubCallback,
  protectedResourceMetadata,
  setupFinish,
  setupForm,
  setupStart,
  signin,
  token,
  type Ctx,
} from "./oauth.js";
import { MemoryLimiter } from "./limiter.js";
import { notifyIngest } from "./notify.js";
import { appIcon, appManifest, appPage, appServiceWorker, pushClear, pushOptions, pushRegister, pushUnregister } from "./push.js";
import { shareConfirm } from "./share.js";
import { shipConfirm, shipPreflight } from "./ship.js";
import { stateClient } from "./state.js";
import { errorPage } from "./pages.js";
import { clientIp, defaultLog, json, type Deps, type FetchLike } from "./util.js";
import { isTrustedClient } from "./config.js";

export { MemoryLimiter };

/** Unauthenticated /mcp requests: 30 a minute per IP. */
export const unauthLimiter = new MemoryLimiter(30, 60_000);

export { McpState } from "./state.js";
export type { Env } from "./config.js";

const notFound = () => new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
const methodNotAllowed = (allow: string) => new Response(null, { status: 405, headers: { allow } });

/** CORS for the metadata and token endpoints (browser-based MCP clients); never for HTML pages or /mcp. */
function withCors(resp: Response): Response {
  const r = new Response(resp.body, resp);
  r.headers.set("access-control-allow-origin", "*");
  r.headers.set("access-control-allow-methods", "GET, POST, OPTIONS");
  r.headers.set("access-control-allow-headers", "content-type, mcp-protocol-version");
  return r;
}

async function bearerOk(ctx: Ctx, req: Request): Promise<boolean> {
  const auth = req.headers.get("authorization") ?? "";
  const m = /^Bearer ([A-Za-z0-9_-]{20,200})$/.exec(auth);
  if (!m) return false;
  return (await ctx.state.checkAccess(m[1]!)) !== undefined;
}

export async function handle(req: Request, env: Env, deps: Deps): Promise<Response> {
  let cfg;
  try {
    cfg = loadConfig(env);
  } catch (err) {
    deps.log({ event: "mcp", step: "config", outcome: "error", reason: err instanceof ConfigError ? err.message : "config" });
    return new Response("Server misconfigured", { status: 500 });
  }
  const url = new URL(req.url);
  // Only the configured origin is served (no workers.dev or other host reaching the same code).
  if (url.origin !== cfg.origin) return notFound();
  const ctx: Ctx = { cfg, state: stateClient(env.STATE), deps, ...(env.SHARES ? { shares: env.SHARES } : {}) };
  const path = url.pathname;
  const m = req.method;

  if (m === "OPTIONS" && (path.startsWith("/.well-known/") || path === "/token")) return withCors(new Response(null, { status: 204 }));

  switch (path) {
    case "/.well-known/oauth-protected-resource":
    case "/.well-known/oauth-protected-resource/mcp":
      return m === "GET" ? withCors(protectedResourceMetadata(ctx)) : methodNotAllowed("GET");
    case "/.well-known/oauth-authorization-server":
      return m === "GET" ? withCors(authorizationServerMetadata(ctx)) : methodNotAllowed("GET");
    case "/authorize":
      return m === "GET" ? authorize(ctx, req) : methodNotAllowed("GET");
    case "/github/callback":
      return m === "GET" ? githubCallback(ctx, req) : methodNotAllowed("GET");
    case "/consent":
      return m === "POST" ? consent(ctx, req) : methodNotAllowed("POST");
    case "/token":
      return m === "POST" ? withCors(await token(ctx, req)) : methodNotAllowed("POST");
    case "/signin":
      return m === "GET" ? signin(ctx, req) : methodNotAllowed("GET");
    case "/setup":
      if (m === "GET") return setupForm(ctx);
      return m === "POST" ? setupStart(ctx, req) : methodNotAllowed("GET, POST");
    case "/setup/finish":
      return m === "POST" ? setupFinish(ctx, req) : methodNotAllowed("POST");
    case "/admin/revoke-all":
      return m === "POST" ? admin(ctx, req, "revoke-all") : methodNotAllowed("POST");
    case "/admin/reopen-registration":
      return m === "POST" ? admin(ctx, req, "reopen-registration") : methodNotAllowed("POST");
    case "/mcp": {
      // MCP spec (transports, security warning): refuse a browser Origin that isn't allowlisted. Server-side
      // clients such as Claude's backend send no Origin and are allowed.
      const origin = req.headers.get("origin");
      if (origin !== null && !cfg.allowedOrigins.has(origin)) {
        deps.log({ event: "mcp", step: "origin", outcome: "refused" });
        return new Response("Forbidden origin", { status: 403 });
      }
      // Failed auth is limited per IP in isolate memory, answered before the Durable Object is touched.
      // Known client backends are exempt: every Claude user shares those IPs.
      const ip = clientIp(req);
      const trusted = isTrustedClient(cfg, ip);
      if (!trusted && unauthLimiter.exhausted(ip, deps.now())) {
        deps.log({ event: "mcp", step: "auth", outcome: "rate_limited" });
        return new Response("Too many requests", { status: 429, headers: { "retry-after": "60" } });
      }
      if (!(await bearerOk(ctx, req))) {
        if (!trusted) unauthLimiter.hit(ip, deps.now());
        return new Response(JSON.stringify({ error: "invalid_token" }), {
          status: 401,
          headers: {
            "content-type": "application/json",
            "www-authenticate": `Bearer resource_metadata="${cfg.origin}/.well-known/oauth-protected-resource", scope="factory:read"`,
          },
        });
      }
      return handleMcp(ctx, req);
    }
    case "/ship/confirm":
      // Cross-origin from the static ship page only (ADR-0025 §4); the ship page itself is never served here.
      if (m === "OPTIONS") return shipPreflight(ctx, req);
      return m === "POST" ? shipConfirm(ctx, req) : methodNotAllowed("POST, OPTIONS");
    case "/share/confirm":
      // The share page's passkey POST (ADR-0026 §3): the same origin and CORS rules as /ship/confirm.
      if (m === "OPTIONS") return shipPreflight(ctx, req, "share");
      return m === "POST" ? shareConfirm(ctx, req) : methodNotAllowed("POST, OPTIONS");
    // Push notifications (ADR-0031). Same-origin pages and POSTs only: no CORS anywhere here.
    case "/app":
      return new Response(null, { status: 308, headers: { location: "/app/", "cache-control": "no-store" } });
    case "/app/":
      return m === "GET" ? appPage(ctx) : methodNotAllowed("GET");
    case "/app/manifest.webmanifest":
      return m === "GET" ? appManifest() : methodNotAllowed("GET");
    case "/app/sw.js":
      return m === "GET" ? appServiceWorker() : methodNotAllowed("GET");
    case "/app/icon.svg":
      return m === "GET" ? appIcon() : methodNotAllowed("GET");
    case "/app/push/options":
      return m === "POST" ? pushOptions(ctx, req) : methodNotAllowed("POST");
    case "/app/push/register":
      return m === "POST" ? pushRegister(ctx, req) : methodNotAllowed("POST");
    case "/app/push/unregister":
      return m === "POST" ? pushUnregister(ctx, req) : methodNotAllowed("POST");
    case "/notify":
      return m === "POST" ? notifyIngest(ctx, req) : methodNotAllowed("POST");
    case "/admin/push-clear":
      return m === "POST" ? pushClear(ctx, req) : methodNotAllowed("POST");
    default:
      return notFound();
  }
}

interface ExecutionContextLike {
  waitUntil(p: Promise<unknown>): void;
}

/**
 * The outbound fetch: never follows a redirect, whatever the call site passed, so a token or the client secret is
 * never replayed to a Location. Callers get the 3xx back and treat it as a failure. ("manual", not "error": Workers
 * rejects "error" without a compatibility flag.)
 */
export function noRedirectFetch(base: FetchLike): FetchLike {
  return (input, init) => base(input, { ...init, redirect: "manual" });
}

/**
 * Any uncaught error becomes a fixed 500 (a page for browser GETs, JSON otherwise) instead of Cloudflare's 1101.
 * The structured log carries only the error's class name. console.error keeps the message in Workers logs, exactly
 * as an uncaught exception's would have been, so a failure is still diagnosable.
 */
export async function safeHandle(req: Request, env: Env, deps: Deps): Promise<Response> {
  try {
    return await handle(req, env, deps);
  } catch (err) {
    const name = err instanceof Error && /^[A-Za-z]{1,40}$/.test(err.name) ? err.name : "unknown";
    deps.log({ event: "unhandled", outcome: "error", reason: name });
    console.error(err);
    const path = new URL(req.url).pathname;
    const browserPage = req.method === "GET" && !path.startsWith("/mcp") && !path.startsWith("/.well-known/");
    return browserPage
      ? errorPage("Something went wrong", "The server hit an unexpected error. Try again; if it keeps happening, tell Claude.", 500)
      : json({ error: "server_error" }, 500);
  }
}

/** The production deps. Exported so tests pin the wiring (redirects refused) without a live network. */
export function productionDeps(ctx: ExecutionContextLike, base: FetchLike = (i, init) => fetch(i, init)): Deps {
  return { fetch: noRedirectFetch(base), now: Date.now, log: defaultLog, waitUntil: (p) => ctx.waitUntil(p) };
}

export default {
  fetch(req: Request, env: Env, ctx: ExecutionContextLike): Promise<Response> {
    return safeHandle(req, env, productionDeps(ctx));
  },
};
