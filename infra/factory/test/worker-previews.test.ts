// Worker previews at the edge (ADR-0035 decision 5): the preview-only Worker, the Access application that leaves its
// previews open to the preview router alone, and what the router is given.
import * as pulumi from "@pulumi/pulumi";
import { beforeAll, describe, expect, it } from "vitest";
import { parseFactoryConfig, type CloudflareConfig } from "../src/config.js";
import { routerGuestBindings } from "../src/previews.js";
import { checkPreviewTokenKeys, createWorkerPreviewDeployers, previewTokenFor, routerWorkerBindings, workerPreviewAccountId, workerPreviewProviderId } from "../src/worker-previews.js";
import { BASE, NUMU, RELATED, ofType, one, runFactory, type Registered } from "./harness.js";

const CF: CloudflareConfig = {
  accountId: "0123456789abcdef0123456789abcdef",
  zoneId: "a".repeat(32),
  zone: "example.com",
  teamDomain: "example.cloudflareaccess.com",
  ownerEmails: ["owner@example.com"],
  otpIdentityProviderId: "11111111-1111-4111-8111-111111111111",
};
const SITE = { product: "related", repo: RELATED, part: "site", worker: "related-site" };
const ACTORS = { previewActorIds: ["47403803", "350478808"] };
const TOKEN = "cfat_previewpreviewpreviewpreview12";
const PROJECT = "globalhost-factory";
const NUMU_PREVIEW = { product: "numu-know", devProject: "numu-know-dev", repo: NUMU, parts: ["web"] };
const WITH_PREVIEWS = {
  previews: [NUMU_PREVIEW],
  previewActorIds: ["47403803"],
  accessGuardImage: `us-central1-docker.pkg.dev/globalhost-factory/globalhost-images/access-guard@sha256:${"d".repeat(64)}`,
};
const T = {
  worker: "cloudflare:index/worker:Worker",
  script: "cloudflare:index/workersScript:WorkersScript",
  app: "cloudflare:index/zeroTrustAccessApplication:ZeroTrustAccessApplication",
  policy: "cloudflare:index/zeroTrustAccessPolicy:ZeroTrustAccessPolicy",
  token: "cloudflare:index/zeroTrustAccessServiceToken:ZeroTrustAccessServiceToken",
};
const G = {
  provider: "gcp:iam/workloadIdentityPoolProvider:WorkloadIdentityPoolProvider",
  sa: "gcp:serviceaccount/account:Account",
  wif: "gcp:serviceaccount/iAMMember:IAMMember",
  secret: "gcp:secretmanager/secret:Secret",
  version: "gcp:secretmanager/secretVersion:SecretVersion",
  policy: "gcp:secretmanager/secretIamPolicy:SecretIamPolicy",
};
const READER = `serviceAccount:related-wpreview@${PROJECT}.iam.gserviceaccount.com`;
type Binding = { type: string; name: string; text?: unknown };
const bindings = (rs: Registered[]) => one(rs, T.script, "preview-router").inputs.bindings as Binding[];
const binding = (rs: Registered[], name: string) => bindings(rs).filter((b) => b.name === name);

let rs: Registered[];
let outputs: Record<string, unknown>;
let plain: Registered[];
beforeAll(async () => {
  ({ resources: rs, outputs } = await runFactory({ ...ACTORS, workerPreviews: [SITE] }, { cloudflare: CF, workerPreviewTokens: { "related-site": TOKEN } }));
  ({ resources: plain } = await runFactory({}, { cloudflare: CF }));
});

describe("the preview-only Worker", () => {
  it("is <worker>-preview, with preview addresses on and its own address off", () => {
    const w = one(rs, T.worker, "related-site-preview-worker");
    expect(w.inputs.name).toBe("related-site-preview");
    expect(w.inputs.subdomain).toEqual({ enabled: false, previewsEnabled: true });
    expect(ofType(rs, T.worker)).toHaveLength(1);
  });

  it("is named by nothing else in the stack but its Access application, token, policy and the router's map", () => {
    const naming = rs.filter((r) => r.type !== T.worker && JSON.stringify(r.inputs).includes("related-site-preview"));
    expect(naming.map((r) => `${r.type.split(":").pop()} ${r.name}`).sort()).toEqual([
      "WorkersScript preview-router",
      "ZeroTrustAccessApplication related-site-preview-origin",
      "ZeroTrustAccessPolicy related-site-preview-origin",
      "ZeroTrustAccessServiceToken related-site-preview-origin",
    ]);
  });
});

describe("the Access application over its previews", () => {
  it("covers that Worker's previews by the Worker's ID and admits one service token, nobody else", () => {
    const app = one(rs, T.app, "related-site-preview-origin");
    expect(app.inputs.destinations).toEqual([{ type: "preview_worker", workerId: expect.stringMatching(/^[0-9]{32}$/) }]);
    expect(app.inputs.domain).toBeUndefined();
    expect(app.inputs.sessionDuration).toBe("30m");
    expect(app.inputs.policies).toEqual([{ id: "related-site-preview-origin-id", precedence: 1 }]);
    const policy = one(rs, T.policy, "related-site-preview-origin");
    expect(policy.inputs.decision).toBe("non_identity");
    expect(policy.inputs.includes).toEqual([{ serviceToken: { tokenId: "related-site-preview-origin-id" } }]);
    expect(JSON.stringify(policy.inputs)).not.toContain("email");
    // Its own token: not the screenshot job's, which CI holds.
    expect(one(rs, T.token, "related-site-preview-origin").inputs.name).toContain("related-site-preview");
    expect(ofType(rs, T.token).map((t) => t.name).sort()).toEqual(["preview-ci", "related-site-preview-origin"]);
  });

  it("is one per part, each with its own token", async () => {
    const two = (await runFactory({ ...ACTORS, workerPreviews: [SITE, { ...SITE, part: "docs", worker: "related-docs" }] }, { cloudflare: CF, workerPreviewTokens: { "related-site": TOKEN } })).resources;
    expect(ofType(two, T.worker).map((w) => w.inputs.name).sort()).toEqual(["related-docs-preview", "related-site-preview"]);
    const apps = ofType(two, T.app).filter((a) => a.name.endsWith("-preview-origin"));
    expect(apps).toHaveLength(2);
    // One identity for the product's one repo; a secret per part, and a version only where the owner has set a token.
    expect(ofType(two, G.provider).filter((p) => p.name.endsWith("worker-preview-provider"))).toHaveLength(1);
    expect(ofType(two, G.secret).map((x) => x.inputs.secretId).filter((id) => String(id).endsWith("-worker-preview")).sort()).toEqual(["related-docs-worker-preview", "related-site-worker-preview"]);
    expect(ofType(two, G.version).map((v) => v.name).filter((n) => n.endsWith("worker-preview-version"))).toEqual(["related-site-worker-preview-version"]);
    for (const part of ["site", "docs"]) {
      const policy = JSON.parse(String(one(two, G.policy, `related-${part}-worker-preview-policy`).inputs.policyData)) as { bindings: unknown };
      expect(policy.bindings).toEqual([{ role: "roles/secretmanager.secretAccessor", members: [READER] }]);
    }
    expect(new Set(apps.map((a) => JSON.stringify(a.inputs.policies))).size).toBe(2);
    const map = JSON.parse(String(binding(two, "PREVIEW_WORKERS")[0]!.text)) as Record<string, unknown>;
    expect(Object.keys(map).sort()).toEqual(["related-docs", "related-site"]);
  });
});

describe("what the router is given", () => {
  it("has the origin map, the secrets as a secret binding, and the owner application's AUD", () => {
    expect(binding(rs, "PREVIEW_WORKERS")).toEqual([
      { type: "plain_text", name: "PREVIEW_WORKERS", text: JSON.stringify({ "related-site": { host: "related-site-preview.acct.workers.dev", clientId: `${"ab".repeat(16)}.access` } }) },
    ]);
    expect(binding(rs, "PREVIEW_WORKER_SECRETS")).toEqual([
      { type: "secret_text", name: "PREVIEW_WORKER_SECRETS", text: JSON.stringify({ "related-site": "secret-of-related-site-preview-origin" }) },
    ]);
    expect(String(binding(rs, "PREVIEW_WORKERS")[0]!.text)).not.toContain("secret-of");
    expect(binding(rs, "OWNER_ACCESS_AUD")).toHaveLength(1);
    expect(binding(rs, "ACCESS_TEAM_DOMAIN")).toEqual([{ type: "plain_text", name: "ACCESS_TEAM_DOMAIN", text: CF.teamDomain }]);
    expect(one(rs, T.script, "preview-router").inputs.compatibilityFlags).toEqual(["global_fetch_strictly_public"]);
  });

  it("has no binding twice when sharing is on too, and the product's repo for shares", () => {
    const config = parseFactoryConfig({ ...BASE, ...WITH_PREVIEWS, workerPreviews: [SITE] });
    const guest = routerGuestBindings({ config, cf: pulumi.output(CF), guestAud: "aud", sharing: { kvNamespaceId: pulumi.output("kv"), hopPrivateKey: pulumi.output("k"), evalPrivateJwk: pulumi.output("j") } });
    const origin = { key: "related-site", host: pulumi.output("h"), clientId: pulumi.output("i"), clientSecret: pulumi.output("s") };
    const names = [...guest, ...routerWorkerBindings({ origins: [origin], ownerAud: "aud" })].map((b) => b.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names.filter((n) => n === "ACCESS_TEAM_DOMAIN")).toHaveLength(1);
    const repos = guest.find((b) => b.name === "PREVIEW_REPOS") as { text: string };
    expect(JSON.parse(repos.text)).toEqual({ "numu-know": NUMU.name, related: RELATED.name });
  });

  it("is unchanged for a stack with no Worker previews", () => {
    const script = one(plain, T.script, "preview-router");
    expect(script.inputs.compatibilityFlags).toBeUndefined();
    expect(Object.keys(script.inputs).sort()).toEqual(["accountId", "bindings", "compatibilityDate", "content", "mainModule", "observability", "scriptName"]);
    expect(script.inputs.bindings).toHaveLength(1);
    expect((script.inputs.bindings as Binding[]).map((b) => b.name).filter((n) => /WORKER|OWNER_ACCESS_AUD/.test(n))).toEqual([]);
    expect(ofType(plain, T.worker)).toEqual([]);
  });
});

describe("the preview job's identity and token", () => {
  it("can be minted only by the default branch's preview workflow, in the deploy environment, for a build the owner or the bot caused or a close", () => {
    const p = one(rs, G.provider, "related-worker-preview-provider");
    const cond = String(p.inputs.attributeCondition);
    expect(cond).toBe(
      [
      "assertion.repository_owner_id == '47403803'",
      `assertion.repository_id == '${RELATED.id}'`,
      "assertion.ref == 'refs/heads/main'",
      "assertion.job_workflow_ref == 'anlinguist/related/.github/workflows/globalhost-preview.yml@refs/heads/main'",
      "assertion.workflow_ref == 'anlinguist/related/.github/workflows/globalhost-preview.yml@refs/heads/main'",
      "assertion.environment == 'preview-deploy'",
      "assertion.runner_environment == 'github-hosted'",
      "(assertion.event_name == 'pull_request_target' || (assertion.event_name == 'workflow_run' && assertion.actor_id in ['47403803', '350478808']))",
      ].join(" && "),
    );
    // Never a pull request's own run or a push, and not the release workflow's identity.
    expect(cond).not.toMatch(/event_name == 'pull_request'|event_name == 'push'|globalhost-release/);
    expect(p.inputs.attributeMapping).toMatchObject({ "attribute.worker_preview": "assertion.repository_id" });
  });

  it("binds the account only through the attribute its own provider maps", () => {
    const wif = one(rs, G.wif, "related-worker-preview-wif");
    expect(wif.inputs.role).toBe("roles/iam.workloadIdentityUser");
    expect(String(wif.inputs.member)).toMatch(new RegExp(`/attribute\\.worker_preview/${RELATED.id}$`));
    expect(one(rs, G.sa, "related-worker-preview").inputs.accountId).toBe("related-wpreview");
    expect(workerPreviewAccountId("a".repeat(20)).length).toBeLessThanOrEqual(30);
    expect(workerPreviewProviderId("a".repeat(20)).length).toBeLessThanOrEqual(32);
    expect(one(rs, G.provider, "related-worker-preview-provider").inputs.workloadIdentityPoolProviderId).toBe("related-wpreview");
    // No project-level role for it anywhere.
    expect(rs.filter((r) => /IAMMember|IamMember|IAMBinding/.test(r.type) && r.name !== "related-worker-preview-wif" && JSON.stringify(r.inputs).includes("related-wpreview"))).toEqual([]);
  });

  it("keeps the token in a secret only that account reads, and out of the outputs", () => {
    const v = one(rs, G.version, "related-site-worker-preview-version");
    expect(JSON.parse(String(v.inputs.secretData))).toEqual({ accountId: CF.accountId, token: TOKEN });
    const policy = JSON.parse(String(one(rs, G.policy, "related-site-worker-preview-policy").inputs.policyData)) as { bindings: unknown };
    expect(policy.bindings).toEqual([{ role: "roles/secretmanager.secretAccessor", members: [READER] }]);
    expect(JSON.stringify(outputs)).not.toContain(TOKEN);
    expect(outputs.workerPreviews).toEqual([
      {
        product: "related",
        part: "site",
        previewWorker: "related-site-preview",
        workloadIdentityProvider: expect.stringMatching(/\/providers\/related-wpreview$/),
        serviceAccount: READER.replace("serviceAccount:", ""),
        previewSecret: `projects/${PROJECT}/secrets/related-site-worker-preview`,
        hasToken: true,
      },
    ]);
  });

  it("refuses keys and tokens that disagree, in either direction", () => {
    expect(() => checkPreviewTokenKeys(new Set(["related-site"]), {})).toThrow(/lists related-site, but workerPreviewTokens has no token/);
    expect(() => checkPreviewTokenKeys(new Set(["related-site"]), JSON.parse('{"__proto__":{"related-site":"x"}}') as Record<string, string>)).toThrow(/no token/);
    expect(() => checkPreviewTokenKeys(new Set(), { "related-site": TOKEN })).toThrow(/has a token for a part workerPreviewTokenKeys doesn't list/);
    expect(() => checkPreviewTokenKeys(new Set(), { "related-site": TOKEN })).not.toThrow(new RegExp(TOKEN));
    expect(() => checkPreviewTokenKeys(new Set(["related-site"]), { "related-site": TOKEN })).not.toThrow();
    expect(() =>
      createWorkerPreviewDeployers({
        config: parseFactoryConfig({ ...BASE, ...ACTORS, workerPreviews: [SITE] }),
        pool: { workloadIdentityPoolId: "github", name: "pool" } as never,
        afterApis: {},
        cloudflare: pulumi.output(CF),
        workerPreviewTokenKeys: ["other-part"],
      }),
    ).toThrow(/names a part that isn't in workerPreviews/);
  });

  it("takes only a well-formed token, by own key, and doesn't echo a bad one", () => {
    expect(previewTokenFor({ "related-site": TOKEN }, SITE)).toBe(TOKEN);
    expect(previewTokenFor({}, SITE)).toBeUndefined();
    expect(previewTokenFor(JSON.parse('{"__proto__":{"related-site":"x"}}') as Record<string, string>, SITE)).toBeUndefined();
    for (const bad of ["short", "has space in the token value 123", `${TOKEN}\n`]) {
      expect(() => previewTokenFor({ "related-site": bad }, SITE)).toThrow(/^workerPreviewTokens has no usable token for related-site$/);
    }
  });

  it("is not the production release identity, and a preview token never lands in the release secret", async () => {
    const both = await runFactory(
      { ...ACTORS, workerPreviews: [SITE], workerReleases: [{ product: "related", repo: RELATED, worker: "related-site" }] },
      { cloudflare: CF, workerPreviewTokens: { "related-site": TOKEN }, workerDeployTokens: { related: "cfat_productionproductionproduction" } },
    );
    const release = JSON.parse(String(one(both.resources, G.policy, "related-worker-deploy-policy").inputs.policyData)) as { bindings: Array<{ members: string[] }> };
    expect(release.bindings[0]!.members).toEqual([`serviceAccount:related-worker-release@${PROJECT}.iam.gserviceaccount.com`]);
    expect(String(one(both.resources, G.version, "related-worker-deploy-version").inputs.secretData)).not.toContain(TOKEN);
    expect(String(one(both.resources, G.version, "related-site-worker-preview-version").inputs.secretData)).not.toContain("production");
  });
});

describe("workerPreviews config", () => {
  it("needs previewActorIds", () => {
    expect(() => parseFactoryConfig({ ...BASE, workerPreviews: [SITE] })).toThrow(/previewActorIds/);
  });

  const parse = (workerPreviews: unknown[], over: Record<string, unknown> = {}) => parseFactoryConfig({ ...BASE, ...ACTORS, ...over, workerPreviews });

  it("needs the cloudflare config", async () => {
    await expect(runFactory({ ...ACTORS, workerPreviews: [SITE] })).rejects.toThrow(/workerPreviews needs the cloudflare config/);
  });

  it("refuses a part listed twice, a part that is also a Cloud Run preview, a shared Worker, and a product with two repos", () => {
    expect(() => parse([SITE, { ...SITE, worker: "other" }])).toThrow(/listed twice/);
    expect(() => parse([SITE, { ...SITE, part: "docs" }])).toThrow(/duplicate worker/);
    const numu = NUMU_PREVIEW;
    expect(() => parse([{ product: numu.product, repo: numu.repo, part: numu.parts[0], worker: "numu-site" }], WITH_PREVIEWS)).toThrow(/also a `previews` part/);
    expect(() => parse([{ product: numu.product, repo: RELATED, part: "site", worker: "numu-site" }], WITH_PREVIEWS)).toThrow(/one preview workflow/);
    expect(() => parse([SITE, { ...SITE, part: "docs", worker: "related-docs", repo: NUMU }])).toThrow(/two repos/);
  });

  it("refuses a preview Worker name that is another Worker's", () => {
    expect(() => parse([SITE, { ...SITE, part: "docs", worker: "related-site-preview" }])).toThrow(/another Worker's name/);
    expect(() => parse([SITE], { workerReleases: [{ product: "other", repo: NUMU, worker: "related-site-preview" }] })).toThrow(/another Worker's name/);
    expect(() => parse([{ ...SITE, product: "re--lated" }])).toThrow();
  });

  it("refuses names that can't be a preview host or would leave the closed pattern", () => {
    for (const worker of ["a".repeat(45), "Related", "related_site", "-related", "related-", "re--lated", "a.b", "a/b", ""]) {
      expect(() => parse([{ ...SITE, worker }]), worker).toThrow();
    }
    for (const part of ["my-part", "Site", "", "a".repeat(21)]) expect(() => parse([{ ...SITE, part }]), part).toThrow();
    expect(() => parse([{ ...SITE, extra: 1 }])).toThrow();
    expect(parse([{ ...SITE, worker: "a".repeat(44) }]).workerPreviews).toHaveLength(1);
  });
});
