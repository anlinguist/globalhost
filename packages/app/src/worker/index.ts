// The G.Host app Worker at app.globalhost.ai (ADR-0030): serves the PWA shell behind Cloudflare Access and holds the
// app's MCP grant, so the browser only ever talks to this origin.
//
//   every request        Access JWT for this application's AUD and the owner's email, else 403
//   GET  /api/session    whether the app holds a live grant
//   POST /api/connect    starts the OAuth flow (PKCE, state bound to a browser cookie); returns the MCP authorize URL
//   GET  /oauth/callback redeems the code from the MCP server's consent page
//   POST /api/disconnect forgets the grant, and revokes it at the MCP server (best-effort)
//   POST /api/tool       one allowlisted tools/call through the grant
//   GET  /api/push/key          whether push is on, and the VAPID public key (from the MCP server, ADR-0031)
//   POST /api/push/subscribe    relays this device's push subscription to the MCP server with the grant
//   POST /api/push/unsubscribe  relays forgetting this device
//   GET  /api/ghost/shot/<repo-id>/<pr>/<sha12>/<file>  a briefing's preview screenshot (src/worker/shots.ts)
//   GET  anything else   the static shell (Workers assets), with the strict headers
//
// Push notifications (ADR-0031 §6): the MCP Worker sends them and keeps the devices; this Worker only relays the owner's
// subscription to it over the grant, so registering a device needs Access, the app's own origin and a live grant (the
// owner's GitHub sign-in and consent passkey). The service worker's push handlers are in src/sw/sw.ts.
import { z } from "zod";
import { verifyAccess } from "./access.js";
import { ConfigError, loadConfig, CALLBACK_PATH, type Config, type Env } from "./config.js";
import {
  GrantLogic,
  isAppTool,
  type CallbackOutcome,
  type CallOutcome,
  type PushOp,
  type PushOutcome,
  type SessionInfo,
  type StorageLike,
} from "./grant.js";
import { GHOST_PREFIX, ghostBackend, proxyGhost } from "./ghost-proxy.js";
import { SHOT_PREFIX, serveShot } from "./shots.js";
import { json, page, withSecurityHeaders } from "./headers.js";
import { defaultLog, getCookie, randomToken, readBody, sha256b64url, type FetchLike, type LogEntry } from "./util.js";

export type { Env } from "./config.js";

/** Binds an OAuth flow to the browser that started it. `__Host-`: Secure, Path=/, no Domain, so no sibling can set it. */
export const FLOW_COOKIE = "__Host-ghost-flow";
const MAX_TOOL_BODY = 16 * 1024;
const MAX_PUSH_BODY = 4 * 1024;

/**
 * A push subscription as the browser's PushSubscription.toJSON() gives it, checked for shape before it's relayed: an
 * https endpoint and a base64url P-256 key (65 bytes) and auth secret (16 bytes). The MCP server, which POSTs to the
 * endpoint, checks it again against its allowlist of push services and that the key is a point on the curve.
 */
export const PushSubscriptionShape = z.strictObject({
  endpoint: z.string().max(1000).regex(/^https:\/\/[a-z0-9.-]{1,253}\/[\x21-\x7e]{0,700}$/),
  keys: z.strictObject({
    p256dh: z.string().regex(/^[A-Za-z0-9_-]{87}=*$/),
    auth: z.string().regex(/^[A-Za-z0-9_-]{22}=*$/),
  }),
});

export interface Deps {
  /** Public fetch (the Access certs). */
  fetch: FetchLike;
  now: () => number;
  log: (e: LogEntry) => void;
}

// ---- the Durable Object ---------------------------------------------------------------------------------------------

type Op =
  | { op: "connect"; browserHash: string }
  | { op: "callback"; state: string; code: string; iss: string | null; browserHash: string }
  | { op: "session" }
  | { op: "disconnect" }
  | { op: "call"; name: string; args: Record<string, unknown> }
  | { op: "push"; push: PushOp; body: Record<string, unknown> };

/** The MCP fetch the Durable Object uses: the service binding when bound, else the public origin. Never follows redirects. */
export function mcpFetcher(env: Env, base: FetchLike = (u, i) => fetch(u, i)): FetchLike {
  const binding = env.MCP;
  if (binding) return (u, i) => binding.fetch(new Request(u, { ...i, redirect: "manual" }));
  return (u, i) => base(u, { ...i, redirect: "manual" });
}

/**
 * The single, global Durable Object (`idFromName("owner")`) that holds the grant. Reachable only through the Worker's
 * `STATE` binding. Written against the plain fetch interface (no `cloudflare:workers` import) so it runs under vitest.
 */
export class AppState {
  private logic: GrantLogic | undefined;

  constructor(
    private readonly ctx: { storage: StorageLike },
    private readonly env: Env,
    private readonly deps: { mcpFetch?: FetchLike; now?: () => number; log?: (e: LogEntry) => void } = {},
  ) {}

  private get grant(): GrantLogic {
    this.logic ??= new GrantLogic(this.ctx.storage, loadConfig(this.env), {
      mcpFetch: this.deps.mcpFetch ?? mcpFetcher(this.env),
      now: this.deps.now ?? Date.now,
      log: this.deps.log ?? defaultLog,
    });
    return this.logic;
  }

  async fetch(req: Request): Promise<Response> {
    if (req.method !== "POST") return new Response(null, { status: 405 });
    let op: Op;
    try {
      op = (await req.json()) as Op;
    } catch {
      return new Response(null, { status: 400 });
    }
    let result: unknown;
    switch (op.op) {
      case "connect":
        result = await this.grant.connect(op.browserHash);
        break;
      case "callback":
        result = await this.grant.callback(op);
        break;
      case "session":
        result = await this.grant.session();
        break;
      case "disconnect":
        result = await this.grant.disconnect();
        break;
      case "call":
        result = await this.grant.call(op.name, op.args);
        break;
      case "push":
        result = await this.grant.push(op.push, op.body);
        break;
      default:
        return new Response(null, { status: 400 });
    }
    return new Response(JSON.stringify(result), { headers: { "content-type": "application/json" } });
  }
}

async function state<T>(env: Env, op: Op): Promise<T> {
  const stub = env.STATE.get(env.STATE.idFromName("owner"));
  const resp = await stub.fetch(new Request("https://state.internal/op", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(op) }));
  if (!resp.ok) throw new Error(`state ${op.op}: HTTP ${resp.status}`);
  return (await resp.json()) as T;
}

// ---- the Worker -----------------------------------------------------------------------------------------------------

/** A same-origin request from the app's own page. Cross-site requests (CSRF) and other origins are refused. */
export function sameOrigin(cfg: Config, req: Request): boolean {
  if (req.headers.get("origin") !== cfg.appOrigin) return false;
  const site = req.headers.get("sec-fetch-site");
  return site === null || site === "same-origin";
}

const flowCookie = (value: string, maxAge: number) =>
  `${FLOW_COOKIE}=${value}; Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Lax`;

const forbidden = () => withSecurityHeaders(new Response("Forbidden", { status: 403, headers: { "content-type": "text/plain; charset=utf-8" } }));
const notFound = () => withSecurityHeaders(new Response("Not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } }));
const methodNotAllowed = (allow: string) => withSecurityHeaders(new Response(null, { status: 405, headers: { allow } }));

/** What the browser gets back from /api/tool: the tool's text, or why there is none. */
function toolResponse(o: CallOutcome): Response {
  switch (o.kind) {
    case "ok":
      return json({ ok: true, text: o.text, isError: o.isError, ...(o.structured ? { structured: o.structured } : {}) });
    case "not_connected":
      return json({ ok: false, error: "not_connected", reason: o.reason }, 401);
    case "upstream":
      return json({ ok: false, error: "upstream", ...(o.status !== undefined ? { status: o.status } : {}) }, 502);
  }
}

/** What the browser gets back from /api/push/*: a code it maps to its own text. */
function pushResponse(o: PushOutcome, op: PushOp): Response {
  if (o.kind === "not_connected") return json({ ok: false, error: "not_connected", reason: o.reason }, 401);
  if (o.kind === "upstream") return json({ ok: false, error: "upstream", ...(o.status !== undefined ? { status: o.status } : {}) }, 502);
  const a = o.answer;
  if (a.ok && op === "key") return json({ ok: true, enabled: a.enabled === true, vapidPublicKey: a.enabled === true ? (a.vapidPublicKey ?? null) : null });
  if (a.ok && (a.code === "subscribed" || a.code === "test_failed" || a.code === "unsubscribed")) return json({ ok: true, code: a.code });
  if (a.code === "disabled") return json({ ok: false, error: "disabled" }, 503);
  if (a.code === "bad_subscription" || a.code === "bad_key") return json({ ok: false, error: "bad_subscription" }, 400);
  // forbidden_client, browser, anything else: the MCP server's configuration, not the owner's doing.
  return json({ ok: false, error: "upstream", status: o.status }, 502);
}

/** A same-origin JSON POST body of at most `max` bytes, parsed; or the response that refuses it. */
async function jsonBody(cfg: Config, req: Request, max: number): Promise<{ body: unknown } | { refuse: Response }> {
  if (!sameOrigin(cfg, req)) return { refuse: forbidden() };
  if (!(req.headers.get("content-type") ?? "").startsWith("application/json")) return { refuse: json({ ok: false, error: "bad_request" }, 415) };
  const text = await readBody(req, max);
  if (text === undefined) return { refuse: json({ ok: false, error: "bad_request" }, 413) };
  try {
    return { body: JSON.parse(text) };
  } catch {
    return { refuse: json({ ok: false, error: "bad_request" }, 400) };
  }
}

const CALLBACK_TEXT: Record<Exclude<CallbackOutcome, { ok: true }>["reason"], string> = {
  bad_state: "This connection link was already used or isn't one this app started. Connect again from the app.",
  expired: "This connection took longer than 10 minutes. Connect again from the app.",
  browser: "This connection was started in another browser or app window. Connect again from here.",
  issuer: "The answer didn't come from the globalhost MCP server. Nothing was connected.",
  exchange: "The MCP server didn't accept the connection. Connect again from the app.",
};

export async function handle(req: Request, env: Env, deps: Deps): Promise<Response> {
  let cfg: Config;
  try {
    cfg = loadConfig(env);
  } catch (err) {
    deps.log({ event: "app", step: "config", outcome: "error", reason: err instanceof ConfigError ? err.message : "config" });
    return withSecurityHeaders(new Response("Server misconfigured", { status: 500 }));
  }
  const url = new URL(req.url);
  // Only the configured origin is served: no workers.dev or other host reaching the same code.
  if (url.origin !== cfg.appOrigin) return notFound();

  const verdict = await verifyAccess(req.headers.get("cf-access-jwt-assertion"), {
    team: cfg.team,
    aud: cfg.aud,
    owners: cfg.owners,
    now: Math.floor(deps.now() / 1000),
    fetchImpl: deps.fetch,
  });
  if (!verdict.ok) {
    deps.log({ event: "app", step: "access", outcome: "refused", reason: verdict.reason });
    return forbidden();
  }

  const path = url.pathname;
  const m = req.method;
  switch (path) {
    case "/api/session": {
      if (m !== "GET") return methodNotAllowed("GET");
      return json(await state<SessionInfo>(env, { op: "session" }));
    }
    case "/api/connect": {
      if (m !== "POST") return methodNotAllowed("POST");
      if (!sameOrigin(cfg, req)) return forbidden();
      const nonce = randomToken(24);
      const r = await state<{ authorizeUrl: string }>(env, { op: "connect", browserHash: await sha256b64url(nonce) });
      return json({ authorizeUrl: r.authorizeUrl }, 200, { "set-cookie": flowCookie(nonce, 600) });
    }
    case CALLBACK_PATH: {
      if (m !== "GET") return methodNotAllowed("GET");
      const q = url.searchParams;
      const clear = flowCookie("", 0);
      if (q.has("error")) {
        // The MCP server's own refusals are shown on its pages; anything that reaches here is fixed text.
        const r = page("Not connected", "The connection was cancelled or refused. Connect again from the app.", 400);
        r.headers.append("set-cookie", clear);
        return r;
      }
      const nonce = getCookie(req, FLOW_COOKIE);
      const st = q.get("state") ?? "";
      const code = q.get("code") ?? "";
      const outcome: CallbackOutcome =
        nonce && /^[A-Za-z0-9_-]{32}$/.test(nonce)
          ? await state<CallbackOutcome>(env, { op: "callback", state: st, code, iss: q.get("iss"), browserHash: await sha256b64url(nonce) })
          : { ok: false, reason: "browser" };
      if (!outcome.ok) {
        deps.log({ event: "app", step: "callback", outcome: "refused", reason: outcome.reason });
        const r = page("Not connected", CALLBACK_TEXT[outcome.reason], 400);
        r.headers.append("set-cookie", clear);
        return r;
      }
      return withSecurityHeaders(new Response(null, { status: 303, headers: { location: "/#/inbox", "set-cookie": clear } }));
    }
    case "/api/disconnect": {
      if (m !== "POST") return methodNotAllowed("POST");
      if (!sameOrigin(cfg, req)) return forbidden();
      // The grant is forgotten here before the MCP server is asked; `revoked` says whether the server confirmed.
      const { revoked } = await state<{ revoked: boolean }>(env, { op: "disconnect" });
      return json({ ok: true, revoked });
    }
    case "/api/tool": {
      if (m !== "POST") return methodNotAllowed("POST");
      if (!sameOrigin(cfg, req)) return forbidden();
      if (!(req.headers.get("content-type") ?? "").startsWith("application/json")) return json({ ok: false, error: "bad_request" }, 415);
      const text = await readBody(req, MAX_TOOL_BODY);
      if (text === undefined) return json({ ok: false, error: "bad_request" }, 413);
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        return json({ ok: false, error: "bad_request" }, 400);
      }
      if (typeof body !== "object" || body === null || Array.isArray(body)) return json({ ok: false, error: "bad_request" }, 400);
      const { name, arguments: args } = body as { name?: unknown; arguments?: unknown };
      if (!isAppTool(name)) {
        deps.log({ event: "app", step: "tool", outcome: "refused", reason: "not_allowed" });
        // 400, not 403: the client reads a 403 as "the Access session has ended".
        return json({ ok: false, error: "tool_not_allowed" }, 400);
      }
      if (args !== undefined && (typeof args !== "object" || args === null || Array.isArray(args))) return json({ ok: false, error: "bad_request" }, 400);
      return toolResponse(await state<CallOutcome>(env, { op: "call", name, args: (args ?? {}) as Record<string, unknown> }));
    }
    case "/api/push/key": {
      if (m !== "GET") return methodNotAllowed("GET");
      return pushResponse(await state<PushOutcome>(env, { op: "push", push: "key", body: {} }), "key");
    }
    case "/api/push/subscribe": {
      if (m !== "POST") return methodNotAllowed("POST");
      const b = await jsonBody(cfg, req, MAX_PUSH_BODY);
      if ("refuse" in b) return b.refuse;
      const parsed = z.strictObject({ subscription: PushSubscriptionShape }).safeParse(b.body);
      if (!parsed.success) {
        // Refused here, before anything is relayed.
        deps.log({ event: "push", step: "subscribe", outcome: "refused", reason: "bad_subscription" });
        return json({ ok: false, error: "bad_subscription" }, 400);
      }
      return pushResponse(await state<PushOutcome>(env, { op: "push", push: "subscribe", body: { subscription: parsed.data.subscription } }), "subscribe");
    }
    case "/api/push/unsubscribe": {
      if (m !== "POST") return methodNotAllowed("POST");
      const b = await jsonBody(cfg, req, MAX_PUSH_BODY);
      if ("refuse" in b) return b.refuse;
      const parsed = z.strictObject({ endpoint: PushSubscriptionShape.shape.endpoint }).safeParse(b.body);
      if (!parsed.success) return json({ ok: false, error: "bad_subscription" }, 400);
      return pushResponse(await state<PushOutcome>(env, { op: "push", push: "unsubscribe", body: { endpoint: parsed.data.endpoint } }), "unsubscribe");
    }
  }
  // A briefing's preview screenshot, from the product's screenshot bucket (only while G.Host chat is on).
  if (path.startsWith(SHOT_PREFIX)) return ghostBackend(env) ? serveShot(req, url, env, deps.fetch) : notFound();
  // G.Host chat (ADR-0024): forwarded to globalhost-ghost when GHOST_CHAT is on; 404 otherwise.
  if (path.startsWith(GHOST_PREFIX)) return proxyGhost(req, url, env, deps.fetch);
  if (path.startsWith("/api/") || path.startsWith("/oauth/")) return notFound();
  if (m !== "GET" && m !== "HEAD") return methodNotAllowed("GET, HEAD");
  if (!env.ASSETS) return notFound();
  const asset = await env.ASSETS.fetch(new Request(url.toString(), { method: m, headers: { accept: req.headers.get("accept") ?? "*/*" } }));
  // The shell and its code revalidate (the service worker keeps the offline copy); nothing else is cached.
  return withSecurityHeaders(asset, asset.ok ? "revalidate" : "no-store");
}

/** Any uncaught error becomes a fixed 500 (no stack or message to the browser). */
export async function safeHandle(req: Request, env: Env, deps: Deps): Promise<Response> {
  try {
    return await handle(req, env, deps);
  } catch (err) {
    const name = err instanceof Error && /^[A-Za-z]{1,40}$/.test(err.name) ? err.name : "unknown";
    deps.log({ event: "unhandled", outcome: "error", reason: name });
    return json({ ok: false, error: "server_error" }, 500);
  }
}

export default {
  fetch(req: Request, env: Env): Promise<Response> {
    return safeHandle(req, env, { fetch: (u, i) => fetch(u, { ...i, redirect: "manual" }), now: Date.now, log: defaultLog });
  },
};
