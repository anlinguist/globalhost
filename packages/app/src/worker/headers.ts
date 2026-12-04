// Response headers for everything app.globalhost.ai serves (ADR-0030 §5): a strict CSP with Trusted Types, no framing,
// no third-party anything, and a Permissions-Policy that turns WebAuthn off on this origin, so no passkey ceremony
// can ever run inside the app (ship and share are confirmed on ship.globalhost.ai, ADR-0025 §4, ADR-0026 §3).

/** The only Trusted Types policy the app creates: it lets `navigator.serviceWorker.register` take exactly "/sw.js". */
export const TT_POLICY = "ghost-sw";

/**
 * The Content-Security-Policy, as a list of directives (joined with "; "). Everything is same-origin: scripts are the
 * app's own modules, `connect-src 'self'` is the app Worker's `/api` only (the Worker talks to the MCP server, never
 * the browser), and nothing can frame the app or be framed by it.
 */
export const CSP_DIRECTIVES: readonly string[] = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  // blob: only for previews of the owner's own files in the composer and in messages just sent (ADR-0030 amendment
  // 2026-12-04, attachments). Images only: scripts, styles, frames and connections stay 'self' or none.
  "img-src 'self' blob:",
  "connect-src 'self'",
  "manifest-src 'self'",
  "worker-src 'self'",
  "frame-src 'none'",
  "frame-ancestors 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "object-src 'none'",
  "require-trusted-types-for 'script'",
  `trusted-types ${TT_POLICY}`,
  "upgrade-insecure-requests",
];

export const CSP = CSP_DIRECTIVES.join("; ");

/**
 * Browser features the app never uses. `publickey-credentials-get=()` and `-create=()` disable WebAuthn here, so the
 * app can't prompt for any passkey: the ship passkey lives on ship.globalhost.ai and the consent passkey on
 * mcp.globalhost.ai, each reached by a top-level navigation.
 */
export const PERMISSIONS_POLICY = [
  "publickey-credentials-get=()",
  "publickey-credentials-create=()",
  "camera=()",
  "microphone=()",
  "geolocation=()",
  "payment=()",
  "usb=()",
  "serial=()",
  "bluetooth=()",
  "display-capture=()",
].join(", ");

export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "content-security-policy": CSP,
  "permissions-policy": PERMISSIONS_POLICY,
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "x-frame-options": "DENY",
  "strict-transport-security": "max-age=31536000; includeSubDomains",
};

/** How a response may be cached: `no-store` for anything with owner data or per-request state. */
export type CacheKind = "no-store" | "revalidate";

/** A copy of `resp` with the security headers and the cache policy set (existing values are replaced). */
export function withSecurityHeaders(resp: Response, cache: CacheKind = "no-store"): Response {
  const r = new Response(resp.body, resp);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) r.headers.set(k, v);
  r.headers.set("cache-control", cache === "no-store" ? "no-store" : "no-cache");
  // Static assets come from the Workers assets binding; nothing they say about framing or scripts is kept.
  r.headers.delete("access-control-allow-origin");
  return r;
}

export function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return withSecurityHeaders(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", ...extra } }));
}

/** A fixed-text HTML page (no inline script or style, no request data echoed). */
export function page(title: string, message: string, status: number): Response {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title><link rel="stylesheet" href="/styles.css"></head><body><main class="screen"><h1>${esc(title)}</h1><p>${esc(message)}</p><p><a href="/">Back to Ghost</a></p></main></body></html>`;
  return withSecurityHeaders(new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8" } }));
}
