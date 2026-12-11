// Cloudflare Workers releases (ADR-0035): the deploy identity, the token scoped to one Worker, and the secret.
import * as pulumi from "@pulumi/pulumi";
import { beforeAll, describe, expect, it } from "vitest";
import { parseFactoryConfig, type CloudflareConfig } from "../src/config.js";
import { deployTokenFor, workerReleaseProviderCondition } from "../src/worker-releases.js";
import { BASE, POOL, PROJECT, RELATED, ofType, one, runFactory, type Registered } from "./harness.js";

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const TOKEN = "cfat_secretsecretsecretsecret1234";
const CF: CloudflareConfig = {
  accountId: ACCOUNT,
  zoneId: "a".repeat(32),
  zone: "example.com",
  teamDomain: "example.cloudflareaccess.com",
  ownerEmails: ["owner@example.com"],
  otpIdentityProviderId: "11111111-1111-4111-8111-111111111111",
};
const SITE = { product: "related", repo: RELATED, worker: "related-site" };
const READER = `serviceAccount:related-worker-release@${PROJECT}.iam.gserviceaccount.com`;

function unwrap(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(unwrap);
  if (v !== null && typeof v === "object") {
    const o = v as Record<string, unknown>;
    if (pulumi.runtime.specialSigKey in o) return unwrap(o.value);
    return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, unwrap(x)]));
  }
  return v;
}

let rs: Registered[];
let outputs: Record<string, unknown>;
beforeAll(async () => {
  ({ resources: rs, outputs } = await runFactory({ workerReleases: [SITE] }, { cloudflare: CF, workerDeployTokens: { related: TOKEN, other: "cfat_anotherproductstokenvalue99" } }));
});

describe("Worker release identity (ADR-0035 decision 3)", () => {
  it("can be minted only by the default branch's release workflow, pushed, in the release environment", () => {
    const p = one(rs, "gcp:iam/workloadIdentityPoolProvider:WorkloadIdentityPoolProvider", "related-worker-release-provider");
    expect(p.inputs.workloadIdentityPoolProviderId).toBe("related-worker-release");
    const cond = String(p.inputs.attributeCondition);
    for (const clause of [
      "assertion.repository_owner_id == '47403803'",
      `assertion.repository_id == '${RELATED.id}'`,
      "assertion.event_name == 'push'",
      "assertion.ref == 'refs/heads/main'",
      "assertion.job_workflow_ref == 'anlinguist/related/.github/workflows/globalhost-release.yml@refs/heads/main'",
      "assertion.workflow_ref == 'anlinguist/related/.github/workflows/globalhost-release.yml@refs/heads/main'",
      "assertion.environment == 'release'",
      "assertion.runner_environment == 'github-hosted'",
    ]) {
      expect(cond).toContain(clause);
    }
    expect(cond.split(" && ")).toHaveLength(8);
    expect(cond).not.toContain("||");
    expect(cond).not.toContain("pull_request");
  });

  it("binds the account only through the attribute its own provider maps, keyed on the repository ID", () => {
    const wif = one(rs, "gcp:serviceaccount/iAMMember:IAMMember", "related-worker-release-wif");
    expect(wif.inputs.role).toBe("roles/iam.workloadIdentityUser");
    expect(wif.inputs.member).toBe(`principalSet://iam.googleapis.com/${POOL}/attribute.worker_release/${RELATED.id}`);
    const others = ofType(rs, "gcp:iam/workloadIdentityPoolProvider:WorkloadIdentityPoolProvider").filter((p) => p.name !== "related-worker-release-provider");
    for (const p of others) expect(Object.keys(p.inputs.attributeMapping as object)).not.toContain("attribute.worker_release");
  });

  it("holds no project role and no role on any other secret", () => {
    const grants = rs.filter((r) => JSON.stringify(unwrap(r.inputs)).includes("related-worker-release@"));
    // Its own description aside, the account is named twice: who may act as it (the WIF binding), and its one grant.
    expect(grants.filter((r) => r.type !== "gcp:serviceaccount/account:Account").map((r) => `${r.type} ${r.name}`).sort()).toEqual([
      "gcp:secretmanager/secretIamPolicy:SecretIamPolicy related-worker-deploy-policy",
      "gcp:serviceaccount/iAMMember:IAMMember related-worker-release-wif",
    ]);
  });
});

describe("Worker deploy token and secret", () => {
  it("is the owner's, from secret config: the stack mints no Cloudflare token", () => {
    expect(ofType(rs, "cloudflare:index/accountToken:AccountToken")).toEqual([]);
    expect(ofType(rs, "cloudflare:index/apiToken:ApiToken")).toEqual([]);
  });

  it("lives in a secret only the release identity can read", () => {
    const secret = one(rs, "gcp:secretmanager/secret:Secret", "related-worker-deploy");
    expect(secret.inputs).toMatchObject({ project: PROJECT, secretId: "related-worker-deploy" });
    const policy = one(rs, "gcp:secretmanager/secretIamPolicy:SecretIamPolicy", "related-worker-deploy-policy");
    expect(JSON.parse(String(unwrap(policy.inputs.policyData)))).toEqual({ bindings: [{ role: "roles/secretmanager.secretAccessor", members: [READER] }] });
    const version = one(rs, "gcp:secretmanager/secretVersion:SecretVersion", "related-worker-deploy-version");
    // This product's token only, in the shape the adapter's deploy job parses.
    expect(JSON.parse(String(unwrap(version.inputs.secretData)))).toEqual({ accountId: ACCOUNT, token: TOKEN });
  });

  it("exports the repo variables and the secret's name", () => {
    expect(outputs.workerReleases).toEqual([
      {
        product: "related",
        worker: "related-site",
        workloadIdentityProvider: `${POOL}/providers/related-worker-release`,
        serviceAccount: `related-worker-release@${PROJECT}.iam.gserviceaccount.com`,
        deploySecret: `projects/${PROJECT}/secrets/related-worker-deploy`,
      },
    ]);
  });

  it("creates nothing without workerReleases, and refuses them without the Cloudflare config or the tokens", async () => {
    const { resources } = await runFactory({}, { cloudflare: CF, workerDeployTokens: { related: TOKEN } });
    expect(resources.filter((r) => r.name.includes("worker-release") || r.name.includes("worker-deploy"))).toEqual([]);
    await expect(runFactory({ workerReleases: [SITE] }, { workerDeployTokens: { related: TOKEN } })).rejects.toThrow("workerReleases needs the cloudflare config");
    await expect(runFactory({ workerReleases: [SITE] }, { cloudflare: CF })).rejects.toThrow("workerReleases needs the secret config workerDeployTokens");
  });

  it("refuses a missing or malformed token without echoing it", () => {
    const w = parseFactoryConfig({ ...BASE, workerReleases: [SITE] }).workerReleases[0]!;
    expect(deployTokenFor({ related: TOKEN }, w)).toBe(TOKEN);
    for (const tokens of [{}, { other: TOKEN }, { related: "" }, { related: "has spaces $(cmd)" }, { related: 5 as unknown as string }, Object.create({ related: TOKEN }) as Record<string, string>]) {
      expect(() => deployTokenFor(tokens, w)).toThrow("workerDeployTokens has no usable token for related");
    }
    expect(() => deployTokenFor({ related: "has spaces $(cmd)" }, w)).not.toThrow(/cmd/);
  });
});

describe("workerReleases config", () => {
  it("refuses a duplicate product, repo or Worker, and values outside their patterns", () => {
    const parse = (workerReleases: unknown[]) => parseFactoryConfig({ ...BASE, workerReleases } as never);
    const other = { ...SITE, product: "other", repo: { ...RELATED, id: "900000009", name: "anlinguist/other" }, worker: "other-site" };
    expect(() => parse([SITE, other])).not.toThrow();
    expect(() => parse([SITE, { ...other, product: "related" }])).toThrow("workerReleases: duplicate product");
    expect(() => parse([SITE, { ...other, repo: RELATED }])).toThrow("workerReleases: duplicate repo");
    expect(() => parse([SITE, { ...other, worker: "related-site" }])).toThrow("workerReleases: duplicate worker");
    expect(() => parse([{ ...SITE, worker: "Related_Site" }])).toThrow();
    expect(() => parse([{ ...SITE, extra: 1 }])).toThrow();
  });

  it("puts the environment in the provider condition", () => {
    const config = parseFactoryConfig({ ...BASE, workerReleases: [SITE] });
    expect(workerReleaseProviderCondition(config, config.workerReleases[0]!)).toContain("assertion.environment == 'release'");
  });
});
