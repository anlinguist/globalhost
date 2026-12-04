// The app Worker's side of G.Host chat (ADR-0024): `/api/ghost/*` is forwarded to the globalhost-ghost Cloud Run
// service, after the Worker's own Access check. Off unless GHOST_CHAT is "on" and GHOST_BACKEND_URL names the
// service: until then every /api/ghost/* answers 404, as any unknown /api path does.
//
// The browser still talks only to app.globalhost.ai (CSP connect-src 'self'). The backend checks the Access JWT, the
// owner's email and the Origin itself (it is reachable from the internet), so the Worker forwards exactly those request
// headers, the JSON body and the backend's one OAuth flow cookie, and nothing else: no other cookie, no client IP.
// Back to the browser go the status, the content type, that one cookie, a redirect into the app, and the body as a
// stream (chat answers are server-sent events).
//
// History and attachments (ADR-0024, amendment 2026-12-04): GET and DELETE on `conversations/<id>`, GET on
// `attachments/<id>`. Only `POST /api/ghost/attachments` may carry a bigger body (the largest type, a 10 MB PDF, plus a
// little): it must declare its length, is streamed through a byte counter rather than buffered, and brings its
// `X-Filename`. Every other body stays at 32 KB. An attachment's bytes come back with its type, its
// Content-Disposition and a sandboxing CSP, never as something the app's origin would render.
import { withSecurityHeaders } from "./headers.js";
import type { FetchLike } from "./util.js";

export const GHOST_PREFIX = "/api/ghost/";
export const GHOST_FLOW_COOKIE = "__Host-ghost-agent-flow";
const MAX_BODY = 32 * 1024;
/** The backend's largest attachment (a 10 MB PDF) plus a little. */
export const MAX_ATTACHMENT_BODY = 10 * 1024 * 1024 + 16 * 1024;
const ATTACHMENTS_PATH = "/api/ghost/attachments";
const FORWARD = ["cf-access-jwt-assertion", "origin", "sec-fetch-site", "content-type", "accept"] as const;
const BACKEND = /^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)*\.run\.app$/;
/** Fixed routes, or one conversation or attachment by its 24-character id. */
const PATH = /^\/api\/ghost\/(?:[a-z/]{1,40}|conversations\/[A-Za-z0-9_-]{24}|attachments\/[A-Za-z0-9_-]{24})$/;
const ATTACHMENT_GET = /^\/api\/ghost\/attachments\/[A-Za-z0-9_-]{24}$/;
const RESPONSE_TYPE = /^(application\/json|text\/event-stream|image\/(png|jpeg|webp|gif)|application\/pdf|(text\/(plain|markdown|csv)|application\/json); charset=utf-8)(;|$)/i;
const DISPOSITION = /^(inline|attachment); filename="[\x20-\x7e]{1,100}"; filename\*=UTF-8''[A-Za-z0-9%._~!'()*-]{1,400}$/;
const ATTACHMENT_CSP = "default-src 'none'; sandbox; frame-ancestors 'none'";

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

/** Passes bytes through until more than `max` have gone by, then errors the stream (and so the upload). */
export function byteCap(max: number): TransformStream<Uint8Array, Uint8Array> {
  let seen = 0;
  return new TransformStream({
    transform(chunk, controller) {
      seen += chunk.byteLength;
      if (seen > max) controller.error(new Error("too large"));
      else controller.enqueue(chunk);
    },
  });
}

/** Forwards one /api/ghost/* request. The caller has already verified the Access JWT. */
export async function proxyGhost(req: Request, url: URL, env: GhostEnv, fetchImpl: FetchLike): Promise<Response> {
  const backend = ghostBackend(env);
  if (!backend) return notFound();
  if (req.method !== "GET" && req.method !== "POST" && req.method !== "DELETE") return withSecurityHeaders(new Response(null, { status: 405, headers: { allow: "GET, POST, DELETE" } }));
  if (!PATH.test(url.pathname)) return notFound();

  const headers = new Headers();
  for (const h of FORWARD) {
    const v = req.headers.get(h);
    if (v !== null) headers.set(h, v);
  }
  const cookie = flowCookieOnly(req.headers.get("cookie"));
  if (cookie) headers.set("cookie", cookie);

  let body: ArrayBuffer | ReadableStream<Uint8Array> | undefined;
  if (req.method === "POST" && url.pathname === ATTACHMENTS_PATH) {
    // The declared length first (a browser sends it for a File or Blob), then a counter on the stream itself.
    const declared = Number(req.headers.get("content-length") ?? "NaN");
    if (!Number.isInteger(declared) || declared < 0) return withSecurityHeaders(new Response("Length required", { status: 411 }));
    if (declared > MAX_ATTACHMENT_BODY) return withSecurityHeaders(new Response("Too large", { status: 413 }));
    const name = req.headers.get("x-filename");
    if (name !== null && /^[\x20-\x7e]{1,1024}$/.test(name)) headers.set("x-filename", name);
    body = (req.body ?? new ReadableStream<Uint8Array>({ start: (c) => c.close() })).pipeThrough(byteCap(MAX_ATTACHMENT_BODY));
  } else if (req.method === "POST") {
    const declared = Number(req.headers.get("content-length") ?? "0");
    if (declared > MAX_BODY) return withSecurityHeaders(new Response("Too large", { status: 413 }));
    const buf = await req.arrayBuffer();
    if (buf.byteLength > MAX_BODY) return withSecurityHeaders(new Response("Too large", { status: 413 }));
    body = buf;
  }

  let upstream: Response;
  try {
    const init: RequestInit & { duplex?: "half" } = { method: req.method, headers, redirect: "manual" };
    // A streamed request body needs half-duplex where fetch follows the standard; the Workers runtime ignores it.
    if (body instanceof ReadableStream) Object.assign(init, { body, duplex: "half" });
    else if (body) init.body = body;
    upstream = await fetchImpl(`${backend}${url.pathname}${url.search}`, init);
  } catch {
    return withSecurityHeaders(new Response(JSON.stringify({ error: "upstream" }), { status: 502, headers: { "content-type": "application/json; charset=utf-8" } }));
  }

  const out = new Headers();
  const type = upstream.headers.get("content-type");
  if (type && RESPONSE_TYPE.test(type)) out.set("content-type", type);
  const disposition = upstream.headers.get("content-disposition");
  if (disposition && DISPOSITION.test(disposition)) out.set("content-disposition", disposition);
  // An attachment is never served without one: anything the check refuses becomes a plain download.
  else if (req.method === "GET" && ATTACHMENT_GET.test(url.pathname)) out.set("content-disposition", 'attachment; filename="file"');
  const setCookie = upstream.headers.get("set-cookie");
  if (setCookie && setCookie.startsWith(`${GHOST_FLOW_COOKIE}=`) && !setCookie.includes(",")) out.set("set-cookie", setCookie);
  const location = upstream.headers.get("location");
  if (location && /^\/#\/chat(\?connect=[a-z_]{1,20})?$/.test(location)) out.set("location", location);
  const resp = withSecurityHeaders(new Response(upstream.status === 204 ? null : upstream.body, { status: upstream.status, headers: out }));
  // An attachment opened on its own renders nothing active: sandboxed, and downloaded unless it is an image.
  if (req.method === "GET" && ATTACHMENT_GET.test(url.pathname)) resp.headers.set("content-security-policy", ATTACHMENT_CSP);
  return resp;
}
