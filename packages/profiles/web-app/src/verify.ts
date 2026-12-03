import type { PartCtx, TestsFirstSpec, VerifyStep } from "@globalhost/core";
import type { WebAppConfig } from "./config.js";
import type { PackageManager, WebAppDetection } from "./detect.js";

/** Step ids in run order. Steps whose script the repo lacks are left out. */
export const VERIFY_STEP_IDS = ["install", "typecheck", "lint", "test", "build", "smoke"] as const;

/** Part-relative directory the smoke test writes screenshots to (env GLOBALHOST_SCREENSHOT_DIR). */
export const SCREENSHOT_DIR = "screenshots";

const INSTALL: Record<PackageManager, string> = {
  npm: "npm ci",
  pnpm: "pnpm install --frozen-lockfile",
  yarn: "yarn install --frozen-lockfile",
  bun: "bun install --frozen-lockfile",
};

/** Runs a binary from node_modules/.bin without downloading anything. */
const EXEC: Record<PackageManager, string> = {
  npm: "npx --no-install",
  pnpm: "pnpm exec",
  yarn: "yarn",
  bun: "bun run",
};

export function installCommand(part: PartCtx<WebAppConfig, WebAppDetection>): string {
  return part.config.install ?? INSTALL[part.detection.packageManager];
}

export function runScript(pm: PackageManager, script: string): string {
  return `${pm} run ${script}`;
}

/** The smoke step's environment: previewEnv plus the port, routes and screenshot directory the test reads. */
export function smokeEnv(config: WebAppConfig): Record<string, string> {
  return {
    ...config.previewEnv,
    PORT: String(config.port),
    GLOBALHOST_ROUTES: config.routes.join(","),
    GLOBALHOST_SCREENSHOT_DIR: SCREENSHOT_DIR,
  };
}

export function verifySteps(part: PartCtx<WebAppConfig, WebAppDetection>): VerifyStep[] {
  const { config, detection } = part;
  const pm = detection.packageManager;
  const steps: VerifyStep[] = [{ id: "install", run: installCommand(part) }];
  const after = ["install"];

  if (detection.scripts.typecheck) steps.push({ id: "typecheck", run: runScript(pm, "typecheck"), needs: after });
  else if (detection.typescript) steps.push({ id: "typecheck", run: `${EXEC[pm]} tsc --noEmit`, needs: after });
  if (detection.scripts.lint) steps.push({ id: "lint", run: runScript(pm, "lint"), needs: after });
  if (detection.scripts.test) steps.push({ id: "test", run: runScript(pm, "test"), needs: after });
  if (detection.scripts.build) {
    steps.push({ id: "build", run: runScript(pm, "build"), needs: after, env: { ...config.previewEnv } });
  }
  // Always present, so a repo without a smoke test shows the gap on every PR until onboarding (Stage 3) adds one.
  steps.push({
    id: "smoke",
    run: `${EXEC[pm]} playwright test`,
    needs: detection.scripts.build ? ["build"] : after,
    env: smokeEnv(config),
    artifacts: ["playwright-report", "test-results", SCREENSHOT_DIR],
  });
  return steps;
}

/**
 * Test files for the acceptance-tests-first check (P2-02, ADR-0029): what a builder's first commit may touch.
 * Part-relative. Co-located `*.test.*` / `*.spec.*` files, `__tests__`, `__mocks__` and `__snapshots__` directories,
 * and `test/`, `tests/` and `e2e/` directories at any depth (test fixtures belong inside one of these).
 */
export const WEB_APP_TEST_GLOBS = [
  "**/*.test.*",
  "**/*.spec.*",
  "**/__tests__/**",
  "**/__mocks__/**",
  "**/__snapshots__/**",
  "**/test/**",
  "**/tests/**",
  "**/e2e/**",
] as const;

/**
 * The tests-first check runs the part's `test` script after the usual install. Not as `<pm> run test`, which would read
 * the PR head's package.json in the head phase (a head could redefine `test` as `true`): the script's text as detected
 * at the base commit, with the part's and each ancestor's `node_modules/.bin` first on PATH, as a package manager's
 * `run` does. What that text calls (a runner config, another script) still comes from the tree under test (ADR-0029).
 * A part without a `test` script has nothing to check. The Playwright smoke step isn't run: it needs a build and a
 * server.
 */
export function webAppTestsFirst(part: PartCtx<WebAppConfig, WebAppDetection>): TestsFirstSpec | undefined {
  const test = part.detection.testScript;
  if (!part.detection.scripts.test || test === undefined) return undefined;
  const depth = part.path === "." ? 0 : part.path.split("/").length;
  const binDirs = Array.from({ length: depth + 1 }, (_, i) => `${"../".repeat(i)}node_modules/.bin`);
  return { testGlobs: [...WEB_APP_TEST_GLOBS], install: installCommand(part), test, binDirs };
}
