// `parts.<name>.release[].config` for `adapter: cloudflare-workers` (docs/PROFILES.md §3, ADR-0035). Every value ends
// up in a workflow file or a command line, so each is a closed character set.
import { GLOB_PATTERN, z } from "@globalhost/core";
import { REL_PATH_PATTERN, isHealthUrl } from "@globalhost/adapter-gce-vm-pull";

/** A Worker script name: lowercase letters, digits and inner dashes, at most 63 characters. */
export const WORKER_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** A Wrangler configuration file, relative to the part's path. */
export const WRANGLER_CONFIG_PATTERN = /(?:^|\/)wrangler\.(?:jsonc|json|toml)$/;

export const cloudflareWorkersConfigSchema = z.strictObject({
  /** The Worker's script name, as `name` in its Wrangler configuration. */
  worker: z.string().regex(WORKER_NAME_PATTERN, { error: "must be a Worker name: lowercase letters, digits and inner dashes" }),
  /** The Worker's public health endpoint, `https://<host>/api/health`; the release observer polls it. */
  healthUrl: z.string().refine(isHealthUrl, { error: "must be https://<host>/api/health with no query, fragment or credentials" }),
  /** The Wrangler configuration file, relative to the part's path. It decides routes and bindings, so it is in the release set. */
  wranglerConfig: z
    .string()
    .regex(REL_PATH_PATTERN, { error: "must be a relative path without `.`-prefixed segments" })
    .regex(WRANGLER_CONFIG_PATTERN, { error: "must be a wrangler.jsonc, wrangler.json or wrangler.toml file" })
    .default("wrangler.jsonc"),
  /** Repo-relative globs of anything else that runs with release credentials. Rarely needed. */
  releaseInputs: z.array(z.string().regex(GLOB_PATTERN, { error: "must be a glob" })).max(100).optional(),
});

export type CloudflareWorkersConfig = z.output<typeof cloudflareWorkersConfigSchema>;
export type CloudflareWorkersConfigInput = z.input<typeof cloudflareWorkersConfigSchema>;
