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
 * what runs with these tokens), repo settings, secrets or environments. `pages` would let a job republish or repoint a
 * Pages site, and the ship page (ship.globalhost.ai, ADR-0025 §4) decides what the owner's ship passkey signs.
 */
export const FORBIDDEN_PERMISSIONS = [
  "administration",
  "environments",
  "organization_administration",
  "organization_secrets",
  "pages",
  "secrets",
  "workflows",
] as const;

const Permissions = z
  .record(z.string().regex(/^[a-z_]{1,64}$/), z.enum(["read", "write"]))
  .refine((p) => Object.keys(p).length > 0, "a job needs at least one permission")
  .refine((p) => !FORBIDDEN_PERMISSIONS.some((f) => f in p), `never grant ${FORBIDDEN_PERMISSIONS.join(", ")}`);
export type Permissions = z.infer<typeof Permissions>;

/** `contents: read` and at most GitHub's implicit `metadata: read`: all a cross-repository token may carry. */
function readOnlyContents(p: Permissions): boolean {
  return p.contents === "read" && Object.entries(p).every(([k, v]) => (k === "contents" || k === "metadata") && v === "read");
}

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
    /**
     * Which App mints the token: the factory App (`globalhost-ai`, the default) or the merge App (`globalhost-merge`,
     * ADR-0015 §10, ADR-0025), whose key is separate and which only the ship workflow's `merge` job may use.
     */
    app: z.enum(["factory", "merge"]).default("factory"),
    /**
     * Mint for this repository instead of the caller's own: the security audit reading a private product repo
     * (ADR-0012 amendment 2026-12-11). Only `contents: read`, so a job with a target can never write anywhere.
     */
    target: z.object({ id: numericId, name: repoName }).strict().optional(),
  })
  .strict()
  .refine((j) => j.target === undefined || readOnlyContents(j.permissions), "a job with a target gets contents: read only")
  .refine((j) => j.target === undefined || j.app === "factory", "a job with a target mints with the factory App")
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
  .refine((r) => r.jobs.every((j) => j.workflowRef.startsWith(`${r.name}/.github/workflows/`)), "workflowRef must be in this repository")
  .refine((r) => r.jobs.every((j) => j.target === undefined || j.target.id !== r.id), "a target is another repository");
export type Repository = z.infer<typeof RepositorySchema>;

/** Whether any job mints for a `target` instead of its own repository. */
export function usesTargets(c: { repositories: ReadonlyArray<{ jobs: ReadonlyArray<{ target?: unknown }> }> }): boolean {
  return c.repositories.some((r) => r.jobs.some((j) => j.target !== undefined));
}

/** Whether any job mints with the merge App. */
export function usesMergeApp(c: { repositories: ReadonlyArray<{ jobs: ReadonlyArray<{ app?: "factory" | "merge" }> }> }): boolean {
  return c.repositories.some((r) => r.jobs.some((j) => j.app === "merge"));
}

export const BrokerConfigSchema = z
  .object({
    /** The factory GitHub App whose key the broker holds. */
    appId: numericId,
    /** The merge App (`globalhost-merge`), when the owner has created it. Jobs with `app: merge` need it. */
    mergeAppId: numericId.optional(),
    audience: z.string().regex(/^[A-Za-z0-9._:/-]{1,128}$/).default(DEFAULT_AUDIENCE),
    repositories: z
      .array(RepositorySchema)
      .refine((rs) => new Set(rs.map((r) => r.id)).size === rs.length, "duplicate repository id"),
    /**
     * Where the broker records that a workflow run has had its one `target` token (`gcs-once.ts`): an object per run
     * (`<prefix><run_id>-<run_attempt>`), created only if absent. Required when any job has a target.
     */
    oncePerRun: z
      .object({
        bucket: z.string().regex(/^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$/),
        prefix: z.string().regex(/^[a-z0-9-]+(\/[a-z0-9-]+)*\/$/),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine((c) => c.oncePerRun !== undefined || !usesTargets(c), "jobs with a target need oncePerRun")
  .refine((c) => c.mergeAppId !== undefined || !usesMergeApp(c), "jobs with app: merge need mergeAppId")
  .refine((c) => c.mergeAppId === undefined || c.mergeAppId !== c.appId, "the merge App must be a separate App");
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
  /** The merge App's PEM (GITHUB_MERGE_APP_PRIVATE_KEY_FILE), present exactly when a job uses the merge App. */
  mergeAppPrivateKey?: string;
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
  const key = readKey(env, "GITHUB_APP_PRIVATE_KEY_FILE", readFile);
  // The merge key is read only when a job needs it, and must be configured then: a missing key fails at startup.
  const mergeKey = usesMergeApp(broker) ? readKey(env, "GITHUB_MERGE_APP_PRIVATE_KEY_FILE", readFile) : undefined;
  if (mergeKey !== undefined && mergeKey === key) throw new ConfigError("the merge App's key is the factory App's key");
  const port = Number(env.PORT ?? "8080");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ConfigError("PORT is not a port number");
  return { broker, port, appPrivateKey: key, ...(mergeKey === undefined ? {} : { mergeAppPrivateKey: mergeKey }) };
}

function readKey(env: Env, name: "GITHUB_APP_PRIVATE_KEY_FILE" | "GITHUB_MERGE_APP_PRIVATE_KEY_FILE", readFile: (path: string) => string): string {
  const path = env[name];
  if (!path || !path.startsWith("/")) throw new ConfigError(`${name} is not an absolute path`);
  let key: string;
  try {
    key = readFile(path);
  } catch {
    throw new ConfigError(`${name} can't be read`);
  }
  if (!/-----BEGIN (RSA )?PRIVATE KEY-----/.test(key)) throw new ConfigError(`${name} is not a PEM private key`);
  return key;
}
