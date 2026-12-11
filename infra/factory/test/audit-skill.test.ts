// The security-audit wrapper (.github/scripts/audit-skill.mjs, ADR-0012): the only way the audit agent runs the
// vendored skill's scripts. Every refusal here is an escape the scripts themselves would allow.
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const WRAPPER = path.join(ROOT, ".github/scripts/audit-skill.mjs");
type Paths = { checkout: string; out: string; skill: string; read: string[] };
const { check, withRepo } = (await import(pathToFileURL(WRAPPER).href)) as {
  check: (step: string, args: string[], cwd: string, paths: Paths) => string;
  withRepo: (step: string, args: string[], checkout: string) => string[];
};

const base = mkdtempSync(path.join(tmpdir(), "audit-skill-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const paths: Paths = {
  checkout: path.join(base, "work/globalhost/globalhost"),
  out: path.join(base, "temp/audit"),
  skill: path.join(base, "home/.claude/skills/security-audit"),
  read: [path.join(base, "temp/git"), path.join(base, "temp/prior"), path.join(base, "home/.claude/skills/security-audit")],
};
for (const d of [paths.checkout, paths.out, paths.skill, ...paths.read]) mkdirSync(d, { recursive: true });
symlinkSync("/etc", path.join(paths.checkout, "link-out"));
const { checkout: co, out } = paths;

describe("audit-skill check", () => {
  it("allows the documented unit-review commands", () => {
    expect(check("plan-units", ["--repo", co, "--out", `${out}/plan`], co, paths)).toBe("unit-review/plan-units.cjs");
    expect(check("plan-units", ["--repo", ".", "--out", `${out}/plan`, "--baseline", `${base}/temp/prior/audit/report/baseline.json`], co, paths)).toBeTruthy();
    expect(
      check("merge-units", ["--plan", `${out}/plan/plan.json`, "--results", `${out}/results`, "--out", `${out}/report`, "--repo", ".", "--sarif", `${out}/report/audit.sarif`, "--check-packets", `${out}/check`, "--check-severity", "low", "--model", "claude-opus-5-5"], co, paths),
    ).toBeTruthy();
    expect(check("cross-unit", ["--report", `${out}/report/findings.json`, "--plan", `${out}/plan/plan.json`, "--out", `${out}/cross-unit`, "--repo", ".", "--history"], co, paths)).toBeTruthy();
    expect(check("final-report", ["--out", out], co, paths)).toBeTruthy();
    expect(check("advise", ["--repo", co], co, paths)).toBe("advise.cjs");
    // The workflow's own exclusions: the vendored skill copy, and the threat model it picks (or none).
    expect(check("advise", ["--repo", co, "--exclude", "skills/security-audit"], co, paths)).toBe("advise.cjs");
    expect(check("plan-units", ["--repo", co, "--exclude", "skills/security-audit", "--threat-model", "docs/THREAT-MODEL.md", "--out", `${out}/plan`], co, paths)).toBeTruthy();
    expect(check("plan-units", ["--repo", co, "--exclude", "skills/security-audit", "--no-threat-model", "--out", `${out}/plan`], co, paths)).toBeTruthy();
  });

  it("refuses scripts that start agents, use the network, or write anywhere", () => {
    for (const step of ["run-agents", "delegate/run-agents.cjs", "scan-deps", "build-packet", "gate", "validate-findings", "toString", "__proto__", "../x"]) {
      expect(() => check(step, [], co, paths)).toThrow(/step must be one of/);
    }
  });

  it("refuses output paths outside the output directory", () => {
    expect(() => check("plan-units", ["--out", `${co}/plan`], co, paths)).toThrow(/--out must be inside/);
    expect(() => check("merge-units", ["--plan", "p", "--results", "r", "--out", `${out}/r`, "--sarif", `${base}/temp/git/x.sarif`], co, paths)).toThrow(/--sarif must be inside/);
    expect(() => check("cross-unit", ["--check-packets", paths.skill], co, paths)).toThrow(/--check-packets must be inside/);
    expect(() => check("final-report", ["--out", `${out}/../_runner_file_commands`], co, paths)).toThrow(/outside the read roots/);
    expect(() => check("plan-units", ["--out", "/home/runner/work/_temp/_runner_file_commands/step_summary_x"], co, paths)).toThrow(/outside the read roots/);
    // The last --out wins in the scripts, so every one is checked.
    expect(() => check("plan-units", ["--out", `${out}/plan`, "--out", `${co}/x`], co, paths)).toThrow(/--out must be inside/);
  });

  it("refuses any path argument outside the read roots, through .. or a symlink", () => {
    expect(() => check("plan-units", ["--out", `${out}/p`, "--instructions", "/etc/passwd"], co, paths)).toThrow(/outside the read roots/);
    expect(() => check("plan-units", ["--out", `${out}/p`, "--threat-model", "../../../../../etc/passwd"], co, paths)).toThrow(/outside the read roots/);
    expect(() => check("cross-unit", ["--org-context", "link-out/passwd"], co, paths)).toThrow(/outside the read roots/);
    expect(() => check("cross-unit", ["--context", `${base}/home`], co, paths)).toThrow(/outside the read roots/);
    expect(() => check("plan-units", ["--exclude", "../../..", "--out", `${out}/p`], co, paths)).toThrow(/outside the read roots/);
    expect(() => check("final-report", ["--out", out], "/", paths)).toThrow(/run it from the checkout/);
    // Relative paths: the wrapper and the scripts must resolve them against the same directory (the checkout).
    mkdirSync(`${out}/x/y`, { recursive: true });
    expect(() => check("plan-units", ["--repo", co, "--out", `${out}/p`, "--threat-model", "../../secret"], `${out}/x/y`, paths)).toThrow(/run it from the checkout/);
  });

  it("gives advise and plan-units the checkout as --repo when it is missing (they default to the working directory)", () => {
    expect(withRepo("plan-units", ["--out", "o"], co)).toEqual(["--out", "o", "--repo", co]);
    expect(withRepo("advise", [], co)).toEqual(["--repo", co]);
    expect(withRepo("advise", ["--repo", co], co)).toEqual(["--repo", co]);
    expect(withRepo("final-report", ["--out", "o"], co)).toEqual(["--out", "o"]);
  });

  it("allows --repo only for the checkout (git would run a repo config the agent wrote)", () => {
    mkdirSync(`${out}/evil/.git`, { recursive: true });
    expect(() => check("plan-units", ["--repo", `${out}/evil`, "--out", `${out}/p`], co, paths)).toThrow(/--repo must be the checkout/);
    expect(() => check("cross-unit", ["--repo", paths.skill], co, paths)).toThrow(/--repo must be the checkout/);
    expect(() => check("advise", ["--repo", `${co}/sub`], co, paths)).toThrow(/--repo must be the checkout/);
  });
});

describe("audit-skill end to end", () => {
  // A copy of the wrapper in a fake checkout, with the paths file beside the checkout as the workflow writes it.
  const fake = path.join(base, "e2e/work/repo/repo");
  const fakeOut = path.join(base, "e2e/temp/audit");
  const fakeSkill = path.join(base, "e2e/skill");
  mkdirSync(path.join(fake, ".github/scripts"), { recursive: true });
  mkdirSync(path.join(fakeSkill, "unit-review"), { recursive: true });
  mkdirSync(fakeOut, { recursive: true });
  cpSync(WRAPPER, path.join(fake, ".github/scripts/audit-skill.mjs"));
  // A stand-in script that reports what it was given and what it can see of the environment.
  writeFileSync(
    path.join(fakeSkill, "unit-review/final-report.cjs"),
    'console.log(JSON.stringify({ args: process.argv.slice(2), token: process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN ?? null, global: process.env.GIT_CONFIG_GLOBAL, tmp: process.env.TMPDIR }));\n',
  );
  const pathsFile = path.join(base, "e2e/work/repo/security-audit-paths.json");
  writeFileSync(pathsFile, JSON.stringify({ checkout: fake, out: fakeOut, skill: fakeSkill, read: [fakeSkill] }));
  chmodSync(pathsFile, 0o444);
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [path.join(fake, ".github/scripts/audit-skill.mjs"), ...args], {
      cwd: fake,
      encoding: "utf8",
      env: { ...process.env, ACTIONS_ID_TOKEN_REQUEST_TOKEN: "secret-token" },
    });

  it("runs an allowed step with a clean environment", () => {
    const r = run("final-report", "--out", fakeOut);
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ args: ["--out", fakeOut], token: null, global: "/dev/null", tmp: path.join(fakeOut, "tmp") });
  });

  it("refuses before starting anything", () => {
    const r = run("final-report", "--out", path.join(base, "e2e/elsewhere"));
    expect(r.status).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toMatch(/^audit-skill: refused: argument 2 is outside the read roots/);
    expect(readFileSync(pathsFile, "utf8")).toContain(fakeOut);
  });
});
