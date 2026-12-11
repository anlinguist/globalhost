import type { PartCtx } from "@globalhost/core";
import { verifySteps, type ServiceConfig } from "@globalhost/profile-service";
import type { WorkerDetection } from "./detect.js";

function shellEnv(env: Record<string, string>): string {
  return Object.entries(env)
    .map(([k, v]) => `${k}=${/^[A-Za-z0-9._/:,@+-]*$/.test(v) ? v : `'${v.replace(/'/g, `'\\''`)}'`}`)
    .join(" ");
}

/**
 * The worker section of a run's task message. Built from the part's factory.yaml entry (owner-authored) and detection
 * fields drawn from fixed sets, never from repo text. The skill (skills/worker) carries the how-to.
 */
export function workerGuidance(part: PartCtx<ServiceConfig, WorkerDetection>): string {
  const { config, detection } = part;
  const where = part.path === "." ? "the repo root" : `\`${part.path}/\``;
  const using = detection.packageManager === "none" ? "with no lockfile (the owner sets the commands in factory.yaml; until then install fails, and that is expected)" : `using ${detection.packageManager}`;
  const steps = verifySteps(part);
  const lines = [
    `## Part \`${part.name}\` (worker)`,
    "",
    `A Cloudflare Worker at ${where}, ${using}. Follow the worker skill. Run every command from ${where}.`,
    "",
    "Before you finish, run these in order and fix what fails (environment shown before each command where it matters):",
    "",
    ...steps.map((s) => `- ${s.id}: \`${s.env && Object.keys(s.env).length > 0 ? `${shellEnv(s.env)} ` : ""}${s.run}\``),
    "",
  ];
  if (!steps.some((s) => s.id === "test")) {
    lines.push("The part has no test command yet. Record a failed check named `test (repo has none)` in your report so the PR shows the gap.", "");
  }
  if (config.install !== undefined || config.build !== undefined || config.test !== undefined) {
    lines.push("The owner set some of these commands in factory.yaml; use them exactly.", "");
  }
  if (Object.keys(config.env).length > 0) {
    lines.push("The build and tests need the non-secret environment shown on those steps. Don't write it to a file in the repo.", "");
  }
  lines.push(
    `You have no Cloudflare account here: never run \`wrangler deploy\`, \`wrangler preview\`, \`wrangler secret\` or \`wrangler login\`. The factory deploys after the owner merges.${detection.wranglerConfig === "none" ? "" : ` \`${detection.wranglerConfig}\` decides routes, domains and bindings; changing it, or adding another Wrangler configuration file, needs the owner's approval, so do it only when the task needs it and say why.`}`,
  );
  return `${lines.join("\n")}\n`;
}
