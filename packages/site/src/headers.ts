// Response headers for everything globalhost.ai serves. The page is public and static: same-origin scripts and styles
// only, plus Cloudflare Turnstile (the contact form's spam check), which needs its script and its frame.

export const HOST = "globalhost.ai";
export const ORIGIN = `https://${HOST}`;
const TURNSTILE = "https://challenges.cloudflare.com";

/** The Content-Security-Policy, as a list of directives (joined with "; "). No inline script or style anywhere. */
export const CSP_DIRECTIVES: readonly string[] = [
  "default-src 'none'",
  `script-src 'self' ${TURNSTILE}`,
  "style-src 'self'",
  "img-src 'self'",
  "connect-src 'self'",
  `frame-src ${TURNSTILE}`,
  "frame-ancestors 'none'",
  "form-action 'self'",
  "base-uri 'none'",
  "object-src 'none'",
  "upgrade-insecure-requests",
];

export const CSP = CSP_DIRECTIVES.join("; ");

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

// HSTS covers this host only. No includeSubDomains: sent from the apex it would pin every host under the zone
// (previews, ship., mcp., anything added later) to HTTPS in each visitor's browser for a year, which is a zone-wide
// decision this page shouldn't make.
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "content-security-policy": CSP,
  "permissions-policy": PERMISSIONS_POLICY,
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "cross-origin-opener-policy": "same-origin",
  "x-frame-options": "DENY",
  "strict-transport-security": "max-age=31536000",
};

/**
 * How long a response may be cached. Nothing is fingerprinted, so HTML is revalidated on every visit and other files
 * for an hour; API answers and errors are never stored.
 */
export type CacheKind = "no-store" | "page" | "asset" | "missing";

const CACHE: Readonly<Record<CacheKind, string>> = {
  "no-store": "no-store",
  page: "public, max-age=0, must-revalidate",
  asset: "public, max-age=3600",
  missing: "public, max-age=60",
};

/** A copy of `resp` with the security headers and the cache policy set (existing values are replaced). */
export function withHeaders(resp: Response, cache: CacheKind, extra: Record<string, string> = {}): Response {
  const r = new Response(resp.body, resp);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) r.headers.set(k, v);
  r.headers.set("cache-control", CACHE[cache]);
  for (const [k, v] of Object.entries(extra)) r.headers.set(k, v);
  return r;
}

export function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return withHeaders(
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } }),
    "no-store",
    // Answers from /api are never a search result.
    { "x-robots-tag": "noindex", ...extra },
  );
}
