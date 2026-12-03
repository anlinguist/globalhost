// Real git repos for the guardrails step (P2-03): a source repo with `main` and a PR head at `refs/pull/1/head`,
// bundled into a bare repo the way the step does it, plus a registry with one profile guardrail and one adapter that
// declares a release execution set.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createRegistry, z, type DeployAdapter, type Guardrail, type Profile } from "@globalhost/core";
import { bundleReviewFrom, type ReviewBundle } from "@globalhost/runner";
import type { GuardrailsRegistry } from "../src/guardrails-eval.js";

export const OWNER_ID = 47403803;
export const REPO = "anlinguist/demo";

/** Trips when a `*.sample` file's contents differ between base and head, read through the step's git readers. */
export const sampleGuardrail: Guardrail = {
  id: "sample-change",
  paths: ["**/*.sample"],
  approvalLabel: "approved:sample",
  async evaluate(diff) {
    const changed: string[] = [];
    for (const p of diff.files) {
      if (!p.endsWith(".sample")) continue;
      if ((await diff.readBase(p)) !== (await diff.readHead(p))) changed.push(p);
    }
    return changed.length === 0 ? { kind: "pass" } : { kind: "needsApproval", reason: "A sample file changed.", subjects: changed };
  },
};

const profile = {
  id: "web-app",
  configSchema: z.object({}).passthrough(),
  preview: { kinds: ["url"], outputs: ["url"], inputs: [] },
  release: { allowedAdapters: ["deployer"] },
  guardrails: { immutable: [], checks: [sampleGuardrail] },
} as unknown as Profile;
const adapter = {
  id: "deployer",
  configSchema: z.object({}).passthrough(),
  releaseExecutionSet: () => ({ globs: ["deploy/**"] }),
} as unknown as DeployAdapter;
export const registry = createRegistry([profile], [adapter]) as unknown as GuardrailsRegistry;

export const FACTORY_YAML = `version: 1
product: demo
owners:
  - { login: anlinguist, id: ${OWNER_ID} }
parts:
  web:
    path: .
    profile: web-app
    preview: { enabled: false }
    release:
      - adapter: deployer
limits: { perRunUsd: 2, dailyUsd: 5 }
guardrails:
  loadBearing: ["proxy.ts"]
  immutable: ["secrets/**"]
`;

const GIT_ENV = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "init.defaultBranch=main", ...args], { cwd, env: GIT_ENV }).toString("utf8").trim();

export type Change = string | null | { symlink: string };

function apply(dir: string, files: Record<string, Change>): void {
  for (const [path, content] of Object.entries(files)) {
    const full = join(dir, path);
    rmSync(full, { force: true, recursive: true });
    if (content === null) continue;
    mkdirSync(dirname(full), { recursive: true });
    if (typeof content === "string") writeFileSync(full, content);
    else symlinkSync(content.symlink, full);
  }
}

export interface PrRepo {
  source: string;
  baseSha: string;
  headSha: string;
  cleanup(): void;
}

/** `main` with `base` (factory.yaml by default), then the PR head with `head` applied on top. */
export function prRepo(head: Record<string, Change>, base: Record<string, Change> = {}): PrRepo {
  const source = mkdtempSync(join(tmpdir(), "globalhost-guardrails-src-"));
  git(source, "init", "--quiet");
  apply(source, { "factory.yaml": FACTORY_YAML, "src/app.ts": "export {};\n", "proxy.ts": "// proxy\n", "lock.sample": "v1\n", ...base });
  git(source, "add", "-A");
  git(source, "commit", "--quiet", "-m", "base");
  const baseSha = git(source, "rev-parse", "HEAD");
  git(source, "checkout", "--quiet", "-b", "factory/issue-1");
  apply(source, head);
  git(source, "add", "-A");
  git(source, "commit", "--quiet", "--allow-empty", "-m", "head");
  const headSha = git(source, "rev-parse", "HEAD");
  git(source, "update-ref", "refs/pull/1/head", headSha);
  git(source, "checkout", "--quiet", "main");
  return { source, baseSha, headSha, cleanup: () => rmSync(source, { recursive: true, force: true }) };
}

export const bundleOf = (repo: PrRepo): Promise<ReviewBundle> => bundleReviewFrom(repo.source, { baseBranch: "main", pr: 1, headSha: repo.headSha });
