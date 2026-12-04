// Preview screenshots under a Ghost briefing (ADR-0024, amendment 2026-12-04 "Screenshots in briefings"):
//
//   GET /api/ghost/shot/<repo-id>/<pr>/<sha12>/<file>
//
// The app's CSP keeps img-src to 'self' and blob:, so the screenshots the product's preview workflow put in its public
// screenshot bucket are served through here, after the Worker's Access check, like everything else on this origin.
// Every segment is checked on its own: the repository ID must be one of GHOST_SHOT_BUCKETS (trusted config, set by the
// owner from Pulumi's `previews`), which alone names the bucket; the PR number, the 12-hex commit and a plain
// `desktop-…png` / `mobile-…png` name make the object path. Nothing from the request reaches the bucket name. The
// object must be a PNG (signature and IHDR) of at most 8 MB, and goes back as image/png, nosniff, sandboxed, private.
// The bucket is public-read by object (that is how the PR comment shows the same images), so no credential is used.
import { withSecurityHeaders } from "./headers.js";
import type { FetchLike } from "./util.js";

export const SHOT_PREFIX = "/api/ghost/shot/";
export const MAX_SHOT_BYTES = 8 * 1024 * 1024;
const SHOT_PATH = /^\/api\/ghost\/shot\/([1-9][0-9]{0,19})\/([1-9][0-9]{0,6})\/([0-9a-f]{12})\/((?:desktop|mobile)-[A-Za-z0-9-]{1,120}\.png)$/;
const BUCKET = /^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$/;
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const SHOT_CSP = "default-src 'none'; sandbox; frame-ancestors 'none'";

export interface ShotEnv {
  /** `{"<repo id>": "<bucket>"}`: each product's preview-screenshot bucket, by GitHub repository ID. */
  GHOST_SHOT_BUCKETS?: string;
}

/** The configured buckets; an unparsable or odd value configures none. */
export function shotBuckets(env: ShotEnv): Map<string, string> {
  const out = new Map<string, string>();
  let raw: unknown;
  try {
    raw = JSON.parse(env.GHOST_SHOT_BUCKETS ?? "{}");
  } catch {
    return out;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return out;
  for (const [id, bucket] of Object.entries(raw)) {
    if (!/^[1-9][0-9]{0,19}$/.test(id) || typeof bucket !== "string" || !BUCKET.test(bucket)) return new Map();
    out.set(id, bucket);
  }
  return out;
}

/** A PNG: the signature, then an IHDR chunk with non-zero dimensions. */
export function isPng(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 24 || PNG_MAGIC.some((b, i) => bytes[i] !== b)) return false;
  if (String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!) !== "IHDR") return false;
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return v.getUint32(16) > 0 && v.getUint32(20) > 0;
}

async function readCapped(resp: Response, max: number): Promise<Uint8Array | null> {
  const declared = Number(resp.headers.get("content-length") ?? "NaN");
  if (Number.isFinite(declared) && declared > max) return null;
  if (!resp.body) return null;
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(n);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

const plain = (status: number, text: string) => withSecurityHeaders(new Response(text, { status, headers: { "content-type": "text/plain; charset=utf-8" } }));

/** Serves one screenshot. The caller has already verified the Access JWT and that G.Host chat is on. */
export async function serveShot(req: Request, url: URL, env: ShotEnv, fetchImpl: FetchLike): Promise<Response> {
  if (req.method !== "GET") return withSecurityHeaders(new Response(null, { status: 405, headers: { allow: "GET" } }));
  const m = url.search === "" ? SHOT_PATH.exec(url.pathname) : null;
  if (!m) return plain(404, "Not found");
  const [, repoId, pr, sha12, file] = m;
  const bucket = shotBuckets(env).get(repoId!);
  if (!bucket) return plain(404, "Not found");
  let upstream: Response;
  try {
    upstream = await fetchImpl(`https://storage.googleapis.com/${bucket}/pr-${pr}/${sha12}/${file}`, { method: "GET", redirect: "manual" });
  } catch {
    return plain(502, "Upstream error");
  }
  if (upstream.status === 404 || upstream.status === 403) return plain(404, "Not found");
  if (upstream.status !== 200) return plain(502, "Upstream error");
  const bytes = await readCapped(upstream, MAX_SHOT_BYTES);
  if (!bytes) return plain(502, "Too large");
  if (!isPng(bytes)) return plain(502, "Not an image");
  const resp = withSecurityHeaders(new Response(bytes, { status: 200, headers: { "content-type": "image/png" } }));
  // An object at this path never changes (the bucket's writer can create, not overwrite); kept only in this browser.
  resp.headers.set("cache-control", "private, max-age=86400, immutable");
  resp.headers.set("content-security-policy", SHOT_CSP);
  return resp;
}
