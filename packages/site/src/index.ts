// The public landing page Worker at globalhost.ai: a static page that says what globalhost is, written to be read by
// people, search engines and answer engines alike, plus one endpoint for its contact form.
//
//   any other host, or http   301 to https://globalhost.ai (www.globalhost.ai is routed here only to be redirected)
//   GET|POST /api/contact     the contact form (src/contact.ts)
//   GET /api/health           {"commit":"<sha>"}: the commit this deploy was built from (the release observer reads it)
//   GET /                     index.html, or index.md when the client asks for text/markdown and not text/html
//   GET anything else         the static files (Workers assets), with the headers from src/headers.ts
import { handleContact, type ContactEnv, type Deps as ContactDeps } from "./contact.js";
import { HOST, ORIGIN, json, withHeaders, type CacheKind } from "./headers.js";

/** The subset of the Workers assets binding this Worker uses. */
export interface AssetsLike {
  fetch(request: Request): Promise<Response>;
}

export interface Env extends ContactEnv {
  ASSETS: AssetsLike;
  /** The commit this deploy was built from; the release job sets it (`wrangler deploy --var`). Unset on a hand deploy. */
  GLOBALHOST_RELEASE_COMMIT?: string;
}

export type Deps = ContactDeps;

export const CONTACT_PATH = "/api/contact";
/** The factory's health contract (ADR-0022 §10, ADR-0035): `200 {"commit":"<40-hex sha>"}` and nothing else. */
export const HEALTH_PATH = "/api/health";
const COMMIT = /^[0-9a-f]{40}$/;
/** The page as Markdown, for agents and answer engines that prefer it to HTML. */
export const MARKDOWN_PATH = "/index.md";
// Text copies of the page. Each names the page as its canonical URL, so a search engine credits the page, not the copy.
const COPIES = new Set([MARKDOWN_PATH, "/llms.txt"]);
const CANONICAL_LINK = `<${ORIGIN}/>; rel="canonical"`;

/** True when the client lists text/markdown and doesn't list text/html (a browser always lists text/html). */
export function wantsMarkdown(accept: string | null): boolean {
  const types = (accept ?? "")
    .toLowerCase()
    .split(",")
    .map((t) => t.split(";").map((p) => p.trim()))
    // `q=0` means "not this type".
    .filter(([, ...params]) => !params.some((p) => /^q=0(\.0*)?$/.test(p)))
    .map(([type]) => type);
  return types.includes("text/markdown") && !types.includes("text/html");
}

export async function handle(request: Request, env: Env, deps: Deps): Promise<Response> {
  const url = new URL(request.url);
  if (url.hostname !== HOST || url.protocol !== "https:") {
    // The target's origin is fixed; only the path and query carry over.
    return withHeaders(new Response(null, { status: 301, headers: { location: `${ORIGIN}${url.pathname}${url.search}` } }), "asset");
  }
  if (url.pathname === CONTACT_PATH) return handleContact(request, env, deps);
  if (url.pathname === HEALTH_PATH && (request.method === "GET" || request.method === "HEAD")) {
    const commit = env.GLOBALHOST_RELEASE_COMMIT;
    // A deploy that wasn't made by the release job has no commit to report, and must not look like one that was.
    return typeof commit === "string" && COMMIT.test(commit) ? json({ commit }, 200) : json({ error: "unknown" }, 503);
  }
  if (url.pathname.startsWith("/api/")) return withHeaders(new Response("Not found\n", { status: 404 }), "no-store", { "x-robots-tag": "noindex" });
  if (request.method !== "GET" && request.method !== "HEAD") {
    return withHeaders(new Response("Method not allowed\n", { status: 405, headers: { allow: "GET, HEAD" } }), "no-store");
  }

  const home = url.pathname === "/";
  const markdown = home && wantsMarkdown(request.headers.get("accept"));
  const target = markdown ? new Request(new URL(MARKDOWN_PATH, url), { method: request.method, headers: request.headers }) : request;
  const resp = await env.ASSETS.fetch(target);

  // Decided from the path, not the response: a 304 may carry no content type, and its headers replace the stored page's.
  const page = home || url.pathname.endsWith(".html") || !/\.[a-z0-9]+$/i.test(url.pathname);
  const cache: CacheKind = resp.status === 404 ? "missing" : resp.status >= 400 ? "no-store" : page ? "page" : "asset";
  const extra: Record<string, string> = {};
  if (home) {
    extra.vary = "Accept";
    if (!markdown) extra.link = `<${MARKDOWN_PATH}>; rel="alternate"; type="text/markdown"`;
  }
  if (markdown || COPIES.has(url.pathname)) extra.link = CANONICAL_LINK;
  return withHeaders(resp, cache, extra);
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handle(request, env, {
      fetch: (input, init) => fetch(input, init),
      log: (e) => console.log(JSON.stringify(e)),
    });
  },
};
