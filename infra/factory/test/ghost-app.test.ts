// ADR-0030 §4: the G.Host app's Access application behind `ghostApp`. Off, the stack is unchanged; on, one owner-only
// application for app.<zone> with its own AUD, and no service-token or bypass policy anywhere near it.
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
const APP_AUD = "e".repeat(64);
const T = {
  app: "cloudflare:index/zeroTrustAccessApplication:ZeroTrustAccessApplication",
  policy: "cloudflare:index/zeroTrustAccessPolicy:ZeroTrustAccessPolicy",
  script: "cloudflare:index/workersScript:WorkersScript",
  route: "cloudflare:index/workersRoute:WorkersRoute",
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
      if (args.type === T.app) state.aud = args.name === "ghost-app" ? APP_AUD : "f".repeat(64);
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

describe("ghostApp", () => {
  it("defaults to off: no app application, no output", async () => {
    expect(parseFactoryConfig(BASE).ghostApp).toBe("off");
    const { rs, out } = await run({});
    expect(rs.filter((r) => r.name.startsWith("ghost-app"))).toEqual([]);
    expect(out.ghostAppAccessAud).toBeUndefined();
  }, 30_000);

  it("on: one owner-only Access application for app.<zone>, with its own AUD as an output", async () => {
    const { rs, out } = await run({ ghostApp: "on" });
    const apps = rs.filter((r) => r.type === T.app && r.name === "ghost-app");
    expect(apps).toHaveLength(1);
    expect(apps[0]!.inputs).toMatchObject({ type: "self_hosted", domain: "app.globalhost.ai", sessionDuration: "24h", appLauncherVisible: false });
    expect(apps[0]!.inputs.policies).toEqual([{ id: "ghost-app-owner-id", precedence: 1 }]);
    const policy = rs.find((r) => r.type === T.policy && r.name === "ghost-app-owner")!;
    expect(policy.inputs).toMatchObject({ decision: "allow", includes: [{ email: { email: "owner@example.com" } }] });
    expect(policy.inputs.requires).toBeUndefined();
    expect(out.ghostAppAccessAud).toBe(APP_AUD);
    // The app's Worker and routes are Wrangler's (packages/app/wrangler.jsonc): Pulumi adds no script or route for it.
    expect(rs.filter((r) => (r.type === T.script || r.type === T.route) && JSON.stringify(r.inputs).includes("app."))).toEqual([]);
    // Nothing bypasses Access for the app's host.
    const bypasses = rs.filter((r) => r.type === T.policy && r.inputs.decision !== "allow").map((r) => r.name);
    expect(bypasses).not.toContain("ghost-app-owner");
  }, 30_000);

  it("on without the cloudflare config fails loudly", async () => {
    await expect(run({ ghostApp: "on" }, false)).rejects.toThrow("ghostApp on needs the cloudflare config");
  });

  it("refuses values other than off and on", () => {
    expect(() => parseFactoryConfig({ ...BASE, ghostApp: "yes" as never })).toThrow();
  });
});
