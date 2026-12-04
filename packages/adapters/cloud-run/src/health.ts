// Synthetic health checks (ADR-0033 §3). Each probe is one GET of the new revision's own tagged URL plus the health
// path: it passes only on HTTP 200 within the latency limit and, with `expectCommit`, a body of exactly
// `{"commit":"<the merged sha>"}`. A window keeps probing at a fixed interval for at least `minProbes` probes and
// `durationMs`; it passes only if failures stay within the budget and the last probe passed. So a flapping revision
// (pass, fail, pass, …) fails a zero-tolerance window at its first failure, and one that recovers just in time still
// has to stay healthy through the rest of the window.
import { z } from "@globalhost/core";

export const PROBE_MAX_BYTES = 4096;
const SHA_PATTERN = /^[0-9a-f]{40}$/;

export type ProbeFailure = "unreachable" | "http" | "slow" | "malformed" | "wrong-commit";

export interface ProbeResult {
  ok: boolean;
  latencyMs: number;
  reason?: ProbeFailure;
  /** The HTTP status, whenever there was an answer. */
  status?: number;
}

export interface HealthSettings {
  path: string;
  expectCommit: boolean;
  intervalSeconds: number;
  maxLatencyMs: number;
  maxFailureRatio: number;
}

export interface HealthDeps {
  fetch: typeof globalThis.fetch;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

/**
 * Only an `https://…run.app` origin: the URL comes from the Cloud Run API's traffic status for our tag, and a probe
 * must never be pointed anywhere else.
 */
export function isRevisionUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  // Both URL formats: `<tag>---<service>-<hash>-<region code>.a.run.app` and `<tag>---<service>-<project number>.<region>.run.app`.
  const host = /^[a-z0-9-]+(?:\.a|\.[a-z]+-[a-z]+[0-9]+)?\.run\.app$/;
  return u.protocol === "https:" && !u.username && !u.password && !u.search && !u.hash && (u.pathname === "/" || u.pathname === "") && host.test(u.hostname) && !u.port;
}

const body = z.strictObject({ commit: z.string().regex(SHA_PATTERN) });

export async function probe(baseUrl: string, sha: string, s: HealthSettings, deps: HealthDeps): Promise<ProbeResult> {
  if (!isRevisionUrl(baseUrl)) throw new Error("probe: not a Cloud Run revision URL");
  const url = new URL(s.path, baseUrl);
  const started = deps.now();
  let res: Response;
  try {
    res = await deps.fetch(url, { headers: { accept: "application/json", "cache-control": "no-cache" }, redirect: "manual", signal: AbortSignal.timeout(s.maxLatencyMs * 2) });
  } catch {
    return { ok: false, reason: "unreachable", latencyMs: deps.now() - started };
  }
  let text: string;
  try {
    text = await res.text();
  } catch {
    return { ok: false, reason: "unreachable", latencyMs: deps.now() - started };
  }
  const latencyMs = deps.now() - started;
  const status = res.status;
  if (status !== 200) return { ok: false, reason: "http", status, latencyMs };
  if (latencyMs > s.maxLatencyMs) return { ok: false, reason: "slow", status, latencyMs };
  if (!s.expectCommit) return { ok: true, status, latencyMs };
  if (text.length > PROBE_MAX_BYTES) return { ok: false, reason: "malformed", status, latencyMs };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, reason: "malformed", status, latencyMs };
  }
  const b = body.safeParse(parsed);
  if (!b.success) return { ok: false, reason: "malformed", status, latencyMs };
  return b.data.commit === sha ? { ok: true, status, latencyMs } : { ok: false, reason: "wrong-commit", status, latencyMs };
}

export interface WindowResult {
  passed: boolean;
  probes: number;
  failures: number;
  /** Failure counts by reason; fixed strings, safe to log. */
  reasons: Partial<Record<ProbeFailure, number>>;
  maxLatencyMs: number;
  /** Probes that got an HTTP answer, and how many of those were 5xx: the error-rate gate subtracts them. */
  responses: number;
  http5xx: number;
}

/**
 * Probes `baseUrl` every `intervalSeconds` until at least `minProbes` probes and `durationMs` have passed. Stops early
 * (failed) as soon as failures exceed the budget, which is `floor(maxFailureRatio × planned probes)`.
 */
export async function healthWindow(baseUrl: string, sha: string, s: HealthSettings, window: { minProbes: number; durationMs: number }, deps: HealthDeps): Promise<WindowResult> {
  const intervalMs = s.intervalSeconds * 1000;
  const planned = Math.max(window.minProbes, Math.ceil(window.durationMs / intervalMs));
  const budget = Math.floor(s.maxFailureRatio * planned);
  const start = deps.now();
  const out: WindowResult = { passed: false, probes: 0, failures: 0, reasons: {}, maxLatencyMs: 0, responses: 0, http5xx: 0 };
  let last: ProbeResult | undefined;
  for (;;) {
    last = await probe(baseUrl, sha, s, deps);
    out.probes++;
    out.maxLatencyMs = Math.max(out.maxLatencyMs, last.latencyMs);
    if (last.status !== undefined) {
      out.responses++;
      if (last.status >= 500) out.http5xx++;
    }
    if (!last.ok) {
      out.failures++;
      out.reasons[last.reason!] = (out.reasons[last.reason!] ?? 0) + 1;
      if (out.failures > budget) return out;
    }
    if (out.probes >= window.minProbes && deps.now() - start >= window.durationMs) break;
    await deps.sleep(intervalMs);
  }
  out.passed = last.ok && out.failures <= budget;
  return out;
}
