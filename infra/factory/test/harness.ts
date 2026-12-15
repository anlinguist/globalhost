// Runs createFactory against Pulumi mocks for one config and returns what it registered. Each test file that uses
// it gets its own module instance (vitest isolates files), so mocks set here don't leak into factory.test.ts.
import * as pulumi from "@pulumi/pulumi";
import { parseFactoryConfig, type CloudflareConfig, type FactoryConfigInput } from "../src/config.js";
import { createFactory } from "../src/factory.js";

export interface Registered {
  type: string;
  name: string;
  inputs: Record<string, unknown>;
  /** The `import` option's ID, for a resource adopted rather than created. */
  importId?: string;
  /** An explicit provider's reference (`<urn>::<id>`), when the resource has one. */
  provider?: string;
}

export const PROJECT = "globalhost-factory";
export const PROJECT_NUMBER = "123456789012";
export const POOL = `projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/github`;
export const NUMU = { name: "anlinguist/numu-know", id: "338675328", defaultBranch: "main" };
export const RELATED = { name: "anlinguist/related", id: "900000001", defaultBranch: "main" };
export const BROKER_IMAGE = `us-central1-docker.pkg.dev/${PROJECT}/globalhost-images/token-broker@sha256:${"c".repeat(64)}`;

/** Two product repos, both dispatched and reviewed: the shape ADR-0022 is about. */
export const BASE: FactoryConfigInput = {
  project: PROJECT,
  region: "us-central1",
  githubOwnerId: "47403803",
  dispatchRepos: [NUMU, RELATED],
  reviewRepos: [NUMU, RELATED],
  factoryRepoId: "1437394155",
};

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
      resources.push({ type: args.type, name: args.name, inputs: unwrapSecrets(args.inputs) as Record<string, unknown>, ...(args.id ? { importId: args.id } : {}), ...(args.provider ? { provider: args.provider } : {}) });
      const state: Record<string, unknown> = { ...args.inputs };
      switch (args.type) {
        case "gcp:serviceaccount/account:Account": {
          const email = `${String(args.inputs.accountId)}@${PROJECT}.iam.gserviceaccount.com`;
          state.email = email;
          state.name = `projects/${PROJECT}/serviceAccounts/${email}`;
          return { id: state.name as string, state };
        }
        case "gcp:iam/workloadIdentityPool:WorkloadIdentityPool":
          state.name = `projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/${String(args.inputs.workloadIdentityPoolId)}`;
          break;
        case "gcp:iam/workloadIdentityPoolProvider:WorkloadIdentityPoolProvider":
          state.name = `${POOL}/providers/${String(args.inputs.workloadIdentityPoolProviderId)}`;
          break;
        case "gcp:projects/iAMCustomRole:IAMCustomRole":
          state.name = `projects/${String(args.inputs.project)}/roles/${String(args.inputs.roleId)}`;
          break;
        case "gcp:cloudfunctionsv2/function:Function":
          state.serviceConfig = { ...(args.inputs.serviceConfig as object), service: String(args.inputs.name) };
          break;
        case "cloudflare:index/worker:Worker":
          state.subdomain = { ...(args.inputs.subdomain as object), previewUrlSuffix: `-${String(args.inputs.name)}.acct.workers.dev` };
          return { id: `${"0".repeat(31)}${String(args.inputs.name).length % 10}`, state };
        case "cloudflare:index/zeroTrustAccessServiceToken:ZeroTrustAccessServiceToken":
          state.clientId = `${"ab".repeat(16)}.access`;
          state.clientSecret = `secret-of-${args.name}`;
          break;
        case "gcp:firebaserules/ruleset:Ruleset":
          // The service names a ruleset; an imported one keeps its ID.
          state.name = args.id ? String(args.id).split("/").pop() : "00000000-0000-4000-8000-000000000000";
          break;
        case "gcp:cloudrunv2/service:Service":
          state.uri = `https://${String(args.inputs.name)}-abc123-uc.a.run.app`;
          break;
      }
      return { id: `${args.name}-id`, state };
    },
    call(args) {
      if (args.token === "gcp:organizations/getProject:getProject") return { number: PROJECT_NUMBER, projectId: String(args.inputs.projectId) };
      if (args.token === "gcp:kms/getKMSCryptoKeyVersion:getKMSCryptoKeyVersion") {
        return { ...args.inputs, name: `${String(args.inputs.cryptoKey)}/cryptoKeyVersions/${String(args.inputs.version)}`, publicKeys: [{ algorithm: "EC_SIGN_P256_SHA256", pem: "-----BEGIN PUBLIC KEY-----\nTEST\n-----END PUBLIC KEY-----\n" }] };
      }
      throw new Error(`unmocked call ${args.token}`);
    },
  },
  "globalhost-factory",
  "prod",
  false,
);

export async function runFactory(
  patch: Partial<FactoryConfigInput> = {},
  extra: { cloudflare?: CloudflareConfig; workerDeployTokens?: Record<string, string>; workerPreviewTokens?: Record<string, string> } = {},
): Promise<{ resources: Registered[]; outputs: Record<string, unknown> }> {
  resources = [];
  const config = parseFactoryConfig({ ...BASE, ...patch });
  const out = createFactory({
    config,
    billingAccount: "000000-000000-000000",
    budgetPauseSource: { archive: new pulumi.asset.AssetArchive({ "index.js": new pulumi.asset.StringAsset("export {};") }), hash: "test" },
    factoryRepoName: "anlinguist/globalhost",
    routerScript: "export default {};",
    ...(extra.cloudflare ? { cloudflare: pulumi.secret(extra.cloudflare) } : {}),
    ...(extra.workerDeployTokens ? { workerDeployTokens: pulumi.secret(extra.workerDeployTokens) } : {}),
    ...(extra.workerPreviewTokens ? { workerPreviewTokens: pulumi.secret(extra.workerPreviewTokens), workerPreviewTokenKeys: Object.keys(extra.workerPreviewTokens) } : {}),
  });
  const outputs = await new Promise<Record<string, unknown>>((resolve) =>
    pulumi.all(out as unknown as Record<string, pulumi.Input<unknown>>).apply((v) => resolve(v as Record<string, unknown>)),
  );
  await new Promise((r) => setTimeout(r, 50));
  return { resources: [...resources], outputs };
}

export function ofType(rs: Registered[], type: string): Registered[] {
  return rs.filter((r) => r.type === type);
}

export function one(rs: Registered[], type: string, name: string): Registered {
  const r = rs.find((x) => x.type === type && x.name === name);
  if (!r) throw new Error(`no ${type} named ${name}`);
  return r;
}

export function appKeyReaders(rs: Registered[]): string[] {
  const policy = one(rs, "gcp:secretmanager/secretIamPolicy:SecretIamPolicy", "github-app-key-policy");
  const data = JSON.parse(String(policy.inputs.policyData)) as { bindings: { role: string; members: string[] }[] };
  if (data.bindings.length !== 1 || data.bindings[0]!.role !== "roles/secretmanager.secretAccessor") throw new Error("unexpected policy shape");
  return data.bindings[0]!.members;
}
