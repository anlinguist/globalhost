// ADR-0024: G.Host's backend behind `ghost.enabled`. Off, the stack is unchanged; on, one identity with exactly its own
// key, secret and object prefixes, and a public service only once an image is pinned.
import * as pulumi from "@pulumi/pulumi";
import { describe, expect, it } from "vitest";
import { parseFactoryConfig, type FactoryConfigInput } from "../src/config.js";
import { createFactory } from "../src/factory.js";
import { exceptGhostCondition, exceptGhostMemoryCondition, ghostObjectCondition, GhostPrivateConfigSchema } from "../src/ghost.js";

interface Registered {
  type: string;
  name: string;
  inputs: Record<string, unknown>;
}

const PROJECT = "globalhost-factory";
const NUMU = { name: "anlinguist/numu-know", id: "338675328", defaultBranch: "main" };
const APP_AUD = "e".repeat(64);
const IMAGE = `us-central1-docker.pkg.dev/${PROJECT}/globalhost-images/ghost@sha256:${"a".repeat(64)}`;

function unwrapSecrets(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(unwrapSecrets);
  if (v !== null && typeof v === "object") {
    const o = v as Record<string, unknown>;
    if (pulumi.runtime.specialSigKey in o) return unwrapSecrets(o.value);
    return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, unwrapSecrets(x)]));
  }
  return v;
}

let resources: Registered[] = [];

pulumi.runtime.setMocks(
  {
    newResource(args) {
      resources.push({ type: args.type, name: args.name, inputs: unwrapSecrets(args.inputs) as Record<string, unknown> });
      const state: Record<string, unknown> = { ...args.inputs };
      if (args.type === "gcp:serviceaccount/account:Account") {
        const email = `${String(args.inputs.accountId)}@${PROJECT}.iam.gserviceaccount.com`;
        state.email = email;
        state.uniqueId = "100000000000000000001";
        state.name = `projects/${PROJECT}/serviceAccounts/${email}`;
        return { id: state.name as string, state };
      }
      if (args.type === "gcp:cloudfunctionsv2/function:Function") state.serviceConfig = { ...(args.inputs.serviceConfig as object), service: String(args.inputs.name) };
      if (args.type === "gcp:cloudrunv2/service:Service") state.uri = `https://${String(args.inputs.name)}-abc123-uc.a.run.app`;
      if (args.type === "cloudflare:index/zeroTrustAccessApplication:ZeroTrustAccessApplication") state.aud = args.name === "ghost-app" ? APP_AUD : "f".repeat(64);
      if (args.type === "gcp:storage/bucket:Bucket") state.name = args.inputs.name;
      return { id: `${args.name}-id`, state };
    },
    call(args) {
      if (args.token === "gcp:organizations/getProject:getProject") return { number: "414694776649", projectId: String(args.inputs.projectId) };
      throw new Error(`unmocked call ${args.token}`);
    },
  },
  "globalhost-factory",
  "prod",
  false,
);

const BASE: FactoryConfigInput = { project: PROJECT, region: "us-central1", githubOwnerId: "47403803", dispatchRepos: [NUMU], factoryRepoId: "1437394155" };
/** What prod runs: per-repo bucket principals, so no shared account can read-write the whole control bucket. */
const PER_REPO: Partial<FactoryConfigInput> = {
  ghostApp: "on",
  tokenBroker: { image: `us-central1-docker.pkg.dev/${PROJECT}/globalhost-images/token-broker@sha256:${"c".repeat(64)}`, appId: "123456" },
  removeDirectAppKeyAccess: true,
  bucketPrincipals: "per-repo",
};
const CLOUDFLARE = {
  accountId: "c".repeat(32),
  zoneId: "d".repeat(32),
  zone: "globalhost.ai",
  teamDomain: "team.cloudflareaccess.com",
  ownerEmails: ["owner@example.com"],
  otpIdentityProviderId: "00000000-0000-4000-8000-000000000001",
};
const PRIVATE = {
  repos: [
    { name: "anlinguist/numu-know", id: "338675328", visibility: "public" },
    { name: "anlinguist/secret", id: "42", visibility: "private" },
  ],
  anthropic: { organizationId: "org-1", federationRuleId: "fdrl-1", serviceAccountId: "svac-1", workspaceId: "wrkspc-1" },
};

async function run(patch: Partial<FactoryConfigInput>, opts: { ghostPrivate?: boolean } = {}) {
  resources = [];
  const out = createFactory({
    config: parseFactoryConfig({ ...BASE, ...patch }),
    billingAccount: "000000-000000-000000",
    budgetPauseSource: { archive: new pulumi.asset.AssetArchive({ "index.js": new pulumi.asset.StringAsset("export {};") }), hash: "test" },
    factoryRepoName: "anlinguist/globalhost",
    routerScript: "export default {};",
    cloudflare: pulumi.secret(CLOUDFLARE),
    ...(opts.ghostPrivate === false ? {} : { ghostPrivate: pulumi.secret(GhostPrivateConfigSchema.parse(PRIVATE)) }),
  });
  const values = await new Promise<Record<string, unknown>>((resolve) =>
    pulumi.all(out as unknown as Record<string, pulumi.Input<unknown>>).apply((v) => resolve(v as Record<string, unknown>)),
  );
  await new Promise((r) => setTimeout(r, 100));
  return { rs: [...resources], out: values };
}

const ghostish = (rs: Registered[]) => rs.filter((r) => r.name.startsWith("ghost") && !r.name.startsWith("ghost-app"));

describe("ghost", () => {
  it("defaults to off: no resource, no output, and the bucket readers keep their unconditioned grants", async () => {
    expect(parseFactoryConfig(BASE).ghost).toMatchObject({ enabled: "off", limits: { ghostDailyUsd: 2 } });
    const { rs, out } = await run({ ghostApp: "on" });
    expect(ghostish(rs)).toEqual([]);
    expect(out.ghostServiceUrl).toBeUndefined();
    for (const n of ["gh-nightly-control-read", "gh-cleanup-control-read"]) expect(rs.find((r) => r.name === n)!.inputs.condition).toBeUndefined();
    const control = rs.find((r) => r.type === "gcp:storage/bucket:Bucket" && r.name === "control")!;
    expect(JSON.stringify(control.inputs.lifecycleRules)).not.toContain("ghost");
  }, 30_000);

  it("on without an image: identity, key, secret and grants, but no service", async () => {
    const { rs, out } = await run({ ...PER_REPO, ghost: { enabled: "on" } });
    expect(rs.find((r) => r.type === "gcp:serviceaccount/account:Account" && r.name === "ghost")!.inputs.accountId).toBe("globalhost-ghost");
    expect(rs.filter((r) => r.type === "gcp:cloudrunv2/service:Service" && r.name === "ghost")).toEqual([]);
    expect(out.ghostServiceUrl).toBeUndefined();

    // The KMS key: an authoritative policy naming only sa:globalhost-ghost, and no additive grant beside it.
    expect(rs.filter((r) => r.type === "gcp:kms/cryptoKeyIAMMember:CryptoKeyIAMMember" || r.type === "gcp:kms/cryptoKeyIAMBinding:CryptoKeyIAMBinding")).toEqual([]);
    const keyPolicy = rs.find((r) => r.type === "gcp:kms/cryptoKeyIAMPolicy:CryptoKeyIAMPolicy")!;
    expect(JSON.parse(String(keyPolicy.inputs.policyData))).toEqual({
      bindings: [{ role: "roles/cloudkms.cryptoKeyEncrypterDecrypter", members: ["serviceAccount:globalhost-ghost@globalhost-factory.iam.gserviceaccount.com"] }],
    });
    // No shared dispatch account, and every control-bucket grant to someone else is conditioned.
    expect(rs.find((r) => r.name === "gh-dispatch-control-rw")).toBeUndefined();
    const unconditioned = rs.filter((r) => r.type === "gcp:storage/bucketIAMMember:BucketIAMMember" && r.inputs.bucket === "globalhost-control" && !r.inputs.condition);
    expect(unconditioned.map((r) => r.name)).toEqual([]);
    expect(rs.filter((r) => r.type === "gcp:storage/bucketIAMMember:BucketIAMMember" && r.inputs.bucket === "globalhost-control").length).toBeGreaterThan(4);

    // The secret's whole policy names only G.Host.
    const policy = rs.find((r) => r.name === "ghost-mcp-grant-policy")!;
    const members = (JSON.parse(String(policy.inputs.policyData)) as { bindings: { members: string[] }[] }).bindings.flatMap((b) => b.members);
    expect(new Set(members)).toEqual(new Set(["serviceAccount:globalhost-ghost@globalhost-factory.iam.gserviceaccount.com"]));

    // Objects: ghost/ and ghost-state/ only.
    const objects = rs.find((r) => r.name === "ghost-control-objects")!;
    expect(objects.inputs.condition).toEqual({ title: "ghost-objects", expression: ghostObjectCondition("globalhost-control") });

    // The bucket-wide readers lose ghost/ (memory), keep everything else.
    for (const n of ["gh-nightly-control-read", "gh-cleanup-control-read"]) {
      expect(rs.find((r) => r.name === n)!.inputs.condition).toEqual({ title: "not-ghost-memory", expression: exceptGhostMemoryCondition("globalhost-control") });
    }
    const control = rs.find((r) => r.type === "gcp:storage/bucket:Bucket" && r.name === "control")!;
    expect(JSON.stringify(control.inputs.lifecycleRules)).toContain("ghost-state/usage/");
    // No project-level role for G.Host.
    expect(rs.filter((r) => r.type === "gcp:projects/iAMMember:IAMMember" && String(r.inputs.member).includes("globalhost-ghost"))).toEqual([]);
  }, 30_000);

  it("on with an image: a public, scale-to-zero service of one instance, configured with no secret values", async () => {
    const { rs, out } = await run({ ...PER_REPO, ghost: { enabled: "on", image: IMAGE, limits: { ghostDailyUsd: 3 } } });
    const svc = rs.find((r) => r.type === "gcp:cloudrunv2/service:Service" && r.name === "ghost")!;
    const template = svc.inputs.template as { scaling: { minInstanceCount: number; maxInstanceCount: number }; containers: { envs: { name: string; value: string }[] }[] };
    expect(template.scaling).toEqual({ minInstanceCount: 0, maxInstanceCount: 1 });
    const env = Object.fromEntries(template.containers[0]!.envs.map((e) => [e.name, e.value]));
    expect(env).toMatchObject({
      GHOST_APP_ORIGIN: "https://app.globalhost.ai",
      GHOST_MCP_ORIGIN: "https://mcp.globalhost.ai",
      GHOST_OAUTH_CLIENT_ID: "globalhost-ghost",
      ACCESS_AUD: APP_AUD,
      OWNER_EMAILS: "owner@example.com",
      GHOST_DAILY_USD: "3",
      GHOST_CONNECTORS: JSON.stringify({ cloudflare: "off", gcp: "off", sentry: "off", posthog: "off" }),
    });
    expect(JSON.parse(env.GHOST_REPOS!)).toEqual(PRIVATE.repos);
    expect(Object.keys(env).some((k) => /KEY$|TOKEN|PASSWORD/.test(k) && k !== "GHOST_KMS_KEY")).toBe(false);
    expect(rs.find((r) => r.name === "ghost-public")!.inputs).toMatchObject({ role: "roles/run.invoker", member: "allUsers" });
    expect(rs.find((r) => r.name === "ghost-noise")).toBeDefined();
    expect(out.ghostServiceUrl).toBe("https://globalhost-ghost-abc123-uc.a.run.app");
  }, 30_000);

  it("on fails loudly without its prerequisites", async () => {
    await expect(run({ ghost: { enabled: "on" } })).rejects.toThrow("ghostApp on");
    await expect(run({ ...PER_REPO, ghost: { enabled: "on" } }, { ghostPrivate: false })).rejects.toThrow("ghostPrivate");
    // A shared dispatch account with read-write on the whole bucket could read summaries or reset the daily ledger.
    await expect(run({ ghostApp: "on", ghost: { enabled: "on" } })).rejects.toThrow("bucketPrincipals per-repo");
    await expect(run({ ...PER_REPO, bucketPrincipals: "both", ghost: { enabled: "on" } })).rejects.toThrow("bucketPrincipals per-repo");
  }, 30_000);

  it("validates its config", () => {
    expect(() => parseFactoryConfig({ ...BASE, ghost: { enabled: "on", image: "docker.io/evil/ghost:latest" } })).toThrow();
    expect(() => parseFactoryConfig({ ...BASE, ghost: { enabled: "on", limits: { ghostDailyUsd: 0 } } })).toThrow();
    expect(() => parseFactoryConfig({ ...BASE, ghost: { enabled: "on", connectors: { sentry: "write" } } as never })).toThrow();
    expect(() => parseFactoryConfig({ ...BASE, ghost: { enabled: "on", repos: [] } as never })).toThrow(); // private names never in public config
    expect(() => GhostPrivateConfigSchema.parse({ ...PRIVATE, repos: [{ name: "a/b", id: "1", visibility: "internal" }] })).toThrow();
  });
});

describe("ghost conditions", () => {
  it("the shared read-write exclusion covers memory and state, and nothing else", () => {
    const c = exceptGhostCondition("globalhost-control");
    expect(c).toBe('!(resource.name.startsWith("projects/_/buckets/globalhost-control/objects/ghost/") || resource.name.startsWith("projects/_/buckets/globalhost-control/objects/ghost-state/"))');
  });
});
