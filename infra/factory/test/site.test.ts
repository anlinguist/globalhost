// The landing page's edge behind `site` (src/site.ts, packages/site). Off, the stack is unchanged; on, one Access bypass
// for www.<zone> and nothing else: no bypass on any other host, and no script, route or DNS record (Wrangler's).
import * as pulumi from "@pulumi/pulumi";
import { describe, expect, it } from "vitest";
import { parseFactoryConfig, type FactoryConfigInput } from "../src/config.js";
import { createFactory } from "../src/factory.js";

interface Registered {
  type: string;
  name: string;
  inputs: Record<string, unknown>;
}

const PROJECT = "globalhost-factory";
const NUMU = { name: "anlinguist/numu-know", id: "338675328", defaultBranch: "main" };
const T = {
  app: "cloudflare:index/zeroTrustAccessApplication:ZeroTrustAccessApplication",
  policy: "cloudflare:index/zeroTrustAccessPolicy:ZeroTrustAccessPolicy",
  script: "cloudflare:index/workersScript:WorkersScript",
  route: "cloudflare:index/workersRoute:WorkersRoute",
  dns: "cloudflare:index/dnsRecord:DnsRecord",
} as const;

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
        state.name = `projects/${PROJECT}/serviceAccounts/${email}`;
        return { id: state.name as string, state };
      }
      if (args.type === "gcp:cloudfunctionsv2/function:Function") state.serviceConfig = { ...(args.inputs.serviceConfig as object), service: String(args.inputs.name) };
      if (args.type === T.app) state.aud = "f".repeat(64);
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
const CLOUDFLARE = {
  accountId: "c".repeat(32),
  zoneId: "d".repeat(32),
  zone: "globalhost.ai",
  teamDomain: "team.cloudflareaccess.com",
  ownerEmails: ["owner@example.com"],
  otpIdentityProviderId: "00000000-0000-4000-8000-000000000001",
};

async function run(patch: Partial<FactoryConfigInput>, withCloudflare = true): Promise<{ rs: Registered[]; out: Record<string, unknown> }> {
  resources = [];
  const out = createFactory({
    config: parseFactoryConfig({ ...BASE, ...patch }),
    billingAccount: "000000-000000-000000",
    budgetPauseSource: { archive: new pulumi.asset.AssetArchive({ "index.js": new pulumi.asset.StringAsset("export {};") }), hash: "test" },
    factoryRepoName: "anlinguist/globalhost",
    routerScript: "export default {};",
    ...(withCloudflare ? { cloudflare: pulumi.secret(CLOUDFLARE) } : {}),
  });
  const values = await new Promise<Record<string, unknown>>((resolve) =>
    pulumi.all(out as unknown as Record<string, pulumi.Input<unknown>>).apply((v) => resolve(v as Record<string, unknown>)),
  );
  await new Promise((r) => setTimeout(r, 100));
  return { rs: [...resources], out: values };
}

describe("site", () => {
  it("defaults to off: no www application or policy", async () => {
    expect(parseFactoryConfig(BASE).site).toBe("off");
    const { rs } = await run({});
    expect(rs.filter((r) => r.name.startsWith("site-"))).toEqual([]);
  }, 30_000);

  it("on: one bypass application for www.<zone> and nothing else", async () => {
    const off = (await run({})).rs;
    const { rs } = await run({ site: "on" });
    const added = rs.filter((r) => !off.some((o) => o.type === r.type && o.name === r.name));
    expect(added.map((r) => `${r.type.split(":").pop()} ${r.name}`).sort()).toEqual(["ZeroTrustAccessApplication site-www", "ZeroTrustAccessPolicy site-www-bypass"]);
    const app = rs.find((r) => r.type === T.app && r.name === "site-www")!;
    expect(app.inputs).toMatchObject({ type: "self_hosted", domain: "www.globalhost.ai", appLauncherVisible: false });
    expect(app.inputs.policies).toEqual([{ id: "site-www-bypass-id", precedence: 1 }]);
    expect(rs.find((r) => r.type === T.policy && r.name === "site-www-bypass")!.inputs).toMatchObject({ decision: "bypass", includes: [{ everyone: {} }] });
  }, 30_000);

  it("the bypass covers exactly www: never the apex, a wildcard, or a preview or app host", async () => {
    const { rs } = await run({ site: "on", ghostApp: "on" });
    const policyId = "site-www-bypass-id";
    const using = rs.filter((r) => r.type === T.app && JSON.stringify(r.inputs.policies).includes(policyId));
    expect(using.map((r) => r.inputs.domain)).toEqual(["www.globalhost.ai"]);
    // The previews' and the app's applications are untouched: still owner-gated, with no bypass policy attached.
    const bypassIds = rs.filter((r) => r.type === T.policy && r.inputs.decision === "bypass").map((r) => `${r.name}-id`);
    for (const name of ["previews", "ghost-app"]) {
      const a = rs.find((r) => r.type === T.app && r.name === name)!;
      for (const id of bypassIds) expect(JSON.stringify(a.inputs.policies)).not.toContain(id);
    }
    // The Worker, its routes and its DNS records are Wrangler's (packages/site/wrangler.jsonc).
    expect(rs.filter((r) => (r.type === T.script || r.type === T.route || r.type === T.dns) && JSON.stringify(r.inputs).includes("www."))).toEqual([]);
  }, 30_000);

  it("on without the cloudflare config fails loudly", async () => {
    await expect(run({ site: "on" }, false)).rejects.toThrow("site on needs the cloudflare config");
  });

  it("refuses values other than off and on", () => {
    expect(() => parseFactoryConfig({ ...BASE, site: "yes" as never })).toThrow();
  });
});
