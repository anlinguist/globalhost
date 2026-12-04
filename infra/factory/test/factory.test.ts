import { readFileSync } from "node:fs";
import * as pulumi from "@pulumi/pulumi";
import { parse as parseYaml } from "yaml";
import { beforeAll, describe, expect, it } from "vitest";
import { parseFactoryConfig } from "../src/config.js";
import {
  BUDGET_DISPLAY_NAME,
  CONTROL_BUCKET,
  GITHUB_APP_KEY_SECRET,
  RUNS_BUCKET,
  createFactory,
  dispatchProviderCondition,
} from "../src/factory.js";
import { cleanupObjectCondition, cleanupProviderCondition, REVIEWS_PREFIX, SPEND_PREFIX } from "../src/cleanup.js";
import { METRICS_PREFIX, nightlyMetricsCondition, nightlyProviderCondition } from "../src/nightly.js";
import { imagesProviderCondition, previewProviderCondition } from "../src/previews.js";
import { releaseProviderCondition, releaseTriggerArgs, releaseTriggerOptions } from "../src/releases.js";
import { reviewControlCondition, reviewProviderCondition, reviewRunsCondition } from "../src/reviews.js";

interface Registered {
  type: string;
  name: string;
  inputs: Record<string, unknown>;
  /** The `import` resource option, if any. */
  importId: string | undefined;
}

const PROJECT = "globalhost-factory";
const PROJECT_NUMBER = "123456789012";
const DEV_PROJECT = "numu-know-dev";
const PROD_PROJECT = "numu-know";
const DEV_PROJECT_NUMBER = "414694776649";
const GUARD_IMAGE = `us-central1-docker.pkg.dev/${PROJECT}/globalhost-images/access-guard@sha256:${"b".repeat(64)}`;
const resources: Registered[] = [];
const PROD_STACK = parseYaml(readFileSync(new URL("../Pulumi.prod.yaml", import.meta.url), "utf8")) as { config: Record<string, unknown> };

/** Mocks see secret inputs as `{ <specialSigKey>: <secret sig>, value }`; tests compare the plain values. */
function unwrapSecrets(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(unwrapSecrets);
  if (v !== null && typeof v === "object") {
    const o = v as Record<string, unknown>;
    if (pulumi.runtime.specialSigKey in o) return unwrapSecrets(o.value);
    return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, unwrapSecrets(x)]));
  }
  return v;
}

pulumi.runtime.setMocks(
  {
    newResource(args) {
      resources.push({ type: args.type, name: args.name, inputs: unwrapSecrets(args.inputs) as Record<string, unknown>, importId: args.id });
      const state: Record<string, unknown> = { ...args.inputs };
      switch (args.type) {
        case "gcp:serviceaccount/account:Account": {
          const project = String(args.inputs.project ?? PROJECT);
          const email = `${String(args.inputs.accountId)}@${project}.iam.gserviceaccount.com`;
          state.email = email;
          state.name = `projects/${project}/serviceAccounts/${email}`;
          return { id: state.name as string, state };
        }
        case "gcp:iam/workloadIdentityPool:WorkloadIdentityPool":
          state.name = `projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/${String(args.inputs.workloadIdentityPoolId)}`;
          break;
        case "gcp:iam/workloadIdentityPoolProvider:WorkloadIdentityPoolProvider":
          state.name = `projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/${String(args.inputs.workloadIdentityPoolId)}/providers/${String(args.inputs.workloadIdentityPoolProviderId)}`;
          break;
        case "gcp:pubsub/topic:Topic":
          return { id: `projects/${PROJECT}/topics/${String(args.inputs.name)}`, state };
        case "gcp:cloudfunctionsv2/function:Function":
          state.serviceConfig = { ...(args.inputs.serviceConfig as object), service: String(args.inputs.name) };
          break;
        case "gcp:projects/iAMCustomRole:IAMCustomRole":
          state.name = `projects/${String(args.inputs.project)}/roles/${String(args.inputs.roleId)}`;
          break;
        case "cloudflare:index/zeroTrustAccessApplication:ZeroTrustAccessApplication":
          // Distinct per application, so a test can tell the owner AUD from the guests' AUD.
          state.aud = args.name === "preview-guests" ? "b".repeat(64) : "a".repeat(64);
          break;
        case "cloudflare:index/zeroTrustAccessServiceToken:ZeroTrustAccessServiceToken":
          state.clientId = "client-id.access";
          state.clientSecret = "client-secret";
          break;
      }
      return { id: `${args.name}-id`, state };
    },
    call(args) {
      if (args.token === "gcp:organizations/getProject:getProject") {
        const projectId = String(args.inputs.projectId);
        return { number: projectId === DEV_PROJECT ? DEV_PROJECT_NUMBER : PROJECT_NUMBER, projectId };
      }
      throw new Error(`unmocked call ${args.token}`);
    },
  },
  "globalhost-factory",
  "prod",
  false,
);

const config = parseFactoryConfig({
  project: PROJECT,
  region: "us-central1",
  githubOwnerId: "47403803",
  dispatchRepos: [{ name: "anlinguist/numu-know", id: "338675328", defaultBranch: "main" }],
  factoryRepoId: "1437394155",
  previews: [{ product: "numu-know", devProject: DEV_PROJECT, repo: { name: "anlinguist/numu-know", id: "338675328", defaultBranch: "main" }, parts: ["web"] }],
  previewActorIds: ["47403803", "350478808"],
  accessGuardImage: GUARD_IMAGE,
  // The committed stack config, so these tests check the triggers that are actually imported.
  releaseObservers: PROD_STACK.config["globalhost-factory:releaseObservers"],
  reviewRepos: [{ name: "anlinguist/numu-know", id: "338675328", defaultBranch: "main" }],
});

const GH_DISPATCH = `serviceAccount:globalhost-gh-dispatch@${PROJECT}.iam.gserviceaccount.com`;
const GH_REVIEW = `serviceAccount:globalhost-gh-review@${PROJECT}.iam.gserviceaccount.com`;

function ofType(type: string): Registered[] {
  return resources.filter((r) => r.type === type);
}
function one(type: string, name: string): Registered {
  const r = resources.find((x) => x.type === type && x.name === name);
  if (!r) throw new Error(`no ${type} named ${name}`);
  return r;
}

beforeAll(async () => {
  const outputs = createFactory({
    config,
    billingAccount: "000000-000000-000000",
    budgetPauseSource: {
      archive: new pulumi.asset.AssetArchive({ "index.js": new pulumi.asset.StringAsset("export {};") }),
      hash: "test",
    },
    factoryRepoName: "anlinguist/globalhost",
    routerScript: "export default { fetch() { return new Response(null, { status: 404 }); } };",
    cloudflare: pulumi.secret({
      accountId: "c".repeat(32),
      zoneId: "d".repeat(32),
      zone: "globalhost.ai",
      teamDomain: "team.cloudflareaccess.com",
      ownerEmails: ["owner@example.com"],
      otpIdentityProviderId: "00000000-0000-4000-8000-000000000001",
    }),
  });
  // Resolve every output so all resources (and their inputs) have registered.
  await new Promise<void>((resolve) =>
    pulumi.all(Object.values(outputs) as pulumi.Input<unknown>[]).apply(() => {
      resolve();
    }),
  );
  // Child resources registered from .apply callbacks land on the next ticks.
  await new Promise((r) => setTimeout(r, 50));
}, 30_000);

describe("factory infra", () => {
  it("registers resources", () => {
    expect(resources.length).toBeGreaterThan(20);
  });

  it("gives sa:gh-dispatch no project-level role", () => {
    const projectLevel = resources.filter((r) => r.type.startsWith("gcp:projects/iAM"));
    expect(projectLevel.length).toBeGreaterThan(0); // the build SA's log writer, so the filter is live
    for (const r of projectLevel) {
      expect(r.inputs.member).not.toBe(GH_DISPATCH);
      expect(JSON.stringify(r.inputs.members ?? [])).not.toContain("gh-dispatch");
      expect(JSON.stringify(r.inputs.policyData ?? "")).not.toContain("gh-dispatch");
    }
  });

  it("lets the build SA read only Cloud Functions' staging bucket at project level", () => {
    const projectLevel = resources.filter((r) => r.type.startsWith("gcp:projects/iAM") && r.inputs.role === "roles/storage.objectViewer");
    expect(projectLevel).toHaveLength(1);
    const grant = projectLevel[0]!;
    expect(grant.inputs.member).toBe(`serviceAccount:globalhost-fn-build@${PROJECT}.iam.gserviceaccount.com`);
    expect((grant.inputs.condition as { expression: string }).expression).toBe(
      `resource.name == "projects/_/buckets/gcf-v2-sources-${PROJECT_NUMBER}-us-central1" || ` +
        `resource.name.startsWith("projects/_/buckets/gcf-v2-sources-${PROJECT_NUMBER}-us-central1/")`,
    );
  });

  it("grants sa:gh-dispatch exactly its bucket roles, bucket-scoped", () => {
    const grants = ofType("gcp:storage/bucketIAMMember:BucketIAMMember")
      .filter((r) => r.inputs.member === GH_DISPATCH)
      .map((r) => `${String(r.inputs.bucket)} ${String(r.inputs.role)}`)
      .sort();
    expect(grants).toEqual([
      `${CONTROL_BUCKET} roles/storage.objectUser`,
      `${RUNS_BUCKET} roles/storage.objectCreator`,
      `${RUNS_BUCKET} roles/storage.objectViewer`,
    ]);
    // No other kind of grant names it, apart from its own WIF bindings and the secret policy.
    const elsewhere = resources.filter(
      (r) =>
        JSON.stringify(r.inputs).includes("globalhost-gh-dispatch@") &&
        ![
          "gcp:storage/bucketIAMMember:BucketIAMMember",
          "gcp:secretmanager/secretIamPolicy:SecretIamPolicy",
          "gcp:serviceaccount/iAMMember:IAMMember",
        ].includes(r.type),
    );
    expect(elsewhere.map((r) => r.type)).toEqual([]);
  });

  it("lets only the configured repos' dispatch environment impersonate sa:gh-dispatch", () => {
    const bindings = ofType("gcp:serviceaccount/iAMMember:IAMMember").filter((r) =>
      String(r.inputs.serviceAccountId).includes("globalhost-gh-dispatch@"),
    );
    expect(bindings.map((b) => [b.inputs.role, b.inputs.member])).toEqual([
      [
        "roles/iam.workloadIdentityUser",
        `principalSet://iam.googleapis.com/projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/github/attribute.dispatch/338675328@globalhost`,
      ],
    ]);
  });

  it("makes sa:gh-dispatch and the reviewer the only principals on the App key secret, with no version", () => {
    const secret = one("gcp:secretmanager/secret:Secret", "github-app-key");
    expect(secret.inputs.secretId).toBe(GITHUB_APP_KEY_SECRET);
    // Its value is added by the owner; the only versions Pulumi writes are the dev project's preview token.
    expect(ofType("gcp:secretmanager/secretVersion:SecretVersion").map((r) => r.name)).toEqual([
      "numu-know-preview-access-client-id-v",
      "numu-know-preview-access-client-secret-v",
    ]);

    const policies = ofType("gcp:secretmanager/secretIamPolicy:SecretIamPolicy").filter((r) => r.inputs.project === PROJECT);
    expect(policies).toHaveLength(1);
    const policy = JSON.parse(String(policies[0]?.inputs.policyData)) as {
      bindings: { role: string; members: string[]; condition?: unknown }[];
    };
    expect(policy.bindings).toEqual([{ role: "roles/secretmanager.secretAccessor", members: [GH_DISPATCH, GH_REVIEW] }]);
    // No additive grants on any secret.
    expect(resources.filter((r) => /^gcp:secretmanager\/secretIam(Member|Binding)/.test(r.type))).toEqual([]);
  });

  it("expires run artifacts after 30 days and locks both buckets down", () => {
    const runs = one("gcp:storage/bucket:Bucket", "runs");
    expect(runs.inputs.name).toBe(RUNS_BUCKET);
    expect(runs.inputs.lifecycleRules).toEqual([{ action: { type: "Delete" }, condition: { age: 30 } }]);
    for (const name of ["runs", "control", "function-source"]) {
      const b = one("gcp:storage/bucket:Bucket", name);
      expect(b.inputs.uniformBucketLevelAccess).toBe(true);
      expect(b.inputs.publicAccessPrevention).toBe("enforced");
    }
  });

  it("versions the control bucket and expires noncurrent versions", () => {
    const control = one("gcp:storage/bucket:Bucket", "control");
    expect(control.inputs.name).toBe(CONTROL_BUCKET);
    expect(control.inputs.versioning).toEqual({ enabled: true });
    const rules = control.inputs.lifecycleRules as { action: { type: string }; condition: Record<string, unknown> }[];
    expect(rules.length).toBeGreaterThan(0);
    for (const rule of rules) expect(rule.action.type).toBe("Delete");
    // The only rules that can delete a live object are limited to metrics/ and spend/: never state.json, locks or
    // review state. Versioning keeps what they delete as a noncurrent version, which the 30-day rule then removes.
    const live = rules.filter((r) => r.condition.withState !== "ARCHIVED");
    expect(live.map((r) => r.condition)).toEqual([
      { age: 400, withState: "LIVE", matchesPrefixes: ["metrics/"] },
      { age: 400, withState: "LIVE", matchesPrefixes: ["spend/"] },
      { age: 400, withState: "LIVE", matchesPrefixes: ["budget/days/"] },
    ]);
    expect(rules.some((r) => r.condition.daysSinceNoncurrentTime === 30)).toBe(true);
  });

  it("puts a cleanup policy on the function image repository", () => {
    const repo = one("gcp:artifactregistry/repository:Repository", "function-images");
    expect(repo.inputs.cleanupPolicyDryRun).toBe(false);
    expect(JSON.stringify(repo.inputs.cleanupPolicies)).toContain('"keepCount":2');
  });

  it("imports the existing WIF pool instead of creating a second one", () => {
    expect(ofType("gcp:iam/workloadIdentityPool:WorkloadIdentityPool")).toHaveLength(1);
    expect(one("gcp:iam/workloadIdentityPool:WorkloadIdentityPool", "github-pool").inputs.workloadIdentityPoolId).toBe(
      "github",
    );
  });

  it("pins the dispatch provider to the owner ID, repo IDs, default branch and environment", () => {
    const provider = one("gcp:iam/workloadIdentityPoolProvider:WorkloadIdentityPoolProvider", "dispatch-provider");
    const condition = String(provider.inputs.attributeCondition);
    expect(condition).toBe(
      "assertion.repository_owner_id == '47403803' && assertion.environment == 'globalhost' && " +
        "((assertion.repository_id == '338675328' && assertion.ref == 'refs/heads/main'))",
    );
    expect(provider.inputs.oidc).toEqual({ issuerUri: "https://token.actions.githubusercontent.com" });
    const mapping = provider.inputs.attributeMapping as Record<string, string>;
    expect(mapping["attribute.dispatch"]).toBe("assertion.repository_id + '@' + assertion.environment");
  });

  it("budgets $25 with 40/80/100% thresholds wired to the pause topic", () => {
    const budget = one("gcp:billing/budget:Budget", "factory-budget");
    expect(budget.inputs.displayName).toBe(BUDGET_DISPLAY_NAME);
    expect(budget.inputs.amount).toEqual({ specifiedAmount: { currencyCode: "USD", units: "25" } });
    expect(
      (budget.inputs.thresholdRules as { thresholdPercent: number }[]).map((t) => t.thresholdPercent),
    ).toEqual([0.4, 0.8, 1.0]);
    // Dev projects share the factory budget (ARCHITECTURE §5.2).
    expect(budget.inputs.budgetFilter).toMatchObject({ projects: [`projects/${PROJECT_NUMBER}`, `projects/${DEV_PROJECT_NUMBER}`] });
    expect(budget.inputs.allUpdatesRule).toMatchObject({
      pubsubTopic: `projects/${PROJECT}/topics/globalhost-budget-alerts`,
    });

    const fn = one("gcp:cloudfunctionsv2/function:Function", "budget-pause");
    expect(fn.inputs.eventTrigger).toMatchObject({
      pubsubTopic: `projects/${PROJECT}/topics/globalhost-budget-alerts`,
      retryPolicy: "RETRY_POLICY_RETRY",
    });
    expect(fn.inputs.buildConfig).toMatchObject({ runtime: "nodejs24", entryPoint: "budgetPause" });
    expect(fn.inputs.serviceConfig).toMatchObject({
      minInstanceCount: 0,
      ingressSettings: "ALLOW_INTERNAL_ONLY",
      environmentVariables: { CONTROL_BUCKET, BUDGET_DISPLAY_NAME },
    });
  });

  it("limits the pause function to the state object and the pause mirror", () => {
    const grants = ofType("gcp:storage/bucketIAMMember:BucketIAMMember").filter((r) =>
      String(r.inputs.member).includes("globalhost-budget-pause@"),
    );
    expect(grants.map((g) => (g.inputs.condition as { expression: string }).expression).sort()).toEqual([
      `resource.name == "projects/_/buckets/${CONTROL_BUCKET}/objects/state.json"`,
      `resource.name == "projects/_/buckets/globalhost-public/objects/pause.json"`,
    ]);
    const fn = one("gcp:cloudfunctionsv2/function:Function", "budget-pause");
    expect((fn.inputs.serviceConfig as { environmentVariables: Record<string, string> }).environmentVariables).toMatchObject({
      PUBLIC_BUCKET: "globalhost-public",
      PAUSE_MIRROR_OBJECT: "pause.json",
    });
  });

  it("makes only the pause mirror public: get without list, one conditioned writer, created paused", () => {
    const b = one("gcp:storage/bucket:Bucket", "public");
    expect(b.inputs).toMatchObject({ name: "globalhost-public", uniformBucketLevelAccess: true, publicAccessPrevention: "inherited" });
    const grants = ofType("gcp:storage/bucketIAMMember:BucketIAMMember").filter((r) => r.inputs.bucket === "globalhost-public");
    const publicGrants = grants.filter((g) => g.inputs.member === "allUsers");
    expect(publicGrants.map((g) => g.inputs.role)).toEqual(["roles/storage.legacyObjectReader"]);
    // Every other grant on the bucket is conditioned to pause.json.
    for (const g of grants.filter((x) => x.inputs.member !== "allUsers")) {
      expect((g.inputs.condition as { expression: string }).expression).toBe('resource.name == "projects/_/buckets/globalhost-public/objects/pause.json"');
    }
    const obj = one("gcp:storage/bucketObject:BucketObject", "pause-mirror");
    expect(obj.inputs).toMatchObject({ name: "pause.json", cacheControl: "no-store", contentType: "application/json" });
    expect(JSON.parse(String(obj.inputs.content))).toEqual({ paused: true });
    // The control and runs buckets stay private.
    for (const r of ofType("gcp:storage/bucketIAMMember:BucketIAMMember").filter((x) => x.inputs.member === "allUsers")) {
      expect([CONTROL_BUCKET, RUNS_BUCKET]).not.toContain(r.inputs.bucket);
    }
  });

  it("creates no runner infrastructure (ADR-0011) and no Anthropic key secret (ADR-0014)", () => {
    expect(ofType("gcp:cloudrunv2/job:Job")).toEqual([]);
    const sas = ofType("gcp:serviceaccount/account:Account").map((r) => r.inputs.accountId);
    expect(sas).not.toContain("runner");
    expect(sas).not.toContain("globalhost-runner");
    const secrets = ofType("gcp:secretmanager/secret:Secret").filter((r) => r.inputs.project === PROJECT).map((r) => r.inputs.secretId);
    expect(secrets).toEqual([GITHUB_APP_KEY_SECRET]);
  });
});

describe("dispatch provider condition", () => {
  it("ORs one clause per repo and keeps the owner and environment pins", () => {
    const multi = parseFactoryConfig({
      ...config,
      reviewRepos: [],
      dispatchRepos: [
        { name: "anlinguist/a", id: "1", defaultBranch: "main" },
        { name: "anlinguist/b", id: "2", defaultBranch: "trunk" },
      ],
    });
    expect(dispatchProviderCondition(multi)).toBe(
      "assertion.repository_owner_id == '47403803' && assertion.environment == 'globalhost' && " +
        "((assertion.repository_id == '1' && assertion.ref == 'refs/heads/main') || " +
        "(assertion.repository_id == '2' && assertion.ref == 'refs/heads/trunk'))",
    );
  });

  it.each([
    ["a non-numeric owner id", { githubOwnerId: "anlinguist" }],
    ["a quote in a branch (CEL injection)", { dispatchRepos: [{ name: "a/b", id: "1", defaultBranch: "main' || true || '" }] }],
    ["a quote in the environment", { dispatchEnvironment: "x' || true || '" }],
    ["a repo name instead of an id", { dispatchRepos: [{ name: "a/b", id: "a/b", defaultBranch: "main" }] }],
    ["no repos", { dispatchRepos: [] }],
    ["duplicate repo ids", { dispatchRepos: [{ name: "a/b", id: "1", defaultBranch: "main" }, { name: "a/c", id: "1", defaultBranch: "main" }] }],
    ["unknown keys", { extra: true }],
  ])("rejects config with %s", (_name, patch) => {
    // No review repos, so a refusal comes from the dispatch fields, not from reviewRepos no longer matching.
    expect(() => parseFactoryConfig({ ...config, reviewRepos: [], ...patch })).toThrow();
  });
});

describe("previews (P1-11)", () => {
  const DEPLOYER = `serviceAccount:preview-deployer@${DEV_PROJECT}.iam.gserviceaccount.com`;
  const RUNTIME = `serviceAccount:preview-runtime@${DEV_PROJECT}.iam.gserviceaccount.com`;
  const SHOTS = `serviceAccount:preview-screenshots@${DEV_PROJECT}.iam.gserviceaccount.com`;

  it("pins the preview provider to main's copy of the preview workflow, never a PR's", () => {
    const provider = one("gcp:iam/workloadIdentityPoolProvider:WorkloadIdentityPoolProvider", "numu-know-preview-provider");
    expect(provider.inputs.attributeCondition).toBe(
      "assertion.repository_owner_id == '47403803' && assertion.repository_id == '338675328' && " +
        "assertion.ref == 'refs/heads/main' && " +
        "assertion.job_workflow_ref == 'anlinguist/numu-know/.github/workflows/globalhost-preview.yml@refs/heads/main' && " +
        "assertion.runner_environment == 'github-hosted' && " +
        "assertion.environment in ['preview-deploy', 'preview-screenshots'] && " +
        "(assertion.event_name == 'pull_request_target' || " +
        "(assertion.event_name == 'workflow_run' && assertion.actor_id in ['47403803', '350478808']))",
    );
    expect((provider.inputs.attributeMapping as Record<string, string>)["attribute.preview"]).toBe(
      "assertion.repository_id + '@' + assertion.environment",
    );
    expect(previewProviderCondition(config, config.previews[0]!)).toBe(provider.inputs.attributeCondition);
  });

  it("lets only the factory repo's image workflow on main publish images", () => {
    expect(imagesProviderCondition(config, "anlinguist/globalhost")).toBe(
      "assertion.repository_owner_id == '47403803' && assertion.repository_id == '1437394155' && " +
        "assertion.ref == 'refs/heads/main' && " +
        "assertion.job_workflow_ref in ['anlinguist/globalhost/.github/workflows/access-guard-image.yml@refs/heads/main', " +
        "'anlinguist/globalhost/.github/workflows/token-broker-image.yml@refs/heads/main', " +
        "'anlinguist/globalhost/.github/workflows/ghost-image.yml@refs/heads/main']",
    );
  });

  it("touches no prod project except the release observer's read-only role, its one grant and the imported triggers", () => {
    const projects = new Set(resources.map((r) => r.inputs.project).filter((p) => p !== undefined));
    expect([...projects].sort()).toEqual([DEV_PROJECT, PROD_PROJECT, PROJECT].sort());
    expect(resources.filter((r) => r.inputs.project === PROD_PROJECT).map((r) => `${r.type} ${r.name}`).sort()).toEqual([
      "gcp:cloudbuild/trigger:Trigger numu-know-trigger-main",
      "gcp:cloudbuild/trigger:Trigger numu-know-trigger-staging",
      "gcp:projects/iAMCustomRole:IAMCustomRole numu-know-release-observer-role",
      "gcp:projects/iAMMember:IAMMember numu-know-release-observer-grant",
    ]);
  });

  it("binds each identity to its own job environment", () => {
    const wif = ofType("gcp:serviceaccount/iAMMember:IAMMember").filter((r) => r.inputs.role === "roles/iam.workloadIdentityUser");
    const members = wif.map((r) => String(r.inputs.member)).filter((m) => m.includes("attribute.preview/"));
    expect(members.map((m) => m.split("attribute.preview/")[1]).sort()).toEqual(["338675328@preview-deploy", "338675328@preview-screenshots"]);
  });

  it("gives the deployer, screenshot and runtime identities only their listed roles", () => {
    const roles = (member: string) =>
      resources
        .filter((r) => r.inputs.member === member || (typeof r.inputs.policyData === "string" && r.inputs.policyData.includes(member)))
        .map((r) => `${r.type.split(":")[1]} ${String(r.inputs.role ?? "policy")}`)
        .sort();
    expect(roles(DEPLOYER)).toEqual(
      [
        "artifactregistry/repositoryIamMember roles/artifactregistry.reader",
        "artifactregistry/repositoryIamMember roles/artifactregistry.writer",
        "cloudrunv2/serviceIamMember roles/run.developer",
        "projects/iAMMember projects/numu-know-dev/roles/globalhostPreviewAuthDomains",
        "serviceaccount/iAMMember roles/iam.serviceAccountUser",
      ].sort(),
    );
    expect(roles(SHOTS)).toEqual(
      [
        "secretmanager/secretIamPolicy policy",
        "secretmanager/secretIamPolicy policy",
        "storage/bucketIAMMember roles/storage.objectCreator",
      ].sort(),
    );
    const role = one("gcp:projects/iAMCustomRole:IAMCustomRole", "numu-know-auth-domains-role");
    expect(role.inputs.permissions).toEqual(["firebaseauth.configs.get", "firebaseauth.configs.update"]);
    expect(roles(RUNTIME)).toEqual(["projects/iAMMember roles/datastore.user"]);
  });

  it("puts the guard in front of the app on each preview service", () => {
    const svc = one("gcp:cloudrunv2/service:Service", "numu-know-web-preview");
    expect(svc.inputs.name).toBe("numu-know-web-preview");
    expect(svc.inputs.project).toBe(DEV_PROJECT);
    const template = svc.inputs.template as { serviceAccount: string; scaling: object; containers: Array<Record<string, unknown>> };
    expect(template.scaling).toMatchObject({ minInstanceCount: 0, maxInstanceCount: 1 });
    const [guard, app] = template.containers;
    expect(guard).toMatchObject({ name: "guard", image: GUARD_IMAGE, ports: { containerPort: 8080 } });
    // The guard starts first, so PR code can't take its port; nothing depends on the app.
    expect(guard).not.toHaveProperty("dependsOns");
    expect(guard?.envs).toEqual(
      expect.arrayContaining([
        { name: "UPSTREAM_PORT", value: "3000" },
        { name: "ACCESS_TEAM_DOMAIN", value: "team.cloudflareaccess.com" },
        { name: "ACCESS_AUD", value: "a".repeat(64) },
      ]),
    );
    expect(app).toMatchObject({ name: "app", dependsOns: ["guard"], args: ["httpd", "-f", "-p", "3000", "-h", "/tmp"] });
    // Cloud Run reserves PORT.
    expect(app).not.toHaveProperty("envs");
    expect(app).not.toHaveProperty("ports");
  });

  it("routes the Worker to the deterministic service host behind one owner-only Access app", () => {
    const script = one("cloudflare:index/workersScript:WorkersScript", "preview-router");
    const bindings = script.inputs.bindings as Array<{ name: string; text: string }>;
    expect(JSON.parse(bindings.find((b) => b.name === "PREVIEW_SERVICES")!.text)).toEqual({
      "numu-know-web": `numu-know-web-preview-${DEV_PROJECT_NUMBER}.us-central1.run.app`,
    });
    expect(one("cloudflare:index/workersRoute:WorkersRoute", "preview-route").inputs.pattern).toBe("*.globalhost.ai/*");
    const app = one("cloudflare:index/zeroTrustAccessApplication:ZeroTrustAccessApplication", "previews");
    expect(app.inputs.domain).toBe("*.globalhost.ai");
    const owner = one("cloudflare:index/zeroTrustAccessPolicy:ZeroTrustAccessPolicy", "preview-owner");
    expect(owner.inputs).toMatchObject({ decision: "allow", includes: [{ email: { email: "owner@example.com" } }] });
    expect(one("cloudflare:index/zeroTrustAccessPolicy:ZeroTrustAccessPolicy", "preview-ci").inputs.decision).toBe("non_identity");
  });

  it("bypasses Access for the MCP server's host only, which authenticates callers itself", () => {
    const mcp = one("cloudflare:index/zeroTrustAccessApplication:ZeroTrustAccessApplication", "mcp");
    expect(mcp.inputs.domain).toBe("mcp.globalhost.ai");
    const bypass = one("cloudflare:index/zeroTrustAccessPolicy:ZeroTrustAccessPolicy", "mcp-bypass");
    expect(bypass.inputs).toMatchObject({ decision: "bypass", includes: [{ everyone: {} }] });
    // The previews' wildcard keeps exactly its two identity policies.
    const previews = one("cloudflare:index/zeroTrustAccessApplication:ZeroTrustAccessApplication", "previews");
    expect(previews.inputs.policies as unknown[]).toHaveLength(2);
    expect(previews.inputs.domain).toBe("*.globalhost.ai");
    expect(mcp.inputs.policies as unknown[]).toHaveLength(1);
  });

  it("gives guest hosts their own Access application, owner-only and one-time PIN only while previewSharing is off", () => {
    const guests = one("cloudflare:index/zeroTrustAccessApplication:ZeroTrustAccessApplication", "preview-guests");
    expect(guests.inputs).toMatchObject({
      domain: "*-share.globalhost.ai",
      type: "self_hosted",
      allowedIdps: ["00000000-0000-4000-8000-000000000001"],
      appLauncherVisible: false,
      sessionDuration: "24h",
    });
    expect(guests.inputs.policies as unknown[]).toHaveLength(1);
    const gate = one("cloudflare:index/zeroTrustAccessPolicy:ZeroTrustAccessPolicy", "preview-guests-gate");
    // Stage 1 admits nobody but the owner: no `everyone`, no service token, no External Evaluation yet.
    expect(gate.inputs).toMatchObject({ decision: "allow", includes: [{ email: { email: "owner@example.com" } }] });
    expect(JSON.stringify(gate.inputs.includes)).not.toMatch(/everyone|serviceToken|externalEvaluation/);
    expect(gate.inputs.requires).toEqual([]);
    // The guard still accepts only the owner application's AUD; the guest AUD isn't wired anywhere yet.
    const service = one("gcp:cloudrunv2/service:Service", "numu-know-web-preview");
    const guard = (service.inputs.template as { containers: Array<{ name: string; envs: Array<{ name: string; value: string }> }> }).containers.find((x) => x.name === "guard")!;
    expect(guard.envs.map((e) => e.name)).not.toContain("GUEST_ACCESS_AUD");
    // The guard trusts the owner application's AUD only, never the guests'.
    const aud = guard.envs.find((e) => e.name === "ACCESS_AUD")!.value;
    expect(aud).toBe("a".repeat(64));
    expect(aud).not.toContain("b".repeat(64));
    expect(guests.inputs.autoRedirectToIdentity).toBe(true);
  });

  it("points ship.<zone> at GitHub Pages, DNS only (never proxied through the preview Worker or Access)", () => {
    const rec = one("cloudflare:index/dnsRecord:DnsRecord", "ship-page");
    expect(rec.inputs).toMatchObject({ name: "ship.globalhost.ai", type: "CNAME", content: "anlinguist.github.io", proxied: false });
  });

  it("keeps screenshots public but short-lived", () => {
    const bucket = one("gcp:storage/bucket:Bucket", "numu-know-preview-screenshots");
    expect(bucket.inputs).toMatchObject({ name: "numu-know-dev-previews", project: DEV_PROJECT });
    expect(bucket.inputs.lifecycleRules).toEqual([{ action: { type: "Delete" }, condition: { age: 30 } }]);
    // Readable by URL, not listable.
    expect(one("gcp:storage/bucketIAMMember:BucketIAMMember", "numu-know-screenshots-public").inputs.role).toBe("roles/storage.legacyObjectReader");
  });

  it.each([
    ["a prod (non -dev) preview project", { previews: [{ ...config.previews[0], devProject: "numu-know" }] }],
    ["previews without actor ids", { previewActorIds: [] }],
    ["a quote in an actor id (CEL injection)", { previewActorIds: ["1' || true || '"] }],
    ["a guard image without a digest", { accessGuardImage: "us-central1-docker.pkg.dev/p/r/access-guard:latest" }],
    ["a hyphenated part", { previews: [{ ...config.previews[0], parts: ["web-app"] }] }],
    ["duplicate products", { previews: [config.previews[0], config.previews[0]] }],
    ["a service name too long for a tag URL", { previews: [{ ...config.previews[0], product: "a-very-long-product-name", parts: ["andlongpartname"] }] }],
    ["a quote in the default branch (CEL injection)", { previews: [{ ...config.previews[0], repo: { name: "a/b", id: "1", defaultBranch: "main' || true || '" } }] }],
  ])("rejects config with %s", (_name, patch) => {
    expect(() => parseFactoryConfig({ ...config, ...patch })).toThrow();
  });
});

describe("release observer (P1-12, ADR-0017)", () => {
  it("pins the provider to the default branch's release workflow on push", () => {
    const provider = one("gcp:iam/workloadIdentityPoolProvider:WorkloadIdentityPoolProvider", "numu-know-release-provider");
    expect(provider.inputs.attributeCondition).toBe(
      "assertion.repository_owner_id == '47403803' && assertion.repository_id == '338675328' && " +
        "assertion.event_name == 'push' && assertion.ref == 'refs/heads/main' && " +
        "assertion.job_workflow_ref == 'anlinguist/numu-know/.github/workflows/globalhost-release.yml@refs/heads/main' && " +
        "assertion.workflow_ref == 'anlinguist/numu-know/.github/workflows/globalhost-release.yml@refs/heads/main' && " +
        "assertion.runner_environment == 'github-hosted'",
    );
    expect(releaseProviderCondition(config, config.releaseObservers[0]!)).toBe(provider.inputs.attributeCondition);
  });

  it("can only read builds and Cloud Run services/revisions in the prod project", () => {
    const role = one("gcp:projects/iAMCustomRole:IAMCustomRole", "numu-know-release-observer-role");
    expect(role.inputs).toMatchObject({ project: PROD_PROJECT, permissions: ["cloudbuild.builds.get", "cloudbuild.builds.list", "run.revisions.get", "run.services.get"] });
    const grant = one("gcp:projects/iAMMember:IAMMember", "numu-know-release-observer-grant");
    expect(grant.inputs).toMatchObject({
      project: PROD_PROJECT,
      role: "projects/numu-know/roles/globalhostReleaseObserver",
      member: `serviceAccount:numu-know-release-observer@${PROJECT}.iam.gserviceaccount.com`,
    });
    // Its only other binding is the WIF one.
    const member = `serviceAccount:numu-know-release-observer@${PROJECT}.iam.gserviceaccount.com`;
    expect(resources.filter((r) => r.inputs.member === member).map((r) => r.name)).toEqual(["numu-know-release-observer-grant"]);
    const wif = one("gcp:serviceaccount/iAMMember:IAMMember", "numu-know-release-observer-wif");
    expect(String(wif.inputs.member)).toMatch(/attribute\.release\/338675328$/);
  });

  it.each([
    ["a -dev project as prod", { releaseObservers: [{ product: "x", prodProject: "x-proj-dev", repo: { name: "a/b", id: "1", defaultBranch: "main" } }] }],
    ["a quote in the branch (CEL injection)", { releaseObservers: [{ product: "x", prodProject: "x-proj", repo: { name: "a/b", id: "1", defaultBranch: "main' || true || '" } }] }],
    ["duplicate products", { releaseObservers: [config.releaseObservers[0], config.releaseObservers[0]] }],
    ["a shared repo id", { releaseObservers: [config.releaseObservers[0], { ...config.releaseObservers[0], product: "other", prodProject: "other-proj" }] }],
    ["a shared prod project", { releaseObservers: [config.releaseObservers[0], { ...config.releaseObservers[0], product: "other", repo: { name: "a/b", id: "9", defaultBranch: "main" } }] }],
  ])("rejects config with %s", (_name, patch) => {
    expect(() => parseFactoryConfig({ ...config, ...patch })).toThrow();
  });
});

describe("prod Cloud Build triggers (ADR-0019)", () => {
  const observer = config.releaseObservers[0]!;

  it("imports exactly the existing triggers, never creating one", () => {
    expect(ofType("gcp:cloudbuild/trigger:Trigger").map((t) => [t.name, t.importId])).toEqual([
      ["numu-know-trigger-main", "projects/numu-know/locations/global/triggers/769b4e4c-bf17-456c-b380-ed9b5e176802"],
      ["numu-know-trigger-staging", "projects/numu-know/locations/global/triggers/4b81e1d4-2dd8-42bb-8532-842ff4ec729c"],
    ]);
    for (const t of observer.triggers) {
      expect(releaseTriggerOptions(observer, t)).toEqual({ import: `projects/numu-know/locations/global/triggers/${t.id}`, protect: true });
    }
  });

  it("deploys merges to main from the repo's build config file, with no inline steps, to the configured service", () => {
    const main = one("gcp:cloudbuild/trigger:Trigger", "numu-know-trigger-main");
    expect(main.inputs).toEqual({
      project: PROD_PROJECT,
      location: "global",
      name: "rmgpgab-numu-know-us-central1-anlinguist-Numu-Know--mafyn",
      description: 'Build and deploy to Cloud Run service numu-know on push to "^main$" (cloudbuild.yaml)',
      disabled: false,
      filename: "cloudbuild.yaml",
      github: { owner: "anlinguist", name: "numu-know", push: { branch: "^main$" } },
      substitutions: { _REGION: "us-central1", _SERVICE_NAME: "numu-know" },
      tags: ["gcp-cloud-build-deploy-cloud-run", "gcp-cloud-build-deploy-cloud-run-managed", "numu-know"],
    });
    // No inline build, and no other source or identity that could point the build elsewhere.
    for (const field of ["build", "gitFileSource", "sourceToBuild", "repositoryEventConfig", "serviceAccount"]) {
      expect(main.inputs).not.toHaveProperty(field);
    }
  });

  it("keeps the old staging trigger, disabled", () => {
    const staging = one("gcp:cloudbuild/trigger:Trigger", "numu-know-trigger-staging");
    expect(staging.inputs).toMatchObject({ disabled: true, filename: "cloudbuild.yaml", github: { push: { branch: "^staging$" } } });
    expect(staging.inputs).not.toHaveProperty("build");
    expect(releaseTriggerArgs(observer, observer.triggers[1]!).substitutions).toMatchObject({ _SERVICE_NAME: "staging-numu-know" });
  });

  const main = observer.triggers[0]!;
  const withTriggers = (triggers: unknown[]) => ({ releaseObservers: [{ ...observer, triggers }] });
  it.each([
    ["inline build steps", withTriggers([{ ...main, build: { steps: [{ name: "ubuntu", args: ["echo", "hello world"] }] } }])],
    ["no build config file", withTriggers([{ ...main, filename: undefined }])],
    ["_SERVICE_NAME in substitutions", withTriggers([{ ...main, substitutions: { _SERVICE_NAME: "other" } }])],
    ["an unanchored branch", withTriggers([{ ...main, branch: "main" }])],
    ["no enabled trigger on the default branch", withTriggers([{ ...main, disabled: true }])],
    ["two enabled triggers on the default branch", withTriggers([main, { ...main, key: "other", id: "00000000-0000-0000-0000-000000000000", name: "other" }])],
    ["a duplicate trigger id", withTriggers([main, { ...main, key: "other", name: "other", disabled: true }])],
    ["a non-UUID id", withTriggers([{ ...main, id: "../../other" }])],
    ["an enabled trigger on another branch (prod only by merging)", withTriggers([main, { ...main, key: "staging", id: "00000000-0000-0000-0000-000000000000", name: "staging", branch: "^staging$" }])],
    ["only a non-default branch enabled", withTriggers([{ ...main, branch: "^staging$" }])],
    ["a regex metacharacter in the branch", withTriggers([{ ...main, branch: "^ma.n$" }])],
    ["a .. segment in the build config path", withTriggers([{ ...main, filename: "../other/cloudbuild.yaml" }])],
  ])("rejects config with %s", (_name, patch) => {
    expect(() => parseFactoryConfig({ ...config, ...patch })).toThrow();
  });
});

describe("nightly identity (P1-13, ADR-0020)", () => {
  const WF = "anlinguist/globalhost/.github/workflows/nightly.yml@refs/heads/main";
  const GH_NIGHTLY = `serviceAccount:globalhost-gh-nightly@${PROJECT}.iam.gserviceaccount.com`;

  it("pins the provider to main's copy of the nightly workflow in the factory repo, for its two triggers", () => {
    const provider = one("gcp:iam/workloadIdentityPoolProvider:WorkloadIdentityPoolProvider", "nightly-provider");
    expect(provider.inputs.workloadIdentityPoolProviderId).toBe("globalhost-nightly");
    expect(provider.inputs.attributeCondition).toBe(
      "assertion.repository_owner_id == '47403803' && assertion.repository_id == '1437394155' && " +
        `assertion.ref == 'refs/heads/main' && assertion.job_workflow_ref == '${WF}' && assertion.workflow_ref == '${WF}' && ` +
        "assertion.event_name in ['schedule', 'workflow_dispatch'] && assertion.runner_environment == 'github-hosted'",
    );
    expect(nightlyProviderCondition(config, "anlinguist/globalhost")).toBe(provider.inputs.attributeCondition);
  });

  it("binds the service account only through the attribute its own provider maps", () => {
    const wif = ofType("gcp:serviceaccount/iAMMember:IAMMember").filter((r) => String(r.inputs.serviceAccountId).includes("globalhost-gh-nightly@"));
    expect(wif.map((b) => [b.inputs.role, b.inputs.member])).toEqual([
      [
        "roles/iam.workloadIdentityUser",
        `principalSet://iam.googleapis.com/projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/github/attribute.nightly/1437394155`,
      ],
    ]);
    const others = ofType("gcp:iam/workloadIdentityPoolProvider:WorkloadIdentityPoolProvider").filter((p) => p.name !== "nightly-provider");
    expect(others.length).toBeGreaterThan(0);
    for (const p of others) expect(Object.keys(p.inputs.attributeMapping as object)).not.toContain("attribute.nightly");
  });

  it("reads both buckets and can write only under metrics/ in the control bucket", () => {
    const grants = resources.filter((r) => r.inputs.member === GH_NIGHTLY);
    const summary = grants.map((r) => [r.type, r.inputs.bucket, r.inputs.role, (r.inputs.condition as { expression?: string } | undefined)?.expression ?? null].join(" "));
    expect(summary.sort()).toEqual(
      [
        `gcp:storage/bucketIAMMember:BucketIAMMember ${CONTROL_BUCKET} roles/storage.objectUser resource.name.startsWith("projects/_/buckets/${CONTROL_BUCKET}/objects/metrics/")`,
        `gcp:storage/bucketIAMMember:BucketIAMMember ${CONTROL_BUCKET} roles/storage.objectViewer `,
        `gcp:storage/bucketIAMMember:BucketIAMMember ${RUNS_BUCKET} roles/storage.objectViewer `,
      ].sort(),
    );
  });

  it("gives it no project-level role, no secret, and nothing beyond those grants", () => {
    const mentions = resources.filter((r) => r.name !== "gh-nightly" && JSON.stringify(r.inputs).includes("globalhost-gh-nightly@"));
    expect([...new Set(mentions.map((r) => r.type))].sort()).toEqual(["gcp:serviceaccount/iAMMember:IAMMember", "gcp:storage/bucketIAMMember:BucketIAMMember"]);
    const secret = one("gcp:secretmanager/secretIamPolicy:SecretIamPolicy", "github-app-key-policy");
    expect(JSON.stringify(secret.inputs)).not.toContain("globalhost-gh-nightly");
  });

  it("anchors the write condition on the prefix with its slash, so a lookalike object doesn't match", () => {
    expect(METRICS_PREFIX).toBe("metrics/");
    expect(nightlyMetricsCondition("b")).toBe('resource.name.startsWith("projects/_/buckets/b/objects/metrics/")');
  });
});

describe("cleanup identity (P1-13 slice 2, ADR-0020)", () => {
  const WF = "anlinguist/globalhost/.github/workflows/cleanup.yml@refs/heads/main";
  const GH_CLEANUP = `serviceAccount:globalhost-gh-cleanup@${PROJECT}.iam.gserviceaccount.com`;
  const grants = () => resources.filter((r) => r.inputs.member === GH_CLEANUP);
  const condition = (r: Registered) => (r.inputs.condition as { expression?: string } | undefined)?.expression ?? null;

  it("pins the provider to main's cleanup.yml in the factory repo, not nightly.yml", () => {
    const provider = one("gcp:iam/workloadIdentityPoolProvider:WorkloadIdentityPoolProvider", "cleanup-provider");
    expect(provider.inputs.workloadIdentityPoolProviderId).toBe("globalhost-cleanup");
    expect(provider.inputs.attributeCondition).toBe(
      "assertion.repository_owner_id == '47403803' && assertion.repository_id == '1437394155' && " +
        `assertion.ref == 'refs/heads/main' && assertion.job_workflow_ref == '${WF}' && assertion.workflow_ref == '${WF}' && ` +
        "assertion.event_name in ['schedule', 'workflow_dispatch'] && assertion.runner_environment == 'github-hosted'",
    );
    expect(cleanupProviderCondition(config, "anlinguist/globalhost")).toBe(provider.inputs.attributeCondition);
    expect(String(provider.inputs.attributeCondition)).not.toContain("nightly.yml");
    expect(String(one("gcp:iam/workloadIdentityPoolProvider:WorkloadIdentityPoolProvider", "nightly-provider").inputs.attributeCondition)).not.toContain("cleanup.yml");
  });

  it("binds the service account only through the attribute its own provider maps", () => {
    const wif = ofType("gcp:serviceaccount/iAMMember:IAMMember").filter((r) => String(r.inputs.serviceAccountId).includes("globalhost-gh-cleanup@"));
    expect(wif.map((b) => [b.inputs.role, b.inputs.member])).toEqual([
      [
        "roles/iam.workloadIdentityUser",
        `principalSet://iam.googleapis.com/projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/github/attribute.cleanup/1437394155`,
      ],
    ]);
    const others = ofType("gcp:iam/workloadIdentityPoolProvider:WorkloadIdentityPoolProvider").filter((p) => p.name !== "cleanup-provider");
    for (const p of others) expect(Object.keys(p.inputs.attributeMapping as object)).not.toContain("attribute.cleanup");
  });

  it("holds exactly these grants, and every write is conditioned or scoped", () => {
    const summary = grants().map((r) => [r.type, r.inputs.bucket ?? r.inputs.name ?? r.inputs.project, r.inputs.role, condition(r)].join(" "));
    expect(summary.sort()).toEqual(
      [
        `gcp:storage/bucketIAMMember:BucketIAMMember ${CONTROL_BUCKET} roles/storage.objectViewer `,
        `gcp:storage/bucketIAMMember:BucketIAMMember ${CONTROL_BUCKET} roles/storage.objectUser resource.name.startsWith("projects/_/buckets/${CONTROL_BUCKET}/objects/reviews/")`,
        `gcp:storage/bucketIAMMember:BucketIAMMember ${CONTROL_BUCKET} roles/storage.objectUser resource.name.startsWith("projects/_/buckets/${CONTROL_BUCKET}/objects/spend/")`,
        `gcp:projects/iAMMember:IAMMember ${DEV_PROJECT} projects/${DEV_PROJECT}/roles/globalhostCleanupAuthDomains `,
        `gcp:cloudrunv2/serviceIamMember:ServiceIamMember numu-know-web-preview projects/${DEV_PROJECT}/roles/globalhostCleanupPreviewTags `,
        "gcp:serviceaccount/iAMMember:IAMMember  roles/iam.serviceAccountUser ",
      ].sort(),
    );
  });

  it("can act only as the preview runtime identity, which Cloud Run requires for a traffic update", () => {
    const actAs = ofType("gcp:serviceaccount/iAMMember:IAMMember").filter((r) => r.inputs.member === GH_CLEANUP);
    expect(actAs.map((r) => [r.name, r.inputs.role])).toEqual([["numu-know-cleanup-acts-as-runtime", "roles/iam.serviceAccountUser"]]);
    expect(String(actAs[0]?.inputs.serviceAccountId)).toContain(`preview-runtime@${DEV_PROJECT}`);
  });

  it("has nothing on a prod project, the runs bucket, images, or a project-wide Cloud Run role", () => {
    const text = JSON.stringify(grants().map((r) => r.inputs));
    expect(text).not.toContain(RUNS_BUCKET);
    expect(text).not.toContain("artifactregistry");
    expect(text).not.toContain("roles/run.");
    for (const g of grants()) expect(g.inputs.project === PROD_PROJECT).toBe(false);
    const mentions = resources.filter((r) => r.name !== "gh-cleanup" && JSON.stringify(r.inputs).includes("globalhost-gh-cleanup@"));
    expect([...new Set(mentions.map((r) => r.type))].sort()).toEqual([
      "gcp:cloudrunv2/serviceIamMember:ServiceIamMember",
      "gcp:projects/iAMMember:IAMMember",
      "gcp:serviceaccount/iAMMember:IAMMember",
      "gcp:storage/bucketIAMMember:BucketIAMMember",
    ]);
    const projectGrants = grants().filter((g) => g.type === "gcp:projects/iAMMember:IAMMember");
    expect(projectGrants.map((g) => g.inputs.project)).toEqual([DEV_PROJECT]);
    const secret = one("gcp:secretmanager/secretIamPolicy:SecretIamPolicy", "github-app-key-policy");
    expect(JSON.stringify(secret.inputs)).not.toContain("globalhost-gh-cleanup");
  });

  it("limits its dev-project roles to exactly what it needs", () => {
    const tags = one("gcp:projects/iAMCustomRole:IAMCustomRole", "numu-know-cleanup-tags-role");
    expect(tags.inputs).toMatchObject({ project: DEV_PROJECT, roleId: "globalhostCleanupPreviewTags", permissions: ["run.services.get", "run.services.update"] });
    const domains = one("gcp:projects/iAMCustomRole:IAMCustomRole", "numu-know-cleanup-domains-role");
    expect(domains.inputs).toMatchObject({
      project: DEV_PROJECT,
      roleId: "globalhostCleanupAuthDomains",
      permissions: ["firebaseauth.configs.get", "firebaseauth.configs.update", "serviceusage.services.use"],
    });
  });

  it("anchors the conditions on the prefix with its slash, so a lookalike object doesn't match", () => {
    expect(REVIEWS_PREFIX).toBe("reviews/");
    expect(SPEND_PREFIX).toBe("spend/");
    expect(cleanupObjectCondition("b", REVIEWS_PREFIX)).toBe('resource.name.startsWith("projects/_/buckets/b/objects/reviews/")');
  });

  it("leaves the nightly identity read-only", () => {
    const nightly = resources.filter((r) => r.inputs.member === `serviceAccount:globalhost-gh-nightly@${PROJECT}.iam.gserviceaccount.com`);
    for (const g of nightly) {
      if (g.inputs.role !== "roles/storage.objectViewer") expect(condition(g)).toContain("/objects/metrics/");
    }
  });
});

describe("reviewer identity (P2-01, ADR-0018)", () => {
  const WF = "anlinguist/numu-know/.github/workflows/globalhost-review.yml@refs/heads/main";

  it("pins the provider to the default branch's review workflow, its two triggers and the review environment", () => {
    const provider = one("gcp:iam/workloadIdentityPoolProvider:WorkloadIdentityPoolProvider", "review-provider");
    expect(provider.inputs.workloadIdentityPoolProviderId).toBe("globalhost-review");
    expect(provider.inputs.attributeCondition).toBe(
      "assertion.repository_owner_id == '47403803' && assertion.environment == 'globalhost-review' && " +
        "assertion.runner_environment == 'github-hosted' && " +
        "assertion.event_name in ['workflow_run', 'pull_request_target'] && " +
        `((assertion.repository_id == '338675328' && assertion.ref == 'refs/heads/main' && ` +
        `assertion.job_workflow_ref == '${WF}' && assertion.workflow_ref == '${WF}'))`,
    );
    expect(reviewProviderCondition(config)).toBe(provider.inputs.attributeCondition);
    expect((provider.inputs.attributeMapping as Record<string, string>)["attribute.review"]).toBe(
      "assertion.repository_id + '@' + assertion.environment",
    );
  });

  it("binds the review identity only to the review environment, and the dispatcher only to its own", () => {
    const wif = ofType("gcp:serviceaccount/iAMMember:IAMMember").filter((r) => String(r.inputs.serviceAccountId).includes("globalhost-gh-review@"));
    expect(wif.map((b) => [b.inputs.role, b.inputs.member])).toEqual([
      [
        "roles/iam.workloadIdentityUser",
        `principalSet://iam.googleapis.com/projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/github/attribute.review/338675328@globalhost-review`,
      ],
    ]);
    // The dispatch provider never maps attribute.review, and its condition requires the dispatch environment.
    const dispatch = one("gcp:iam/workloadIdentityPoolProvider:WorkloadIdentityPoolProvider", "dispatch-provider");
    expect(Object.keys(dispatch.inputs.attributeMapping as object)).not.toContain("attribute.review");
    expect(String(dispatch.inputs.attributeCondition)).toContain("assertion.environment == 'globalhost'");
  });

  it("grants the reviewer only name-conditioned bucket roles and the App key", () => {
    const grants = resources.filter((r) => r.inputs.member === GH_REVIEW);
    expect(grants.map((r) => `${r.type} ${String(r.inputs.bucket)} ${String(r.inputs.role)}`).sort()).toEqual([
      `gcp:storage/bucketIAMMember:BucketIAMMember ${CONTROL_BUCKET} roles/storage.objectUser`,
      `gcp:storage/bucketIAMMember:BucketIAMMember ${CONTROL_BUCKET} roles/storage.objectUser`,
      `gcp:storage/bucketIAMMember:BucketIAMMember ${CONTROL_BUCKET} roles/storage.objectViewer`,
      `gcp:storage/bucketIAMMember:BucketIAMMember ${CONTROL_BUCKET} roles/storage.objectViewer`,
      `gcp:storage/bucketIAMMember:BucketIAMMember ${RUNS_BUCKET} roles/storage.objectCreator`,
    ]);
    const expr = (name: string) => (one("gcp:storage/bucketIAMMember:BucketIAMMember", name).inputs.condition as { expression: string }).expression;
    expect(expr("gh-review-control-rw")).toBe(
      `resource.name.startsWith("projects/_/buckets/${CONTROL_BUCKET}/objects/reviews/anlinguist/numu-know/") || ` +
        `(resource.name.startsWith("projects/_/buckets/${CONTROL_BUCKET}/objects/spend/") && resource.name.endsWith("/anlinguist__numu-know.json"))`,
    );
    expect(expr("gh-review-control-state")).toBe(`resource.name == "projects/_/buckets/${CONTROL_BUCKET}/objects/state.json"`);
    // The global budget (ADR-0032): read the owner's limits, compare-and-swap the shared day ledger.
    expect(expr("gh-review-global-limits")).toBe(`resource.name == "projects/_/buckets/${CONTROL_BUCKET}/objects/budget/limits.json"`);
    expect(expr("gh-review-global-days")).toBe(`resource.name.startsWith("projects/_/buckets/${CONTROL_BUCKET}/objects/budget/days/")`);
    expect(expr("gh-review-runs-create")).toBe(`resource.name.startsWith("projects/_/buckets/${RUNS_BUCKET}/objects/anlinguist/numu-know/reviews/")`);
    // Nothing project-level, no other kind of grant.
    const elsewhere = resources.filter(
      (r) =>
        JSON.stringify(r.inputs).includes("globalhost-gh-review@") &&
        ![
          "gcp:storage/bucketIAMMember:BucketIAMMember",
          "gcp:secretmanager/secretIamPolicy:SecretIamPolicy",
          "gcp:serviceaccount/iAMMember:IAMMember",
        ].includes(r.type),
    );
    expect(elsewhere).toEqual([]);
  });

  it("lowercases review prefixes like packages/dispatch, but keeps the spend key's case", () => {
    const mixed = parseFactoryConfig({
      ...config,
      dispatchRepos: [{ name: "AnLinguist/Numu-Know", id: "1", defaultBranch: "main" }],
      reviewRepos: [{ name: "AnLinguist/Numu-Know", id: "1", defaultBranch: "main" }],
    });
    expect(reviewControlCondition(mixed, "b")).toContain('objects/reviews/anlinguist/numu-know/")');
    expect(reviewControlCondition(mixed, "b")).toContain('endsWith("/AnLinguist__Numu-Know.json")');
    expect(reviewRunsCondition(mixed, "b")).toBe('resource.name.startsWith("projects/_/buckets/b/objects/anlinguist/numu-know/reviews/")');
  });

  it("defaults to no review repos and the globalhost-review environment", () => {
    const none = parseFactoryConfig({ ...config, reviewRepos: undefined, reviewEnvironment: undefined });
    expect(none.reviewRepos).toEqual([]);
    expect(none.reviewEnvironment).toBe("globalhost-review");
  });

  it.each([
    ["a repo not in dispatchRepos", { reviewRepos: [{ name: "a/b", id: "9", defaultBranch: "main" }] }],
    ["a different default branch than dispatchRepos", { reviewRepos: [{ name: "anlinguist/numu-know", id: "338675328", defaultBranch: "trunk" }] }],
    ["a quote in the branch (CEL injection)", { reviewRepos: [{ name: "anlinguist/numu-know", id: "338675328", defaultBranch: "main' || true || '" }] }],
    ["a quote in the repo name", { reviewRepos: [{ name: 'anlinguist/numu"know', id: "338675328", defaultBranch: "main" }] }],
    ["a quote in the environment", { reviewEnvironment: "x' || true || '" }],
    ["the dispatch environment", { reviewEnvironment: "globalhost" }],
    ["duplicate repo ids", { reviewRepos: [config.reviewRepos[0], config.reviewRepos[0]] }],
  ])("rejects config with %s", (_name, patch) => {
    expect(() => parseFactoryConfig({ ...config, ...patch })).toThrow();
  });
});
