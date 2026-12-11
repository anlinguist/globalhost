// The security audit's target selection (ADR-0012 amendment 2026-12-11): .github/scripts/audit-target.sh validates
// the workflow_dispatch input against .github/security-audit-targets.txt, and the broker's `auditRepos` jobs give the
// audit job a contents: read token for a private target. The script lives in the factory repo's .github and has no
// package of its own; it is tested here, next to the broker allowlist it pairs with.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { authorize } from "@globalhost/token-broker";
import { brokerAllowlist } from "../src/broker.js";
import { parseFactoryConfig } from "../src/config.js";
import { RUNS_BUCKET } from "../src/factory.js";
import { BASE, BROKER_IMAGE, PROJECT, RELATED, one, runFactory } from "./harness.js";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SCRIPT = join(ROOT, ".github/scripts/audit-target.sh");
const TARGETS = join(ROOT, ".github/security-audit-targets.txt");

function run(repo: string | undefined, ref?: string, file = TARGETS) {
  const env: Record<string, string> = { PATH: process.env.PATH ?? "/usr/bin:/bin", TARGETS_FILE: file };
  if (repo !== undefined) env.TARGET_REPO = repo;
  if (ref !== undefined) env.TARGET_REF = ref;
  const r = spawnSync("bash", [SCRIPT], { env, encoding: "utf8" });
  const out = Object.fromEntries(
    r.stdout
      .split("\n")
      .filter(Boolean)
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
  );
  return { status: r.status, out, stdout: r.stdout, stderr: r.stderr };
}

function listed(): Map<string, string> {
  const m = new Map<string, string>();
  for (const line of readFileSync(TARGETS, "utf8").split("\n")) {
    if (!line.trim() || line.startsWith("#")) continue;
    const [name, id] = line.trim().split(/\s+/);
    m.set(name!, id!);
  }
  return m;
}

describe("audit-target.sh", () => {
  it("accepts the factory repo with its legacy keys", () => {
    const r = run("anlinguist/globalhost");
    expect(r.status).toBe(0);
    expect(r.out).toEqual({
      repo: "anlinguist/globalhost",
      id: "1437394155",
      ref: "",
      runs_prefix: "globalhost/runs",
      latest_pointer: "globalhost/published/latest",
      broker_job: "audit-1437394155",
    });
  });

  it("keys a product target by its name, and passes a plain ref through", () => {
    const r = run("anlinguist/numu-know", "release/v1.2");
    expect(r.status).toBe(0);
    expect(r.out).toMatchObject({
      repo: "anlinguist/numu-know",
      id: "338675328",
      ref: "release/v1.2",
      runs_prefix: "globalhost/runs/anlinguist/numu-know",
      latest_pointer: "globalhost/published/anlinguist/numu-know/latest",
      broker_job: "audit-338675328",
    });
    for (const ok of ["a".repeat(40), "refs/heads/main", "refs/tags/v1.0.0", "v1.0.0", "feature/pullout"]) expect(run("anlinguist/numu-know", ok).status).toBe(0);
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["not in the allowlist", "anlinguist/globalhost-ops"],
    ["owner spoofing with a path", "anlinguist/globalhost-ops/../x"],
    ["a listed repo with a suffix path", "anlinguist/numu-know/../globalhost-ops"],
    ["traversal as the name", "anlinguist/.."],
    ["dot as the name", "anlinguist/."],
    ["traversal as the owner", "../numu-know"],
    ["a leading slash", "/anlinguist/numu-know"],
    ["a trailing slash", "anlinguist/numu-know/"],
    ["a newline injection", "anlinguist/numu-know\nruns_prefix=x"],
    ["a CR injection", "anlinguist/numu-know\r"],
    ["a trailing newline", "anlinguist/numu-know\n"],
    ["wrong casing (exact match only)", "Anlinguist/Numu-Know"],
    ["a prefix of a listed repo", "anlinguist/numu"],
    ["a listed repo plus a suffix", "anlinguist/numu-know2"],
    ["shell metacharacters", "anlinguist/numu-know;id"],
    ["a space then the id", "anlinguist/numu-know 338675328"],
    ["a URL", "https://github.com/anlinguist/numu-know"],
    ["a glob", "anlinguist/*"],
    ["an id in place of the name", "338675328"],
  ])("refuses a repo that is %s", (_name, repo) => {
    const r = run(repo);
    expect(r.status).not.toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toMatch(/::error::/);
  });

  it.each([
    ["traversal", "../main"],
    ["an inner traversal", "a/../b"],
    ["an option", "--upload-pack=x"],
    ["a leading slash", "/main"],
    ["a trailing slash", "main/"],
    ["a .lock suffix", "main.lock"],
    ["a hidden component", "a/.b"],
    ["a double slash", "a//b"],
    ["a reflog expression", "main@{1}"],
    ["a newline injection", "main\nrepo=anlinguist/globalhost-ops"],
    ["a space", "main x"],
    ["a colon (refspec)", "main:refs/heads/x"],
    ["shell expansion", "$(id)"],
    ["too long", "a".repeat(201)],
    ["a pull request head", "refs/pull/1/head"],
    ["a pull request merge", "refs/pull/12/merge"],
    ["a short pull ref", "pull/1/head"],
    ["a remote pull ref", "refs/remotes/origin/pull/1"],
    ["another refs/ namespace", "refs/notes/commits"],
    ["an empty heads ref", "refs/heads/"],
  ])("refuses a ref with %s", (_name, ref) => {
    const r = run("anlinguist/numu-know", ref);
    expect(r.status).not.toBe(0);
    expect(r.stdout).toBe("");
  });

  it("refuses a malformed allowlist instead of guessing", () => {
    const dir = mkdtempSync(join(tmpdir(), "audit-targets-"));
    const bad = join(dir, "targets.txt");
    writeFileSync(bad, "anlinguist/numu-know 338675328 extra\n");
    expect(run("anlinguist/numu-know", undefined, bad).status).not.toBe(0);
    writeFileSync(bad, "anlinguist/numu-know not-an-id\n");
    expect(run("anlinguist/numu-know", undefined, bad).status).not.toBe(0);
    // The last line counts without a trailing newline.
    writeFileSync(bad, "# c\nanlinguist/numu-know 338675328");
    expect(run("anlinguist/numu-know", undefined, bad).status).toBe(0);
  });

  it("the checked-in allowlist is well formed: unique names and ids", () => {
    const m = listed();
    expect(m.get("anlinguist/globalhost")).toBe("1437394155");
    expect(new Set(m.values()).size).toBe(m.size);
    for (const [name, id] of m) expect(run(name).out.id).toBe(id);
  });

  it("every auditRepos entry in Pulumi.prod.yaml is in the allowlist with the same id", () => {
    const stack = parse(readFileSync(join(ROOT, "infra/factory/Pulumi.prod.yaml"), "utf8")) as { config: Record<string, unknown> };
    const audit = (stack.config["globalhost-factory:auditRepos"] ?? []) as { name: string; id: string }[];
    const m = listed();
    for (const r of audit) expect(m.get(r.name)).toBe(r.id);
  });
});

describe("broker allowlist: auditRepos", () => {
  const TOKEN_BROKER = { image: BROKER_IMAGE, appId: "1" };
  const config = parseFactoryConfig({ ...BASE, tokenBroker: TOKEN_BROKER, auditRepos: [{ name: RELATED.name, id: RELATED.id }] });
  const WF = "anlinguist/globalhost/.github/workflows/security-audit.yml@refs/heads/main";

  it("adds one read-only job per target to the factory repo, on main, workflow_dispatch, environment security-audit", () => {
    const allowlist = brokerAllowlist(config, "1", "anlinguist/globalhost");
    const factory = allowlist.repositories.find((r) => r.id === "1437394155");
    expect(factory).toEqual({
      id: "1437394155",
      name: "anlinguist/globalhost",
      ownerId: "47403803",
      jobs: [
        {
          name: `audit-${RELATED.id}`,
          workflowRef: WF,
          jobWorkflowRef: WF,
          ref: "refs/heads/main",
          events: ["workflow_dispatch"],
          environment: "security-audit",
          permissions: { contents: "read" },
          app: "factory",
          target: { id: RELATED.id, name: RELATED.name },
        },
      ],
    });
    const run = {
      repository_id: "1437394155",
      repository_owner_id: "47403803",
      workflow_ref: WF,
      job_workflow_ref: WF,
      ref: "refs/heads/main",
      event_name: "workflow_dispatch",
      environment: "security-audit",
      runner_environment: "github-hosted",
    };
    expect(authorize(run, `audit-${RELATED.id}`, allowlist).ok).toBe(true);
    // The publish job's environment, and a product repo's own dispatcher asking for the audit job, are refused.
    expect(authorize({ ...run, environment: "security-audit-publish" }, `audit-${RELATED.id}`, allowlist)).toEqual({ ok: false, reason: "bad_environment" });
    expect(authorize({ ...run, repository_id: RELATED.id }, `audit-${RELATED.id}`, allowlist)).toEqual({ ok: false, reason: "unknown_job" });
  });

  it("gives the broker a once-per-run store in globalhost-runs, create-only under its prefix", async () => {
    expect(brokerAllowlist(config, "1", "anlinguist/globalhost").oncePerRun).toEqual({ bucket: RUNS_BUCKET, prefix: "token-broker/audit-runs/" });
    const { resources } = await runFactory({ tokenBroker: TOKEN_BROKER, auditRepos: [{ name: RELATED.name, id: RELATED.id }] });
    const grant = one(resources, "gcp:storage/bucketIAMMember:BucketIAMMember", "token-broker-audit-runs-create");
    expect(grant.inputs).toMatchObject({
      bucket: RUNS_BUCKET,
      role: "roles/storage.objectCreator",
      member: `serviceAccount:globalhost-token-broker@${PROJECT}.iam.gserviceaccount.com`,
      condition: { expression: `resource.name.startsWith("projects/_/buckets/${RUNS_BUCKET}/objects/token-broker/audit-runs/")` },
    });
    const plain = await runFactory({ tokenBroker: TOKEN_BROKER });
    expect(plain.resources.some((r) => r.name === "token-broker-audit-runs-create")).toBe(false);
  });

  it("adds nothing without auditRepos, and needs the factory repo's name with them", () => {
    const plain = parseFactoryConfig({ ...BASE, tokenBroker: TOKEN_BROKER });
    expect(brokerAllowlist(plain, "1").repositories.some((r) => r.id === "1437394155")).toBe(false);
    expect(brokerAllowlist(plain, "1").oncePerRun).toBeUndefined();
    expect(() => brokerAllowlist(config, "1")).toThrow(/factory repo/);
  });

  it.each([
    ["without tokenBroker", { auditRepos: [{ name: RELATED.name, id: RELATED.id }] }, /needs tokenBroker/],
    ["a duplicate id", { tokenBroker: TOKEN_BROKER, auditRepos: [{ name: RELATED.name, id: RELATED.id }, { name: "anlinguist/x", id: RELATED.id }] }, /duplicate/],
    ["the factory repo", { tokenBroker: TOKEN_BROKER, auditRepos: [{ name: "anlinguist/globalhost", id: "1437394155" }] }, /factory repo/],
    ["a non-numeric id", { tokenBroker: TOKEN_BROKER, auditRepos: [{ name: RELATED.name, id: "related" }] }, /numeric/],
    ["extra fields", { tokenBroker: TOKEN_BROKER, auditRepos: [{ name: RELATED.name, id: RELATED.id, permissions: { contents: "write" } }] }, /Unrecognized|unrecognized/],
  ])("refuses auditRepos %s", (_name, over, msg) => {
    expect(() => parseFactoryConfig({ ...BASE, ...over })).toThrow(msg);
  });
});
