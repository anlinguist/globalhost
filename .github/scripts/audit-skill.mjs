#!/usr/bin/env node
// The only way the security-audit agent runs the vendored skill's scripts (ADR-0012).
//
//   node $RUNNER_TEMP/factory/audit-skill.mjs <step> [args...]
//
// The workflow copies this file out of the factory repo, with the paths file beside it, before the audited repo
// (which may be another repo) is checked out, and makes both read-only.
//
// The skill's scripts take their output paths and their --repo from the command line and check neither, and they
// run git on --repo. Run directly, an agent could write outside the output directory (the Actions file-command
// files, the step summary, which is public) or point git at a repository it wrote, whose config runs programs.
// This wrapper is trusted code in that read-only copy. Before it starts a script it checks that:
//   - the step is one of STEPS (no run-agents, scan-deps, build-packet or gate: they start agents, use the network,
//     or write anywhere);
//   - every argument, read as a path, resolves (symlinks followed) inside the read roots: the checkout, the output
//     directory, the git export, the prior run and the skill copy;
//   - the value of each output flag resolves inside the output directory;
//   - it runs from the checkout (the scripts resolve some paths against --repo, others against the working
//     directory: both must be the checkout), and --repo, when given, is the checkout. advise and plan-units get
//     --repo added when it is missing, since they would otherwise default to the working directory.
// The script then runs with a fixed environment: no inherited tokens, no global or system git config, TMPDIR in
// the output directory. The paths come from a file that the workflow writes and makes read-only before the agent
// starts (PATHS_FILE), not from the environment or the arguments, which the agent controls.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const STEPS = {
  advise: "advise.cjs",
  "plan-units": "unit-review/plan-units.cjs",
  "merge-units": "unit-review/merge-units.cjs",
  "cross-unit": "unit-review/cross-unit.cjs",
  "final-report": "unit-review/final-report.cjs",
};
export const WRITE_FLAGS = new Set(["--out", "--sarif", "--check-packets"]);

/** Real path of `p`; for a path that doesn't exist yet, the real path of its longest existing prefix plus the rest. */
export function realish(p) {
  const abs = path.resolve(p);
  let head = abs;
  const rest = [];
  while (!existsSync(head)) {
    const parent = path.dirname(head);
    if (parent === head) break;
    rest.unshift(path.basename(head));
    head = parent;
  }
  return path.join(realpathSync(head), ...rest);
}

export const inside = (p, root) => p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

/** Throws when the call isn't allowed; returns the script's path relative to the skill directory. */
export function check(step, args, cwd, paths) {
  const script = Object.hasOwn(STEPS, step) ? STEPS[step] : null;
  if (!script) throw new Error(`step must be one of: ${Object.keys(STEPS).join(", ")}`);
  const readRoots = [paths.checkout, paths.out, ...paths.read].map(realish);
  const out = realish(paths.out);
  const checkout = realish(paths.checkout);
  if (realish(cwd) !== checkout) throw new Error("run it from the checkout");
  args.forEach((arg, i) => {
    const real = realish(path.resolve(cwd, arg));
    if (!readRoots.some((r) => inside(real, r))) throw new Error(`argument ${i + 1} is outside the read roots`);
    const flag = args[i - 1];
    if (WRITE_FLAGS.has(flag) && !inside(real, out)) throw new Error(`${flag} must be inside the output directory`);
    if (flag === "--repo" && real !== checkout) throw new Error("--repo must be the checkout");
  });
  return script;
}

/** The arguments the script gets: --repo added for the steps that default it to the working directory. */
export const withRepo = (step, args, checkout) =>
  (step === "advise" || step === "plan-units") && !args.includes("--repo") ? [...args, "--repo", checkout] : args;

/**
 * The wrapper's own directory must not be inside the checkout or any directory the agent can write: the audited
 * repo could supply its own copy of this file. The workflow copies it out of the factory repo before the target is
 * checked out.
 */
export function checkWrapperHome(here, paths) {
  const home = realish(here);
  for (const [name, root] of [["checkout", paths.checkout], ["output directory", paths.out]]) {
    if (inside(home, realish(root))) throw new Error(`the wrapper must not run from inside the ${name}`);
  }
}

function main() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // The paths file sits beside the wrapper, in the factory's read-only copy (not beside the checkout).
  const pathsFile = path.join(here, "security-audit-paths.json");
  const paths = JSON.parse(readFileSync(pathsFile, "utf8"));
  checkWrapperHome(here, paths);
  const [step, ...args] = process.argv.slice(2);
  const script = path.join(paths.skill, check(step, args, process.cwd(), paths));
  const tmp = path.join(paths.out, "tmp");
  mkdirSync(tmp, { recursive: true });
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    LANG: "C.UTF-8",
    TMPDIR: tmp,
    // git reads only the checkout's own config (written by actions/checkout, read-only): no global or system
    // config, no fsmonitor, no bare-repository discovery, and no search above the checkout or the skill copy.
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "core.fsmonitor",
    GIT_CONFIG_VALUE_0: "false",
    GIT_CONFIG_KEY_1: "safe.bareRepository",
    GIT_CONFIG_VALUE_1: "explicit",
    GIT_CEILING_DIRECTORIES: [path.dirname(paths.checkout), path.dirname(paths.skill)].join(":"),
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
  };
  const result = spawnSync(process.execPath, [script, ...withRepo(step, args, paths.checkout)], { cwd: process.cwd(), env, stdio: "inherit" });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}

if (process.argv[1] && realish(process.argv[1]) === realish(fileURLToPath(import.meta.url))) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`audit-skill: refused: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  }
}
