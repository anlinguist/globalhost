// `gce-vm-pull` deploy adapter (docs/PROFILES.md §3, ADR-0022 §8-12): a release is built without credentials, signed
// with Cloud KMS by a job that runs no product code, and pulled by the VM itself, which verifies it before running it.
// Nothing in CI can reach the VM. This module is what the factory calls: config validation, the release execution set,
// and the observer's view of a release (`status`/`verifyLive` read the app's public health endpoint until it reports
// the merged commit). The signer is `publish.ts`; the VM side is `templates/gce-vm-pull/deploy/globalhost-pull.mjs`.
import type { DeployAdapter, ReleaseCtx, ReleaseExecutionSet, ReleaseHandle, ReleaseLiveness, ReleaseStatus } from "@globalhost/core";
import { gceVmPullConfigSchema, type GceVmPullConfig } from "./config.js";
import { HealthCheckError, isHealthUrl, readHealthCommit } from "./health.js";
import { SHA_PATTERN } from "./manifest.js";
import { RELEASE_WORKFLOW } from "./render.js";

export * from "./config.js";
export * from "./health.js";
export * from "./manifest.js";
export * from "./publish.js";
export * from "./render.js";

export const ADAPTER_ID = "gce-vm-pull";
/** How long the observer waits for the VM to report the merged commit before calling the release failed (ADR-0022 §10). */
export const HEALTH_WAIT_MINUTES = 15;

/**
 * What runs with release credentials or on the VM as root: the release workflow (its publish job holds the signing
 * identity) and everything under `deploy/` (the puller and the units). The build job runs product code but holds no
 * credentials, and its output is signed as-is, so build tooling isn't in the set.
 */
export const RELEASE_SET_GLOBS: readonly string[] = Object.freeze([RELEASE_WORKFLOW, "deploy/**"]);

export function gceVmPullReleaseSet(cfg: GceVmPullConfig): ReleaseExecutionSet {
  const config = gceVmPullConfigSchema.parse(cfg);
  return { globs: [...new Set([...RELEASE_SET_GLOBS, ...(config.releaseInputs ?? [])])] };
}

export interface GceVmPullDeps {
  fetch?: typeof globalThis.fetch;
}

function healthUrlOf(handle: ReleaseHandle): string {
  if (handle.adapter !== ADAPTER_ID) throw new Error(`handle belongs to adapter ${JSON.stringify(handle.adapter)}`);
  if (!SHA_PATTERN.test(handle.sha)) throw new Error("handle sha must be 40 lowercase hex characters");
  const url = handle.data.healthUrl;
  if (typeof url !== "string" || !isHealthUrl(url)) throw new Error("handle has no valid healthUrl");
  return url;
}

export function createGceVmPullAdapter(deps: GceVmPullDeps = {}): DeployAdapter<GceVmPullConfig> {
  const doFetch = deps.fetch ?? globalThis.fetch;
  return {
    id: ADAPTER_ID,
    configSchema: gceVmPullConfigSchema,
    // The VM rolls back a release whose health check fails, on its own; the factory has no rollback call to make.
    capabilities: { preview: false, canary: false, rollback: false, asyncGate: false },

    releaseExecutionSet: (_part, cfg) => gceVmPullReleaseSet(cfg),

    // The build holds no credentials and the VM runs exactly the signed artifact; the puller rolls back a release whose
    // health check fails. But one VM switches all traffic at once: a health-gated cutover, not a staged rollout. So L3
    // is refused until the owner decides otherwise (ADR-0032, owner decision 7).
    releaseSafety: () => ({ buildDeploySplit: true, stagedRollout: false, autoRollback: true }),

    // The release itself is the workflow's publish job; this only records what to watch. No I/O.
    async release(ctx: ReleaseCtx, cfg: GceVmPullConfig): Promise<ReleaseHandle> {
      if (!SHA_PATTERN.test(ctx.sha)) throw new Error("release sha must be 40 lowercase hex characters");
      const config = gceVmPullConfigSchema.parse(cfg);
      return { adapter: ADAPTER_ID, sha: ctx.sha, data: { healthUrl: config.healthUrl } };
    },

    async status(handle: ReleaseHandle): Promise<ReleaseStatus> {
      const url = healthUrlOf(handle);
      try {
        const commit = await readHealthCommit(url, doFetch);
        return commit === handle.sha
          ? { state: "succeeded", detail: "the VM reports this commit" }
          : { state: "running", detail: "the VM reports another commit" };
      } catch (e) {
        if (e instanceof HealthCheckError) return { state: "running", detail: `the health endpoint isn't answering: ${e.reason}` };
        throw e;
      }
    },

    /** Live only when the app itself reports the commit. Throws HealthCheckError when it can't be read. */
    async verifyLive(handle: ReleaseHandle): Promise<ReleaseLiveness> {
      const url = healthUrlOf(handle);
      const commit = await readHealthCommit(url, doFetch);
      return commit === handle.sha ? { state: "live", via: "health" } : { state: "not-live", reason: "not-updated", final: false };
    },
  };
}

/** The adapter as registered with the CLI, for validation; the observer builds its own with an injected fetch. */
export const gceVmPull: DeployAdapter<GceVmPullConfig> = createGceVmPullAdapter();
