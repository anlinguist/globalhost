// The merge App (ADR-0015 §10, ADR-0025): a second App the broker mints for, only for jobs listed with `app: merge`.
import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigError, loadRuntimeConfig, parseBrokerConfig, type BrokerConfigInput } from "../src/config.js";
import type { MintOptions } from "../src/github.js";
import { authorize } from "../src/policy.js";
import { createBroker } from "../src/server.js";
import { NOW, NUMU, OWNER_ID, PUBLISH, claims, close, listen, makeKey, sign, staticKeys } from "./helpers.js";

const wf = (file: string) => `${NUMU.name}/.github/workflows/${file}@refs/heads/main`;
const MERGE = { contents: "write", pull_requests: "write", checks: "write", issues: "read", statuses: "read", metadata: "read", actions: "read" } as const;

const input = (over: Partial<BrokerConfigInput> = {}): BrokerConfigInput => ({
  appId: "123456",
  mergeAppId: "654321",
  repositories: [
    {
      id: NUMU.id,
      name: NUMU.name,
      ownerId: OWNER_ID,
      jobs: [
        { name: "dispatch", workflowRef: wf("globalhost.yml"), jobWorkflowRef: wf("globalhost.yml"), ref: "refs/heads/main", events: ["issues"], environment: "globalhost", permissions: { ...PUBLISH } },
        {
          name: "merge",
          app: "merge",
          workflowRef: wf("globalhost-ship.yml"),
          jobWorkflowRef: wf("globalhost-ship.yml"),
          ref: "refs/heads/main",
          events: ["pull_request_target", "workflow_run", "workflow_dispatch"],
          environment: "globalhost-merge",
          permissions: { ...MERGE },
        },
      ],
    },
  ],
  ...over,
});

const mergeClaims = (over: Record<string, unknown> = {}) =>
  claims({ workflow_ref: wf("globalhost-ship.yml"), job_workflow_ref: wf("globalhost-ship.yml"), event_name: "pull_request_target", environment: "globalhost-merge", ...over });

describe("merge App config", () => {
  it("defaults every job to the factory App and accepts a merge job with mergeAppId", () => {
    const c = parseBrokerConfig(input());
    expect(c.repositories[0]!.jobs.map((j) => j.app)).toEqual(["factory", "merge"]);
  });

  it("refuses a merge job without mergeAppId, and a merge App that is the factory App", () => {
    expect(() => parseBrokerConfig(input({ mergeAppId: undefined }))).toThrow(ConfigError);
    expect(() => parseBrokerConfig(input({ mergeAppId: "123456" }))).toThrow(ConfigError);
  });

  it("still refuses workflows and administration permissions for a merge job", () => {
    const bad = input();
    (bad.repositories[0]!.jobs[1]!.permissions as Record<string, string>).workflows = "write";
    expect(() => parseBrokerConfig(bad)).toThrow(ConfigError);
  });

  it("matches the ship workflow's job only, never the dispatcher's claims for the merge job", () => {
    const c = parseBrokerConfig(input());
    expect(authorize(mergeClaims(), "merge", c)).toMatchObject({ ok: true });
    expect(authorize(claims(), "merge", c)).toEqual({ ok: false, reason: "bad_workflow_ref" });
    expect(authorize(mergeClaims({ environment: "globalhost" }), "merge", c)).toEqual({ ok: false, reason: "bad_environment" });
    expect(authorize(mergeClaims({ ref: "refs/heads/factory/issue-1" }), "merge", c)).toEqual({ ok: false, reason: "bad_ref" });
  });
});

describe("loadRuntimeConfig with a merge job", () => {
  // Shaped like PEM for the loader's check, assembled so secret scanners don't take them for keys.
  const pem = (body: string) => ["-----BEGIN", " PRIVATE KEY-----\n", body, "\n-----END", " PRIVATE KEY-----\n"].join("");
  const PEM = pem("MIIB");
  const MERGE_PEM = pem("MIIC");
  const files = (map: Record<string, string>) => (path: string) => {
    const v = map[path];
    if (v === undefined) throw new Error("ENOENT");
    return v;
  };
  const env = (over: Record<string, string> = {}) => ({
    TOKEN_BROKER_CONFIG: JSON.stringify(input()),
    GITHUB_APP_PRIVATE_KEY_FILE: "/secrets/github-app-key.pem",
    GITHUB_MERGE_APP_PRIVATE_KEY_FILE: "/merge-secrets/github-merge-app-key.pem",
    ...over,
  });

  it("reads both keys", () => {
    const r = loadRuntimeConfig(env(), files({ "/secrets/github-app-key.pem": PEM, "/merge-secrets/github-merge-app-key.pem": MERGE_PEM }));
    expect(r.mergeAppPrivateKey).toBe(MERGE_PEM);
  });

  it("refuses to start without the merge key, or with the factory key in its place", () => {
    expect(() => loadRuntimeConfig(env({ GITHUB_MERGE_APP_PRIVATE_KEY_FILE: "" }), files({ "/secrets/github-app-key.pem": PEM }))).toThrow(/GITHUB_MERGE_APP_PRIVATE_KEY_FILE/);
    expect(() => loadRuntimeConfig(env(), files({ "/secrets/github-app-key.pem": PEM, "/merge-secrets/github-merge-app-key.pem": PEM }))).toThrow(/factory App's key/);
  });

  it("doesn't read a merge key when no job uses the merge App", () => {
    const noMerge = input({ mergeAppId: undefined });
    noMerge.repositories[0]!.jobs = noMerge.repositories[0]!.jobs.slice(0, 1);
    const r = loadRuntimeConfig(env({ TOKEN_BROKER_CONFIG: JSON.stringify(noMerge) }), files({ "/secrets/github-app-key.pem": PEM }));
    expect(r.mergeAppPrivateKey).toBeUndefined();
  });
});

describe("minting with the merge App", () => {
  const key = makeKey("gh-1");
  const pem = () => generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  const APP_KEY = pem();
  const MERGE_KEY = pem();
  let servers: Array<() => Promise<void>> = [];
  afterEach(async () => {
    await Promise.all(servers.map((c) => c()));
    servers = [];
  });

  async function start(mergeKey: string | undefined) {
    const mints: MintOptions[] = [];
    const broker = createBroker({
      config: parseBrokerConfig(input()),
      keys: staticKeys(key),
      appPrivateKey: APP_KEY,
      ...(mergeKey === undefined ? {} : { mergeAppPrivateKey: mergeKey }),
      now: () => NOW,
      mint: async (o) => {
        mints.push(o);
        return { token: "ghs_x", expiresAt: "2027-01-15T08:00:00Z", permissions: { ...o.permissions } };
      },
    });
    const port = await listen(broker.server);
    servers.push(() => close(broker.server));
    const post = async (jwt: string, job: string) => {
      const res = await fetch(`http://127.0.0.1:${port}/token`, {
        method: "POST",
        headers: { authorization: `Bearer ${jwt}`, "content-type": "application/json" },
        body: JSON.stringify({ job }),
      });
      return res.status;
    };
    return { mints, post };
  }

  it("mints the merge job with the merge App's id and key, and the dispatcher with the factory App's", async () => {
    const s = await start(MERGE_KEY);
    expect(await s.post(sign(key, mergeClaims()), "merge")).toBe(200);
    expect(await s.post(sign(key, claims({ event_name: "issues" })), "dispatch")).toBe(200);
    expect(s.mints.map((m) => [m.appId, m.privateKey === MERGE_KEY])).toEqual([
      ["654321", true],
      ["123456", false],
    ]);
    expect(s.mints[0]!.permissions).toEqual(MERGE);
  });

  it("fails closed for the merge job when the merge key isn't loaded", async () => {
    const s = await start(undefined);
    expect(await s.post(sign(key, mergeClaims()), "merge")).toBe(502);
    expect(s.mints).toEqual([]);
  });
});
