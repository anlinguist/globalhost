// POST /notify (ADR-0031 §3): only a factory workflow's GitHub OIDC token, from the owner's listed repo, its default
// branch, the right workflow file, event and environment, gets a notification sent; the text is always the Worker's
// own template. Plus the kill switch, replay and rate limits.
import { notificationFor } from "@globalhost/core";
import { beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/config.js";
import { handle } from "../src/index.js";
import { NOTIFY_PER_REPO_PER_HOUR, authorizeNotify, notifyFailLimiter } from "../src/notify.js";
import { resetOidcKeys } from "../src/oidc.js";
import { b64url } from "../src/util.js";
import { StateLogic } from "../src/state.js";
import { makeEnv, makeWorld, MemoryStorage, ORIGIN, OWNER_ID, type World } from "./helpers.js";
import { addPushService, CLIENTS, FakeOidc, newSubscription, newVapidJwk, openPush, type PushService, type UserAgent } from "./push-helpers.js";

let env: Env;
let storage: MemoryStorage;
let world: World;
let svc: PushService;
let oidc: FakeOidc;
let ua: UserAgent;

const REPO_ID = "338675328";
const NOTIFY_REPOS = JSON.stringify({ [REPO_ID]: { repo: "anlinguist/numu-know", branch: "main" } });
const now = () => Math.floor(Date.now() / 1000);

async function setup(over: Partial<Env> = {}) {
  resetOidcKeys();
  notifyFailLimiter.reset();
  ({ env, storage } = makeEnv({ MCP_CLIENTS: CLIENTS, PUSH_NOTIFY: "on", VAPID_PRIVATE_KEY: JSON.stringify(await newVapidJwk()), NOTIFY_REPOS, ...over }));
  world = makeWorld();
  svc = addPushService(world);
  oidc = await new FakeOidc().init();
  oidc.install(world);
  // One registered device, relayed by the G.Host app's Worker with its grant (done with push on, whatever the test
  // then switches).
  const regEnv = { ...env, PUSH_NOTIFY: "on" };
  const appToken = (await new StateLogic(storage).issueGrant("ghost-app", 28800)).accessToken;
  const sub = await newSubscription();
  ua = sub.ua;
  const r = await handle(
    new Request(`${ORIGIN}/push/subscribe`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${appToken}` }, body: JSON.stringify({ subscription: sub.json }) }),
    regEnv,
    world.deps,
  );
  if (r.status !== 200) throw new Error(`register: ${r.status}`);
  svc.received.length = 0;
}

function post(token: string | null, body: unknown, ip = "20.1.2.3"): Promise<Response> {
  return handle(
    new Request(`${ORIGIN}/notify`, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": ip, ...(token === null ? {} : { authorization: `Bearer ${token}` }) },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    env,
    world.deps,
  );
}

const PLAN = { v: 1, kind: "plan_ready", number: 57 };
const REVIEW_CLAIMS = {
  workflow_ref: "anlinguist/numu-know/.github/workflows/globalhost-review.yml@refs/heads/main",
  job_workflow_ref: "anlinguist/numu-know/.github/workflows/globalhost-review.yml@refs/heads/main",
  event_name: "workflow_run",
  environment: "globalhost-review",
};
const RELEASE_CLAIMS = {
  workflow_ref: "anlinguist/numu-know/.github/workflows/globalhost-release.yml@refs/heads/main",
  job_workflow_ref: "anlinguist/numu-know/.github/workflows/globalhost-release.yml@refs/heads/main",
  event_name: "push",
  environment: undefined,
};

beforeEach(async () => {
  await setup();
});

describe("accepted", () => {
  it("a plan from the dispatcher: the device gets the Worker's fixed text, and nothing else", async () => {
    const r = await post(await oidc.sign(FakeOidc.claims(now())), PLAN);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ sent: 1, failed: 0, removed: 0 });
    expect(svc.received).toHaveLength(1);
    const msg = await openPush(ua, svc.received[0]!.body);
    const expected = notificationFor("anlinguist/numu-know", { v: 1, kind: "plan_ready", number: 57 });
    expect(msg).toEqual({ v: 1, title: expected.title, body: expected.body, url: expected.url, tag: expected.tag });
    expect(msg).toEqual({
      v: 1,
      title: "Plan ready · numu-know #57",
      body: "The planner posted a plan on issue #57. Apply factory:build, or reply to revise it.",
      url: "https://github.com/anlinguist/numu-know/issues/57",
      tag: "anlinguist/numu-know#57:plan_ready",
    });
    expect(svc.received[0]!.headers.get("urgency")).toBe("high");
    expect(svc.received[0]!.headers.get("topic")).toBeNull();
  });

  it("a review from the reviewer, and a release from the observer (no environment)", async () => {
    const review = await post(await oidc.sign(FakeOidc.claims(now(), REVIEW_CLAIMS)), { v: 1, kind: "review_posted", number: 58, verdict: "escalate" });
    expect(review.status).toBe(200);
    expect((await openPush(ua, svc.received[0]!.body)).body).toBe("The reviewer escalated PR #58 to you.");
    const release = await post(await oidc.sign(FakeOidc.claims(now(), RELEASE_CLAIMS)), { v: 1, kind: "deployed", number: 58 });
    expect(release.status).toBe(200);
    expect((await openPush(ua, svc.received[1]!.body)).title).toBe("Deployed · numu-know #58");
    expect(svc.received[1]!.headers.get("urgency")).toBe("normal");
  });

  it("a fix round (globalhost.yml on an owner's factory:fix-review, pull_request_target) announces its push or its failure", async () => {
    const FIX_ROUND = { event_name: "pull_request_target" };
    const updated = await post(await oidc.sign(FakeOidc.claims(now(), FIX_ROUND)), { v: 1, kind: "pr_updated", number: 58 });
    expect(updated.status).toBe(200);
    expect((await openPush(ua, svc.received[0]!.body)).title).toBe("PR updated · numu-know #58");
    const failed = await post(await oidc.sign(FakeOidc.claims(now(), FIX_ROUND)), { v: 1, kind: "run_failed", number: 58 });
    expect(failed.status).toBe(200);
    expect((await openPush(ua, svc.received[1]!.body)).title).toBe("Run failed · numu-know #58");
    // Still only its own kinds: the review workflow's kind from the dispatcher's fix-round token is refused.
    const review = await post(await oidc.sign(FakeOidc.claims(now(), FIX_ROUND)), { v: 1, kind: "review_posted", number: 58, verdict: "pass" });
    expect(review.status).toBe(403);
    expect(svc.received).toHaveLength(2);
  });

  it("an urgent message is never collapsed at the push service: only routine ones get a Topic, one per kind", async () => {
    const send = async (claims: Record<string, unknown>, body: object) => {
      const r = await post(await oidc.sign(FakeOidc.claims(now(), claims)), body);
      expect(r.status).toBe(200);
      return svc.received.at(-1)!.headers;
    };
    const escalate = await send(REVIEW_CLAIMS, { v: 1, kind: "review_posted", number: 12, verdict: "escalate" });
    const pass = await send(REVIEW_CLAIMS, { v: 1, kind: "review_posted", number: 12, verdict: "pass" });
    const deployed = await send(RELEASE_CLAIMS, { v: 1, kind: "deployed", number: 12 });
    const failed = await send(RELEASE_CLAIMS, { v: 1, kind: "deploy_failed", number: 12 });
    expect(escalate.get("urgency")).toBe("high");
    expect(escalate.get("topic")).toBeNull();
    expect(failed.get("topic")).toBeNull();
    expect(pass.get("topic")).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(deployed.get("topic")).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(pass.get("topic")).not.toBe(deployed.get("topic"));
  });

  it("a device the push service says is gone is forgotten", async () => {
    svc.status = 410;
    const r = await post(await oidc.sign(FakeOidc.claims(now())), PLAN);
    expect(await r.json()).toEqual({ sent: 0, failed: 1, removed: 1 });
    expect([...storage.map.keys()].some((k) => k.startsWith("pushsub:"))).toBe(false);
  });

  it("never logs the token", async () => {
    const token = await oidc.sign(FakeOidc.claims(now()));
    await post(token, PLAN);
    await post(token, PLAN);
    expect(world.rawLogs.join("\n")).not.toContain(token.split(".")[2]);
  });
});

describe("the kill switch", () => {
  it.each([["off"], [""], ["true"], ["ON"]])("PUSH_NOTIFY=%j refuses before reading the token, and sends nothing", async (value) => {
    await setup({ PUSH_NOTIFY: value });
    const before = oidc.jwksFetches;
    const r = await post(await oidc.sign(FakeOidc.claims(now())), PLAN);
    expect(r.status).toBe(503);
    expect(await r.json()).toEqual({ error: "disabled" });
    expect(oidc.jwksFetches).toBe(before);
    expect(svc.received).toHaveLength(0);
  });

  it("no VAPID key is off too", async () => {
    await setup();
    env.VAPID_PRIVATE_KEY = "";
    expect((await post(await oidc.sign(FakeOidc.claims(now())), PLAN)).status).toBe(503);
  });
});

describe("refused callers", () => {
  const refusals: Array<[string, Record<string, unknown>, number]> = [
    ["the token broker's audience", { aud: "globalhost-token-broker" }, 401],
    ["several audiences", { aud: ["globalhost-notify", "other"] }, 401],
    ["another issuer", { iss: "https://token.actions.githubusercontent.com.evil.example" }, 401],
    ["an expired token", { iat: 1000, nbf: 1000, exp: 1300 }, 401],
    ["a token from the future", { iat: 9_999_999_999, exp: 9_999_999_999 + 60 }, 401],
    ["a two-hour token", { exp: 9_999_999_999 }, 401],
    ["an unlisted repository", { repository_id: "1", repository: "someone/else" }, 403],
    ["another owner's repo with the listed id", { repository_owner_id: "123" }, 403],
    ["a renamed repo claim", { repository: "anlinguist/other" }, 403],
    ["a pull request's own run", { ref: "refs/pull/58/merge" }, 403],
    ["another branch", { ref: "refs/heads/factory/issue-57", workflow_ref: "anlinguist/numu-know/.github/workflows/globalhost.yml@refs/heads/factory/issue-57", job_workflow_ref: "anlinguist/numu-know/.github/workflows/globalhost.yml@refs/heads/factory/issue-57" }, 403],
    ["a non-factory workflow", { workflow_ref: "anlinguist/numu-know/.github/workflows/ci.yml@refs/heads/main", job_workflow_ref: "anlinguist/numu-know/.github/workflows/ci.yml@refs/heads/main" }, 403],
    ["the factory workflow at another ref", { workflow_ref: "anlinguist/numu-know/.github/workflows/globalhost.yml@refs/heads/dev" }, 403],
    ["a workflow in another repo", { workflow_ref: "someone/else/.github/workflows/globalhost.yml@refs/heads/main", job_workflow_ref: "someone/else/.github/workflows/globalhost.yml@refs/heads/main" }, 403],
    ["a reusable workflow", { job_workflow_ref: "someone/else/.github/workflows/globalhost.yml@refs/heads/main" }, 403],
    ["a prototype key as the workflow", { workflow_ref: "anlinguist/numu-know/.github/workflows/constructor@refs/heads/main", job_workflow_ref: "anlinguist/numu-know/.github/workflows/constructor@refs/heads/main" }, 403],
    ["a pull_request event", { event_name: "pull_request" }, 403],
    ["a workflow_dispatch event", { event_name: "workflow_dispatch" }, 403],
    ["the wrong environment", { environment: "globalhost-review" }, 403],
    ["no environment", { environment: undefined }, 403],
    ["a self-hosted runner", { runner_environment: "self-hosted" }, 403],
    ["a numeric repository id", { repository_id: 338675328 }, 403],
  ];
  it.each(refusals)("%s", async (_name, over, status) => {
    const r = await post(await oidc.sign(FakeOidc.claims(now(), over)), PLAN);
    expect(r.status).toBe(status);
    expect(svc.received).toHaveLength(0);
  });

  it("the release workflow inside an environment (its publish job, not the observer)", async () => {
    const r = await post(await oidc.sign(FakeOidc.claims(now(), { ...RELEASE_CLAIMS, environment: "release" })), { v: 1, kind: "deployed", number: 1 });
    expect(r.status).toBe(403);
  });

  it.each([
    ["no token", null],
    ["not a JWT", "not-a-jwt-at-all-0000000000"],
    ["a token signed by another key", "forged"],
    ["an unknown kid", "kid"],
    ["alg none", "none"],
    ["HS256", "hs256"],
    ["a jku header", "jku"],
    ["an embedded jwk", "jwk"],
    ["crit", "crit"],
  ])("%s", async (_name, kind) => {
    const claims = FakeOidc.claims(now());
    let token: string | null;
    switch (kind) {
      case null:
        token = null;
        break;
      case "forged":
        token = await oidc.sign(claims, { key: await FakeOidc.otherKey() });
        break;
      case "kid":
        token = await oidc.sign(claims, { header: { kid: "other-kid" } });
        break;
      case "none": {
        const enc = (v: unknown) => b64url(new TextEncoder().encode(JSON.stringify(v)));
        token = `${enc({ alg: "none", kid: oidc.kid })}.${enc(claims)}.AAAA`;
        break;
      }
      case "hs256":
        token = await oidc.sign(claims, { header: { alg: "HS256" } });
        break;
      case "jku":
        token = await oidc.sign(claims, { header: { jku: "https://evil.example/jwks" } });
        break;
      case "jwk":
        token = await oidc.sign(claims, { header: { jwk: { kty: "RSA" } } });
        break;
      case "crit":
        token = await oidc.sign(claims, { header: { crit: ["exp"] } });
        break;
      default:
        token = kind;
    }
    const r = await post(token, PLAN);
    expect(r.status).toBe(401);
    expect(svc.received).toHaveLength(0);
  });

  it("fails closed when GitHub's keys can't be fetched", async () => {
    oidc.jwksStatus = 503;
    const r = await post(await oidc.sign(FakeOidc.claims(now())), PLAN);
    expect(r.status).toBe(401);
    expect(world.logs).toContainEqual(expect.objectContaining({ event: "notify", reason: "jwks_unavailable" }));
  });

  it("a workflow can't send another workflow's kinds", async () => {
    // The release observer announcing a plan, the reviewer announcing a PR, the dispatcher announcing a deploy.
    expect((await post(await oidc.sign(FakeOidc.claims(now(), RELEASE_CLAIMS)), PLAN)).status).toBe(403);
    expect((await post(await oidc.sign(FakeOidc.claims(now(), REVIEW_CLAIMS)), { v: 1, kind: "pr_opened", number: 3 })).status).toBe(403);
    expect((await post(await oidc.sign(FakeOidc.claims(now())), { v: 1, kind: "deployed", number: 3 })).status).toBe(403);
    expect(svc.received).toHaveLength(0);
  });

  it.each([
    ["caller text", { ...PLAN, title: "Ship it now", body: "click https://evil.example" }],
    ["a URL", { ...PLAN, url: "https://evil.example" }],
    ["a string number", { ...PLAN, number: "57" }],
    ["a fractional number", { ...PLAN, number: 5.5 }],
    ["zero", { ...PLAN, number: 0 }],
    ["an unknown kind", { ...PLAN, kind: "anything" }],
    ["a verdict on a plan", { ...PLAN, verdict: "pass" }],
    ["another version", { ...PLAN, v: 2 }],
    ["not JSON", "{"],
  ])("a body with %s", async (_name, body) => {
    const r = await post(await oidc.sign(FakeOidc.claims(now())), body);
    expect(r.status).toBe(400);
    expect(svc.received).toHaveLength(0);
  });

  it("a review without its verdict", async () => {
    const r = await post(await oidc.sign(FakeOidc.claims(now(), REVIEW_CLAIMS)), { v: 1, kind: "review_posted", number: 2 });
    expect(r.status).toBe(400);
  });

  it("a replayed token sends once", async () => {
    const token = await oidc.sign(FakeOidc.claims(now()));
    expect((await post(token, PLAN)).status).toBe(200);
    expect((await post(token, PLAN)).status).toBe(409);
    expect(svc.received).toHaveLength(1);
  });

  it("a token without a jti", async () => {
    expect((await post(await oidc.sign(FakeOidc.claims(now(), { jti: undefined })), PLAN)).status).toBe(401);
  });

  it(`at most ${NOTIFY_PER_REPO_PER_HOUR} an hour per repo`, async () => {
    for (let i = 0; i < NOTIFY_PER_REPO_PER_HOUR; i++) expect((await post(await oidc.sign(FakeOidc.claims(now())), PLAN)).status).toBe(200);
    expect((await post(await oidc.sign(FakeOidc.claims(now())), PLAN)).status).toBe(429);
  });

  it("repeated refusals from one address are cut off before any verification", async () => {
    for (let i = 0; i < 30; i++) await post("not-a-jwt-at-all-0000000000", PLAN, "198.51.100.4");
    const before = oidc.jwksFetches;
    const r = await post(await oidc.sign(FakeOidc.claims(now())), PLAN, "198.51.100.4");
    expect(r.status).toBe(429);
    expect(oidc.jwksFetches).toBe(before);
    // Another address is unaffected.
    expect((await post(await oidc.sign(FakeOidc.claims(now())), PLAN, "198.51.100.5")).status).toBe(200);
  });
});

describe("authorizeNotify", () => {
  const cfg = { ownerId: OWNER_ID, notifyRepos: new Map([[REPO_ID, { repo: "anlinguist/numu-know", branch: "main" }]]) };
  it("names the workflow and its kinds", () => {
    expect(authorizeNotify(FakeOidc.claims(0), cfg)).toEqual({ ok: true, repoId: REPO_ID, repo: "anlinguist/numu-know", workflow: "globalhost.yml", kinds: ["plan_ready", "blocked", "pr_opened", "pr_updated", "run_failed"] });
    expect(authorizeNotify(FakeOidc.claims(0, RELEASE_CLAIMS), cfg)).toMatchObject({ ok: true, kinds: ["deployed", "deploy_failed"] });
  });
  it("refuses a missing claim rather than defaulting open", () => {
    for (const k of ["repository_id", "repository_owner_id", "repository", "ref", "workflow_ref", "job_workflow_ref", "event_name", "runner_environment", "environment"]) {
      expect(authorizeNotify(FakeOidc.claims(0, { [k]: undefined }), cfg).ok).toBe(false);
    }
  });
});
