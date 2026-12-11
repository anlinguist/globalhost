/**
 * One `target` token per workflow run (ADR-0012 amendment 2026-12-11). The broker keeps no state of its own and may run
 * on two instances, so the record is a GCS object created with `ifGenerationMatch=0`: the first create succeeds, any
 * later one gets 412. The objects sit under the run bucket's 30-day lifecycle. The runtime identity's only storage
 * grant is object create under that prefix (infra/factory). The access token comes from the Cloud Run metadata server.
 */
export type ClaimResult = "claimed" | "taken";
export type ClaimRun = (key: string) => Promise<ClaimResult>;

export class ClaimError extends Error {
  constructor(readonly reason: string) {
    super(`run claim failed: ${reason}`);
  }
}

const METADATA_TOKEN_URL = "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token";
const TIMEOUT_MS = 5_000;
/** `<run_id>-<run_attempt>`: both numeric claims of a verified token. */
export const RUN_KEY = /^[1-9][0-9]{0,19}-[1-9][0-9]{0,4}$/;

export function gcsClaimRun(opts: { bucket: string; prefix: string; fetch?: typeof globalThis.fetch }): ClaimRun {
  const fetchImpl = opts.fetch ?? globalThis.fetch;
  return async (key) => {
    if (!RUN_KEY.test(key)) throw new ClaimError("bad_key");
    const meta = await fetchImpl(METADATA_TOKEN_URL, { headers: { "metadata-flavor": "Google" }, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!meta.ok) throw new ClaimError(`metadata_${meta.status}`);
    const token = ((await meta.json()) as { access_token?: unknown }).access_token;
    if (typeof token !== "string" || token.length === 0) throw new ClaimError("metadata_response");
    const name = encodeURIComponent(`${opts.prefix}${key}`);
    const url = `https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(opts.bucket)}/o?uploadType=media&ifGenerationMatch=0&name=${name}`;
    const res = await fetchImpl(url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ v: 1 }),
    });
    if (res.status === 200) return "claimed";
    if (res.status === 412) return "taken";
    throw new ClaimError(`create_${res.status}`);
  };
}
