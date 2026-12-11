import type { PartCtx, TestsFirstSpec, VerifyStep } from "@globalhost/core";
import type { WebAppConfig } from "./config.js";
import type { PackageManager, WebAppDetection } from "./detect.js";

/** Step ids in run order. Steps whose script the repo lacks are left out. */
export const VERIFY_STEP_IDS = ["install", "typecheck", "lint", "test", "build", "smoke"] as const;

/** Part-relative directory the smoke test writes screenshots to (env GLOBALHOST_SCREENSHOT_DIR). */
export const SCREENSHOT_DIR = "screenshots";

/** The lockfile install per package manager (shared with the service profile's Node parts). */
export const INSTALL_COMMANDS: Record<PackageManager, string> = {
  npm: "npm ci",
  pnpm: "pnpm install --frozen-lockfile",
  yarn: "yarn install --frozen-lockfile",
  bun: "bun install --frozen-lockfile",
};

/** Runs a binary from node_modules/.bin without downloading anything. */
export const EXEC_COMMANDS: Record<PackageManager, string> = {
  npm: "npx --no-install",
  pnpm: "pnpm exec",
  yarn: "yarn",
  bun: "bun run",
};

export function installCommand(part: PartCtx<WebAppConfig, WebAppDetection>): string {
  return part.config.install ?? INSTALL_COMMANDS[part.detection.packageManager];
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
  else if (detection.typescript) steps.push({ id: "typecheck", run: `${EXEC_COMMANDS[pm]} tsc --noEmit`, needs: after });
  if (detection.scripts.lint) steps.push({ id: "lint", run: runScript(pm, "lint"), needs: after });
  if (detection.scripts.test) steps.push({ id: "test", run: runScript(pm, "test"), needs: after });
  if (detection.scripts.build) {
    steps.push({ id: "build", run: runScript(pm, "build"), needs: after, env: { ...config.previewEnv } });
  }
  // Always present, so a repo without a smoke test shows the gap on every PR until onboarding (Stage 3) adds one.
  steps.push({
    id: "smoke",
    run: `${EXEC_COMMANDS[pm]} playwright test`,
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
 * (scripts, dependencies, workspaces), lockfiles, package-manager config and hooks, install state a package manager
 * trusts instead of installing (a tracked `node_modules`, Plug'n'Play maps, `.yarn/`), the usual test runners' config
 * (vite's included, since vitest reads it), and compiler config the runners load (babel, swc, tsconfig). Repo-wide, so
 * a workspace sibling's install script or a nested runner project counts too, test directories included. Each glob
 * also matches at the root (`**` is zero or more segments).
 */
export const WEB_APP_RUNNER_GLOBS = [
  "**/package.json",
  "**/package-lock.json",
  "**/npm-shrinkwrap.json",
  "**/pnpm-lock.yaml",
  "**/pnpm-workspace.yaml",
  "**/.pnpmfile.*",
  "**/pnpmfile.*",
  "**/yarn.lock",
  "**/.yarnrc*",
  "**/.yarn/**",
  "**/.pnp.*",
  "**/bun.lock",
  "**/bun.lockb",
  "**/bunfig.toml",
  "**/.npmrc",
  "**/node_modules/**",
  "**/vitest.config.*",
  "**/vitest.workspace.*",
  "**/vitest.projects.*",
  "**/vitest.setup.*",
  "**/vite.config.*",
  "**/jest.config.*",
  "**/jest.preset.*",
  "**/jest.setup.*",
  "**/.mocharc*",
  "**/ava.config.*",
  "**/karma.conf.*",
  "**/playwright.config.*",
  "**/babel.config.*",
  "**/.babelrc*",
  "**/.swcrc",
  "**/tsconfig*.json",
  "**/jsconfig*.json",
  // Task runners a test script can go through.
  "**/Makefile",
  "**/GNUmakefile",
  "**/makefile",
  "**/justfile",
  "**/.justfile",
  "**/Taskfile.*",
  "**/turbo.json",
  "**/.turbo/**",
  "**/nx.json",
  "**/project.json",
] as const;

/** A token of the test script that names a file: a relative path ending in a script or config extension. */
const SCRIPT_FILE = /^(?:\.{1,2}\/)*[\w@.-]+(?:\/[\w@.-]+)*\.(?:[cm]?[jt]sx?|sh|bash|json|ya?ml|toml)$/;
/** A path the script names without a known extension (`-r ./setup`, `--dir src/specs`): a file, a module or a directory. */
const PLAIN_PATH = /^[\w@./-]+$/;
/** Commands whose first bare-word argument is a script file in the repo, whatever its extension. */
const INTERPRETERS = new Set(["node", "sh", "bash", "zsh", "tsx", "ts-node", "python", "python3", "deno", "bun"]);
/** Test-selection patterns (a quoted `src/**` glob): they pick test files, which are the tests' own. */
const PATTERN_CHARS = /[*?[\]{}]/;

/**
 * Runner files the test script's text names, as repo-relative globs. A token's `=` value counts too (`--config=x.ts`).
 * - a file with a script or config extension (`node scripts/test.mjs`, `--config ./vitest.ci.ts`): that file;
 * - any other relative path (`-r ./setup`, `--dir ../tools/specs`): the path, the path with any extension, and
 *   everything under it, since it may be a module or a directory;
 * - a path it can't classify (`$ROOT/x`, `~/x`, `%DIR%/x`), or the repo root itself: `**`, every file, so any change
 *   fails closed;
 * - bare words after an interpreter in the same command (`node runner`, `sh run-tests`, `python run.py`): the word,
 *   the word with any extension, and everything under it, whatever the extension;
 * - the part itself (`.`), test-selection patterns, flags and other bare words (commands, package names) add nothing:
 *   the part's runner config and `node_modules` are pinned already.
 * Paths that resolve outside the repo are dropped: no file there is in the tree under test.
 */
export function scriptFiles(partPath: string, script: string): string[] {
  const out = new Set<string>();
  let afterInterpreter = false;
  // Separators end a command, so an interpreter's argument is looked for within its own command only.
  const tokens = script.split(/([;&|()]+)/).flatMap((part, i) => (i % 2 === 1 ? [";"] : part.split(/[\s<>"'`]+/)));
  for (const raw of tokens) {
    if (raw === ";") {
      afterInterpreter = false;
      continue;
    }
    const isValue = raw.includes("=");
    const token = isValue ? raw.slice(raw.lastIndexOf("=") + 1) : raw;
    if (token === "" || token.startsWith("-") || PATTERN_CHARS.test(token)) continue;
    if (!isValue && INTERPRETERS.has(token.slice(token.lastIndexOf("/") + 1))) {
      afterInterpreter = true;
      continue;
    }
    // An absolute path (`/usr/bin/env`) is outside the tree under test.
    if (token.startsWith("/")) continue;
    const pathLike = token.includes("/") || token.startsWith(".");
    // The script an interpreter runs: a bare word is a file (any extension) or a directory. Which bare word it is depends
    // on the interpreter's flags (`node -r setup runner`), so every bare word to the end of the command is pinned: more
    // than needed at worst, which only fails closed. A flag's `=` value isn't one.
    const interpreted = afterInterpreter && !pathLike && !isValue;
    if (!pathLike && !interpreted && !SCRIPT_FILE.test(token)) continue;
    if (!PLAIN_PATH.test(token)) {
      out.add("**");
      continue;
    }
    if (/^\.\/?$/.test(token)) continue;
    const full = partPath === "." ? token : `${partPath}/${token}`;
    const resolved = repoPath(full);
    if (resolved === undefined) {
      if (climbsToRoot(full)) out.add("**");
      continue;
    }
    if (SCRIPT_FILE.test(token) && !interpreted) out.add(resolved);
    else for (const g of [resolved, `${resolved}.*`, `${resolved}/**`]) out.add(g);
  }
  return [...out].sort();
}

/** True when a relative path resolves to exactly the repo root (not inside it, not outside it). */
function climbsToRoot(path: string): boolean {
  let depth = 0;
  for (const seg of path.split("/")) {
    if (seg === "" || seg === ".") continue;
    depth += seg === ".." ? -1 : 1;
    if (depth < 0) return false;
  }
  return depth === 0;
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
