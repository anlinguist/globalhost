import type { PartCtx, TestsFirstSpec, VerifyStep } from "@globalhost/core";
import { EXEC_COMMANDS, INSTALL_COMMANDS, runScript, scriptFiles, WEB_APP_RUNNER_GLOBS, WEB_APP_TEST_GLOBS } from "@globalhost/profile-web-app";
import type { ServiceConfig } from "./config.js";
import type { ServiceDetection } from "./detect.js";

type Part = PartCtx<ServiceConfig, ServiceDetection>;

/** Step ids in run order. Steps the part has nothing for are left out. Build comes before tests: a test may need it. */
export const VERIFY_STEP_IDS = ["install", "typecheck", "lint", "build", "test"] as const;

/**
 * `--locked`: install exactly uv.lock, and fail if it's out of date with pyproject.toml. Every extra and group, since
 * detection counts a tool declared in any of them (pytest in a `test` group).
 */
export const UV_INSTALL = "uv sync --locked --all-extras --all-groups";
const uvRun = (cmd: string) => `uv run --locked ${cmd}`;

export function serviceInstall(part: Part): string {
  const { config, detection } = part;
  if (config.install !== undefined) return config.install;
  const pm = detection.packageManager;
  if (pm === "none") return NO_LOCKFILE;
  if (detection.language === "python" || pm === "uv") return UV_INSTALL;
  return INSTALL_COMMANDS[pm];
}

/** The install without a lockfile or an owner's command: fails, saying why, rather than guessing. */
export const NO_LOCKFILE = "echo 'no lockfile: the owner sets config.install in factory.yaml' >&2; exit 1";

/** The test command: the owner's override, else pytest through uv, else the Node `test` script. */
export function serviceTest(part: Part): string | undefined {
  const { config, detection } = part;
  if (config.test !== undefined) return config.test;
  if (detection.language === "python") return detection.pythonTools.pytest ? uvRun("pytest") : undefined;
  const pm = detection.packageManager;
  if (detection.language === "node" && detection.scripts.test && pm !== "uv" && pm !== "none") return runScript(pm, "test");
  return undefined;
}

export function verifySteps(part: Part): VerifyStep[] {
  const { config, detection } = part;
  const steps: VerifyStep[] = [{ id: "install", run: serviceInstall(part) }];
  const after = ["install"];
  const env = { ...config.env };
  const pm = detection.packageManager;
  const node = detection.language === "node" && pm !== "uv" && pm !== "none" ? pm : undefined;

  if (detection.language === "python") {
    if (detection.pythonTools.mypy) steps.push({ id: "typecheck", run: uvRun("mypy ."), needs: after });
    else if (detection.pythonTools.pyright) steps.push({ id: "typecheck", run: uvRun("pyright"), needs: after });
    if (detection.pythonTools.ruff) steps.push({ id: "lint", run: uvRun("ruff check ."), needs: after });
  } else if (node) {
    if (detection.scripts.typecheck) steps.push({ id: "typecheck", run: runScript(node, "typecheck"), needs: after });
    else if (detection.typescript) steps.push({ id: "typecheck", run: `${EXEC_COMMANDS[node]} tsc --noEmit`, needs: after });
    if (detection.scripts.lint) steps.push({ id: "lint", run: runScript(node, "lint"), needs: after });
  }

  const build = config.build ?? (node && detection.scripts.build ? runScript(node, "build") : undefined);
  if (build !== undefined) steps.push({ id: "build", run: build, needs: after, env });
  const test = serviceTest(part);
  if (test !== undefined) steps.push({ id: "test", run: test, needs: build !== undefined ? ["build"] : after, env });
  return steps;
}

/** Python test files: pytest's default discovery names, and test directories at any depth. Part-relative. */
export const PYTHON_TEST_GLOBS = ["**/test_*.py", "**/*_test.py", "**/tests/**", "**/test/**"] as const;

/**
 * Repo-wide files that decide what a Python test command runs: project and lock files, uv and pytest config, files
 * Python or pytest load on their own (`conftest.py`, `sitecustomize.py`, `.pth`), and a tracked virtualenv. A
 * `conftest.py` inside a test directory is pinned too: its hooks can rewrite outcomes, so a first commit that adds one
 * fails closed (`runner-changed`).
 */
export const PYTHON_RUNNER_GLOBS = [
  "**/pyproject.toml",
  "**/uv.lock",
  "**/uv.toml",
  "**/.python-version",
  "**/pytest.toml",
  "**/.pytest.toml",
  "**/pytest.ini",
  "**/.pytest.ini",
  "**/tox.ini",
  "**/setup.cfg",
  "**/setup.py",
  "**/conftest.py",
  "**/sitecustomize.py",
  "**/usercustomize.py",
  "**/*.pth",
  "**/.venv/**",
  "**/venv/**",
  "**/requirements*.txt",
] as const;

/**
 * The tests-first check (ADR-0029) for a service part: the install (and the build, when there is one), then the test
 * command as read at the base commit. For Node it's the `test` script's text, as web-app runs it, so a head can't
 * redefine `test`; for Python it's fixed text. Node and Python runner files are both pinned, since a Python service
 * may build a Node frontend first. Undefined when the part has no test command.
 */
export function serviceTestsFirst(part: Part): TestsFirstSpec | undefined {
  const { config, detection } = part;
  const install = serviceInstall(part);
  if (install === NO_LOCKFILE) return undefined;
  const build = verifySteps(part).find((s) => s.id === "build")?.run;
  const env = Object.keys(config.env).length > 0 ? { env: { ...config.env } } : {};
  const pinned = (cmds: string[]) => [...WEB_APP_RUNNER_GLOBS, ...PYTHON_RUNNER_GLOBS, ...cmds.flatMap((c) => scriptFiles(part.path, c))];
  const setup = build === undefined ? install : `${install} && ${build}`;

  let test: string | undefined;
  let testGlobs: string[];
  let binDirs: string[] | undefined;
  if (config.test !== undefined) {
    test = config.test;
    testGlobs = [...PYTHON_TEST_GLOBS, ...WEB_APP_TEST_GLOBS];
  } else if (detection.language === "python") {
    test = serviceTest(part);
    testGlobs = [...PYTHON_TEST_GLOBS];
  } else {
    test = detection.scripts.test ? detection.testScript : undefined;
    testGlobs = [...WEB_APP_TEST_GLOBS];
    const depth = part.path === "." ? 0 : part.path.split("/").length;
    binDirs = Array.from({ length: depth + 1 }, (_, i) => `${"../".repeat(i)}node_modules/.bin`);
  }
  if (test === undefined) return undefined;
  return { testGlobs, install: setup, test, runnerFiles: [...new Set(pinned([install, ...(build ? [build] : []), test]))], ...(binDirs ? { binDirs } : {}), ...env };
}
