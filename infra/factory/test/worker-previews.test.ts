// Worker previews at the edge (ADR-0035 decision 5): the preview-only Worker, the Access application that leaves its
// previews open to the preview router alone, and what the router is given.
import * as pulumi from "@pulumi/pulumi";
import { beforeAll, describe, expect, it } from "vitest";
import { parseFactoryConfig, type CloudflareConfig } from "../src/config.js";
import { routerGuestBindings } from "../src/previews.js";
import { routerWorkerBindings } from "../src/worker-previews.js";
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
type Binding = { type: string; name: string; text?: unknown };
const bindings = (rs: Registered[]) => one(rs, T.script, "preview-router").inputs.bindings as Binding[];
const binding = (rs: Registered[], name: string) => bindings(rs).filter((b) => b.name === name);

let rs: Registered[];
let plain: Registered[];
beforeAll(async () => {
  ({ resources: rs } = await runFactory({ workerPreviews: [SITE] }, { cloudflare: CF }));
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
    const two = (await runFactory({ workerPreviews: [SITE, { ...SITE, part: "docs", worker: "related-docs" }] }, { cloudflare: CF })).resources;
    expect(ofType(two, T.worker).map((w) => w.inputs.name).sort()).toEqual(["related-docs-preview", "related-site-preview"]);
    const apps = ofType(two, T.app).filter((a) => a.name.endsWith("-preview-origin"));
    expect(apps).toHaveLength(2);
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

describe("workerPreviews config", () => {
  const parse = (workerPreviews: unknown[], over: Record<string, unknown> = {}) => parseFactoryConfig({ ...BASE, ...over, workerPreviews });

  it("needs the cloudflare config", async () => {
    await expect(runFactory({ workerPreviews: [SITE] })).rejects.toThrow(/workerPreviews needs the cloudflare config/);
  });

  it("refuses a part listed twice, a part that is also a Cloud Run preview, a shared Worker, and a product with two repos", () => {
    expect(() => parse([SITE, { ...SITE, worker: "other" }])).toThrow(/listed twice/);
    expect(() => parse([SITE, { ...SITE, part: "docs" }])).toThrow(/duplicate worker/);
    const numu = NUMU_PREVIEW;
    expect(() => parse([{ product: numu.product, repo: numu.repo, part: numu.parts[0], worker: "numu-site" }], WITH_PREVIEWS)).toThrow(/also a `previews` part/);
    expect(() => parse([{ product: numu.product, repo: RELATED, part: "site", worker: "numu-site" }], WITH_PREVIEWS)).toThrow(/two repos/);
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
