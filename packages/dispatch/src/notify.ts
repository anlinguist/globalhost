// Push notifications to the owner's phone (ADR-0031): after the publisher posts a plan or opens or updates a PR, the
// reviewer posts a review, the observer reports a release, or a run fails, the job asks the MCP Worker's /notify to
// send one. Off unless the repo variable GLOBALHOST_NOTIFY_URL is set (the installed workflows pass it through), so
// nothing changes until the owner enables it.
//
// The request is a kind, a number and, for a review, a verdict: never text. The job proves who it is with its own GitHub
// OIDC token (audience `globalhost-notify`, a fresh one per request); the Worker checks the repo, workflow file,
// branch, event and environment. A notification is best effort: this never throws, and a failure is one log line.
import { NotifyRequestSchema, notifyTier, NOTIFY_AUDIENCE, type FactoryConfig, type NotifyKind, type NotifyRequest, type Verdict } from "@globalhost/core";
import { githubActionsIdentity } from "@globalhost/runner";
import type { Env } from "./dispatch.js";

export const NOTIFY_URL_ENV = "GLOBALHOST_NOTIFY_URL";
const TIMEOUT_MS = 10_000;

export type NotifyOutcome = "off" | "skipped" | "sent" | "failed";

export interface NotifyOptions {
  env: Env;
  log: (line: string) => void;
  /** factory.yaml `notifications`: a tier set to `none` isn't sent. `digest` is sent too until digests exist (ADR-0031 §5). */
  notifications?: FactoryConfig["notifications"];
  fetchImpl?: typeof fetch;
  /** The deadline for the whole send (OIDC token and POST). Tests shorten it. */
  timeoutMs?: number;
}

/** Rejects after `ms`, so a hung call can't hold the step until the job's timeout. The timer never keeps Node alive. */
async function within<T>(ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error("notification timed out");
      err.name = "TimeoutError";
      abort.abort(err);
      reject(err);
    }, ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([work(abort.signal), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** The Worker's /notify URL when notifications are on; undefined when off. Throws on a value that isn't a plain https origin. */
export function notifyUrl(env: Env): URL | undefined {
  const raw = env[NOTIFY_URL_ENV]?.trim();
  if (!raw) return undefined;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`${NOTIFY_URL_ENV} is not a URL`);
  }
  if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash || (u.pathname !== "/" && u.pathname !== "")) {
    throw new Error(`${NOTIFY_URL_ENV} must be a plain https:// origin, such as https://mcp.globalhost.ai`);
  }
  return new URL("/notify", u.origin);
}

/** Asks the Worker to notify the owner. Never throws. */
export async function notifyOwner(req: NotifyRequest, o: NotifyOptions): Promise<NotifyOutcome> {
  let url: URL | undefined;
  try {
    url = notifyUrl(o.env);
  } catch (err) {
    o.log(`notify: ${(err as Error).message}; not sent`);
    return "failed";
  }
  if (!url) return "off";
  const parsed = NotifyRequestSchema.safeParse(req);
  if (!parsed.success) {
    o.log(`notify: ${req.kind} isn't a valid request; not sent`);
    return "failed";
  }
  if (o.notifications && o.notifications[notifyTier(parsed.data)] === "none") return "skipped";
  const fetchImpl = o.fetchImpl ?? fetch;
  try {
    // One deadline over both calls: the OIDC token request can hang as well as the POST.
    const resp = await within(o.timeoutMs ?? TIMEOUT_MS, async (signal) => {
      const signalled: typeof fetch = (input, init) => fetchImpl(input, { ...init, signal });
      const token = await githubActionsIdentity(o.env as NodeJS.ProcessEnv, signalled, NOTIFY_AUDIENCE)();
      const r = await signalled(url, {
        method: "POST",
        redirect: "error",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(parsed.data),
      });
      await r.body?.cancel().catch(() => undefined);
      return r;
    });
    // Only the status: the Worker's reasons are in its own log.
    o.log(`notify: ${parsed.data.kind} #${parsed.data.number}: HTTP ${resp.status}`);
    return resp.ok ? "sent" : "failed";
  } catch (err) {
    o.log(`notify: ${parsed.data.kind} #${parsed.data.number} not sent (${(err as Error).name || "error"})`);
    return "failed";
  }
}

/** What the publisher's result means for the owner. Refusals (paused, budget, busy) answer the owner's own action: none. */
export function publishNotification(
  result: { outcome: "planned" | "pr" | "blocked" | "failed" | "rejected"; pullRequest?: number },
  ctx: { issue: number; target: number; steering: boolean },
): NotifyRequest | undefined {
  const req = (kind: NotifyKind, number: number): NotifyRequest => ({ v: 1, kind, number });
  switch (result.outcome) {
    case "planned":
      return req("plan_ready", ctx.issue);
    case "blocked":
      return req("blocked", ctx.target);
    case "pr":
      return result.pullRequest ? req(ctx.steering ? "pr_updated" : "pr_opened", result.pullRequest) : undefined;
    case "failed":
    case "rejected":
      return req("run_failed", ctx.target);
  }
}

export function reviewNotification(pr: number, verdict: Verdict): NotifyRequest {
  return { v: 1, kind: "review_posted", number: pr, verdict };
}

/** At most this many PRs are announced for one release (a push rarely lands more than one). */
export const MAX_RELEASE_NOTIFICATIONS = 3;

/** A release that was confirmed live or failed; pending and unverified releases stay quiet. */
export function releaseNotifications(outcome: "succeeded" | "failed" | "pending" | "unverified" | "no-release", pulls: readonly number[]): NotifyRequest[] {
  if (outcome !== "succeeded" && outcome !== "failed") return [];
  const kind: NotifyKind = outcome === "succeeded" ? "deployed" : "deploy_failed";
  return pulls.slice(0, MAX_RELEASE_NOTIFICATIONS).map((number) => ({ v: 1, kind, number }));
}
