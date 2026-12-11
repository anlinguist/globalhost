// The merge App's infra (P2-04, ADR-0015 §10, ADR-0025): its key secret, readable only by the token broker, and the
// ship workflow's `merge` job in the broker's allowlist. Nothing exists until the owner sets tokenBroker.mergeAppId.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { authorize } from "@globalhost/token-broker";
import { MERGE_PERMISSIONS as DISPATCH_MERGE_PERMISSIONS } from "@globalhost/dispatch";
import { parseFactoryConfig } from "../src/config.js";
import { MERGE_PERMISSIONS, brokerAllowlist } from "../src/broker.js";
import { BASE, BROKER_IMAGE, NUMU, PROJECT, RELATED, ofType, one, runFactory } from "./harness.js";

const BROKER = `serviceAccount:globalhost-token-broker@${PROJECT}.iam.gserviceaccount.com`;
const WITH_MERGE_APP = { image: BROKER_IMAGE, appId: "1234567", mergeAppId: "7654321" };

const secrets = (rs: Awaited<ReturnType<typeof runFactory>>["resources"]) =>
  ofType(rs, "gcp:secretmanager/secret:Secret").map((r) => r.inputs.secretId);

describe("merge App infra", () => {
  it("changes nothing without mergeAppId (today's config)", async () => {
    const { resources, outputs } = await runFactory({ tokenBroker: { image: BROKER_IMAGE, appId: "1234567" } });
    expect(secrets(resources)).not.toContain("github-merge-app-key");
    expect(outputs.githubMergeAppKeySecret).toBeUndefined();
    const svc = one(resources, "gcp:cloudrunv2/service:Service", "token-broker");
    expect(JSON.stringify(svc.inputs)).not.toContain("merge");
  });

  it("with mergeAppId alone: creates the secret (broker its only reader) but mounts nothing and lists no job", async () => {
    const { resources } = await runFactory({ tokenBroker: WITH_MERGE_APP });
    expect(secrets(resources)).toContain("github-merge-app-key");
    const policy = one(resources, "gcp:secretmanager/secretIamPolicy:SecretIamPolicy", "github-merge-app-key-policy");
    expect(JSON.parse(String(policy.inputs.policyData))).toEqual({ bindings: [{ role: "roles/secretmanager.secretAccessor", members: [BROKER] }] });
    const svc = one(resources, "gcp:cloudrunv2/service:Service", "token-broker");
    // An empty secret can't be mounted: the volume comes only with mergeRepos, after the owner adds the key.
    expect(JSON.stringify(svc.inputs)).not.toContain("merge-app-key");
  });

  it("with mergeRepos: mounts the merge key as its own file and lists the ship job with the merge App", async () => {
    const { resources } = await runFactory({ tokenBroker: WITH_MERGE_APP, mergeRepos: [NUMU] });
    const svc = one(resources, "gcp:cloudrunv2/service:Service", "token-broker");
    const t = svc.inputs.template as { volumes: unknown[]; containers: { envs: { name: string; value?: string }[]; volumeMounts: unknown[] }[] };
    expect(t.volumes).toContainEqual({ name: "merge-app-key", secret: { secret: "github-merge-app-key", items: [{ version: "latest", path: "github-merge-app-key.pem" }] } });
    expect(t.containers[0]!.volumeMounts).toContainEqual({ name: "merge-app-key", mountPath: "/merge-secrets" });
    const env = Object.fromEntries(t.containers[0]!.envs.map((e) => [e.name, e.value]));
    expect(env.GITHUB_MERGE_APP_PRIVATE_KEY_FILE).toBe("/merge-secrets/github-merge-app-key.pem");
    const allowlist = JSON.parse(env.TOKEN_BROKER_CONFIG!) as { mergeAppId: string; repositories: { id: string; jobs: { name: string; app: string }[] }[] };
    expect(allowlist.mergeAppId).toBe("7654321");
    expect(allowlist.repositories.find((r) => r.id === NUMU.id)!.jobs.map((j) => [j.name, j.app])).toEqual([
      ["dispatch", "factory"],
      ["merge", "merge"],
      ["review", "factory"],
    ]);
    expect(allowlist.repositories.find((r) => r.id === RELATED.id)!.jobs.map((j) => j.name)).not.toContain("merge");
  });

  it("gives the merge job only the ship workflow on the default branch, in globalhost-merge, with MERGE_PERMISSIONS", () => {
    const c = parseFactoryConfig({ ...BASE, tokenBroker: WITH_MERGE_APP, mergeRepos: [NUMU] });
    const merge = brokerAllowlist(c, "1234567").repositories[0]!.jobs.find((j) => j.name === "merge")!;
    expect(merge).toEqual({
      name: "merge",
      app: "merge",
      workflowRef: "anlinguist/numu-know/.github/workflows/globalhost-ship.yml@refs/heads/main",
      jobWorkflowRef: "anlinguist/numu-know/.github/workflows/globalhost-ship.yml@refs/heads/main",
      ref: "refs/heads/main",
      events: ["pull_request_target", "workflow_run", "workflow_dispatch"],
      environment: "globalhost-merge",
      permissions: { contents: "write", pull_requests: "write", checks: "write", issues: "read", statuses: "read", metadata: "read", actions: "read" },
    });
    // The dispatcher's or reviewer's run can never get a merge token.
    const run = {
      repository_id: NUMU.id,
      repository_owner_id: "47403803",
      workflow_ref: "anlinguist/numu-know/.github/workflows/globalhost-review.yml@refs/heads/main",
      job_workflow_ref: "anlinguist/numu-know/.github/workflows/globalhost-review.yml@refs/heads/main",
      ref: "refs/heads/main",
      event_name: "pull_request_target",
      environment: "globalhost-review",
      runner_environment: "github-hosted",
    };
    expect(authorize(run, "merge", brokerAllowlist(c, "1234567"))).toEqual({ ok: false, reason: "bad_workflow_ref" });
  });

  it("the committed prod stack: each mergeRepos entry is a dispatch repo and gets its own repo's ship job only", () => {
    const prod = (parseYaml(readFileSync(new URL("../Pulumi.prod.yaml", import.meta.url), "utf8")) as { config: Record<string, unknown> }).config;
    const mergeRepos = prod["globalhost-factory:mergeRepos"] as (typeof NUMU)[];
    expect(mergeRepos.map((r) => r.name)).toEqual(["anlinguist/numu-know", "anlinguist/garmin-mcp"]);
    const dispatchRepos = prod["globalhost-factory:dispatchRepos"] as (typeof NUMU)[];
    const c = parseFactoryConfig({ ...BASE, tokenBroker: WITH_MERGE_APP, dispatchRepos, reviewRepos: [], mergeRepos });
    for (const r of mergeRepos) {
      const merge = brokerAllowlist(c, "1234567").repositories.find((x) => x.id === r.id)!.jobs.find((j) => j.name === "merge")!;
      expect(merge.workflowRef).toBe(`${r.name}/.github/workflows/globalhost-ship.yml@refs/heads/main`);
      expect(merge.environment).toBe("globalhost-merge");
    }
  });

  it("keeps MERGE_PERMISSIONS equal to packages/dispatch's, which the ship step checks the token against", () => {
    expect(MERGE_PERMISSIONS).toEqual(DISPATCH_MERGE_PERMISSIONS);
  });

  it.each([
    ["mergeRepos without mergeAppId", { tokenBroker: { image: BROKER_IMAGE, appId: "1" }, mergeRepos: [NUMU] }, /mergeAppId/],
    ["mergeRepos without a broker", { mergeRepos: [NUMU] }, /mergeAppId/],
    ["a merge repo not in dispatchRepos", { tokenBroker: WITH_MERGE_APP, mergeRepos: [{ ...NUMU, id: "1" }] }, /dispatchRepos/],
    ["the merge App being the factory App", { tokenBroker: { image: BROKER_IMAGE, appId: "1", mergeAppId: "1" } }, /separate App/],
    ["mergeEnvironment equal to the review environment", { mergeEnvironment: "globalhost-review" }, /mergeEnvironment/],
    ["mergeEnvironment equal to the dispatch environment", { mergeEnvironment: "globalhost" }, /mergeEnvironment/],
  ])("refuses %s", (_name, patch, msg) => {
    expect(() => parseFactoryConfig({ ...BASE, ...patch })).toThrow(msg);
  });
});
