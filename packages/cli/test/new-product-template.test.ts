// The new-product template repos (ADR-0023, templates/new-product/): what the owner's "Use this template" copies into
// every new product. zizmor and actionlint check the workflows in `pnpm lint`; this checks the contracts they can't.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseFactoryYaml, validateFactoryConfig } from "@globalhost/core";
import { CI_WORKFLOW_NAME } from "@globalhost/dispatch";
import { describe, expect, it } from "vitest";
import { defaultDeps } from "../src/main.js";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const dir = join(root, "templates/new-product/web-app");
const read = (p: string) => readFileSync(join(dir, p), "utf8");
const PLACEHOLDER = "SET-ME-TO-THE-REPO-NAME";

function files(d: string): string[] {
  return readdirSync(d).flatMap((name) => {
    const p = join(d, name);
    return statSync(p).isDirectory() ? files(p) : [relative(dir, p)];
  });
}

const validate = (text: string) => {
  const parsed = parseFactoryYaml(text);
  if (!parsed.ok) return parsed.errors.map((e) => e.code);
  const result = validateFactoryConfig(parsed.value, defaultDeps().registry);
  return result.ok ? [] : result.errors.map((e) => e.code);
};

describe("templates/new-product/web-app", () => {
  it("holds the factory workflows byte-for-byte as templates/.github/workflows has them", () => {
    for (const f of ["globalhost.yml", "globalhost-review.yml", "globalhost-ship.yml"]) {
      expect(read(`.github/workflows/${f}`), f).toBe(readFileSync(join(root, "templates/.github/workflows", f), "utf8"));
    }
  });

  it("has exactly the files the README describes, and nothing that looks like a secret", () => {
    expect(files(dir).sort()).toEqual(
      [
        ".github/CODEOWNERS",
        ".github/workflows/globalhost-ci.yml",
        ".github/workflows/globalhost-review.yml",
        ".github/workflows/globalhost-ship.yml",
        ".github/workflows/globalhost.yml",
        ".gitignore",
        ".nvmrc",
        "CLAUDE.md",
        "README.md",
        "factory.yaml",
        "package-lock.json",
        "package.json",
        "src/server.js",
        "test/server.test.js",
      ].sort(),
    );
    for (const f of files(dir)) expect(f).not.toMatch(/(^|\/)\.env|\.pem$|\.key$|credentials/i);
  });

  it("fails closed until the product is named: the committed factory.yaml is invalid", () => {
    const yaml = read("factory.yaml");
    expect(yaml.split("\n").filter((l) => l.startsWith("product:"))).toEqual([`product: ${PLACEHOLDER}`]);
    expect(validate(yaml).length).toBeGreaterThan(0);
  });

  it("validates once product is set to a repo name, with hosted previews off and the owner by id", () => {
    const yaml = read("factory.yaml").replace(`product: ${PLACEHOLDER}`, "product: tide-log");
    expect(validate(yaml)).toEqual([]);
    const parsed = parseFactoryYaml(yaml);
    if (!parsed.ok) throw new Error("unreachable");
    const v = parsed.value as { owners: Array<{ id: number }>; parts: Record<string, { profile: string; preview: { enabled: boolean } }> };
    expect(v.owners).toEqual([{ login: "anlinguist", id: 47403803 }]);
    expect(v.parts.web).toMatchObject({ profile: "web-app", preview: { enabled: false } });
  });

  it("never tells an agent to edit its owner-only CI: the first build proposes CI steps and the owner commits them", () => {
    const claude = read("CLAUDE.md").replace(/\s+/g, " ");
    expect(claude).toContain("`.github/**` and `CODEOWNERS` are owner-only");
    expect(claude).not.toMatch(/updates[^.]*\bCI\b/);
    expect(claude).toContain("its PR description proposes");
    const header = read(".github/workflows/globalhost-ci.yml")
      .split("\n")
      .filter((l) => l.startsWith("#"))
      .join(" ");
    expect(header).not.toMatch(/first build extends/i);
    expect(header).toContain("the owner commits them here");
  });

  it("names its CI and job as the reviewer and the ship action expect", () => {
    const ci = read(".github/workflows/globalhost-ci.yml");
    expect(ci).toMatch(new RegExp(`\\nname: ${CI_WORKFLOW_NAME}\\n`));
    expect(ci).toMatch(/\njobs:\n {2}verify:\n/);
    expect(read(".github/workflows/globalhost-ship.yml")).toContain("ci-checks: verify\n");
  });

  it("pins every action by commit SHA, grants no workflow-level permissions, and keeps checkout credentials out", () => {
    for (const f of files(dir).filter((x) => x.startsWith(".github/workflows/"))) {
      const text = read(f);
      expect(text, f).toMatch(/\npermissions: \{\}\n/);
      for (const m of text.matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)) expect(m[1], `${f}: ${m[1]}`).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/);
    }
    const ci = read(".github/workflows/globalhost-ci.yml");
    expect(ci).toContain("persist-credentials: false");
    expect(ci).not.toMatch(/^\s+cache:/m);
    expect(ci).not.toContain("${{ github.event");
  });

  it("has no dependencies to pin, and a lockfile to match", () => {
    const pkg = JSON.parse(read("package.json")) as Record<string, unknown>;
    expect(pkg.dependencies).toBeUndefined();
    expect(pkg.devDependencies).toBeUndefined();
    const lock = JSON.parse(read("package-lock.json")) as { lockfileVersion: number; packages: Record<string, unknown> };
    expect(lock.lockfileVersion).toBe(3);
    expect(Object.keys(lock.packages)).toEqual([""]);
  });
});
