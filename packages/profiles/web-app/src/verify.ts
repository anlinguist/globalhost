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
 * Files anywhere in the repo that decide what the tests-first check's install and test commands run: package manifests
 * (scripts, dependencies, workspaces), lockfiles, package-manager config and hooks, and the usual test runners' config
 * (vite's included, since vitest reads it). Repo-wide, so a workspace sibling's install script or a nested runner
 * project counts too. Each glob also matches at the root (`**` is zero or more segments).
 */
export const WEB_APP_RUNNER_GLOBS = [
  "**/package.json",
  "**/package-lock.json",
  "**/npm-shrinkwrap.json",
  "**/pnpm-lock.yaml",
  "**/pnpm-workspace.yaml",
  "**/.pnpmfile.cjs",
  "**/.pnpmfile.mjs",
  "**/yarn.lock",
  "**/.yarnrc",
  "**/.yarnrc.yml",
  "**/.yarn/**",
  "**/bun.lock",
  "**/bun.lockb",
  "**/bunfig.toml",
  "**/.npmrc",
  "**/vitest.config.*",
  "**/vitest.workspace.*",
  "**/vitest.projects.*",
  "**/vite.config.*",
  "**/jest.config.*",
  "**/jest.preset.*",
  "**/.mocharc*",
  "**/ava.config.*",
  "**/karma.conf.*",
] as const;

/** A token of the test script that names a file: a relative path ending in a script or config extension. */
const SCRIPT_FILE = /^(?:\.{1,2}\/)*[\w@.-]+(?:\/[\w@.-]+)*\.(?:[cm]?[jt]sx?|sh|bash|json|ya?ml|toml)$/;

/**
 * Files the test script's text names (`node scripts/test.mjs`, `--config ./vitest.ci.ts`, `bash ../tools/t.sh`),
 * repo-relative. A token's `=` value counts too (`--config=x.ts`). Names that resolve outside the repo are dropped: no
 * file there can be in the tree under test.
 */
export function scriptFiles(partPath: string, script: string): string[] {
  const out = new Set<string>();
  for (const raw of script.split(/[\s;&|()<>"'`]+/)) {
    const token = raw.includes("=") ? raw.slice(raw.lastIndexOf("=") + 1) : raw;
    if (!SCRIPT_FILE.test(token)) continue;
    const resolved = repoPath(partPath === "." ? token : `${partPath}/${token}`);
    if (resolved !== undefined) out.add(resolved);
  }
  return [...out].sort();
}

/** A relative path with `.` and `..` resolved lexically; undefined when it climbs out of the repo. */
function repoPath(path: string): string | undefined {
  const segs: string[] = [];
  for (const seg of path.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (segs.length === 0) return undefined;
      segs.pop();
    } else segs.push(seg);
  }
  return segs.length > 0 ? segs.join("/") : undefined;
}

/**
 * The tests-first check runs the part's `test` script after the usual install. Not as `<pm> run test`, which would read
 * the PR head's package.json in the head phase (a head could redefine `test` as `true`): the script's text as detected
 * at the base commit, with the part's and each ancestor's `node_modules/.bin` first on PATH, as a package manager's
 * `run` does. What that text calls (a runner config, another script, the installed runner) comes from the tree under
 * test, so those files are the spec's `runnerFiles` and must be unchanged at the head (ADR-0029, amended 2026-12-03).
 * A part without a `test` script has nothing to check. The Playwright smoke step isn't run: it needs a build and a
 * server.
 */
export function webAppTestsFirst(part: PartCtx<WebAppConfig, WebAppDetection>): TestsFirstSpec | undefined {
  const test = part.detection.testScript;
  if (!part.detection.scripts.test || test === undefined) return undefined;
  const depth = part.path === "." ? 0 : part.path.split("/").length;
  const binDirs = Array.from({ length: depth + 1 }, (_, i) => `${"../".repeat(i)}node_modules/.bin`);
  const runnerFiles = [...WEB_APP_RUNNER_GLOBS, ...scriptFiles(part.path, test)];
  return { testGlobs: [...WEB_APP_TEST_GLOBS], install: installCommand(part), test, runnerFiles, binDirs };
}
