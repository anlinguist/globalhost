// `parts.<name>.release[].config` for `adapter: cloud-run` (ADR-0033). Every value is rendered into the release
// workflow, so each is a closed character set. Defaults are the ADR's recommended ones (its "Owner decisions").
import { CLOUD_RUN_SERVICE_PATTERN } from "@globalhost/adapter-cloud-build-trigger";
import { GLOB_PATTERN, REGION_PATTERN, z } from "@globalhost/core";

/**
 * An Artifact Registry Docker repository path, `<location>-docker.pkg.dev/<project>/<repository>/<image>`, with no tag
 * or digest: the deploy step pushes by digest and tags with the commit.
 */
export const IMAGE_PATTERN =
  /^(?<host>[a-z][a-z0-9-]{1,30}-docker\.pkg\.dev)\/(?<project>[a-z][a-z0-9-]{4,28}[a-z0-9])\/(?<repository>[a-z][a-z0-9-]{0,62})\/(?<name>[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?(?:\/[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?){0,3})$/;
/** Repo-relative path: `.`, or segments with no leading `/` and no `.`-prefixed segment (so no `..`, nothing hidden). */
export const REL_PATH_PATTERN = /^(?:\.|(?=.{1,200}$)[A-Za-z0-9_][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*){0,9})$/;
/** The health path the app serves: `/` plus URL-safe segments, no query or fragment. */
export const HEALTH_PATH_PATTERN = /^\/(?:[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*)?$/;

export const DEFAULT_STEPS: readonly number[] = Object.freeze([10, 50, 100]);
export const DEFAULT_HEALTH = Object.freeze({ path: "/api/health", expectCommit: true, probes: 10, intervalSeconds: 6, maxLatencyMs: 2000, maxFailureRatio: 0 });
export const DEFAULT_SOAK_SECONDS = 180;

const steps = z
  .array(z.number().int().min(1).max(100))
  .min(1)
  .max(5)
  .refine((s) => s.every((p, i) => i === 0 || p > s[i - 1]!), { error: "steps must be strictly increasing" })
  .refine((s) => s.at(-1) === 100, { error: "the last step must be 100" });

const relPath = z.string().regex(REL_PATH_PATTERN, { error: "must be a repo-relative path" });

export const cloudRunConfigSchema = z.strictObject({
  /** The Cloud Run service, in `environments.prod.gcpProject`. */
  service: z.string().regex(CLOUD_RUN_SERVICE_PATTERN, { error: "must be a Cloud Run service name" }),
  region: z.string().regex(REGION_PATTERN, { error: "must be a GCP region such as us-central1" }),
  /** Where the deploy step pushes the built image: `<location>-docker.pkg.dev/<project>/<repository>/<image>`. */
  image: z.string().regex(IMAGE_PATTERN, { error: "must be <location>-docker.pkg.dev/<project>/<repository>/<image>, with no tag or digest" }),
  build: z
    .strictObject({
      /** The Docker build context, repo-relative. */
      context: relPath.default("."),
      /** The Dockerfile, repo-relative. */
      dockerfile: relPath.default("Dockerfile"),
    })
    .default({ context: ".", dockerfile: "Dockerfile" }),
  /** Synthetic health checks against the new revision's own tagged URL. */
  health: z
    .strictObject({
      /** The path probed; it must answer 200 (and, with `expectCommit`, `{"commit":"<sha>"}`). */
      path: z.string().regex(HEALTH_PATH_PATTERN, { error: "must be an absolute path with no query or fragment" }).default(DEFAULT_HEALTH.path),
      /** Require the body to report the merged commit, as the gce-vm-pull health contract does. */
      expectCommit: z.boolean().default(DEFAULT_HEALTH.expectCommit),
      /** Probes before any traffic moves (and the minimum per traffic step). */
      probes: z.number().int().min(3).max(60).default(DEFAULT_HEALTH.probes),
      intervalSeconds: z.number().int().min(1).max(60).default(DEFAULT_HEALTH.intervalSeconds),
      /** A probe slower than this fails. */
      maxLatencyMs: z.number().int().min(100).max(10_000).default(DEFAULT_HEALTH.maxLatencyMs),
      /** Share of probes in one window that may fail. 0: any failure rolls back. */
      maxFailureRatio: z.number().min(0).max(0.5).default(DEFAULT_HEALTH.maxFailureRatio),
    })
    .default({ ...DEFAULT_HEALTH }),
  rollout: z
    .strictObject({
      /** Traffic percentages for the new revision, in order; the last is 100. `[100]` is not a staged rollout. */
      steps: steps.default([...DEFAULT_STEPS]),
      /** How long each step is watched (probes keep running) before the next. Also applies after 100%. */
      soakSeconds: z.number().int().min(30).max(1800).default(DEFAULT_SOAK_SECONDS),
      /**
       * Real-traffic 5xx gate per step, from Cloud Monitoring's request_count for the new revision. Below `minRequests`
       * in the window it's inconclusive and only the synthetic probes decide. Omit to rely on probes alone.
       */
      errorRate: z
        .strictObject({
          maxRatio: z.number().min(0).max(0.5).default(0.05),
          minRequests: z.number().int().min(1).max(100_000).default(20),
        })
        .optional(),
    })
    .default({ steps: [...DEFAULT_STEPS], soakSeconds: DEFAULT_SOAK_SECONDS }),
  /** Repo-relative globs of anything else that runs with deploy credentials. Rarely needed. */
  releaseInputs: z.array(z.string().regex(GLOB_PATTERN, { error: "must be a glob" })).max(100).optional(),
});
export type CloudRunConfig = z.output<typeof cloudRunConfigSchema>;
export type CloudRunConfigInput = z.input<typeof cloudRunConfigSchema>;

export interface ImageParts {
  host: string;
  project: string;
  repository: string;
  /** The repository path the registry API uses: `<project>/<repository>/<image>`. */
  path: string;
}

export function imageParts(image: string): ImageParts {
  const m = IMAGE_PATTERN.exec(image);
  if (!m?.groups) throw new Error("image must be <location>-docker.pkg.dev/<project>/<repository>/<image>");
  const { host = "", project = "", repository = "", name = "" } = m.groups;
  return { host, project, repository, path: `${project}/${repository}/${name}` };
}

/** A staged rollout moves some traffic, but not all, before 100%. */
export const isStaged = (cfg: CloudRunConfig): boolean => cfg.rollout.steps.some((p) => p < 100);
