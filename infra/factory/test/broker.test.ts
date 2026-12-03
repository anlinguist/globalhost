// Token broker infra (ADR-0022 §2): its identity, service, allowlist, and the rollout flag on the App key.
import { describe, expect, it } from "vitest";
import { authorize, parseBrokerConfig } from "@globalhost/token-broker";
import { parseFactoryConfig } from "../src/config.js";
import { PUBLISH_PERMISSIONS, REVIEW_PERMISSIONS } from "@globalhost/dispatch";
import { BROKER_MAX_INSTANCES, DISPATCH_PERMISSIONS, REVIEW_PERMISSIONS as BROKER_REVIEW_PERMISSIONS, brokerAllowlist } from "../src/broker.js";
import { BASE, BROKER_IMAGE, NUMU, PROJECT, RELATED, appKeyReaders, ofType, one, runFactory } from "./harness.js";

const DISPATCH = `serviceAccount:globalhost-gh-dispatch@${PROJECT}.iam.gserviceaccount.com`;
const REVIEW = `serviceAccount:globalhost-gh-review@${PROJECT}.iam.gserviceaccount.com`;
const BROKER = `serviceAccount:globalhost-token-broker@${PROJECT}.iam.gserviceaccount.com`;
const TOKEN_BROKER = { image: BROKER_IMAGE, appId: "1234567" };

describe("without tokenBroker (today's live config)", () => {
  it("changes nothing: no broker resources, the dispatcher and reviewer still read the key", async () => {
    const { resources, outputs } = await runFactory();
    expect(ofType(resources, "gcp:cloudrunv2/service:Service")).toEqual([]);
    expect(resources.some((r) => JSON.stringify(r.inputs).includes("globalhost-token-broker"))).toBe(false);
    expect(appKeyReaders(resources)).toEqual([DISPATCH, REVIEW]);
    expect(outputs.tokenBrokerUrl).toBeUndefined();
  });
});

describe("with tokenBroker, flag off (broker deployed, direct path still live)", () => {
  it("adds the broker as a reader alongside the dispatcher and reviewer", async () => {
    const { resources } = await runFactory({ tokenBroker: TOKEN_BROKER });
    expect(appKeyReaders(resources)).toEqual([BROKER, DISPATCH, REVIEW]);
  });

  it("runs the pinned image, scale to zero, public ingress, with the key from Secret Manager and the allowlist", async () => {
    const { resources, outputs } = await runFactory({ tokenBroker: TOKEN_BROKER });
    const svc = one(resources, "gcp:cloudrunv2/service:Service", "token-broker");
    expect(svc.inputs).toMatchObject({ project: PROJECT, name: "globalhost-token-broker", ingress: "INGRESS_TRAFFIC_ALL" });
    const t = svc.inputs.template as {
      serviceAccount: string;
      scaling: { minInstanceCount: number; maxInstanceCount: number };
      volumes: unknown[];
      containers: { image: string; envs: { name: string; value?: string; valueSource?: unknown }[]; volumeMounts: unknown[] }[];
    };
    expect(t.serviceAccount).toBe(`globalhost-token-broker@${PROJECT}.iam.gserviceaccount.com`);
    expect(t.scaling).toEqual({ minInstanceCount: 0, maxInstanceCount: BROKER_MAX_INSTANCES });
    expect(t.containers).toHaveLength(1);
    expect(t.containers[0]!.image).toBe(BROKER_IMAGE);
    // The key is a mounted file, never an env var.
    expect(t.volumes).toEqual([{ name: "app-key", secret: { secret: "github-app-key", items: [{ version: "latest", path: "github-app-key.pem" }] } }]);
    expect(t.containers[0]!.volumeMounts).toEqual([{ name: "app-key", mountPath: "/secrets" }]);
    const env = Object.fromEntries(t.containers[0]!.envs.map((e) => [e.name, e]));
    expect(env.GITHUB_APP_PRIVATE_KEY_FILE?.value).toBe("/secrets/github-app-key.pem");
    expect(t.containers[0]!.envs.some((e) => e.valueSource !== undefined)).toBe(false);
    const allowlist = parseBrokerConfig(JSON.parse(env.TOKEN_BROKER_CONFIG!.value!));
    expect(allowlist.appId).toBe("1234567");
    expect(allowlist.repositories.map((r) => r.id)).toEqual([NUMU.id, RELATED.id]);
    expect(outputs.tokenBrokerUrl).toBe("https://globalhost-token-broker-abc123-uc.a.run.app");
  });

  it("excludes the service's 4xx request logs and DEBUG refusals from ingestion, and nothing else", async () => {
    const { resources } = await runFactory({ tokenBroker: TOKEN_BROKER });
    const ex = ofType(resources, "gcp:logging/projectExclusion:ProjectExclusion");
    expect(ex.map((r) => r.inputs.filter)).toEqual([
      'resource.type="cloud_run_revision" AND resource.labels.service_name="globalhost-token-broker" AND ' +
        '((log_id("run.googleapis.com/requests") AND httpRequest.status>=400 AND httpRequest.status<500) OR severity=DEBUG)',
    ]);
    expect(ex[0]!.inputs.disabled).toBeUndefined();
    // Not created without the broker.
    expect(ofType((await runFactory()).resources, "gcp:logging/projectExclusion:ProjectExclusion")).toEqual([]);
  });

  it("keeps its permission sets equal to packages/dispatch's, which the clients check the token against", () => {
    expect(DISPATCH_PERMISSIONS).toEqual(PUBLISH_PERMISSIONS);
    expect(BROKER_REVIEW_PERMISSIONS).toEqual(REVIEW_PERMISSIONS);
  });

  it("makes allUsers its only invoker binding, and gives the broker identity nothing but the secret", async () => {
    const { resources } = await runFactory({ tokenBroker: TOKEN_BROKER });
    const invokers = ofType(resources, "gcp:cloudrunv2/serviceIamMember:ServiceIamMember").filter((r) => r.name === "token-broker-public");
    expect(invokers.map((r) => [r.inputs.role, r.inputs.member])).toEqual([["roles/run.invoker", "allUsers"]]);
    const mentions = resources.filter((r) => JSON.stringify(r.inputs).includes("globalhost-token-broker@"));
    expect(mentions.map((r) => r.type).sort()).toEqual(["gcp:cloudrunv2/service:Service", "gcp:secretmanager/secretIamPolicy:SecretIamPolicy"]);
  });
});

describe("with removeDirectAppKeyAccess (owner flips it after verifying the broker)", () => {
  it("leaves the broker as the App key's only reader", async () => {
    const { resources } = await runFactory({ tokenBroker: TOKEN_BROKER, removeDirectAppKeyAccess: true });
    expect(appKeyReaders(resources)).toEqual([BROKER]);
  });

  it("can't be set without a broker", () => {
    expect(() => parseFactoryConfig({ ...BASE, removeDirectAppKeyAccess: true })).toThrow(/needs tokenBroker/);
  });

  it("defaults to off", () => {
    expect(parseFactoryConfig(BASE).removeDirectAppKeyAccess).toBe(false);
  });
});

describe("brokerAllowlist", () => {
  const config = parseFactoryConfig({ ...BASE, reviewRepos: [NUMU] });
  const allowlist = brokerAllowlist(config, "1");

  it("lists each dispatch repo's dispatch job and each review repo's review job, on the default branch", () => {
    expect(allowlist.repositories).toEqual([
      {
        id: NUMU.id,
        name: NUMU.name,
        ownerId: "47403803",
        jobs: [
          {
            name: "dispatch",
            workflowRef: "anlinguist/numu-know/.github/workflows/globalhost.yml@refs/heads/main",
            jobWorkflowRef: "anlinguist/numu-know/.github/workflows/globalhost.yml@refs/heads/main",
            ref: "refs/heads/main",
            events: ["issues", "issue_comment", "pull_request_target"],
            environment: "globalhost",
            permissions: { contents: "write", issues: "write", pull_requests: "write", metadata: "read" },
            app: "factory",
          },
          {
            name: "review",
            workflowRef: "anlinguist/numu-know/.github/workflows/globalhost-review.yml@refs/heads/main",
            jobWorkflowRef: "anlinguist/numu-know/.github/workflows/globalhost-review.yml@refs/heads/main",
            ref: "refs/heads/main",
            events: ["workflow_run", "pull_request_target"],
            environment: "globalhost-review",
            permissions: { issues: "write", pull_requests: "write", metadata: "read" },
            app: "factory",
          },
        ],
      },
      {
        id: RELATED.id,
        name: RELATED.name,
        ownerId: "47403803",
        jobs: [expect.objectContaining({ name: "dispatch", workflowRef: "anlinguist/related/.github/workflows/globalhost.yml@refs/heads/main" })],
      },
    ]);
  });

  it("AC: numu-know's dispatcher token authorizes numu-know only, never related", () => {
    const numuRun = {
      repository_id: NUMU.id,
      repository_owner_id: "47403803",
      workflow_ref: "anlinguist/numu-know/.github/workflows/globalhost.yml@refs/heads/main",
      job_workflow_ref: "anlinguist/numu-know/.github/workflows/globalhost.yml@refs/heads/main",
      ref: "refs/heads/main",
      event_name: "issues",
      environment: "globalhost",
      runner_environment: "github-hosted",
    };
    const ok = authorize(numuRun, "dispatch", allowlist);
    expect(ok.ok && ok.repository.id).toBe(NUMU.id);
    // The same run claiming related's repository id is refused (its workflow refs are numu-know's).
    expect(authorize({ ...numuRun, repository_id: RELATED.id }, "dispatch", allowlist)).toEqual({ ok: false, reason: "bad_workflow_ref" });
    // related has no review job listed, so even its own workflow can't get a review token.
    expect(authorize({ ...numuRun, repository_id: RELATED.id, workflow_ref: "anlinguist/related/.github/workflows/globalhost-review.yml@refs/heads/main" }, "review", allowlist)).toEqual({
      ok: false,
      reason: "unknown_job",
    });
  });

  it("follows a non-default dispatch environment and default branch", () => {
    const c = parseFactoryConfig({ ...BASE, dispatchRepos: [{ ...NUMU, defaultBranch: "trunk" }], reviewRepos: [], dispatchEnvironment: "factory" });
    const job = brokerAllowlist(c, "1").repositories[0]!.jobs[0]!;
    expect(job).toMatchObject({ ref: "refs/heads/trunk", environment: "factory", workflowRef: "anlinguist/numu-know/.github/workflows/globalhost.yml@refs/heads/trunk" });
  });

  it.each([
    ["not pinned by digest", { image: "us-central1-docker.pkg.dev/globalhost-factory/globalhost-images/token-broker:latest", appId: "1" }],
    ["another image", { image: BROKER_IMAGE.replace("token-broker@", "access-guard@"), appId: "1" }],
    ["a non-numeric app id", { image: BROKER_IMAGE, appId: "globalhost-ai" }],
  ])("rejects a tokenBroker %s", (_name, tokenBroker) => {
    expect(() => parseFactoryConfig({ ...BASE, tokenBroker })).toThrow();
  });
});
