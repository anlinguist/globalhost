import type { RepoSnapshot } from "@globalhost/core";
import { detectService, serviceConfigSchema, type ServiceDetection } from "@globalhost/profile-service";

/** Wrangler configuration file names. When a part has several, the first here is reported; all are guarded alike. */
export const WRANGLER_CONFIGS = ["wrangler.json", "wrangler.jsonc", "wrangler.toml"] as const;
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
 * The service profile's detection of `path` as a Node package. It prefers a Python project when the directory has
 * both manifests; a Worker's commands are Node's, so the Python manifest is hidden from it.
 */
export async function detectWorkerNode(repo: RepoSnapshot, path: string): Promise<ServiceDetection> {
  const pyproject = join(path, "pyproject.toml");
  const view: RepoSnapshot = { files: repo.files.filter((f) => f !== pyproject), readFile: (p) => (p === pyproject ? Promise.resolve(undefined) : repo.readFile(p)) };
  return detectService(view, path);
}

/**
 * Is `path` a Cloudflare Worker? A Wrangler configuration file beside a package.json. Only file names are read here,
 * never the configuration's contents, and everything returned except `evidence` (and `testScript`) is drawn from fixed
 * sets, so it can go in a prompt.
 */
export async function detectWorker(repo: RepoSnapshot, path: string): Promise<WorkerDetection> {
  const wranglerConfig = WRANGLER_CONFIGS.find((f) => repo.files.includes(join(path, f))) ?? "none";
  const node = await detectWorkerNode(repo, path);
  const evidence: string[] = [];
  let confidence = 0;
  if (wranglerConfig === "none") evidence.push("no wrangler.json, wrangler.jsonc or wrangler.toml");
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
  return { ...node, confidence: Math.round(confidence * 100) / 100, evidence, suggestedConfig: serviceConfigSchema.parse({}), wranglerConfig };
}
