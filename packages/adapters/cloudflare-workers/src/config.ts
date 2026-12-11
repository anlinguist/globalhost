// `parts.<name>.release[].config` for `adapter: cloudflare-workers` (docs/PROFILES.md §3, ADR-0035). Every value ends
// up in a workflow file or a command line, so each is a closed character set.
import { GLOB_PATTERN, z } from "@globalhost/core";
import { isHealthUrl } from "@globalhost/adapter-gce-vm-pull";

/**
 * A Worker script name: lowercase letters, digits and inner dashes. At most 50 characters, so `pr-<n>-<name>` (a
 * preview's host label, ADR-0035 §5) fits in one DNS label.
 */
export const WORKER_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,48}[a-z0-9])?$/;
/**
 * The health URL of a public DNS name: lowercase labels, at least two, an alphabetic last label (so no IP address and
 * no single-label internal name), no port. Narrower than the shared health URL check, which only a `fetch` reads.
 */
export const WORKER_HEALTH_URL_PATTERN = /^https:\/\/(?=[a-z0-9.-]{4,253}\/)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}\/api\/health$/;
/** Directories a build or an install writes: a configuration there isn't a tracked file a PR's diff would show. */
const GENERATED_DIR = /(?:^|\/)(?:dist|build|out|node_modules)(?:\/|$)/;
/**
 * A Wrangler configuration file, relative to the part's path: at most two directories deep, never in generated output.
 */
export const WRANGLER_CONFIG_PATTERN = /^(?=.{1,100}$)(?:[A-Za-z0-9_][A-Za-z0-9_-]*\/){0,2}wrangler\.(?:jsonc|json|toml)$/;
/** Every Wrangler configuration file name. All three in the configured file's directory are in the release set. */
export const WRANGLER_CONFIG_NAMES = ["wrangler.json", "wrangler.jsonc", "wrangler.toml"] as const;

/** An npm script name, as the build job runs it (`npm run <name>`). */
const NPM_SCRIPT_PATTERN = /^[a-z][a-z0-9:_-]{0,40}$/;
/** The built static assets, relative to the part's path: a plain directory path, at most four segments. */
export const ASSETS_DIR_PATTERN = /^(?=.{1,100}$)[A-Za-z0-9_][A-Za-z0-9_-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_-]*){0,3}$/;
/** The Secret Manager secret holding the deploy token: `projects/<project>/secrets/<name>`. The job reads its latest version. */
export const DEPLOY_SECRET_PATTERN = /^projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/secrets\/[A-Za-z0-9_-]{1,255}$/;

const buildSchema = z.strictObject({
  nodeVersion: z.number().int().min(22).max(24).default(24),
  /** npm scripts run after `npm ci`, in order. */
  scripts: z.array(z.string().regex(NPM_SCRIPT_PATTERN, { error: "must be an npm script name" })).min(1).max(5).default(["build"]),
});

export const cloudflareWorkersConfigSchema = z.strictObject({
  /** The Worker's script name, as `name` in its Wrangler configuration. */
  worker: z.string().regex(WORKER_NAME_PATTERN, { error: "must be a Worker name: lowercase letters, digits and inner dashes, at most 50 characters" }),
  /** The Worker's public health endpoint, `https://<host>/api/health`; the release observer polls it. */
  healthUrl: z
    .string()
    .regex(WORKER_HEALTH_URL_PATTERN, { error: "must be https://<public DNS name>/api/health: lowercase, no port, query, fragment or credentials" })
    .refine(isHealthUrl, { error: "must be https://<host>/api/health with no query, fragment or credentials" }),
  /** The Wrangler configuration file, relative to the part's path. It decides routes and bindings, so it is in the release set. */
  wranglerConfig: z
    .string()
    .regex(WRANGLER_CONFIG_PATTERN, { error: "must be a wrangler.jsonc, wrangler.json or wrangler.toml file, at most two directories below the part" })
    .refine((p) => !GENERATED_DIR.test(p), { error: "must be a tracked file, not one under dist, build, out or node_modules" })
    .default("wrangler.jsonc"),
  /** How the release workflow's build job builds the Worker. No credentials exist in that job. */
  build: buildSchema.default({ nodeVersion: 24, scripts: ["build"] }),
  /** The built static assets directory, relative to the part's path (the Wrangler configuration's `assets.directory`). Omit for a Worker with none. */
  assets: z.string().regex(ASSETS_DIR_PATTERN, { error: "must be a directory path relative to the part" }).optional(),
  /** Where the deploy token lives (set by the owner's Pulumi). Needed to render the release workflow, not to observe. */
  deploySecret: z.string().regex(DEPLOY_SECRET_PATTERN, { error: "must be projects/<project>/secrets/<name>" }).optional(),
  /** Repo-relative globs of anything else that runs with release credentials. Rarely needed. */
  releaseInputs: z.array(z.string().regex(GLOB_PATTERN, { error: "must be a glob" })).max(100).optional(),
});

export type CloudflareWorkersConfig = z.output<typeof cloudflareWorkersConfigSchema>;
export type CloudflareWorkersConfigInput = z.input<typeof cloudflareWorkersConfigSchema>;
