// `globalhost dispatch guardrails-eval` (P2-03): the child the guardrails step runs, with the CLI's real registry
// (web-app, so the shared dependency-change guardrail reads a real lockfile change through git).
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bundleReviewFrom, removeTemp, type ReviewBundle } from "@globalhost/runner";
import { guardrailsEvalCommand } from "../src/dispatch-command.js";

vi.setConfig({ testTimeout: 60_000 });

const OWNER_ID = 47403803;
const ENV = { PATH: process.env.PATH, HOME: process.env.HOME, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "init.defaultBranch=main", ...args], { cwd, env: ENV }).toString("utf8").trim();
const FACTORY_YAML = `version: 1
product: demo
owners:
  - { login: anlinguist, id: ${OWNER_ID} }
parts:
  web: { path: ., profile: web-app, preview: { enabled: false } }
limits: { perRunUsd: 2, dailyUsd: 5 }
`;

let source: string | undefined;
let bundle: ReviewBundle | undefined;
afterEach(async () => {
  if (bundle) await removeTemp(join(bundle.bareDir, ".."));
  if (source) rmSync(source, { recursive: true, force: true });
  source = undefined;
  bundle = undefined;
});

async function evalPr(headManifest: string, label?: string) {
  source = mkdtempSync(join(tmpdir(), "globalhost-cli-guardrails-"));
  git(source, "init", "--quiet");
  writeFileSync(join(source, "factory.yaml"), FACTORY_YAML);
  writeFileSync(join(source, "package.json"), JSON.stringify({ name: "x", dependencies: { a: "1.0.0" } }));
  git(source, "add", "-A");
  git(source, "commit", "--quiet", "-m", "base");
  git(source, "checkout", "--quiet", "-b", "factory/issue-1");
  writeFileSync(join(source, "package.json"), headManifest);
  writeFileSync(join(source, "README.md"), "hi\n");
  git(source, "add", "-A");
  git(source, "commit", "--quiet", "-m", "head");
  const headSha = git(source, "rev-parse", "HEAD");
  git(source, "update-ref", "refs/pull/1/head", headSha);
  bundle = await bundleReviewFrom(source, { baseBranch: "main", pr: 1, headSha });
  const input = {
    v: 1,
    bareDir: bundle.bareDir,
    baseSha: bundle.baseSha,
    mergeBaseSha: bundle.mergeBaseSha,
    headSha,
    ownerIds: [OWNER_ID],
    approval: {
      lastPushAt: "2026-12-03T10:00:00Z",
      appActorIds: [],
      currentLabels: label ? [label] : [],
      events: label ? [{ action: "labeled", label, actor: { id: OWNER_ID, type: "User" }, at: "2026-12-03T11:00:00Z", headSha }] : [],
      eventsComplete: true,
    },
  };
  let out = "";
  expect(await guardrailsEvalCommand(Readable.from([Buffer.from(JSON.stringify(input))]), (t) => (out += t))).toBe(0);
  return JSON.parse(out) as { ok: boolean; report: { verdict: string; entries: { id: string; verdict: string; approval: { cleared: boolean } | null }[] } };
}

describe("globalhost dispatch guardrails-eval", () => {
  it("passes a change with no dependency change", async () => {
    const out = await evalPr(JSON.stringify({ name: "x", dependencies: { a: "1.0.0" } }, null, 2));
    expect(out).toMatchObject({ ok: true, report: { verdict: "pass" } });
  });

  it("trips dependency-change on a bumped dependency, and the owner's approved:deps on this head clears it", async () => {
    const bumped = JSON.stringify({ name: "x", dependencies: { a: "2.0.0" } });
    const tripped = await evalPr(bumped);
    expect(tripped.report.verdict).toBe("needsApproval");
    expect(tripped.report.entries.find((e) => e.id === "dependency-change")).toMatchObject({ verdict: "needsApproval", approval: { cleared: false } });
    await removeTemp(join(bundle!.bareDir, ".."));
    bundle = undefined;
    rmSync(source!, { recursive: true, force: true });
    const cleared = await evalPr(bumped, "approved:deps");
    expect(cleared.report.verdict).toBe("pass");
  });

  it("answers garbage on stdin with a code, not a crash", async () => {
    let out = "";
    expect(await guardrailsEvalCommand(Readable.from(["{oops"]), (t) => (out += t))).toBe(0);
    expect(JSON.parse(out)).toEqual({ ok: false, code: "bad-input" });
  });
});
