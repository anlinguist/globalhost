// A job with a read-only `target` (ADR-0012 amendment 2026-12-11): the factory repo's security audit reading a private
// product repo. The token is for the target, contents: read only, and only for that one job's exact claims.
import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { parseBrokerConfig, type BrokerConfigInput } from "../src/config.js";
import type { MintOptions } from "../src/github.js";
import { ClaimError, gcsClaimRun, type ClaimRun } from "../src/gcs-once.js";
import { createBroker } from "../src/server.js";
import { NOW, NUMU, OWNER_ID, RELATED, claims, close, listen, makeKey, sign, staticKeys } from "./helpers.js";

const FACTORY = { id: "1437394155", name: "anlinguist/globalhost" };
const AUDIT_WF = `${FACTORY.name}/.github/workflows/security-audit.yml@refs/heads/main`;
const auditJob = (over: Record<string, unknown> = {}) => ({
  name: `audit-${RELATED.id}`,
  workflowRef: AUDIT_WF,
  jobWorkflowRef: AUDIT_WF,
  ref: "refs/heads/main",
  events: ["workflow_dispatch"],
  environment: "security-audit",
  permissions: { contents: "read" },
  target: RELATED,
  ...over,
});
const ONCE = { bucket: "globalhost-runs", prefix: "token-broker/audit-runs/" };
const configWith = (...jobs: Record<string, unknown>[]): BrokerConfigInput => ({
  appId: "123456",
  oncePerRun: ONCE,
  repositories: [{ id: FACTORY.id, name: FACTORY.name, ownerId: OWNER_ID, jobs: jobs as BrokerConfigInput["repositories"][number]["jobs"] }],
});

describe("broker config: jobs with a target", () => {
  it("accepts contents: read (with or without metadata: read)", () => {
    expect(parseBrokerConfig(configWith(auditJob())).repositories[0]!.jobs[0]!.target).toEqual(RELATED);
    expect(() => parseBrokerConfig(configWith(auditJob({ permissions: { contents: "read", metadata: "read" } })))).not.toThrow();
  });

  it.each([
    ["contents: write", { contents: "write" }],
    ["an extra read permission", { contents: "read", issues: "read" }],
    ["an extra write permission", { contents: "read", pull_requests: "write" }],
    ["metadata only", { metadata: "read" }],
  ])("refuses %s", (_name, permissions) => {
    expect(() => parseBrokerConfig(configWith(auditJob({ permissions })))).toThrow(/contents: read only/);
  });

  it("needs a once-per-run store when any job has a target", () => {
    const noStore = { ...configWith(auditJob()), oncePerRun: undefined };
    expect(() => parseBrokerConfig(noStore)).toThrow(/oncePerRun/);
    expect(() => parseBrokerConfig({ ...configWith(auditJob()), oncePerRun: { ...ONCE, prefix: "../x/" } })).toThrow();
  });

  it("refuses the merge App, its own repository as a target, and malformed targets", () => {
    expect(() => parseBrokerConfig({ ...configWith(auditJob({ app: "merge" })), mergeAppId: "999" })).toThrow(/factory App/);
    expect(() => parseBrokerConfig(configWith(auditJob({ target: FACTORY })))).toThrow(/another repository/);
    expect(() => parseBrokerConfig(configWith(auditJob({ target: { ...RELATED, name: "anlinguist/related/../x" } })))).toThrow();
    expect(() => parseBrokerConfig(configWith(auditJob({ target: { ...RELATED, id: "0" } })))).toThrow();
    expect(() => parseBrokerConfig(configWith(auditJob({ target: { ...RELATED, extra: 1 } })))).toThrow();
  });
});

const key = makeKey("gh-1");
const APP_KEY = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ format: "pem", type: "pkcs8" }).toString();
const auditClaims = (over: Record<string, unknown> = {}) =>
  claims({
    repository: FACTORY.name,
    repository_id: FACTORY.id,
    workflow_ref: AUDIT_WF,
    job_workflow_ref: AUDIT_WF,
    event_name: "workflow_dispatch",
    environment: "security-audit",
    ...over,
  });

/** The GCS create-if-absent, in memory. */
function memoryClaims(): ClaimRun {
  const seen = new Set<string>();
  return async (k) => (seen.has(k) ? "taken" : (seen.add(k), "claimed"));
}

let servers: { close: () => Promise<void> }[] = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => s.close()));
  servers = [];
});

async function setup(claimRun: ClaimRun | null = memoryClaims()) {
  const mints: MintOptions[] = [];
  const logs: { message: string; fields: Record<string, unknown> }[] = [];
  const broker = createBroker({
    config: parseBrokerConfig(configWith(auditJob(), auditJob({ name: `audit-${NUMU.id}`, target: NUMU }))),
    keys: staticKeys(key),
    appPrivateKey: APP_KEY,
    ...(claimRun ? { claimRun } : {}),
    now: () => NOW,
    log: (_s, message, fields = {}) => logs.push({ message, fields }),
    mint: async (o) => {
      mints.push(o);
      return { token: "ghs_read", expiresAt: "2027-01-15T08:00:00Z", permissions: { ...o.permissions, metadata: "read" } };
    },
  });
  const port = await listen(broker.server);
  servers.push({ close: () => close(broker.server) });
  const post = async (jwt: string, body: unknown = { job: `audit-${RELATED.id}` }) => {
    const res = await fetch(`http://127.0.0.1:${port}/token`, { method: "POST", headers: { authorization: `Bearer ${jwt}` }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  return { mints, logs, post };
}

describe("token broker: the audit's read token", () => {
  it("mints for the target only, contents: read, and says so in the response and the log", async () => {
    const s = await setup();
    const r = await s.post(sign(key, auditClaims()));
    expect(r.status).toBe(200);
    expect(r.body.repository_id).toBe(RELATED.id);
    expect(s.mints).toEqual([expect.objectContaining({ repository: RELATED, permissions: { contents: "read" } })]);
    expect(s.logs.find((l) => l.message === "minted")?.fields).toMatchObject({ repository_id: FACTORY.id, target_repository_id: RELATED.id });
  });

  it.each([
    ["a PR's own run", { ref: "refs/pull/1/merge" }],
    ["another branch", { ref: "refs/heads/dev", workflow_ref: AUDIT_WF.replace("main", "dev") }],
    ["another environment (the publish job)", { environment: "security-audit-publish" }],
    ["no environment", { environment: undefined }],
    ["a push event", { event_name: "push" }],
    ["another workflow in the factory repo", { workflow_ref: AUDIT_WF.replace("security-audit", "nightly"), job_workflow_ref: AUDIT_WF.replace("security-audit", "nightly") }],
    ["the target repo itself", { repository_id: RELATED.id, repository: RELATED.name }],
    ["another product repo", { repository_id: NUMU.id, repository: NUMU.name }],
    ["a self-hosted runner", { runner_environment: "self-hosted" }],
  ])("refuses %s", async (_name, over) => {
    const s = await setup();
    expect((await s.post(sign(key, auditClaims(over)))).status).toBe(403);
    expect(s.mints).toEqual([]);
  });

  it("can't be pointed at another repository from the request", async () => {
    const s = await setup();
    const r = await s.post(sign(key, auditClaims()), { job: `audit-${RELATED.id}`, repository: NUMU.name, target: NUMU });
    expect(r.status).toBe(200);
    expect(s.mints.map((m) => m.repository.id)).toEqual([RELATED.id]);
  });
});

describe("token broker: one target token per workflow run", () => {
  it("refuses a second request in the same run, for the same target or another", async () => {
    const s = await setup();
    expect((await s.post(sign(key, auditClaims()))).status).toBe(200);
    expect((await s.post(sign(key, auditClaims()))).status).toBe(403);
    expect((await s.post(sign(key, auditClaims()), { job: `audit-${NUMU.id}` })).status).toBe(403);
    expect(s.mints.map((m) => m.repository.id)).toEqual([RELATED.id]);
    expect(s.logs.filter((l) => l.fields.reason === "run_already_minted")).toHaveLength(2);
  });

  it("allows another run, or a re-run attempt of the same run", async () => {
    const s = await setup();
    expect((await s.post(sign(key, auditClaims()))).status).toBe(200);
    expect((await s.post(sign(key, auditClaims({ run_attempt: "2" })))).status).toBe(200);
    expect((await s.post(sign(key, auditClaims({ run_id: "1234567891" })), { job: `audit-${NUMU.id}` })).status).toBe(200);
    expect(s.mints).toHaveLength(3);
  });

  it.each([
    ["no run_id", { run_id: undefined }],
    ["a non-numeric run_attempt", { run_attempt: "1/../2" }],
    ["a run_id with a suffix", { run_id: "1234567890-1" }],
  ])("refuses %s", async (_name, over) => {
    const s = await setup();
    expect((await s.post(sign(key, auditClaims(over)))).status).toBe(403);
    expect(s.mints).toEqual([]);
  });

  it("fails closed without a store, or when the store errors", async () => {
    const none = await setup(null);
    expect((await none.post(sign(key, auditClaims()))).status).toBe(502);
    const broken = await setup(async () => {
      throw new ClaimError("create_503");
    });
    expect((await broken.post(sign(key, auditClaims()))).status).toBe(502);
    expect([...none.mints, ...broken.mints]).toEqual([]);
  });
});

describe("gcsClaimRun", () => {
  function fakeGcs(status: number) {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), ...(init ? { init } : {}) });
      if (String(url).startsWith("http://metadata.google.internal/")) return new Response(JSON.stringify({ access_token: "ya29.x" }), { status: 200 });
      return new Response("{}", { status });
    }) as typeof fetch;
    return { calls, claim: gcsClaimRun({ ...ONCE, fetch: fetchImpl }) };
  }

  it("creates the run's object only if absent", async () => {
    const g = fakeGcs(200);
    expect(await g.claim("1234567890-1")).toBe("claimed");
    const create = g.calls[1]!;
    expect(create.url).toBe(
      "https://storage.googleapis.com/upload/storage/v1/b/globalhost-runs/o?uploadType=media&ifGenerationMatch=0&name=token-broker%2Faudit-runs%2F1234567890-1",
    );
    expect(create.init?.method).toBe("POST");
    expect(g.calls[0]!.init?.headers).toEqual({ "metadata-flavor": "Google" });
  });

  it("reads 412 as taken and anything else as an error", async () => {
    expect(await fakeGcs(412).claim("1-1")).toBe("taken");
    await expect(fakeGcs(403).claim("1-1")).rejects.toThrow(/create_403/);
  });

  it("refuses a malformed key without calling out", async () => {
    const g = fakeGcs(200);
    await expect(g.claim("../x")).rejects.toThrow(/bad_key/);
    expect(g.calls).toEqual([]);
  });
});
