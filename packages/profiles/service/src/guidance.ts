import type { PartCtx } from "@globalhost/core";
import type { ServiceConfig } from "./config.js";
import type { ServiceDetection } from "./detect.js";
import { verifySteps } from "./verify.js";

function shellEnv(env: Record<string, string>): string {
  return Object.entries(env)
    .map(([k, v]) => `${k}=${/^[A-Za-z0-9._/:,@+-]*$/.test(v) ? v : `'${v.replace(/'/g, `'\\''`)}'`}`)
    .join(" ");
}

const LANGUAGE_LABEL = { python: "Python (uv)", node: "Node", none: "unrecognized" } as const;

/**
 * The service section of a run's task message. Built from the part's factory.yaml entry (owner-authored) and
 * detection fields drawn from fixed sets, never from repo text. The skill (skills/service) carries the how-to.
 */
export function serviceGuidance(part: PartCtx<ServiceConfig, ServiceDetection>): string {
  const { config, detection } = part;
  const where = part.path === "." ? "the repo root" : `\`${part.path}/\``;
  const framework = detection.framework === "none" ? "" : ` (${detection.framework})`;
  const using = detection.packageManager === "none" ? "with no lockfile (the owner sets the commands in factory.yaml; until then install fails, and that is expected)" : `using ${detection.packageManager}`;
  const lines = [
    `## Part \`${part.name}\` (service)`,
    "",
    `A ${LANGUAGE_LABEL[detection.language]} service${framework} at ${where}, ${using}. Follow the service skill. Run every command from ${where}.`,
    "",
    "Before you finish, run these in order and fix what fails (environment shown before each command where it matters):",
    "",
    ...verifySteps(part).map((s) => `- ${s.id}: \`${s.env && Object.keys(s.env).length > 0 ? `${shellEnv(s.env)} ` : ""}${s.run}\``),
    "",
  ];
  if (!verifySteps(part).some((s) => s.id === "test")) {
    lines.push("The part has no test command yet. Record a failed check named `test (repo has none)` in your report so the PR shows the gap.", "");
  }
  if (config.install !== undefined || config.build !== undefined || config.test !== undefined) {
    lines.push("The owner set some of these commands in factory.yaml; use them exactly.", "");
  }
  if (Object.keys(config.env).length > 0) {
    lines.push("The build and tests need the non-secret environment shown on those steps. Don't write it to a file in the repo.", "");
  }
  if (detection.language === "python") {
    lines.push(
      `Run Python only through uv (\`uv sync\`, \`uv run\`), never bare pip into the project. If \`uv --version\` fails and no toolchain line pins a version, install it from PyPI: \`python3 -m pip install --break-system-packages --target /tmp/toolchain/uv uv\`, then start every later command with \`PATH="/tmp/toolchain/uv/bin:$PATH"\`. The sandbox reaches package registries only, so uv can't download a Python build: if the sandbox's Python doesn't satisfy the project, say so in your report instead of working around it.`,
    );
  }
  return `${lines.join("\n")}\n`;
}
