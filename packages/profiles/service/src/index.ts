// The `service` profile (docs/PROFILES.md §4.3), v0: detect, skill, verify, guidance, tests-first and toolchain for
// HTTP services in Python (uv) or Node. No previews yet (they need a per-product deploy workflow; see PROFILES.md).
import type { EnvironmentSpec, Profile, RepoSnapshot, Toolchain } from "@globalhost/core";
import { dependencyChange, detectBun, detectNode, detectPython, detectUv, joinToolchains } from "@globalhost/profile-toolchains";
import { ENV_FILE_GLOBS } from "@globalhost/profile-web-app";
import { serviceConfigSchema, type ServiceConfig } from "./config.js";
import { detectService, type ServiceDetection } from "./detect.js";
import { serviceGuidance } from "./guidance.js";
import { serviceTestsFirst, verifySteps } from "./verify.js";

export { DENIED_ENV, serviceConfigSchema, type ServiceConfig } from "./config.js";
export {
  declaresPythonDep,
  detectService,
  LANGUAGES,
  NODE_SERVERS,
  PYTHON_SERVERS,
  PYTHON_TOOLS,
  type Language,
  type PythonTool,
  type ServerFramework,
  type ServiceDetection,
} from "./detect.js";
export { serviceGuidance } from "./guidance.js";
export { NO_LOCKFILE, PYTHON_RUNNER_GLOBS, PYTHON_TEST_GLOBS, serviceInstall, serviceTest, serviceTestsFirst, UV_INSTALL, VERIFY_STEP_IDS, verifySteps } from "./verify.js";

/**
 * Package registries only, as for web-app (ADR-0011 `limited` networking): `allow_package_managers` already covers
 * PyPI, so uv installs from uv.lock without another host. Downloading a Python build (GitHub releases) isn't allowed.
 */
export const serviceEnvironment: EnvironmentSpec = { name: "globalhost-service", allowedHosts: [] };

/** Python and uv for a Python part; Node (and Bun when the part uses it) for a Node part. Read at the base commit. */
export async function serviceToolchain(repo: RepoSnapshot, part: { name: string; path: string }): Promise<Toolchain> {
  const d = await detectService(repo, part.path);
  if (d.language === "python") return joinToolchains(await detectPython(repo, part.path), await detectUv(repo, part.path));
  if (d.language === "node") {
    const node = await detectNode(repo, part.path);
    return d.packageManager === "bun" ? joinToolchains(node, await detectBun(repo, part.path)) : joinToolchains(node);
  }
  return joinToolchains();
}

const previewNotYet = (): Promise<never> => Promise.reject(new Error("service previews are not implemented yet"));

export const service: Profile<ServiceConfig, ServiceDetection> = {
  id: "service",
  version: "0.1.0",
  configSchema: serviceConfigSchema,
  detect: detectService,
  scaffold: { install: [] },
  skills: [{ name: "service", path: "skills/service" }],
  environment: serviceEnvironment,
  guidance: serviceGuidance,
  toolchain: serviceToolchain,
  verify: {
    steps: verifySteps,
    localSubset: ["install", "typecheck", "lint", "build", "test"],
  },
  testsFirst: serviceTestsFirst,
  preview: {
    kinds: [],
    outputs: [],
    inputs: [],
    build: previewNotYet,
    teardown: previewNotYet,
  },
  release: {
    defaultAdapter: "cloud-build-trigger",
    // Not gce-vm-pull: it packs node_modules and runs node, so it fits only some Node services; add it when one needs it.
    allowedAdapters: ["cloud-build-trigger", "cloud-run"],
  },
  guardrails: {
    immutable: [...ENV_FILE_GLOBS],
    checks: [dependencyChange],
  },
};
