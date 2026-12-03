// ADR-0026 stage 2C: the guest path wired into infra behind `previewSharing`. Off, the stack must be exactly today's;
// on, every router binding, the cron, the evaluator's bypass, the External Evaluation gate and the guards' guest envs.
import { createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject } from "node:crypto";
import * as pulumi from "@pulumi/pulumi";
import { beforeAll, describe, expect, it } from "vitest";
import { parseFactoryConfig, type FactoryConfigInput } from "../src/config.js";
import { createFactory } from "../src/factory.js";
import { routerGuestBindings } from "../src/previews.js";
import { evalKeyForRouter, hopKeyForRouter } from "../src/sharing.js";

interface Registered {
  type: string;
  name: string;
  inputs: Record<string, unknown>;
}

const PROJECT = "globalhost-factory";
const DEV_PROJECT = "numu-know-dev";
const OWNER_AUD = "a".repeat(64);
const GUEST_AUD = "b".repeat(64);
const KV_ID = "f".repeat(32);
const GUARD_IMAGE = `us-central1-docker.pkg.dev/${PROJECT}/globalhost-images/access-guard@sha256:${"b".repeat(64)}`;
const NUMU = { name: "anlinguist/numu-know", id: "338675328", defaultBranch: "main" };
/** A syntactically valid ship passkey (a public key; the router checks the curve). */
const PASSKEY = { id: "AAAAAAAAAAAAAAAAAAAAAA", jwk: { kty: "EC" as const, crv: "P-256" as const, x: "x".repeat(43), y: "y".repeat(43) } };

const T = {
  script: "cloudflare:index/workersScript:WorkersScript",
  cron: "cloudflare:index/workersCronTrigger:WorkersCronTrigger",
  kv: "cloudflare:index/workersKvNamespace:WorkersKvNamespace",
  app: "cloudflare:index/zeroTrustAccessApplication:ZeroTrustAccessApplication",
  policy: "cloudflare:index/zeroTrustAccessPolicy:ZeroTrustAccessPolicy",
  service: "gcp:cloudrunv2/service:Service",
  key: "tls:index/privateKey:PrivateKey",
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

/** Real keys, as @pulumi/tls returns them, so the program's conversions run on genuine PEMs. */
function tlsKeyState(algorithm: string): Record<string, string> {
  const pair: { privateKey: KeyObject; publicKey: KeyObject } =
    algorithm === "ED25519" ? generateKeyPairSync("ed25519") : generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    privateKeyPemPkcs8: pair.privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    privateKeyPem: pair.privateKey.export({ format: "pem", type: algorithm === "ED25519" ? "pkcs8" : "pkcs1" }).toString(),
    publicKeyPem: pair.publicKey.export({ format: "pem", type: "spki" }).toString(),
  };
}

let resources: Registered[] = [];

pulumi.runtime.setMocks(
  {
    newResource(args) {
      resources.push({ type: args.type, name: args.name, inputs: unwrapSecrets(args.inputs) as Record<string, unknown> });
      const state: Record<string, unknown> = { ...args.inputs };
      switch (args.type) {
        case "gcp:serviceaccount/account:Account": {
          const project = String(args.inputs.project ?? PROJECT);
          const email = `${String(args.inputs.accountId)}@${project}.iam.gserviceaccount.com`;
          state.email = email;
          state.name = `projects/${project}/serviceAccounts/${email}`;
          return { id: state.name as string, state };
        }
        case "gcp:cloudfunctionsv2/function:Function":
          state.serviceConfig = { ...(args.inputs.serviceConfig as object), service: String(args.inputs.name) };
          break;
        case T.app:
          state.aud = args.name === "preview-guests" ? GUEST_AUD : OWNER_AUD;
          break;
        case T.kv:
          return { id: KV_ID, state };
        case T.key:
          Object.assign(state, tlsKeyState(String(args.inputs.algorithm)));
          break;
      }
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

const BASE: FactoryConfigInput = {
  project: PROJECT,
  region: "us-central1",
  githubOwnerId: "47403803",
  dispatchRepos: [NUMU],
  factoryRepoId: "1437394155",
  previews: [{ product: "numu-know", devProject: DEV_PROJECT, repo: NUMU, parts: ["web"] }],
  previewActorIds: ["47403803", "350478808"],
  accessGuardImage: GUARD_IMAGE,
};
const SHARING: Partial<FactoryConfigInput> = { previewSharing: "on", shipPasskeys: [PASSKEY] };
const ROUTER_ONLY: Partial<FactoryConfigInput> = { previewSharing: "router", shipPasskeys: [PASSKEY] };
const OWNER_ONLY_GATE = {
  accountId: "c".repeat(32),
  name: "globalhost previews: guests (stage 1, owner only)",
  decision: "allow",
  includes: [{ email: { email: "owner@example.com" } }],
  requires: [],
  sessionDuration: "24h",
};

async function run(patch: Partial<FactoryConfigInput>, extra: { keep?: string[]; seatToken?: string } = {}): Promise<Registered[]> {
  resources = [];
  const out = createFactory({
    config: parseFactoryConfig({ ...BASE, ...patch }),
    billingAccount: "000000-000000-000000",
    budgetPauseSource: { archive: new pulumi.asset.AssetArchive({ "index.js": new pulumi.asset.StringAsset("export {};") }), hash: "test" },
    factoryRepoName: "anlinguist/globalhost",
    routerScript: "export default {};",
    cloudflare: pulumi.secret({
      accountId: "c".repeat(32),
      zoneId: "d".repeat(32),
      zone: "globalhost.ai",
      teamDomain: "team.cloudflareaccess.com",
      ownerEmails: ["owner@example.com"],
      otpIdentityProviderId: "00000000-0000-4000-8000-000000000001",
    }),
    ...(extra.keep ? { previewSeatKeepEmails: pulumi.secret(extra.keep) } : {}),
    ...(extra.seatToken ? { previewSeatToken: pulumi.secret(extra.seatToken) } : {}),
  });
  await new Promise<void>((resolve) => pulumi.all(Object.values(out) as pulumi.Input<unknown>[]).apply(() => resolve()));
  await new Promise((r) => setTimeout(r, 100));
  return [...resources];
}

function one(rs: Registered[], type: string, name: string): Registered {
  const r = rs.find((x) => x.type === type && x.name === name);
  if (!r) throw new Error(`no ${type} named ${name}`);
  return r;
}
type Binding = { type: string; name: string; text?: string; namespaceId?: string };
const bindings = (rs: Registered[]) => one(rs, T.script, "preview-router").inputs.bindings as Binding[];
type Env = { name: string; value: string };
const guardEnvs = (rs: Registered[]) =>
  (one(rs, T.service, "numu-know-web-preview").inputs.template as { containers: Array<{ name: string; envs: Env[] }> }).containers.find(
    (c) => c.name === "guard",
  )!.envs;

describe("previewSharing off (today's stack)", () => {
  let rs: Registered[];
  beforeAll(async () => {
    rs = await run({});
  }, 30_000);

  it("keeps the guests' gate owner-only with no requirement", () => {
    expect(one(rs, T.policy, "preview-guests-gate").inputs).toEqual(OWNER_ONLY_GATE);
  });

  it("creates no keys, KV, cron or evaluator bypass, and binds only the service map", () => {
    expect(rs.filter((r) => r.type === T.key || r.type === T.kv || r.type === T.cron)).toEqual([]);
    expect(rs.filter((r) => r.type === T.app).map((r) => r.name).sort()).toEqual(["mcp", "preview-guests", "previews"]);
    expect(rs.filter((r) => r.type === T.policy).map((r) => r.name)).not.toContain("share-eval-bypass");
    expect(bindings(rs).map((b) => b.name)).toEqual(["PREVIEW_SERVICES"]);
    expect(one(rs, T.script, "preview-router").inputs.observability).toEqual({ enabled: true });
  });

  it("gives the guard no guest settings", () => {
    expect(guardEnvs(rs).map((e) => e.name)).toEqual(["UPSTREAM_PORT", "ACCESS_TEAM_DOMAIN", "ACCESS_AUD", "HEALTH_PATH"]);
  });
});

describe("previewSharing off, with the other sharing settings present", () => {
  it("still adds nothing: no SEAT_TOKEN, no guest bindings, the gate unchanged", async () => {
    const rs = await run({ shipPasskeys: [PASSKEY], shareEpoch: 2, previewSeatCleanup: "apply" }, { keep: ["friend@example.com"], seatToken: "seat-token" });
    expect(bindings(rs).map((b) => b.name)).toEqual(["PREVIEW_SERVICES"]);
    expect(one(rs, T.policy, "preview-guests-gate").inputs).toEqual(OWNER_ONLY_GATE);
    expect(rs.filter((r) => r.type === T.key || r.type === T.kv || r.type === T.cron)).toEqual([]);
    expect(guardEnvs(rs).map((e) => e.name)).not.toContain("GUEST_ACCESS_AUD");
  }, 30_000);
});

describe("previewSharing router (step A)", () => {
  let rs: Registered[];
  beforeAll(async () => {
    rs = await run(ROUTER_ONLY);
  }, 30_000);

  it("deploys the router side, the evaluator's bypass and the guard settings", () => {
    expect(bindings(rs).map((b) => b.name)).toEqual(expect.arrayContaining(["SHARES", "SHARE_HOP_KEY", "EVAL_SIGNING_KEY", "GUEST_ACCESS_AUD"]));
    expect(one(rs, T.cron, "preview-router-cron").inputs.schedules).toEqual([{ cron: "0 * * * *" }]);
    expect(one(rs, T.app, "share-eval").inputs.domain).toBe("share-eval.globalhost.ai");
    expect(guardEnvs(rs).map((e) => e.name)).toEqual(expect.arrayContaining(["GUEST_ACCESS_AUD", "SHARE_HOP_PUBLIC_KEY"]));
  });

  it("keeps the guests' gate exactly owner-only, so the policy never names an evaluator that isn't live", () => {
    expect(one(rs, T.policy, "preview-guests-gate").inputs).toEqual(OWNER_ONLY_GATE);
  });
});

describe("previewSharing keeps keys and emails secret", () => {
  // Every input here is plain, so only routerGuestBindings' own pulumi.secret can make a value secret. (The registered
  // inputs can't show this: Pulumi lifts any nested secret to the whole bindings list.)
  const cf = pulumi.output({
    accountId: "c".repeat(32),
    zoneId: "d".repeat(32),
    zone: "globalhost.ai",
    teamDomain: "team.cloudflareaccess.com",
    ownerEmails: ["owner@example.com"],
    otpIdentityProviderId: "00000000-0000-4000-8000-000000000001",
  });
  const list = routerGuestBindings({
    config: parseFactoryConfig({ ...BASE, ...SHARING }),
    cf,
    guestAud: GUEST_AUD,
    sharing: { kvNamespaceId: pulumi.output(KV_ID), hopPrivateKey: pulumi.output("hop"), evalPrivateJwk: pulumi.output("{}") },
    keepEmails: ["friend@example.com"],
    seatToken: "seat-token",
  });
  const secret = (name: string) => {
    const b = list.find((x) => x.name === name) as { text: pulumi.Input<string> };
    return pulumi.isSecret(pulumi.output(b.text));
  };

  it.each(["SHARE_HOP_KEY", "EVAL_SIGNING_KEY", "OWNER_EMAILS", "KEEP_EMAILS", "SEAT_TOKEN"])("marks %s as a Pulumi secret", async (name) => {
    expect(await secret(name)).toBe(true);
  });

  it("detects a value that isn't secret (control)", async () => {
    expect(await secret("PREVIEW_REPOS")).toBe(false);
    expect(await secret("ACCOUNT_ID")).toBe(false);
  });
});

describe("previewSharing on", () => {
  let rs: Registered[];
  beforeAll(async () => {
    rs = await run(SHARING);
  }, 30_000);

  it("binds every guest setting with the right kind", () => {
    const kinds = Object.fromEntries(bindings(rs).map((b) => [b.name, b.type]));
    expect(kinds).toEqual({
      PREVIEW_SERVICES: "plain_text",
      SHARES: "kv_namespace",
      SHARE_HOP_KEY: "secret_text",
      GUEST_ACCESS_AUD: "plain_text",
      ACCESS_TEAM_DOMAIN: "plain_text",
      SHARE_EPOCH: "plain_text",
      SHIP_PASSKEYS: "plain_text",
      PREVIEW_REPOS: "plain_text",
      EVAL_SIGNING_KEY: "secret_text",
      OWNER_EMAILS: "secret_text",
      KEEP_EMAILS: "secret_text",
      SEAT_CLEANUP: "plain_text",
      ACCOUNT_ID: "plain_text",
      GUARD_HEALTH_PATH: "plain_text",
    });
    const text = (n: string) => bindings(rs).find((b) => b.name === n)!.text;
    expect(bindings(rs).find((b) => b.name === "SHARES")!.namespaceId).toBe(KV_ID);
    expect(text("GUEST_ACCESS_AUD")).toBe(GUEST_AUD);
    expect(text("ACCESS_TEAM_DOMAIN")).toBe("team.cloudflareaccess.com");
    expect(text("SHARE_EPOCH")).toBe("1");
    expect(JSON.parse(text("SHIP_PASSKEYS")!)).toEqual([PASSKEY]);
    expect(JSON.parse(text("PREVIEW_REPOS")!)).toEqual({ "numu-know": "anlinguist/numu-know" });
    expect(JSON.parse(text("OWNER_EMAILS")!)).toEqual(["owner@example.com"]);
    expect(JSON.parse(text("KEEP_EMAILS")!)).toEqual([]);
    expect(text("SEAT_CLEANUP")).toBe("dry-run");
    expect(text("ACCOUNT_ID")).toBe("c".repeat(32));
    expect(text("GUARD_HEALTH_PATH")).toBe("/__guard/healthz");
  });

  it("hands the router keys it can import: Ed25519 PKCS#8 DER and a private RSA JWK", () => {
    const text = (n: string) => bindings(rs).find((b) => b.name === n)!.text!;
    const hop = createPrivateKey({ key: Buffer.from(text("SHARE_HOP_KEY"), "base64"), format: "der", type: "pkcs8" });
    expect(hop.asymmetricKeyType).toBe("ed25519");
    const jwk = JSON.parse(text("EVAL_SIGNING_KEY")) as Record<string, string>;
    expect(jwk.kty).toBe("RSA");
    for (const f of ["n", "e", "d", "p", "q", "dp", "dq", "qi"]) expect(typeof jwk[f]).toBe("string");
    expect(createPrivateKey({ key: jwk, format: "jwk" }).asymmetricKeyType).toBe("rsa");
    const keys = rs.filter((r) => r.type === T.key);
    expect(keys.map((k) => k.inputs)).toEqual(expect.arrayContaining([{ algorithm: "ED25519" }, { algorithm: "RSA", rsaBits: 2048 }]));
  });

  it("leaves SEAT_TOKEN out until the owner sets previewSeatToken", () => {
    expect(bindings(rs).map((b) => b.name)).not.toContain("SEAT_TOKEN");
  });

  it("runs the router hourly and keeps invocation logs (request metadata) off", () => {
    expect(one(rs, T.cron, "preview-router-cron").inputs).toEqual({
      accountId: "c".repeat(32),
      scriptName: "globalhost-preview-router",
      schedules: [{ cron: "0 * * * *" }],
    });
    expect(one(rs, T.script, "preview-router").inputs.observability).toEqual({ enabled: true, logs: { enabled: true, invocationLogs: false } });
  });

  it("creates the shares KV namespace", () => {
    expect(one(rs, T.kv, "preview-shares").inputs).toEqual({ accountId: "c".repeat(32), title: "globalhost-preview-shares" });
  });

  it("bypasses Access for exactly share-eval.<zone>", () => {
    const app = one(rs, T.app, "share-eval");
    expect(app.inputs.domain).toBe("share-eval.globalhost.ai");
    expect(app.inputs.policies).toEqual([{ id: "share-eval-bypass-id", precedence: 1 }]);
    expect(one(rs, T.policy, "share-eval-bypass").inputs).toMatchObject({ decision: "bypass", includes: [{ everyone: {} }] });
    // The previews' and guests' applications are unchanged.
    expect(one(rs, T.app, "previews").inputs.domain).toBe("*.globalhost.ai");
    expect(one(rs, T.app, "preview-guests").inputs.domain).toBe("*-share.globalhost.ai");
  });

  it("admits guests only through the router's External Evaluation", () => {
    const gate = one(rs, T.policy, "preview-guests-gate");
    expect(gate.inputs).toMatchObject({ decision: "allow", includes: [{ everyone: {} }] });
    expect(gate.inputs.requires).toEqual([
      { externalEvaluation: { evaluateUrl: "https://share-eval.globalhost.ai/", keysUrl: "https://share-eval.globalhost.ai/keys" } },
    ]);
    // Only the gate on the guests' application, which still allows only the one-time PIN.
    expect(one(rs, T.app, "preview-guests").inputs).toMatchObject({
      policies: [{ id: "preview-guests-gate-id", precedence: 1 }],
      allowedIdps: ["00000000-0000-4000-8000-000000000001"],
    });
    // The owner's application keeps its owner and CI policies.
    const owner = one(rs, T.policy, "preview-owner");
    expect(owner.inputs.includes).toEqual([{ email: { email: "owner@example.com" } }]);
  });

  it("gives the guard the guest AUD and hop public key, and keeps ACCESS_AUD the owner's alone", () => {
    const envs = guardEnvs(rs);
    const env = (n: string) => envs.find((e) => e.name === n)?.value;
    expect(env("GUEST_ACCESS_AUD")).toBe(GUEST_AUD);
    expect(env("ACCESS_AUD")).toBe(OWNER_AUD);
    expect(env("ACCESS_AUD")).not.toContain(GUEST_AUD);
    const pem = env("SHARE_HOP_PUBLIC_KEY")!;
    expect(pem).toMatch(/^-----BEGIN PUBLIC KEY-----\n/);
    // The guard's public key is the router's private key's other half.
    const hop = createPrivateKey({ key: Buffer.from(bindings(rs).find((b) => b.name === "SHARE_HOP_KEY")!.text!, "base64"), format: "der", type: "pkcs8" });
    expect(createPublicKey(pem).export({ format: "jwk" }).x).toBe(createPublicKey(hop).export({ format: "jwk" }).x);
  });
});

describe("previewSharing on, with the seat settings", () => {
  it("binds SEAT_TOKEN, KEEP_EMAILS, the epoch and apply when configured", async () => {
    const rs = await run({ ...SHARING, shareEpoch: 3, previewSeatCleanup: "apply" }, { keep: ["friend@example.com"], seatToken: "seat-token" });
    const b = (n: string) => bindings(rs).find((x) => x.name === n);
    expect(b("SEAT_TOKEN")).toEqual({ type: "secret_text", name: "SEAT_TOKEN", text: "seat-token" });
    expect(JSON.parse(b("KEEP_EMAILS")!.text!)).toEqual(["friend@example.com"]);
    expect(b("SHARE_EPOCH")!.text).toBe("3");
    expect(b("SEAT_CLEANUP")!.text).toBe("apply");
  }, 30_000);
});

describe("previewSharing config checks", () => {
  it.each([
    ["no shipPasskeys", { previewSharing: "on" }],
    ["no shipPasskeys (router)", { previewSharing: "router" }],
    ["no EC P-256 passkey", { previewSharing: "on", shipPasskeys: [{ id: PASSKEY.id, jwk: { kty: "OKP" as const, crv: "Ed25519" as const, x: "x".repeat(43) } }] }],
    ["no guard image", { ...SHARING, accessGuardImage: undefined }],
    ["no previews", { ...SHARING, previews: [], previewActorIds: [] }],
    ["an uppercase repo the router would drop", { ...SHARING, previews: [{ ...BASE.previews![0]!, repo: { ...NUMU, name: "anlinguist/Numu-Know" } }] }],
  ])("refuses previewSharing with %s", (_n, patch) => {
    const input = { ...BASE, ...patch } as Record<string, unknown>;
    for (const k of Object.keys(input)) if (input[k] === undefined) delete input[k];
    expect(() => parseFactoryConfig(input)).toThrow(/previewSharing/);
  });

  it("names shipPasskeys when it is missing", () => {
    expect(() => parseFactoryConfig({ ...BASE, previewSharing: "on" })).toThrow(/shipPasskeys/);
  });

  it.each([
    ["a malformed passkey", { shipPasskeys: [{ id: "x", jwk: {} }] }],
    ["a negative epoch", { shareEpoch: -1 }],
    ["an unknown seat mode", { previewSeatCleanup: "yes" }],
    ["a boolean sharing flag", { previewSharing: true }],
    ["an unknown sharing mode", { previewSharing: "guests" }],
  ])("rejects %s", (_n, patch) => {
    expect(() => parseFactoryConfig({ ...BASE, ...patch })).toThrow();
  });
});

describe("router key conversions", () => {
  it("turns a PKCS#8 Ed25519 PEM into the base64 DER the router imports", () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const b64 = hopKeyForRouter(privateKey.export({ format: "pem", type: "pkcs8" }).toString());
    expect(b64).toMatch(/^[A-Za-z0-9+/]+=*$/);
    const back = createPrivateKey({ key: Buffer.from(b64, "base64"), format: "der", type: "pkcs8" });
    expect(back.asymmetricKeyType).toBe("ed25519");
    expect(back.export({ format: "jwk" }).x).toBe(publicKey.export({ format: "jwk" }).x);
  });

  it("refuses a non-Ed25519 or non-PKCS#8 hop key", () => {
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
    expect(() => hopKeyForRouter(rsa.export({ format: "pem", type: "pkcs8" }).toString())).toThrow(/Ed25519/);
    expect(() => hopKeyForRouter(rsa.export({ format: "pem", type: "pkcs1" }).toString())).toThrow(/PKCS#8/);
    expect(() => hopKeyForRouter("")).toThrow();
  });

  it("turns an RSA PEM (PKCS#1 or PKCS#8) into a private JWK and refuses other keys", () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    for (const type of ["pkcs1", "pkcs8"] as const) {
      const jwk = JSON.parse(evalKeyForRouter(privateKey.export({ format: "pem", type }).toString())) as Record<string, string>;
      expect(Object.keys(jwk).sort()).toEqual(["d", "dp", "dq", "e", "kty", "n", "p", "q", "qi"]);
      expect(jwk.n).toBe(publicKey.export({ format: "jwk" }).n);
    }
    const ed = generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    expect(() => evalKeyForRouter(ed)).toThrow(/RSA/);
  });
});

describe("preview service revision names", async () => {
  const { previewRevisionName } = await import("../src/previews.js");
  const t = (over: Record<string, unknown> = {}) => ({ timeout: "60s", containers: [{ name: "guard", image: "img@sha256:1", envs: [] }], ...over });
  it("are stable, change with any Pulumi-owned field, fit Cloud Run's limit, and can't look like gcloud's", () => {
    const a = previewRevisionName("numu-know-web-preview", t());
    expect(a).toBe(previewRevisionName("numu-know-web-preview", t()));
    // Not only the guard: any template field Pulumi owns must give a new name, or Cloud Run refuses the reused one.
    expect(a).not.toBe(previewRevisionName("numu-know-web-preview", t({ timeout: "120s" })));
    expect(a).not.toBe(previewRevisionName("numu-know-web-preview", t({ containers: [{ name: "guard", image: "img@sha256:2", envs: [] }] })));
    expect(a).not.toBe(previewRevisionName("numu-know-web-preview", t({ scaling: { maxInstanceCount: 2 } })));
    // A failed apply can leave the name taken; a new generation gives the same template a new name.
    expect(previewRevisionName("numu-know-web-preview", t(), 3)).not.toBe(previewRevisionName("numu-know-web-preview", t(), 2));
    expect(a).toMatch(/^numu-know-web-preview-g[0-9a-f]{10}$/);
    expect(a.length).toBeLessThanOrEqual(63);
    expect(a).not.toMatch(/-\d{5}-[a-z]{3}$/); // gcloud: <service>-<5 digits>-<3 letters>
  });
});

describe("the preview service's template", () => {
  it("names its revision explicitly and no longer ignores template.revision (a stale recorded name conflicts)", async () => {
    const src = (await import("node:fs")).readFileSync(new URL("../src/previews.ts", import.meta.url), "utf8");
    expect(src).not.toContain('"template.revision"');
    // The app's fields too: an ignored field makes Pulumi re-send its stale recorded value (a since-deleted PR image).
    expect(src).not.toMatch(/"template\.containers\[1\]\.(image|envs|commands|args)"/);
    expect(src).toContain("template: { revision, ...template }");
    expect(src).toContain("pulumi.output(template).apply((t) => previewRevisionName(name, t))");
  });
});

