/**
 * Which job a verified GitHub OIDC token is, and whether it may have a token (ADR-0022 §2).
 *
 * The repository comes from the token's `repository_id`, never from the request, so a job can only ever be minted a
 * token for its own repository. The caller names the job it is (`dispatch`, `review`); every claim the allowlist pins
 * must then equal that job's entry exactly. A claim that is missing or not a string fails, so nothing defaults open.
 */
import type { BrokerConfig, Job, Repository } from "./config.js";

export type DenyReason =
  | "unknown_repository"
  | "bad_owner"
  | "unknown_job"
  | "bad_workflow_ref"
  | "bad_job_workflow_ref"
  | "bad_ref"
  | "bad_event"
  | "bad_environment"
  | "bad_runner";

export type Decision = { ok: true; repository: Repository; job: Job } | { ok: false; reason: DenyReason };

/** The claims that identify a run, for the mint log. Only from a token whose signature checked out. */
export interface RunIdentity {
  repository_id: string;
  repository?: string;
  run_id?: string;
  run_attempt?: string;
  sha?: string;
  actor_id?: string;
  event_name?: string;
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

export function authorize(claims: Record<string, unknown>, jobName: string, config: BrokerConfig): Decision {
  const repoId = str(claims.repository_id);
  const repository = repoId === undefined ? undefined : config.repositories.find((r) => r.id === repoId);
  if (!repository) return { ok: false, reason: "unknown_repository" };
  if (str(claims.repository_owner_id) !== repository.ownerId) return { ok: false, reason: "bad_owner" };

  const job = repository.jobs.find((j) => j.name === jobName);
  if (!job) return { ok: false, reason: "unknown_job" };
  if (str(claims.workflow_ref) !== job.workflowRef) return { ok: false, reason: "bad_workflow_ref" };
  if (str(claims.job_workflow_ref) !== job.jobWorkflowRef) return { ok: false, reason: "bad_job_workflow_ref" };
  // A PR's own run carries refs/pull/<n>/merge; a push to another branch carries that branch. Both fail here.
  if (str(claims.ref) !== job.ref) return { ok: false, reason: "bad_ref" };
  const event = str(claims.event_name);
  if (event === undefined || !job.events.includes(event)) return { ok: false, reason: "bad_event" };
  if (str(claims.environment) !== job.environment) return { ok: false, reason: "bad_environment" };
  if (str(claims.runner_environment) !== "github-hosted") return { ok: false, reason: "bad_runner" };
  return { ok: true, repository, job };
}

export function runIdentity(claims: Record<string, unknown>): RunIdentity {
  const pick = (k: string) => {
    const v = str(claims[k]);
    // Only short, plain values reach the log.
    return v !== undefined && /^[A-Za-z0-9._/-]{1,200}$/.test(v) ? v : undefined;
  };
  return {
    repository_id: pick("repository_id") ?? "?",
    repository: pick("repository"),
    run_id: pick("run_id"),
    run_attempt: pick("run_attempt"),
    sha: pick("sha"),
    actor_id: pick("actor_id"),
    event_name: pick("event_name"),
  };
}
