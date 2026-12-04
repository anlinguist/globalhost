// The app Worker's side of G.Host chat (ADR-0024): `/api/ghost/*` is forwarded to the globalhost-ghost Cloud Run
// service, after the Worker's own Access check. Off unless GHOST_CHAT is "on" and GHOST_BACKEND_URL names the
// service: until then every /api/ghost/* answers 404, as any unknown /api path does.
//
// The browser still talks only to app.globalhost.ai (CSP connect-src 'self'). The backend checks the Access JWT, the
// owner's email and the Origin itself (it is reachable from the internet), so the Worker forwards exactly those request
// headers, the JSON body and the backend's one OAuth flow cookie, and nothing else: no other cookie, no client IP.
// Back to the browser go the status, the content type, that one cookie, a redirect into the app, and the body as a
// stream (chat answers are server-sent events).
import { withSecurityHeaders } from "./headers.js";
import type { FetchLike } from "./util.js";

export const GHOST_PREFIX = "/api/ghost/";
export const GHOST_FLOW_COOKIE = "__Host-ghost-agent-flow";
const MAX_BODY = 32 * 1024;
const FORWARD = ["cf-access-jwt-assertion", "origin", "sec-fetch-site", "content-type", "accept"] as const;
const BACKEND = /^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)*\.run\.app$/;

export interface GhostEnv {
  /** "on" turns G.Host chat on. Anything else, or unset: off. */
  GHOST_CHAT?: string;
  /** The globalhost-ghost service URL (Pulumi output `ghostServiceUrl`), an https *.run.app origin. */
  GHOST_BACKEND_URL?: string;
}

/** The backend's origin when chat is on and configured; null otherwise. */
export function ghostBackend(env: GhostEnv): string | null {
  if (env.GHOST_CHAT !== "on") return null;
  const url = env.GHOST_BACKEND_URL ?? "";
  return BACKEND.test(url) ? url : null;
}

const notFound = () => withSecurityHeaders(new Response("Not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } }));

function flowCookieOnly(cookieHeader: string | null): string | null {
  for (const part of (cookieHeader ?? "").split(";")) {
    const p = part.trim();
    if (p.startsWith(`${GHOST_FLOW_COOKIE}=`) && /^[A-Za-z0-9_-]{1,64}$/.test(p.slice(GHOST_FLOW_COOKIE.length + 1))) return p;
  }
  return null;
}

/** Forwards one /api/ghost/* request. The caller has already verified the Access JWT. */
export async function proxyGhost(req: Request, url: URL, env: GhostEnv, fetchImpl: FetchLike): Promise<Response> {
  const backend = ghostBackend(env);
  if (!backend) return notFound();
  if (req.method !== "GET" && req.method !== "POST") return withSecurityHeaders(new Response(null, { status: 405, headers: { allow: "GET, POST" } }));
  if (!/^\/api\/ghost\/[a-z/]{1,40}$/.test(url.pathname)) return notFound();

  const headers = new Headers();
  for (const h of FORWARD) {
    const v = req.headers.get(h);
    if (v !== null) headers.set(h, v);
  }
  const cookie = flowCookieOnly(req.headers.get("cookie"));
  if (cookie) headers.set("cookie", cookie);

  let body: ArrayBuffer | undefined;
  if (req.method === "POST") {
    const declared = Number(req.headers.get("content-length") ?? "0");
    if (declared > MAX_BODY) return withSecurityHeaders(new Response("Too large", { status: 413 }));
    body = await req.arrayBuffer();
    if (body.byteLength > MAX_BODY) return withSecurityHeaders(new Response("Too large", { status: 413 }));
  }

  let upstream: Response;
  try {
    upstream = await fetchImpl(`${backend}${url.pathname}${url.search}`, { method: req.method, headers, ...(body ? { body } : {}), redirect: "manual" });
  } catch {
    return withSecurityHeaders(new Response(JSON.stringify({ error: "upstream" }), { status: 502, headers: { "content-type": "application/json; charset=utf-8" } }));
  }

  const out = new Headers();
  const type = upstream.headers.get("content-type");
  if (type && /^(application\/json|text\/event-stream)(;|$)/i.test(type)) out.set("content-type", type);
  const setCookie = upstream.headers.get("set-cookie");
  if (setCookie && setCookie.startsWith(`${GHOST_FLOW_COOKIE}=`) && !setCookie.includes(",")) out.set("set-cookie", setCookie);
  const location = upstream.headers.get("location");
  if (location && /^\/#\/chat(\?connect=[a-z_]{1,20})?$/.test(location)) out.set("location", location);
  return withSecurityHeaders(new Response(upstream.body, { status: upstream.status, headers: out }));
}
