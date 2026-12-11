// `cloudflare-workers` deploy adapter (docs/PROFILES.md §3, ADR-0035): a Cloudflare Worker, with or without static
// assets. This module is what the factory calls: config validation, the release execution set, and the observer's view
// of a release. The observer holds no Cloudflare credential: `status`/`verifyLive` read the Worker's public health
// endpoint until it reports the merged commit (the contract `gce-vm-pull` uses, ADR-0022 §10). That proves what the
// Worker says it is, as for a VM: the Worker's code is trusted to report the variable the deploy set. The release
// workflow that deploys the Worker is ADR-0035 stage 2 and isn't rendered from here yet, and no profile allows this
// adapter until the `worker` profile (stage 4).
import { GLOB_PATTERN } from "@globalhost/core";
import type { DeployAdapter, ReleaseCtx, ReleaseExecutionSet, ReleaseHandle, ReleaseLiveness, ReleaseStatus } from "@globalhost/core";
import { HealthCheckError, SHA_PATTERN, isHealthUrl, readHealthCommit } from "@globalhost/adapter-gce-vm-pull";
import { cloudflareWorkersConfigSchema, WRANGLER_CONFIG_NAMES, type CloudflareWorkersConfig } from "./config.js";

export * from "./config.js";

export const ADAPTER_ID = "cloudflare-workers";
export const RELEASE_WORKFLOW = ".github/workflows/globalhost-release.yml";
/** How long the observer waits for the Worker to report the merged commit. A deploy reaches the edge in seconds. */
export const WORKER_HEALTH_WAIT_MINUTES = 5;

/**
 * What runs with the deploy credential or decides what it does: the release workflow, and every Wrangler configuration
 * file name in the configured file's directory (routes, custom domains and bindings are whatever Wrangler reads, and a
 * sibling `wrangler.json` beside a `wrangler.toml` must not slip in unescalated). The Worker's own code is built
 * without credentials and isn't in the set. Throws when a glob wouldn't be one the guardrails accept (a part path too
 * deep for it), so a set is never silently dropped.
 */
export function cloudflareWorkersReleaseSet(part: { name: string; path: string }, cfg: CloudflareWorkersConfig): ReleaseExecutionSet {
  const config = cloudflareWorkersConfigSchema.parse(cfg);
  const partDir = part.path.replace(/^\.\/+/, "").replace(/\/+$/, "");
  const cut = config.wranglerConfig.lastIndexOf("/");
  const dir = [partDir === "." ? "" : partDir, cut === -1 ? "" : config.wranglerConfig.slice(0, cut)].filter((s) => s !== "").join("/");
  const wrangler = WRANGLER_CONFIG_NAMES.map((f) => (dir === "" ? f : `${dir}/${f}`));
  for (const g of wrangler) if (!GLOB_PATTERN.test(g)) throw new Error("the part's path is too deep for its Wrangler configuration to be a release-set glob");
  return { globs: [...new Set([RELEASE_WORKFLOW, ...wrangler, ...(config.releaseInputs ?? [])])] };
}

export interface CloudflareWorkersDeps {
  fetch?: typeof globalThis.fetch;
}

function healthUrlOf(handle: ReleaseHandle): string {
  if (handle.adapter !== ADAPTER_ID) throw new Error(`handle belongs to adapter ${JSON.stringify(handle.adapter)}`);
  if (!SHA_PATTERN.test(handle.sha)) throw new Error("handle sha must be 40 lowercase hex characters");
  const url = handle.data.healthUrl;
  if (typeof url !== "string" || !isHealthUrl(url)) throw new Error("handle has no valid healthUrl");
  return url;
}

export function createCloudflareWorkersAdapter(deps: CloudflareWorkersDeps = {}): DeployAdapter<CloudflareWorkersConfig> {
  const doFetch = deps.fetch ?? globalThis.fetch;
  return {
    id: ADAPTER_ID,
    configSchema: cloudflareWorkersConfigSchema,
    capabilities: { preview: false, canary: false, rollback: false, asyncGate: false },

    releaseExecutionSet: (part, cfg) => cloudflareWorkersReleaseSet(part, cfg),

    // None yet: the guarantees belong to the release workflow (ADR-0035 stage 2), and a declaration made before that
    // workflow exists would be a promise nothing keeps. L3 is refused meanwhile (ADR-0033).
    releaseSafety: () => ({ buildDeploySplit: false, stagedRollout: false, autoRollback: false }),

    // The deploy itself is the release workflow's job; this only records what to watch. No I/O.
    async release(ctx: ReleaseCtx, cfg: CloudflareWorkersConfig): Promise<ReleaseHandle> {
      if (!SHA_PATTERN.test(ctx.sha)) throw new Error("release sha must be 40 lowercase hex characters");
      const config = cloudflareWorkersConfigSchema.parse(cfg);
      return { adapter: ADAPTER_ID, sha: ctx.sha, data: { healthUrl: config.healthUrl } };
    },

    async status(handle: ReleaseHandle): Promise<ReleaseStatus> {
      const url = healthUrlOf(handle);
      try {
        const commit = await readHealthCommit(url, doFetch);
        return commit === handle.sha
          ? { state: "succeeded", detail: "the Worker reports this commit" }
          : { state: "running", detail: "the Worker reports another commit" };
      } catch (e) {
        if (e instanceof HealthCheckError) return { state: "running", detail: `the health endpoint isn't answering: ${e.reason}` };
        throw e;
      }
    },

    /** Live only when the Worker itself reports the commit. Throws HealthCheckError when it can't be read. */
    async verifyLive(handle: ReleaseHandle): Promise<ReleaseLiveness> {
      const url = healthUrlOf(handle);
      const commit = await readHealthCommit(url, doFetch);
      return commit === handle.sha ? { state: "live", via: "health" } : { state: "not-live", reason: "not-updated", final: false };
    },
  };
}

/** The adapter as registered with the CLI, for validation; the observer builds its own with an injected fetch. */
export const cloudflareWorkers: DeployAdapter<CloudflareWorkersConfig> = createCloudflareWorkersAdapter();
