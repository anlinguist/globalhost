// The `worker` profile (ADR-0035 §6), v0: detect, skill, verify, guidance, tests-first and toolchain for a Cloudflare
// Worker, with or without static assets. A Worker is a Node package for all of those, so the commands, config schema
// and tests-first check are the service profile's Node ones. Previews are declared but not built yet (ADR-0035
// stage 3); they will run on Cloudflare, so they need no GCP environments.
import type { EnvironmentSpec, Guardrail, PartCtx, Profile, RepoSnapshot, TestsFirstSpec, Toolchain } from "@globalhost/core";
import { dependencyChange, detectBun, detectNode, joinToolchains } from "@globalhost/profile-toolchains";
import { serviceConfigSchema, serviceTestsFirst, verifySteps, type ServiceConfig } from "@globalhost/profile-service";
import { ENV_FILE_GLOBS } from "@globalhost/profile-web-app";
import { detectWorker, detectWorkerNode, WRANGLER_CONFIGS, type WorkerDetection } from "./detect.js";
import { workerGuidance } from "./guidance.js";

export { detectWorker, detectWorkerNode, WRANGLER_CONFIGS, type WorkerDetection, type WranglerConfigName } from "./detect.js";
export { workerGuidance } from "./guidance.js";

/** `parts.<name>.config` for `profile: worker`: the service profile's command overrides and non-secret env. */
export const workerConfigSchema = serviceConfigSchema;
export type WorkerConfig = ServiceConfig;

/** Package registries only (ADR-0011 `limited` networking): an agent run never reaches Cloudflare's API. */
export const workerEnvironment: EnvironmentSpec = { name: "globalhost-worker", allowedHosts: [] };

/**
 * Wrangler's local secrets files (and their backups and variants, as for env files) and its local state directory,
 * at any depth in the part; agents never write them.
 */
export const DEV_VARS_GLOBS: readonly string[] = Object.freeze(["**/.dev.vars/**", "**/.dev.vars.*/**", "**/.dev.vars-*/**", "**/.dev.vars_*/**", "**/.dev.vars?/**", "**/.wrangler/**"]);

/** Every Wrangler configuration file name, at any depth in the part. */
export const WRANGLER_CONFIG_GLOBS: readonly string[] = Object.freeze(WRANGLER_CONFIGS.map((f) => `**/${f}`));

/**
 * A Wrangler configuration decides routes, custom domains, bindings and variables, so any change to one, or a new one
 * that Wrangler would prefer, needs the owner to look. This holds whatever the release adapter's config names (its
 * release execution set covers only the one file it deploys with, and only when the part has a release target).
 */
export const wranglerConfigChange: Guardrail = {
  id: "wrangler-config",
  paths: [...WRANGLER_CONFIG_GLOBS],
  approvalLabel: "approved:worker-config",
  evaluate: () => Promise.resolve({ kind: "needsApproval", reason: "a Wrangler configuration file changed" }),
};

/** Node's version for the part (and Bun's, when the part uses Bun), read at the run's base commit. */
export async function workerToolchain(repo: RepoSnapshot, part: { name: string; path: string }): Promise<Toolchain> {
  const node = await detectNode(repo, part.path);
  const { packageManager } = await detectWorkerNode(repo, part.path);
  return packageManager === "bun" ? joinToolchains(node, await detectBun(repo, part.path)) : joinToolchains(node);
}

/**
 * The service profile's tests-first check, with the Wrangler configuration pinned as a runner file: a Workers test
 * pool reads it (entry point, variables, aliases, compatibility flags), so a first commit can't change it.
 */
export function workerTestsFirst(part: PartCtx<WorkerConfig, WorkerDetection>): TestsFirstSpec | undefined {
  const spec = serviceTestsFirst(part);
  return spec === undefined ? undefined : { ...spec, runnerFiles: [...new Set([...spec.runnerFiles, ...WRANGLER_CONFIG_GLOBS])] };
}

const previewNotYet = (): Promise<never> => Promise.reject(new Error("worker previews are not implemented yet (ADR-0035 stage 3)"));

export const worker: Profile<WorkerConfig, WorkerDetection> = {
  id: "worker",
  version: "0.1.0",
  configSchema: workerConfigSchema,
  detect: detectWorker,
  scaffold: { install: [] },
  skills: [{ name: "worker", path: "skills/worker" }],
  environment: workerEnvironment,
  guidance: workerGuidance,
  toolchain: workerToolchain,
  verify: {
    steps: (part: PartCtx<WorkerConfig, WorkerDetection>) => verifySteps(part),
    localSubset: ["install", "typecheck", "lint", "build", "test"],
  },
  testsFirst: workerTestsFirst,
  preview: {
    kinds: ["url", "screenshots"],
    outputs: ["url"],
    inputs: [],
    // A Worker preview runs on Cloudflare, in no GCP project, so it asks for no `environments`.
    needsEnvironments: false,
    build: previewNotYet,
    teardown: previewNotYet,
  },
  release: {
    defaultAdapter: "cloudflare-workers",
    allowedAdapters: ["cloudflare-workers"],
  },
  guardrails: {
    immutable: [...ENV_FILE_GLOBS, ...DEV_VARS_GLOBS],
    checks: [dependencyChange, wranglerConfigChange],
  },
};
