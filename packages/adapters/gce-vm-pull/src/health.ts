// The health contract (ADR-0022 §10): the app serves `GET /api/health` → `200 {"commit":"<40-hex sha>"}` and nothing
// else. A private repo's commit ID reveals no content, so the endpoint can be public. The observer reads it over HTTPS
// to confirm the merged commit is what's running; the VM puller reads it over loopback after a restart.
import { z } from "@globalhost/core";
import { SHA_PATTERN } from "./manifest.js";

export const HEALTH_PATH = "/api/health";
/** Per-request timeout. */
export const HEALTH_REQUEST_TIMEOUT_MS = 10_000;
/** A health body is ~55 bytes; anything much larger isn't one. */
export const HEALTH_MAX_BYTES = 1024;

export const HealthBodySchema = z.strictObject({ commit: z.string().regex(SHA_PATTERN) });

/** The endpoint couldn't be read or didn't answer with the contract's shape. Always worth retrying within the window. */
export class HealthCheckError extends Error {
  constructor(
    readonly reason: "unreachable" | "http" | "malformed",
    readonly httpStatus?: number,
  ) {
    super(`health check: ${reason}${httpStatus ? ` (HTTP ${httpStatus})` : ""}`);
    this.name = "HealthCheckError";
  }
}

/**
 * An `https://` URL with no credentials, query or fragment, whose path is the contract's. The observer polls only
 * this, so a config can't point it at an arbitrary page.
 */
export function isHealthUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  return u.protocol === "https:" && !u.username && !u.password && !u.search && !u.hash && u.pathname === HEALTH_PATH && u.href === raw;
}

/** The commit the app reports. Throws HealthCheckError on anything else; never follows redirects. */
export async function readHealthCommit(url: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  if (!isHealthUrl(url)) throw new Error("health URL must be https://<host>/api/health");
  let res: Response;
  try {
    res = await fetchImpl(url, { headers: { accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(HEALTH_REQUEST_TIMEOUT_MS) });
  } catch {
    throw new HealthCheckError("unreachable");
  }
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => undefined);
    throw new HealthCheckError("http", res.status);
  }
  let text: string;
  try {
    text = await res.text();
  } catch {
    throw new HealthCheckError("unreachable");
  }
  if (text.length > HEALTH_MAX_BYTES) throw new HealthCheckError("malformed");
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new HealthCheckError("malformed");
  }
  const parsed = HealthBodySchema.safeParse(body);
  if (!parsed.success) throw new HealthCheckError("malformed");
  return parsed.data.commit;
}
