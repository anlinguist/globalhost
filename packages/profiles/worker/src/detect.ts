import type { RepoSnapshot } from "@globalhost/core";
import { detectService, serviceConfigSchema, type ServiceDetection } from "@globalhost/profile-service";

/** Wrangler configuration file names, in Wrangler's own order of preference. */
export const WRANGLER_CONFIGS = ["wrangler.jsonc", "wrangler.json", "wrangler.toml"] as const;
export type WranglerConfigName = (typeof WRANGLER_CONFIGS)[number];

/**
 * A Worker is a Node package for everything the verify steps need (package manager, scripts, TypeScript), so the
 * detection is the service profile's Node detection plus which Wrangler configuration the part has.
 */
export interface WorkerDetection extends ServiceDetection {
  wranglerConfig: WranglerConfigName | "none";
}

function join(dir: string, file: string): string {
  return dir === "." || dir === "" ? file : `${dir.replace(/\/+$/, "")}/${file}`;
}

/**
 * Is `path` a Cloudflare Worker? A Wrangler configuration file beside a package.json. Only file names are read here,
 * never the configuration's contents, and everything returned except `evidence` (and `testScript`) is drawn from fixed
 * sets, so it can go in a prompt.
 */
export async function detectWorker(repo: RepoSnapshot, path: string): Promise<WorkerDetection> {
  const wranglerConfig = WRANGLER_CONFIGS.find((f) => repo.files.includes(join(path, f))) ?? "none";
  const base = await detectService(repo, path);
  // A Worker's commands are Node's. A Python project in the same directory isn't what this profile verifies.
  const node: ServiceDetection =
    base.language === "node"
      ? base
      : { ...base, language: "none", framework: "none", packageManager: "none", pythonTools: { pytest: false, mypy: false, pyright: false, ruff: false }, typescript: false };
  const evidence: string[] = [];
  let confidence = 0;
  if (wranglerConfig === "none") evidence.push("no wrangler.jsonc, wrangler.json or wrangler.toml");
  else {
    confidence = 0.9;
    evidence.push(`${join(path, wranglerConfig)} present`);
    if (node.language !== "node") {
      confidence = 0.5;
      evidence.push("no package.json beside it; set config.install and the other commands");
    } else if (node.packageManager === "none") {
      confidence -= 0.1;
      evidence.push("no Node lockfile; set config.install and the other commands");
    }
  }
  return {
    ...node,
    ...(node.testScript === undefined ? {} : { testScript: node.testScript }),
    confidence: Math.round(confidence * 100) / 100,
    evidence,
    suggestedConfig: serviceConfigSchema.parse({}),
    wranglerConfig,
  };
}
