// The `worker` profile (ADR-0035 §6), v0: detect, skill, verify, guidance, tests-first and toolchain for a Cloudflare
// Worker, with or without static assets. A Worker is a Node package for all of those, so the commands, config schema
// and tests-first check are the service profile's Node ones. Previews are declared but not built yet (ADR-0035
// stage 3); they will run on Cloudflare, so they need no GCP environments.
import type { EnvironmentSpec, PartCtx, Profile } from "@globalhost/core";
import { dependencyChange } from "@globalhost/profile-toolchains";
import { serviceConfigSchema, serviceTestsFirst, serviceToolchain, verifySteps, type ServiceConfig } from "@globalhost/profile-service";
import { ENV_FILE_GLOBS } from "@globalhost/profile-web-app";
import { detectWorker, type WorkerDetection } from "./detect.js";
import { workerGuidance } from "./guidance.js";

export { detectWorker, WRANGLER_CONFIGS, type WorkerDetection, type WranglerConfigName } from "./detect.js";
export { workerGuidance } from "./guidance.js";

/** `parts.<name>.config` for `profile: worker`: the service profile's command overrides and non-secret env. */
export const workerConfigSchema = serviceConfigSchema;
export type WorkerConfig = ServiceConfig;

/** Package registries only (ADR-0011 `limited` networking): an agent run never reaches Cloudflare's API. */
export const workerEnvironment: EnvironmentSpec = { name: "globalhost-worker", allowedHosts: [] };

/** Wrangler's local secrets files, at any depth in the part; agents never write them. */
export const DEV_VARS_GLOBS: readonly string[] = Object.freeze(["**/.dev.vars/**", "**/.dev.vars.*/**"]);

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
  toolchain: serviceToolchain,
  verify: {
    steps: (part: PartCtx<WorkerConfig, WorkerDetection>) => verifySteps(part),
    localSubset: ["install", "typecheck", "lint", "build", "test"],
  },
  testsFirst: (part: PartCtx<WorkerConfig, WorkerDetection>) => serviceTestsFirst(part),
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
    checks: [dependencyChange],
  },
};
