// Small helpers shared by the Worker and the Durable Object. Web platform APIs only (Workers and Node 24).

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** What the Worker needs from its runtime; tests pass fakes. */
export interface Deps {
  fetch: FetchLike;
  now: () => number;
  /** One structured log line. Never pass tokens, secrets or tool text. */
  log: (entry: LogEntry) => void;
  /** Background work that may outlive the response (ExecutionContext.waitUntil). */
  waitUntil?: (p: Promise<unknown>) => void;
  /** Waits `ms` (a timer by default); tests pass a fake. */
  sleep?: (ms: number) => Promise<void>;
}

/** The only fields a log line may carry (ADR-0021 §9): no free text, so no token or tool text can slip in. */
export interface LogEntry {
  event: "tool" | "oauth" | "admin" | "mcp" | "setup" | "ship" | "share" | "push" | "notify" | "unhandled";
  step?: string;
  tool?: string;
  repo?: string;
  number?: number;
  outcome: "ok" | "refused" | "error" | "expired" | "rate_limited";
  reason?: string;
  status?: number;
}

export const defaultLog = (entry: LogEntry): void => {
  console.log(JSON.stringify({ level: entry.outcome === "error" ? "error" : "info", ...entry }));
};

const enc = new TextEncoder();

export function b64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromB64url(s: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error("not base64url");
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function fromB64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** `n` random bytes, base64url. 32 bytes = 256 bits for tokens, codes and challenges. */
export function randomToken(n = 32): string {
  return b64url(crypto.getRandomValues(new Uint8Array(n)));
}

export async function sha256b64url(text: string): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(text))));
}

/** Compares two strings in time independent of where they differ (by comparing their SHA-256 digests). */
export async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const [da, db] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const x = new Uint8Array(da);
  const y = new Uint8Array(db);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!;
  return diff === 0 && a.length === b.length;
}

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** JSON for embedding in a `<script type="application/json">`: nothing in it can close the element. */
export function jsonForScript(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });
}

/** Reads a cookie by name from a Cookie header. */
export function getCookie(req: Request, name: string): string | undefined {
  const header = req.headers.get("cookie");
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

/**
 * The rate-limit bucket of a request with no `cf-connecting-ip`. Cloudflare's edge sets that header on every request
 * that reaches this Worker through it (a client can't set or remove it), so the only callers without one are Workers
 * reaching this one over a service binding, whose headers are their own: today only the G.Host app's Worker (behind
 * Cloudflare Access, owner only). All of the app's calls then share this one bucket, never an edge client's, and the
 * per-IP limits (`push` 20 and `token` failures 60 per 10 minutes) are sized for one owner's devices (ADR-0031 §8).
 */
export const SERVICE_BINDING_BUCKET = "service-binding";

/** The client's IP as Cloudflare reports it, for rate-limit buckets; a service-binding caller gets its own bucket. */
export function clientIp(req: Request): string {
  return req.headers.get("cf-connecting-ip") ?? SERVICE_BINDING_BUCKET;
}

/** Reads a request body with a byte cap, so a huge body can't exhaust the isolate. */
export async function readBody(req: Request, maxBytes: number): Promise<string | undefined> {
  const len = Number(req.headers.get("content-length") ?? "0");
  if (len > maxBytes) return undefined;
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) return undefined;
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const all = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    all.set(c, off);
    off += c.byteLength;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(all);
  } catch {
    return undefined;
  }
}

/**
 * Appended to every comment the server posts on a factory issue or PR (share and revoke audits, ship attestations).
 * They're made as the owner, and an owner's comment on a factory PR steers the builder unless it contains
 * `[no-factory]` (core trust gate). Without this, a share's audit comment started a builder round (numu-know #58).
 */
export const NO_FACTORY_FOOTER = "\n\n<sub>[no-factory] Recorded by GHost; this comment doesn't steer the builder.</sub>";

