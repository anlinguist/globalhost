// `cloud-run` deploy adapter (ADR-0032; ADR-0015 §9). A release is built with no cloud identity, exported as an OCI
// image layout, and deployed by a separate job that runs no product code: it verifies the layout against the build's
// digest, pushes exactly those bytes, creates a tagged no-traffic revision, health-checks it, moves traffic in steps
// and rolls back on any failure (`rollout.ts`). This module is what the factory calls: config validation, the release
// execution set, the ADR-0015 §9 declaration, and the observer's read-only view of a release.
import { revisionReady, servingRevision } from "@globalhost/adapter-cloud-build-trigger";
import { GCP_PROJECT_PATTERN, type DeployAdapter, type ReleaseCtx, type ReleaseExecutionSet, type ReleaseHandle, type ReleaseLiveness, type ReleaseSafety, type ReleaseStatus, z } from "@globalhost/core";
import { cloudRunConfigSchema, isStaged, type CloudRunConfig } from "./config.js";
import { createCloudRunApi, TRAFFIC_REVISION, type CloudRunApi } from "./run-api.js";
import { COMMIT_LABEL, ingressIndex } from "./rollout.js";
import { RELEASE_WORKFLOW } from "./render.js";

export * from "./config.js";
export * from "./health.js";
export * from "./oci.js";
export * from "./render.js";
export * from "./rollout.js";
export * from "./run-api.js";

export const ADAPTER_ID = "cloud-run";
const SHA_PATTERN = /^[0-9a-f]{40}$/;

/**
 * What runs with deploy credentials: the release workflow (its deploy job holds the deployer identity). The build job
 * runs product code, Dockerfile included, but holds no credentials, and only its digest-checked output is deployed,
 * so build tooling isn't in the set (ADR-0032 §2).
 */
export const RELEASE_SET_GLOBS: readonly string[] = Object.freeze([RELEASE_WORKFLOW]);

export function cloudRunReleaseSet(cfg: CloudRunConfig): ReleaseExecutionSet {
  const config = cloudRunConfigSchema.parse(cfg);
  return { globs: [...new Set([...RELEASE_SET_GLOBS, ...(config.releaseInputs ?? [])])] };
}

/** ADR-0015 §9 for a config: always split and auto-rolled-back; staged unless the steps go straight to 100%. */
export function cloudRunReleaseSafety(cfg: unknown): ReleaseSafety {
  const parsed = cloudRunConfigSchema.safeParse(cfg);
  if (!parsed.success) return { buildDeploySplit: false, stagedRollout: false, autoRollback: false };
  return { buildDeploySplit: true, stagedRollout: isStaged(parsed.data), autoRollback: true };
}

const handleSchema = z.strictObject({
  project: z.string().regex(GCP_PROJECT_PATTERN),
  region: cloudRunConfigSchema.shape.region,
  service: cloudRunConfigSchema.shape.service,
  image: cloudRunConfigSchema.shape.image,
  /** Set by the deploy step once it knows it; `rollback()` needs it. */
  previous: z.string().regex(/^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/).optional(),
});

export interface CloudRunAdapterDeps {
  /** A token for a principal with run.services.get and run.revisions.get (the release observer); update for rollback(). */
  accessToken(): Promise<string>;
  fetch?: typeof globalThis.fetch;
  /** Tests: build the API from the handle's data. */
  api?: (d: z.output<typeof handleSchema>) => CloudRunApi;
}

function parseHandle(handle: ReleaseHandle) {
  if (handle.adapter !== ADAPTER_ID) throw new Error(`handle belongs to adapter ${JSON.stringify(handle.adapter)}`);
  if (!SHA_PATTERN.test(handle.sha)) throw new Error("handle sha must be 40 lowercase hex characters");
  return handleSchema.parse(handle.data);
}

export function createCloudRunAdapter(deps: CloudRunAdapterDeps): DeployAdapter<CloudRunConfig> {
  const apiFor = (d: z.output<typeof handleSchema>) =>
    deps.api?.(d) ?? createCloudRunApi({ project: d.project, region: d.region, service: d.service, accessToken: deps.accessToken, ...(deps.fetch ? { fetch: deps.fetch } : {}) });

  /** Is `sha` what prod serves: 100% on one ready revision labelled with it, running a digest of the configured image. */
  async function liveness(handle: ReleaseHandle): Promise<ReleaseLiveness> {
    const d = parseHandle(handle);
    const api = apiFor(d);
    const svc = await api.getService();
    const serving = servingRevision(svc);
    if ("reason" in serving) return { state: "not-live", reason: serving.reason, final: false };
    const rev = await api.getRevision(serving.revision);
    if (rev.labels?.[COMMIT_LABEL] !== handle.sha) return { state: "not-live", reason: "not-updated", final: false };
    if (!revisionReady(rev)) return { state: "not-live", reason: "not-ready", final: false };
    let image: string | undefined;
    try {
      image = rev.containers?.[ingressIndex(rev.containers)]?.image;
    } catch {
      image = undefined;
    }
    if (!image || !new RegExp(`^${d.image.replace(/[.]/g, "\\.")}@sha256:[0-9a-f]{64}$`).test(image)) return { state: "not-live", reason: "not-updated", final: false };
    return { state: "live", via: "digest" };
  }

  return {
    id: ADAPTER_ID,
    configSchema: cloudRunConfigSchema,
    capabilities: { preview: false, canary: true, rollback: true, asyncGate: false },
    releaseExecutionSet: (_part, cfg) => cloudRunReleaseSet(cfg),
    releaseSafety: (cfg) => cloudRunReleaseSafety(cfg),

    // The deploy itself is the release workflow's deploy job; this only records what to watch. No I/O.
    async release(ctx: ReleaseCtx, cfg: CloudRunConfig): Promise<ReleaseHandle> {
      if (!SHA_PATTERN.test(ctx.sha)) throw new Error("release sha must be 40 lowercase hex characters");
      if (!GCP_PROJECT_PATTERN.test(ctx.environment.gcpProject)) throw new Error("cloud-run needs environments.prod.gcpProject");
      const c = cloudRunConfigSchema.parse(cfg);
      return { adapter: ADAPTER_ID, sha: ctx.sha, data: { project: ctx.environment.gcpProject, region: c.region, service: c.service, image: c.image } };
    },

    async status(handle: ReleaseHandle): Promise<ReleaseStatus> {
      const live = await liveness(handle);
      return live.state === "live" ? { state: "succeeded", detail: "the service serves this commit" } : { state: "running", detail: "the service doesn't serve this commit yet" };
    },

    verifyLive: liveness,

    /** Puts 100% back on the revision the deploy step recorded as previous. The deploy step does this itself on failure. */
    async rollback(handle: ReleaseHandle): Promise<void> {
      const d = parseHandle(handle);
      if (!d.previous) throw new Error("rollback: the handle doesn't name a previous revision");
      const api = apiFor(d);
      const svc = await api.getService();
      await api.updateService({ ...svc, traffic: [{ type: TRAFFIC_REVISION, revision: d.previous, percent: 100 }] });
    },
  };
}

/** The adapter as registered with the CLI, for validation; the observer builds its own with an access token. */
export const cloudRun: DeployAdapter<CloudRunConfig> = createCloudRunAdapter({
  accessToken: () => Promise.reject(new Error("cloud-run: no access-token provider configured")),
});
