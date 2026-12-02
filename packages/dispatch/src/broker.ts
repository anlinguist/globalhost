// Installation tokens from the token broker (ADR-0022 §2), instead of reading the App key.
//
// Used when the repo variable GLOBALHOST_TOKEN_BROKER_URL is set (the installed workflows pass it through); without
// it the dispatcher and reviewer keep reading `github-app-key` directly, so a factory release can ship before the
// owner deploys the broker. The job sends its GitHub OIDC token (audience `globalhost-token-broker`) and the name of
// the job it is; the broker decides the repository (from the token) and the permissions (from its allowlist). This
// side only checks the answer: the token must be for this repository and no wider than the job needs.
import { githubActionsIdentity } from "@globalhost/runner";
import { z } from "zod";
import type { Env } from "./dispatch.js";

export const BROKER_AUDIENCE = "globalhost-token-broker";
export const BROKER_URL_ENV = "GLOBALHOST_TOKEN_BROKER_URL";
export type BrokerJob = "dispatch" | "review" | "merge";

const TIMEOUT_MS = 30_000;
/** Retries after the first attempt, on 429, 5xx and network errors only. */
export const BROKER_RETRIES = 3;
/** First backoff; doubled each retry, plus up to 100% jitter (about 1 s, 2 s, 4 s on average). */
export const BROKER_BACKOFF_MS = 700;
const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const BrokerResponse = z.object({
  token: z.string().min(1),
  expires_at: z.string(),
  permissions: z.record(z.string(), z.string()),
  repository_id: z.string(),
  job: z.string(),
});

/** The broker's base URL when the job is configured to use it; undefined means the direct-key path. */
export function brokerUrl(env: Env): URL | undefined {
  const raw = env[BROKER_URL_ENV];
  if (raw === undefined || raw.trim() === "") return undefined;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error(`${BROKER_URL_ENV} is not a URL`);
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error(`${BROKER_URL_ENV} must be a plain https:// URL`);
  }
  return url;
}

/** Whether every granted permission is one the job expects, at no higher level (GitHub adds metadata: read). */
function within(granted: Record<string, string>, expected: Readonly<Record<string, "read" | "write">>): boolean {
  return Object.entries(granted).every(([k, v]) => {
    const e = expected[k];
    if (e === undefined) return k === "metadata" && v === "read";
    return v === e || (e === "write" && v === "read");
  });
}

export interface BrokerTokenOptions {
  url: URL;
  job: BrokerJob;
  /** What this job's token may hold at most (PUBLISH_PERMISSIONS or REVIEW_PERMISSIONS). */
  expected: Readonly<Record<string, "read" | "write">>;
  env: Env;
  fetchImpl?: typeof fetch;
  /** Test seam for the retry backoff. */
  sleep?: (ms: number) => Promise<void>;
}

export async function brokerInstallationToken({ url, job, expected, env, fetchImpl = fetch, sleep }: BrokerTokenOptions): Promise<string> {
  const repoId = env.GITHUB_REPOSITORY_ID;
  if (!repoId || !/^[1-9][0-9]{0,19}$/.test(repoId)) throw new Error("GITHUB_REPOSITORY_ID is not set");
  const oidc = await githubActionsIdentity(env as NodeJS.ProcessEnv, fetchImpl, BROKER_AUDIENCE)();
  const target = new URL("token", url.href.endsWith("/") ? url : `${url.href}/`);
  const call = () =>
    fetchImpl(target, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { authorization: `Bearer ${oidc}`, "content-type": "application/json" },
      body: JSON.stringify({ job }),
    });
  // A cold start, a 429 or a 5xx is retried with backoff; a 4xx refusal never is, and nothing falls back to the key.
  let resp: Response | undefined;
  for (let attempt = 0; ; attempt++) {
    let transient: string;
    try {
      resp = await call();
      if (resp.status !== 429 && resp.status < 500) break;
      transient = `HTTP ${resp.status}`;
    } catch (err) {
      transient = (err as Error).name || "network error";
    }
    if (attempt >= BROKER_RETRIES) throw new Error(`token broker unavailable for the ${job} job after ${attempt + 1} attempts: ${transient}`);
    await (sleep ?? defaultSleep)(BROKER_BACKOFF_MS * 2 ** attempt * (1 + Math.random()));
  }
  // Only the status: the broker's refusal reasons are in its own log.
  if (!resp.ok) throw new Error(`token broker refused the ${job} job: HTTP ${resp.status}`);
  const parsed = BrokerResponse.safeParse(await resp.json().catch(() => undefined));
  if (!parsed.success) throw new Error("token broker returned a malformed response");
  const minted = parsed.data;
  if (minted.repository_id !== repoId) throw new Error("token broker returned a token for another repository");
  if (minted.job !== job) throw new Error("token broker returned a token for another job");
  if (!within(minted.permissions, expected)) throw new Error(`token broker returned a token wider than the ${job} job needs`);
  return minted.token;
}
