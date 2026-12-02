/**
 * The broker's allowlist (ADR-0022 §2). Rendered by infra/factory from its `dispatchRepos` and `reviewRepos` and
 * passed to the service as `TOKEN_BROKER_CONFIG` (JSON). Everything not listed here is refused.
 *
 * Keyed by `repository_id`, which GitHub never reuses. Names appear only in `workflowRef`/`jobWorkflowRef` (the
 * claims themselves carry names) and to look up the App installation.
 */
import { z } from "zod";

export const GITHUB_OIDC_ISSUER = "https://token.actions.githubusercontent.com";
export const GITHUB_OIDC_JWKS_URL = `${GITHUB_OIDC_ISSUER}/.well-known/jwks`;
export const DEFAULT_AUDIENCE = "globalhost-token-broker";

const numericId = z.string().regex(/^[1-9][0-9]{0,19}$/, "expected a numeric GitHub ID");
const repoName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/);
const branchRef = z.string().regex(/^refs\/heads\/[A-Za-z0-9._/-]{1,200}$/, "expected refs/heads/<branch>");

/**
 * Permissions this broker never grants, whatever the config says: they would let a job change workflows (and so
 * what runs with these tokens), repo settings, secrets or environments.
 */
export const FORBIDDEN_PERMISSIONS = [
  "administration",
  "environments",
  "organization_administration",
  "organization_secrets",
  "secrets",
  "workflows",
] as const;

const Permissions = z
  .record(z.string().regex(/^[a-z_]{1,64}$/), z.enum(["read", "write"]))
  .refine((p) => Object.keys(p).length > 0, "a job needs at least one permission")
  .refine((p) => !FORBIDDEN_PERMISSIONS.some((f) => f in p), `never grant ${FORBIDDEN_PERMISSIONS.join(", ")}`);
export type Permissions = z.infer<typeof Permissions>;

/** Events that run the default branch's workflow file over PR data: allowed only when a job lists them. */
export const PR_DATA_EVENTS = ["pull_request_target", "workflow_run"] as const;
/** A PR's own workflow runs carry `refs/pull/N/merge` and can never pass the `ref` check, so they aren't listable. */
const UNLISTABLE_EVENTS = ["pull_request", "pull_request_review", "pull_request_review_comment"];

export const JobSchema = z
  .object({
    /** What the caller asks for (`{"job": "<name>"}`), e.g. `dispatch` or `review`. */
    name: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
    /** `<owner>/<repo>/.github/workflows/<file>@<ref>`, exactly as GitHub puts it in `workflow_ref`. */
    workflowRef: z.string().min(1).max(400),
    /** Same for `job_workflow_ref`: equal to `workflowRef` unless the job is a reusable workflow. */
    jobWorkflowRef: z.string().min(1).max(400),
    ref: branchRef,
    events: z
      .array(z.string().regex(/^[a-z_]{1,64}$/))
      .min(1)
      .refine((e) => new Set(e).size === e.length, "duplicate event")
      .refine((e) => !e.some((x) => UNLISTABLE_EVENTS.includes(x)), "a PR's own workflow run never gets a token"),
    /** Required: a job outside a GitHub environment has no `environment` claim and is refused. */
    environment: z.string().regex(/^[A-Za-z0-9_-]{1,255}$/),
    permissions: Permissions,
  })
  .strict()
  .refine((j) => j.workflowRef.endsWith(`@${j.ref}`), "workflowRef must be the workflow at `ref`")
  .refine((j) => j.jobWorkflowRef.includes(".github/workflows/"), "jobWorkflowRef must name a workflow file");
export type Job = z.infer<typeof JobSchema>;

export const RepositorySchema = z
  .object({
    id: numericId,
    /** `owner/name`, used to find the App installation. The token is restricted to `id`, not this name. */
    name: repoName,
    ownerId: numericId,
    jobs: z
      .array(JobSchema)
      .min(1)
      .refine((jobs) => new Set(jobs.map((j) => j.name)).size === jobs.length, "duplicate job name"),
  })
  .strict()
  .refine((r) => r.jobs.every((j) => j.workflowRef.startsWith(`${r.name}/.github/workflows/`)), "workflowRef must be in this repository");
export type Repository = z.infer<typeof RepositorySchema>;

export const BrokerConfigSchema = z
  .object({
    /** The GitHub App whose key the broker holds. */
    appId: numericId,
    audience: z.string().regex(/^[A-Za-z0-9._:/-]{1,128}$/).default(DEFAULT_AUDIENCE),
    repositories: z
      .array(RepositorySchema)
      .refine((rs) => new Set(rs.map((r) => r.id)).size === rs.length, "duplicate repository id"),
  })
  .strict();
export type BrokerConfig = z.infer<typeof BrokerConfigSchema>;
export type BrokerConfigInput = z.input<typeof BrokerConfigSchema>;

export class ConfigError extends Error {}

export function parseBrokerConfig(input: unknown): BrokerConfig {
  const parsed = BrokerConfigSchema.safeParse(input);
  if (!parsed.success) {
    throw new ConfigError(parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; "));
  }
  return parsed.data;
}

export interface Env {
  [key: string]: string | undefined;
}

export interface RuntimeConfig {
  broker: BrokerConfig;
  port: number;
  /** PEM, read once from the Cloud Run secret volume (GITHUB_APP_PRIVATE_KEY_FILE). */
  appPrivateKey: string;
}

/**
 * Reads and validates the container's environment and reads the App key file once. The key is never in the
 * environment (so not in /proc/self/environ or a child's env); the env var holds only its path. Throws ConfigError
 * with a message that names no secret.
 */
export function loadRuntimeConfig(env: Env, readFile: (path: string) => string): RuntimeConfig {
  const raw = env.TOKEN_BROKER_CONFIG;
  if (!raw) throw new ConfigError("TOKEN_BROKER_CONFIG is not set");
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new ConfigError("TOKEN_BROKER_CONFIG is not JSON");
  }
  const broker = parseBrokerConfig(json);
  const path = env.GITHUB_APP_PRIVATE_KEY_FILE;
  if (!path || !path.startsWith("/")) throw new ConfigError("GITHUB_APP_PRIVATE_KEY_FILE is not an absolute path");
  let key: string;
  try {
    key = readFile(path);
  } catch {
    throw new ConfigError("GITHUB_APP_PRIVATE_KEY_FILE can't be read");
  }
  if (!/-----BEGIN (RSA )?PRIVATE KEY-----/.test(key)) throw new ConfigError("GITHUB_APP_PRIVATE_KEY_FILE is not a PEM private key");
  const port = Number(env.PORT ?? "8080");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ConfigError("PORT is not a port number");
  return { broker, port, appPrivateKey: key };
}
