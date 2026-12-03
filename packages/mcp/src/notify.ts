// POST /notify (ADR-0027 §3): a factory workflow asks for a notification after it posted a plan, opened or updated a
// PR, posted a review, or failed. The caller proves who it is with a GitHub Actions OIDC token (audience
// `globalhost-notify`), checked the way the token broker checks its callers:
//   - the token is GitHub's (RS256 under GitHub's JWKS, issuer, our audience, lifetime), and used once (`jti`);
//   - its `repository_id` is listed in NOTIFY_REPOS, and the repo belongs to the owner (`repository_owner_id`);
//   - it ran a factory workflow file (`workflow_ref` = `job_workflow_ref`) from the default branch (`ref`), for one of
//     that workflow's events, in that workflow's GitHub environment, on a GitHub-hosted runner;
//   - the kind is one that workflow sends.
// The body is a kind, a number and (for a review) a verdict. The text is the Worker's own template (core notify.ts).
import { NOTIFY_AUDIENCE, NOTIFY_WORKFLOWS, NotifyRequestSchema, notificationFor, type NotifyKind } from "@globalhost/core";
import type { Config } from "./config.js";
import { MemoryLimiter } from "./limiter.js";
import type { Ctx } from "./oauth.js";
import { verifyGitHubOidc } from "./oidc.js";
import { notifyAll } from "./push.js";
import { clientIp, json, readBody, sha256b64url } from "./util.js";

/** Refused /notify calls: 30 a minute per IP, in isolate memory, before the JWKS or the Durable Object is touched. */
export const notifyFailLimiter = new MemoryLimiter(30, 60_000);
/** Notifications per repo per hour: a looping workflow can't flood the phone. */
export const NOTIFY_PER_REPO_PER_HOUR = 60;

export type NotifyDeny =
  | "unknown_repository"
  | "bad_owner"
  | "bad_repository"
  | "bad_ref"
  | "bad_workflow_ref"
  | "bad_job_workflow_ref"
  | "bad_event"
  | "bad_environment"
  | "bad_runner";

export type NotifyDecision = { ok: true; repoId: string; repo: string; workflow: string; kinds: readonly NotifyKind[] } | { ok: false; reason: NotifyDeny };

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const WORKFLOW_REF = /^([A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100})\/\.github\/workflows\/([A-Za-z0-9._-]{1,100})@(refs\/heads\/[A-Za-z0-9._/-]{1,200})$/;

/** Which factory workflow a verified token is, and whether it may send at all. Every pinned claim must be exact. */
export function authorizeNotify(claims: Record<string, unknown>, cfg: Pick<Config, "ownerId" | "notifyRepos">): NotifyDecision {
  const repoId = str(claims.repository_id);
  const source = repoId === undefined ? undefined : cfg.notifyRepos.get(repoId);
  if (repoId === undefined || !source) return { ok: false, reason: "unknown_repository" };
  if (str(claims.repository_owner_id) !== String(cfg.ownerId)) return { ok: false, reason: "bad_owner" };
  if (str(claims.repository)?.toLowerCase() !== source.repo) return { ok: false, reason: "bad_repository" };
  const ref = `refs/heads/${source.branch}`;
  if (str(claims.ref) !== ref) return { ok: false, reason: "bad_ref" };
  const workflowRef = str(claims.workflow_ref) ?? "";
  const m = WORKFLOW_REF.exec(workflowRef);
  if (!m || m[1]!.toLowerCase() !== source.repo || m[3] !== ref || !Object.hasOwn(NOTIFY_WORKFLOWS, m[2]!)) return { ok: false, reason: "bad_workflow_ref" };
  // A reusable workflow called from a factory workflow would carry its own job_workflow_ref: refused.
  if (str(claims.job_workflow_ref) !== workflowRef) return { ok: false, reason: "bad_job_workflow_ref" };
  const policy = NOTIFY_WORKFLOWS[m[2]!]!;
  const event = str(claims.event_name);
  if (event === undefined || !policy.events.includes(event)) return { ok: false, reason: "bad_event" };
  if (policy.environment === null ? claims.environment !== undefined : str(claims.environment) !== policy.environment) return { ok: false, reason: "bad_environment" };
  if (str(claims.runner_environment) !== "github-hosted") return { ok: false, reason: "bad_runner" };
  return { ok: true, repoId, repo: source.repo, workflow: m[2]!, kinds: policy.kinds };
}

const BEARER = /^Bearer ([A-Za-z0-9_.-]{20,8192})$/;

export async function notifyIngest(ctx: Ctx, req: Request): Promise<Response> {
  const { deps, cfg } = ctx;
  const log = (outcome: "ok" | "refused" | "error" | "rate_limited", reason: string, extra: { repo?: string; number?: number; step?: string } = {}) =>
    deps.log({ event: "notify", outcome, reason, ...extra });
  // The kill switch, checked first: when off, nothing below runs and nothing is sent.
  if (!cfg.pushEnabled) {
    log("refused", "disabled");
    return json({ error: "disabled" }, 503);
  }
  const ip = clientIp(req);
  if (notifyFailLimiter.exhausted(ip, deps.now())) {
    log("rate_limited", "failures");
    return json({ error: "rate_limited" }, 429, { "retry-after": "60" });
  }
  const fail = (status: number, reason: string, error: string) => {
    notifyFailLimiter.hit(ip, deps.now());
    log("refused", reason);
    return json({ error }, status);
  };

  const m = BEARER.exec(req.headers.get("authorization") ?? "");
  if (!m) return fail(401, "no_token", "invalid_token");
  const verified = await verifyGitHubOidc(m[1]!, { audience: NOTIFY_AUDIENCE, fetchImpl: deps.fetch, nowMs: deps.now() });
  if (!verified.ok) return fail(401, verified.reason, "invalid_token");
  const decision = authorizeNotify(verified.claims, cfg);
  if (!decision.ok) return fail(403, decision.reason, "forbidden");

  let raw: unknown;
  try {
    raw = JSON.parse((await readBody(req, 2048)) ?? "");
  } catch {
    return fail(400, "bad_body", "bad_request");
  }
  const body = NotifyRequestSchema.safeParse(raw);
  if (!body.success) return fail(400, "bad_body", "bad_request");
  if (!decision.kinds.includes(body.data.kind)) return fail(403, "kind_not_allowed", "forbidden");

  // One notification per token: GitHub's `jti` is recorded until the token expires.
  const jti = str(verified.claims.jti);
  if (!jti || jti.length > 200) return fail(401, "no_jti", "invalid_token");
  if (!(await ctx.state.useNotifyToken(await sha256b64url(jti), verified.claims.exp as number))) return fail(409, "replayed", "replayed");
  if (!(await ctx.state.rateLimit(`notify:${decision.repoId}`, NOTIFY_PER_REPO_PER_HOUR, 3600))) {
    log("rate_limited", "per_repo", { repo: decision.repo });
    return json({ error: "rate_limited" }, 429, { "retry-after": "3600" });
  }

  const n = notificationFor(decision.repo, body.data);
  const out = await notifyAll(ctx, n);
  log(out.failed > 0 && out.sent === 0 ? "error" : "ok", `sent_${out.sent}_failed_${out.failed}_removed_${out.removed}`, {
    repo: decision.repo,
    number: body.data.number,
    step: body.data.kind,
  });
  return json(out);
}
