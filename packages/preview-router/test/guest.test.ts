// ADR-0026: the guest path (decision 4), the External Evaluation endpoint (§2 gate results) and the hourly cleanup
// (decision 9), with real signatures throughout and the adversarial cases the ADR names.
import { beforeEach, describe, expect, it } from "vitest";
import worker, { EVAL_HOST, GUEST_FORBIDDEN_TEXT, handle, parseHost, resetCaches, runCleanup, shareHopMessage, type Env, type FetchLike } from "../src/index.js";
import {
  ACCOUNT,
  API_BASE,
  API_HOST,
  BASE,
  env,
  EVAL_KEY,
  evalToken,
  FakeKv,
  fakeFetch,
  GUEST,
  guestJwt,
  HOST,
  HOST_59,
  NOW,
  ORIGIN,
  OWNER,
  OWNER_AUD,
  passkey,
  SoftPasskey,
  stranger,
  team,
  TEAM,
  verifyHop,
  verifyRs256,
} from "./fixtures.js";

beforeEach(() => resetCaches());

const at = (offsetS = 0) => () => (NOW + offsetS) * 1000;

async function guest(host: string, e: Env, opts: { token?: string | null; headers?: Record<string, string>; path?: string; offset?: number } = {}) {
  const f = fakeFetch();
  const headers: Record<string, string> = { ...opts.headers };
  const token = opts.token === undefined ? guestJwt() : opts.token;
  if (token !== null) headers["cf-access-jwt-assertion"] = token;
  const res = await handle(new Request(`https://${host}${opts.path ?? "/"}`, { headers }), e, f.fetch, at(opts.offset));
  const origin = f.calls.filter((c) => !c.url.includes("cloudflareaccess.com"));
  return { res, calls: f.calls, origin };
}

async function setup() {
  const kv = new FakeKv();
  const record = await passkey.share();
  await kv.putAll(record);
  return { kv, record, e: env(kv) };
}

async function expectForbidden(res: Response) {
  expect(res.status).toBe(403);
  const text = await res.text();
  expect(text).toBe(`${GUEST_FORBIDDEN_TEXT}\n`);
  expect(text).not.toContain("@");
  expect(res.headers.get("cache-control")).toBe("no-store");
}

describe("guest hosts: parsing", () => {
  it("parses <product>-<part>-pr-<n>-share", () => {
    expect(parseHost(HOST)).toEqual({ kind: "share", product: "numu-know", part: "web", key: "numu-know-web", pr: 58 });
  });
});

describe("guest hosts: a valid share", () => {
  it("forwards to the same tagged revision as the owner host, with one hop assertion", async () => {
    const { e } = await setup();
    const { res, origin } = await guest(HOST, e, { path: "/a?b=1", headers: { "x-globalhost-share": "v1.forged.1.x", cookie: "CF_Authorization=t; app=1" } });
    expect(res.status).toBe(200);
    expect(origin).toHaveLength(1);
    expect(origin[0]!.url).toBe(`https://${ORIGIN}/a?b=1`);
    const h = new Headers(origin[0]!.init.headers);
    expect(h.get("cf-access-jwt-assertion")).toBe(guestJwt());
    expect(h.get("cookie")).toBe("app=1");
    expect(h.get("x-forwarded-host")).toBe(HOST);
    const hop = h.get("x-globalhost-share")!;
    const [v, email, exp, sig, ...rest] = hop.split(".");
    expect(rest).toEqual([]);
    expect(v).toBe("v1");
    expect(Buffer.from(email!, "base64url").toString()).toBe(GUEST);
    expect(Number(exp)).toBe(NOW + 60);
    expect(sig).toMatch(/^[A-Za-z0-9_-]{86}$/);
    expect(verifyHop(shareHopMessage(ORIGIN, GUEST, NOW + 60), Buffer.from(sig!, "base64url"))).toBe(true);
    expect(shareHopMessage(ORIGIN, GUEST, NOW + 60)).toBe(`globalhost-share-hop:v1\n${ORIGIN}\n${GUEST}\n${NOW + 60}`);
    // The assertion is for this origin only.
    expect(verifyHop(shareHopMessage(`pr-58---${API_BASE}`, GUEST, NOW + 60), Buffer.from(sig!, "base64url"))).toBe(false);
  });

  it("serves the record's other host on its own origin", async () => {
    const { e } = await setup();
    const { res, origin } = await guest(API_HOST, e);
    expect(res.status).toBe(200);
    expect(origin[0]!.url).toBe(`https://pr-58---${API_BASE}/`);
  });

  it("lowercases the JWT's email", async () => {
    const { e } = await setup();
    const { res, origin } = await guest(HOST, e, { token: guestJwt({ email: "Guest@Example.COM" }) });
    expect(res.status).toBe(200);
    const hop = new Headers(origin[0]!.init.headers).get("x-globalhost-share")!;
    expect(Buffer.from(hop.split(".")[1]!, "base64url").toString()).toBe(GUEST);
  });

  it("works through the default export", async () => {
    expect(typeof worker.fetch).toBe("function");
    expect(typeof worker.scheduled).toBe("function");
  });
});

describe("guest hosts: the Access JWT", () => {
  it.each([
    ["missing", null],
    ["signed by another key", guestJwt({}, { key: stranger.priv })],
    ["the owner application's aud", guestJwt({ aud: [OWNER_AUD] })],
    ["a string owner aud", guestJwt({ aud: OWNER_AUD })],
    ["expired past skew", guestJwt({ exp: NOW - 61 })],
    ["not yet valid", guestJwt({ nbf: NOW + 61 })],
    ["another issuer", guestJwt({ iss: "https://evil.cloudflareaccess.com" })],
    ["an unknown kid", guestJwt({}, { kid: "other" })],
    ["alg none", guestJwt({}, { alg: "none" })],
    ["no email", guestJwt({ email: undefined })],
    ["a non-plain email", guestJwt({ email: "Guest <guest@example.com>" })],
    ["garbage", "not.a.jwt"],
  ])("refuses a JWT that is %s", async (_n, token) => {
    const { e } = await setup();
    const { res, origin } = await guest(HOST, e, { token });
    await expectForbidden(res);
    expect(origin).toHaveLength(0);
  });

  it("allows the usual 60 s clock skew on exp", async () => {
    const { e } = await setup();
    expect((await guest(HOST, e, { token: guestJwt({ exp: NOW - 30 }) })).res.status).toBe(200);
  });

  it("takes the email from the JWT, never from a header", async () => {
    const { e } = await setup();
    const { res } = await guest(HOST, e, { token: guestJwt({ email: "mallory@example.com" }), headers: { "cf-access-authenticated-user-email": GUEST } });
    await expectForbidden(res);
  });
});

describe("guest hosts: the share record", () => {
  it("403s with no record", async () => {
    const kv = new FakeKv();
    await expectForbidden((await guest(HOST, env(kv))).res);
  });

  it("403s a guest of PR 58 asking for PR 59", async () => {
    const { e } = await setup();
    await expectForbidden((await guest(HOST_59, e)).res);
  });

  it("403s a record stored under another host's key", async () => {
    const kv = new FakeKv();
    const r = await passkey.share();
    await kv.putRecord(r, HOST_59);
    await expectForbidden((await guest(HOST_59, env(kv))).res);
  });

  it("403s a record stored under another email's key", async () => {
    const kv = new FakeKv();
    const r = await passkey.share({ email: "other@example.com" });
    await kv.putRecord(r, HOST, GUEST);
    await expectForbidden((await guest(HOST, env(kv))).res);
  });

  it("403s a tampered record (longer expiry, unsigned, wrong passkey, stale epoch, ship-signed)", async () => {
    const r = await passkey.share();
    const cases = [
      { ...r, exp: r.exp + 86_400 },
      { ...r, assertion: { ...r.assertion, signature: "AAAA" } },
      await new SoftPasskey().share(),
      await passkey.share({ epoch: 2 }),
      await passkey.share({ iat: NOW, exp: NOW + 30 * 86_400 + 1 }),
      await passkey.share({}, { origin: "https://mcp.globalhost.ai" }),
      await passkey.share({}, { flags: 0x01 }),
    ];
    for (const bad of cases) {
      resetCaches();
      const kv = new FakeKv();
      await kv.putRecord(bad as typeof r, HOST);
      await expectForbidden((await guest(HOST, env(kv))).res);
    }
    const kv = new FakeKv();
    await kv.put(`v1:${HOST}:${GUEST}`, "{not json");
    await expectForbidden((await guest(HOST, env(kv))).res);
  });

  it("caches a verified share for 60 s, then re-reads KV", async () => {
    const { e, kv } = await setup();
    expect((await guest(HOST, e)).res.status).toBe(200);
    expect(kv.gets).toBe(1);
    kv.data.clear(); // revoked
    expect((await guest(HOST, e, { offset: 59 })).res.status).toBe(200);
    expect(kv.gets).toBe(1);
    await expectForbidden((await guest(HOST, e, { offset: 60 })).res);
    expect(kv.gets).toBe(2);
  });

  it("never caches past the record's expiry", async () => {
    const kv = new FakeKv();
    const r = await passkey.share({ exp: NOW + 30 });
    await kv.putAll(r);
    expect((await guest(HOST, env(kv))).res.status).toBe(200);
    await expectForbidden((await guest(HOST, env(kv), { offset: 30 })).res);
  });

  it("403s when KV fails", async () => {
    const { e, kv } = await setup();
    kv.failGet = true;
    await expectForbidden((await guest(HOST, e)).res);
  });

  it("404s a shared host whose service isn't in the map, after authorizing", async () => {
    const { kv } = await setup();
    const e = env(kv, { PREVIEW_SERVICES: JSON.stringify({ "numu-know-api": API_BASE }) });
    expect((await guest(HOST, e)).res.status).toBe(404);
    expect((await guest(HOST, e, { token: null })).res.status).toBe(403);
  });
});

describe("guest hosts: fail closed on missing bindings", () => {
  it.each([
    ["SHARES", { SHARES: undefined }],
    ["SHARE_HOP_KEY", { SHARE_HOP_KEY: undefined }],
    ["a malformed SHARE_HOP_KEY", { SHARE_HOP_KEY: Buffer.from("not a key").toString("base64") }],
    ["GUEST_ACCESS_AUD", { GUEST_ACCESS_AUD: undefined }],
    ["ACCESS_TEAM_DOMAIN", { ACCESS_TEAM_DOMAIN: undefined }],
    ["a team domain that isn't Access's", { ACCESS_TEAM_DOMAIN: "evil.example.com" }],
    ["SHARE_EPOCH", { SHARE_EPOCH: undefined }],
    ["a malformed SHARE_EPOCH", { SHARE_EPOCH: "3.0" }],
    ["SHIP_PASSKEYS", { SHIP_PASSKEYS: undefined }],
    ["an empty SHIP_PASSKEYS", { SHIP_PASSKEYS: "[]" }],
    ["a malformed SHIP_PASSKEYS", { SHIP_PASSKEYS: '[{"id":"x"}]' }],
    ["PREVIEW_REPOS", { PREVIEW_REPOS: undefined }],
  ] as Array<[string, Partial<Env>]>)("403s every guest host without %s, and owner hosts still route", async (_n, over) => {
    const { kv } = await setup();
    const e = { ...env(kv), ...over };
    await expectForbidden((await guest(HOST, e)).res);
    const f = fakeFetch();
    const owner = await handle(new Request("https://numu-know-web-pr-58.globalhost.ai/"), e, f.fetch, at());
    expect(owner.status).toBe(200);
    expect(f.calls.map((c) => c.url)).toEqual([`https://${ORIGIN}/`]);
  });

  it("403s when the product's repo doesn't match the record's", async () => {
    const { kv } = await setup();
    await expectForbidden((await guest(HOST, env(kv, { PREVIEW_REPOS: JSON.stringify({ "numu-know": "someone/else" }) }))).res);
  });
});

describe("owner hosts are unchanged", () => {
  it("forwards without checking or adding a hop assertion, and strips a client's", async () => {
    const { e } = await setup();
    const f = fakeFetch();
    const res = await handle(
      new Request("https://numu-know-web-pr-58.globalhost.ai/", { headers: { "cf-access-jwt-assertion": "owner.jwt.x", "x-globalhost-share": "v1.a.1.b" } }),
      e,
      f.fetch,
      at(),
    );
    expect(res.status).toBe(200);
    expect(f.calls).toHaveLength(1);
    const h = new Headers(f.calls[0]!.init.headers);
    expect(h.get("x-globalhost-share")).toBeNull();
    expect(h.get("cf-access-jwt-assertion")).toBe("owner.jwt.x");
  });
});

// ---- the evaluator ------------------------------------------------------------------------------------------------------

async function evaluator(e: Env, token: string | undefined, opts: { method?: string; path?: string; body?: string } = {}) {
  const f = fakeFetch();
  const init: RequestInit = { method: opts.method ?? "POST" };
  if (init.method === "POST") init.body = opts.body ?? JSON.stringify({ token });
  const res = await handle(new Request(`https://${EVAL_HOST}${opts.path ?? "/"}`, init), e, f.fetch, at());
  return { res, calls: f.calls };
}

async function evalKeys(e: Env): Promise<{ n: string; e: string; kid: string }> {
  const { res } = await evaluator(e, undefined, { method: "GET", path: "/keys" });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { keys: Array<Record<string, string>> };
  expect(body.keys).toHaveLength(1);
  const k = body.keys[0]!;
  expect(k).toMatchObject({ kty: "RSA", alg: "RS256", use: "sig" });
  expect(Object.keys(k).sort()).toEqual(["alg", "e", "kid", "kty", "n", "use"]); // no private parts
  return k as { n: string; e: string; kid: string };
}

async function decision(e: Env, token: string): Promise<boolean> {
  const { res } = await evaluator(e, token);
  expect(res.status).toBe(200);
  const body = (await res.json()) as { token: string };
  const keys = await evalKeys(e);
  const v = verifyRs256(body.token, keys)!;
  expect(v).not.toBeNull();
  expect(v.header).toMatchObject({ alg: "RS256", kid: keys.kid });
  expect(v.claims.nonce).toBe("n0nce-123");
  expect(v.claims.iat).toBe(NOW);
  expect(v.claims.exp).toBe(NOW + 60);
  expect(Object.keys(v.claims).sort()).toEqual(["exp", "iat", "nonce", "success"]);
  return v.claims.success as boolean;
}

describe("External Evaluation", () => {
  it("publishes the public key with a stable thumbprint kid", async () => {
    const { e } = await setup();
    const a = await evalKeys(e);
    resetCaches();
    expect((await evalKeys(e)).kid).toBe(a.kid);
    expect(a.kid).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("login call: allows an email with at least one verified share", async () => {
    const { e } = await setup();
    expect(await decision(e, evalToken({ request_url: "*-share.globalhost.ai/" }))).toBe(true);
    expect(await decision(e, evalToken({ request_url: "https://*-share.globalhost.ai/" }))).toBe(true);
  });

  it("login call: refuses a stranger, an index of unverifiable hosts, and no index", async () => {
    const { e, kv } = await setup();
    expect(await decision(e, evalToken({ request_url: "*-share.globalhost.ai/", identity: { email: "stranger@example.com" } }))).toBe(false);
    await kv.put("e1:liar@example.com", JSON.stringify([HOST]));
    expect(await decision(e, evalToken({ request_url: "*-share.globalhost.ai/", identity: { email: "liar@example.com" } }))).toBe(false);
    const tampered = { ...(await passkey.share({ email: "t@example.com" })), exp: NOW + 6 * 86_400 };
    await kv.putAll(tampered);
    expect(await decision(e, evalToken({ request_url: "*-share.globalhost.ai/", identity: { email: "t@example.com" } }))).toBe(false);
    kv.data.delete(`e1:${GUEST}`);
    expect(await decision(e, evalToken({ request_url: "*-share.globalhost.ai/" }))).toBe(false);
  });

  it("host call: allows that exact host only", async () => {
    const { e } = await setup();
    expect(await decision(e, evalToken({ request_url: `${HOST}/` }))).toBe(true);
    expect(await decision(e, evalToken({ request_url: `https://${API_HOST}/x?y` }))).toBe(true);
    expect(await decision(e, evalToken({ request_url: `${HOST_59}/` }))).toBe(false);
    expect(await decision(e, evalToken({ request_url: `${HOST}/`, identity: { email: "stranger@example.com" } }))).toBe(false);
  });

  it("refuses unrelated hosts and missing claims", async () => {
    const { e } = await setup();
    for (const u of ["numu-know-web-pr-58.globalhost.ai/", "mcp.globalhost.ai/", "*.globalhost.ai/", "evil.com/", "", 7])
      expect(await decision(e, evalToken({ request_url: u })), String(u)).toBe(false);
    expect(await decision(e, evalToken({ request_url: undefined }))).toBe(false);
    expect(await decision(e, evalToken({ identity: undefined }))).toBe(false);
    expect(await decision(e, evalToken({ identity: { email: 5 } }))).toBe(false);
  });

  it("refuses a call for the owner application's aud", async () => {
    const { e } = await setup();
    expect(await decision(e, evalToken({ aud: [OWNER_AUD] }))).toBe(false);
  });

  it("answers false when guest bindings are missing", async () => {
    const { kv } = await setup();
    for (const over of [{ SHARES: undefined }, { SHARE_EPOCH: undefined }, { SHIP_PASSKEYS: undefined }, { PREVIEW_REPOS: undefined }, { GUEST_ACCESS_AUD: undefined }, { SHARE_EPOCH: "4" }]) {
      resetCaches();
      expect(await decision({ ...env(kv), ...over }, evalToken())).toBe(false);
    }
  });

  it("refuses unverifiable calls with no token", async () => {
    const { e } = await setup();
    for (const t of [evalToken({}, { key: stranger.priv }), evalToken({ exp: NOW - 61 }), evalToken({ nonce: undefined }), "x.y.z"]) {
      const { res } = await evaluator(e, t);
      expect(res.status).toBe(400);
    }
    expect((await evaluator(e, undefined, { body: "nope" })).res.status).toBe(400);
    expect((await evaluator(e, undefined, { body: JSON.stringify({ token: "x".repeat(20_000) }) })).res.status).toBe(400);
    expect((await evaluator(env(new FakeKv(), { ACCESS_TEAM_DOMAIN: undefined }), evalToken())).res.status).toBe(400);
  });

  it("503s without its signing key, and only serves GET /keys and POST /", async () => {
    const { kv, e } = await setup();
    expect((await evaluator(env(kv, { EVAL_SIGNING_KEY: undefined }), evalToken())).res.status).toBe(503);
    expect((await evaluator(env(kv, { EVAL_SIGNING_KEY: '{"kty":"RSA"}' }), undefined, { method: "GET", path: "/keys" })).res.status).toBe(503);
    expect((await evaluator(e, undefined, { method: "GET", path: "/" })).res.status).toBe(405);
    expect((await evaluator(e, undefined, { method: "POST", path: "/keys" })).res.status).toBe(405);
    expect((await evaluator(e, undefined, { method: "GET", path: "/other" })).res.status).toBe(404);
  });

  it("uses a private JWK with extra members", async () => {
    const { kv } = await setup();
    const withExtras = JSON.stringify({ ...JSON.parse(EVAL_KEY), kid: "mine", use: "sig", key_ops: ["sign"] });
    expect(await decision(env(kv, { EVAL_SIGNING_KEY: withExtras }), evalToken())).toBe(true);
  });
});

// ---- the cron -----------------------------------------------------------------------------------------------------------

type Route = (url: string, init: RequestInit) => Response | Promise<Response>;

function cronFetch(over: { probe?: Route; users?: Route; seats?: Route } = {}) {
  return fakeFetch((url, init) => {
    if (url.includes(".run.app/")) return over.probe ? over.probe(url, init) : new Response("ok");
    if (url.includes("/access/users")) return over.users ? over.users(url, init) : new Response("{}", { status: 500 });
    if (url.includes("/access/seats")) return over.seats ? over.seats(url, init) : new Response(JSON.stringify({ success: true, result: [] }));
    return new Response("unexpected", { status: 599 });
  });
}

describe("cron: record cleanup", () => {
  it("deletes records only on a 404 from the tag's guard health path", async () => {
    const kv = new FakeKv();
    const r58 = await passkey.share();
    await kv.putAll(r58);
    const r59 = await passkey.share({ pr: 59, hosts: [HOST_59], email: "b@example.com" });
    await kv.putAll(r59);
    const f = cronFetch({ probe: (url) => new Response("", { status: url.startsWith(`https://pr-59---`) ? 404 : 200 }) });
    const report = await runCleanup(env(kv), f.fetch, NOW);
    expect([...kv.data.keys()].sort()).toEqual([`e1:${GUEST}`, `v1:${API_HOST}:${GUEST}`, `v1:${HOST}:${GUEST}`]);
    expect(report).toMatchObject({ records: 3, gone: 1, kept: 2, deleted: 1, recordsComplete: true, indexesRewritten: 1 });
    expect(f.calls.map((c) => c.url).sort()).toEqual([`https://pr-58---${API_BASE}/__guard/healthz`, `https://${ORIGIN}/__guard/healthz`, `https://pr-59---${BASE}/__guard/healthz`].sort());
  });

  it("keeps records on any other answer or a network error, and uses GUARD_HEALTH_PATH", async () => {
    for (const probe of [() => new Response("", { status: 500 }), () => new Response("", { status: 403 }), () => new Response("", { status: 302 }), () => Promise.reject(new Error("down"))] as Route[]) {
      resetCaches();
      const kv = new FakeKv();
      await kv.putAll(await passkey.share());
      const f = cronFetch({ probe });
      const report = await runCleanup(env(kv, { GUARD_HEALTH_PATH: "/healthz" }), f.fetch, NOW);
      expect(report.deleted).toBe(0);
      expect(kv.data.size).toBe(3);
      expect(f.calls[0]!.url.endsWith("/healthz")).toBe(true);
      expect(f.calls[0]!.url.endsWith("/__guard/healthz")).toBe(false);
    }
  });

  it("deletes records that can never verify: expired, over-long, another PR's host, mis-keyed, malformed", async () => {
    const kv = new FakeKv();
    const good = await passkey.share({ email: "good@example.com" });
    await kv.putAll(good);
    await kv.putRecord(await passkey.share({ email: "x@example.com", iat: NOW - 4 * 86_400, exp: NOW - 1 })); // expired
    await kv.putRecord(await passkey.share({ email: "l@example.com", iat: NOW, exp: NOW + 30 * 86_400 + 1 })); // too-long
    await kv.putRecord(await passkey.share({ email: "p@example.com", hosts: ["numu-know-web-pr-57-share.globalhost.ai", HOST] }), HOST); // host-wrong-pr
    await kv.putRecord(await passkey.share({ email: "m@example.com" }), HOST, "other@example.com"); // key email ≠ record
    await kv.putRecord(await passkey.share({ email: "h@example.com" }), HOST_59); // key host ≠ record
    await kv.put("v1:junk", "x");
    await kv.put(`v1:${HOST}:Upper@Example.com`, "x");
    await kv.put(`v1:${HOST}:j@example.com`, "{not json");
    await kv.put("e1:t@example.com", JSON.stringify([HOST]));
    await kv.put("e1:empty@example.com", "not json");
    const report = await runCleanup(env(kv), cronFetch().fetch, NOW);
    expect([...kv.data.keys()].sort()).toEqual([`e1:good@example.com`, `v1:${API_HOST}:good@example.com`, `v1:${HOST}:good@example.com`]);
    expect(report.invalid).toBe(8);
    expect(report.unverified).toBe(0);
    expect(report.indexesRewritten).toBe(2);
  });

  it("keeps records that fail only for config-dependent reasons (M1), and deletes on a raised epoch only", async () => {
    const typo = { ...passkey.config, jwk: { ...passkey.config.jwk, x: new SoftPasskey().config.jwk.x } };
    const cases: Array<[string, Partial<Env>]> = [
      ["passkey x/y typo (bad-signature)", { SHIP_PASSKEYS: JSON.stringify([typo]) }],
      ["wrong credential id (unknown-credential)", { SHIP_PASSKEYS: JSON.stringify([new SoftPasskey().config]) }],
      ["product missing from PREVIEW_REPOS (host-wrong-repo)", { PREVIEW_REPOS: JSON.stringify({ related: "anlinguist/related" }) }],
      ["a lowered epoch (stale-epoch, record newer)", { SHARE_EPOCH: "2" }],
    ];
    for (const [name, over] of cases) {
      resetCaches();
      const kv = new FakeKv();
      await kv.putAll(await passkey.share());
      const report = await runCleanup(env(kv, over), cronFetch().fetch, NOW);
      expect(kv.data.size, name).toBe(3);
      expect(report.unverified, name).toBe(2);
      expect(report.deleted, name).toBe(0);
      // The router still refuses them.
      resetCaches();
      await expectForbidden((await guest(HOST, env(kv, over))).res);
    }
    // A share whose iat is ahead of a skewed clock is kept too.
    resetCaches();
    const kv = new FakeKv();
    await kv.putAll(await passkey.share({ iat: NOW + 600, exp: NOW + 86_400 }));
    expect((await runCleanup(env(kv), cronFetch().fetch, NOW)).deleted).toBe(0);
  });

  it("trips the circuit breaker when more than half the probed tags 404", async () => {
    const kv = new FakeKv();
    await kv.putAll(await passkey.share({ hosts: [HOST], email: "a@example.com" }));
    await kv.putAll(await passkey.share({ pr: 59, hosts: [HOST_59], email: "b@example.com" }));
    await kv.putAll(await passkey.share({ pr: 60, hosts: ["numu-know-web-pr-60-share.globalhost.ai"], email: "c@example.com" }));
    const all404 = cronFetch({ probe: () => new Response("", { status: 404 }) });
    const report = await runCleanup(env(kv), all404.fetch, NOW);
    expect(report).toMatchObject({ breaker: true, gone: 0, deleted: 0, kept: 3 });
    expect(kv.data.size).toBe(6);
    // One of three gone: a normal closed PR, deleted.
    resetCaches();
    const one = cronFetch({ probe: (url) => new Response("", { status: url.startsWith("https://pr-60---") ? 404 : 200 }) });
    const r2 = await runCleanup(env(kv), one.fetch, NOW);
    expect(r2).toMatchObject({ breaker: false, gone: 1 });
    expect(kv.data.has("e1:c@example.com")).toBe(false);
  });

  it("drops only hosts whose record is gone from an index, and never overwrites a host added meanwhile (L2)", async () => {
    class RacyKv extends FakeKv {
      puts = 0;
      raced = false;
      override async get(key: string): Promise<string | null> {
        const v = await super.get(key);
        if (key === `e1:${GUEST}` && !this.raced) {
          // The MCP Worker merges a new host right after the cron's first read.
          this.raced = true;
          this.data.set(key, { value: JSON.stringify([HOST, API_HOST, HOST_59]) });
        }
        return v;
      }
      override async put(key: string, value: string, options?: { expiration?: number }): Promise<void> {
        this.puts++;
        return super.put(key, value, options);
      }
    }
    const kv = new RacyKv();
    const r = await passkey.share({ hosts: [HOST] });
    await kv.putRecord(r);
    await kv.put(`e1:${GUEST}`, JSON.stringify([HOST, API_HOST])); // API_HOST has no record
    kv.puts = 0;
    await runCleanup(env(kv), cronFetch().fetch, NOW);
    expect(JSON.parse(kv.data.get(`e1:${GUEST}`)!.value)).toEqual([HOST, HOST_59]);
    // Nothing to drop: no write at all.
    resetCaches();
    const quiet = new RacyKv();
    quiet.raced = true;
    await quiet.putAll(await passkey.share());
    quiet.puts = 0;
    await runCleanup(env(quiet), cronFetch().fetch, NOW);
    expect(quiet.puts).toBe(0);
  });

  it("keeps a dropped host whose record appears between the cron's check and its index write (review L2)", async () => {
    const appearing = await passkey.share({ hosts: [API_HOST], email: GUEST });
    class AppearingKv extends FakeKv {
      checked = false;
      override async get(key: string): Promise<string | null> {
        const v = await super.get(key);
        if (key === `v1:${API_HOST}:${GUEST}` && !this.checked) {
          // The MCP Worker writes a new share's record right after the cron saw none (its merge comes next).
          this.checked = true;
          this.data.set(key, { value: JSON.stringify(appearing) });
        }
        return v;
      }
    }
    const kv = new AppearingKv();
    await kv.putRecord(await passkey.share({ hosts: [HOST] }));
    await kv.put(`e1:${GUEST}`, JSON.stringify([HOST, API_HOST]));
    await runCleanup(env(kv), cronFetch().fetch, NOW);
    expect(JSON.parse(kv.data.get(`e1:${GUEST}`)!.value)).toEqual([HOST, API_HOST]);
  });

  it("deletes every record when the epoch is raised", async () => {
    const kv = new FakeKv();
    await kv.putAll(await passkey.share());
    await runCleanup(env(kv, { SHARE_EPOCH: "4" }), cronFetch().fetch, NOW);
    expect(kv.data.size).toBe(0);
  });

  it("deletes nothing without the full verification config", async () => {
    for (const over of [{ SHIP_PASSKEYS: undefined }, { SHARE_EPOCH: undefined }, { PREVIEW_REPOS: "{}" }, { SHARES: undefined }]) {
      resetCaches();
      const kv = new FakeKv();
      await kv.putAll(await passkey.share());
      const f = cronFetch();
      const report = await runCleanup({ ...env(kv), ...over, SEAT_TOKEN: "t", OWNER_EMAILS: JSON.stringify([OWNER]), ACCOUNT_ID: ACCOUNT }, f.fetch, NOW);
      expect(report.skipped).toBe("no-config");
      expect(kv.data.size).toBe(3);
      expect(f.calls).toHaveLength(0);
    }
  });

  it("pages through KV listings", async () => {
    const kv = new FakeKv();
    kv.pageSize = 1;
    await kv.putAll(await passkey.share());
    await kv.putAll(await passkey.share({ email: "b@example.com" }));
    const report = await runCleanup(env(kv), cronFetch().fetch, NOW);
    expect(report).toMatchObject({ records: 4, kept: 4, indexes: 2, recordsComplete: true });
  });
});

// ---- seat cleanup -----------------------------------------------------------------------------------------------------

const user = (email: string, seat_uid: string, seated = true) => ({ id: seat_uid, email, seat_uid, access_seat: seated, gateway_seat: false });

function usersRoute(pages: unknown[][], total?: number, opts: { success?: boolean; status?: number } = {}): Route {
  const all = pages.flat();
  return (url) => {
    const page = Number(new URL(url).searchParams.get("page"));
    const result = pages[page - 1] ?? [];
    return new Response(JSON.stringify({ success: opts.success ?? true, result, result_info: { page, per_page: 100, count: result.length, total_count: total ?? all.length } }), {
      status: opts.status ?? 200,
    });
  };
}

async function seatSetup(extra: Partial<Env> = {}) {
  const kv = new FakeKv();
  await kv.putAll(await passkey.share()); // GUEST has a verified share
  await kv.putAll({ ...(await passkey.share({ email: "unsigned@example.com" })), exp: NOW + 5 * 86_400 }); // fails the check
  const e = env(kv, { SEAT_TOKEN: "seat-token", ACCOUNT_ID: ACCOUNT, OWNER_EMAILS: JSON.stringify([OWNER]), KEEP_EMAILS: JSON.stringify(["Friend@Example.com"]), ...extra });
  return { kv, e };
}

const USERS = [
  user("Owner@Example.com", "s-owner"),
  user("friend@example.com", "s-friend"),
  user("GUEST@example.com", "s-guest"),
  user("unsigned@example.com", "s-unsigned"),
  user("stranger@example.com", "s-stranger"),
  user("gone@example.com", "s-gone", false),
];

describe("cron: seat cleanup", () => {
  it("dry-run (the default) frees nothing and reports counts", async () => {
    const { e } = await seatSetup();
    const f = cronFetch({ users: usersRoute([USERS]) });
    const report = await runCleanup(e, f.fetch, NOW);
    expect(report.seats).toEqual({ status: "dry-run", users: 6, seated: 5, candidates: 2, freed: 0 });
    expect(f.calls.some((c) => c.url.includes("/access/seats"))).toBe(false);
    const auth = new Headers(f.calls.find((c) => c.url.includes("/access/users"))!.init.headers).get("authorization");
    expect(auth).toBe("Bearer seat-token");
  });

  it("apply frees only seated users who aren't owner or kept and have no verified share, case-insensitively", async () => {
    const { e } = await seatSetup({ SEAT_CLEANUP: "apply" });
    const f = cronFetch({ users: usersRoute([USERS.slice(0, 3), USERS.slice(3)]) });
    const report = await runCleanup(e, f.fetch, NOW);
    expect(report.seats).toMatchObject({ status: "applied", freed: 2 });
    const patch = f.calls.find((c) => c.url.includes("/access/seats"))!;
    expect(patch.url).toBe(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/access/seats`);
    expect(patch.init.method).toBe("PATCH");
    expect(JSON.parse(patch.init.body as string)).toEqual([
      { seat_uid: "s-unsigned", access_seat: false, gateway_seat: false },
      { seat_uid: "s-stranger", access_seat: false, gateway_seat: false },
    ]);
  });

  it("never frees an owner or kept email, even with no share and odd case", async () => {
    const { e } = await seatSetup({ SEAT_CLEANUP: "apply", OWNER_EMAILS: JSON.stringify(["OWNER@example.COM"]), KEEP_EMAILS: JSON.stringify([" friend@EXAMPLE.com "]) });
    const f = cronFetch({ users: usersRoute([[user("owner@example.com", "s-o"), user("FRIEND@example.com", "s-f")]]) });
    const report = await runCleanup(e, f.fetch, NOW);
    expect(report.seats).toMatchObject({ status: "applied", freed: 0 });
    expect(f.calls.some((c) => c.url.includes("/access/seats"))).toBe(false);
  });

  it.each([
    ["the users call fails", usersRoute([USERS], undefined, { status: 500 })],
    ["the API says success: false", usersRoute([USERS], undefined, { success: false })],
    ["a page is missing (partial listing)", usersRoute([USERS.slice(0, 3)], 6)],
    ["the total changes between pages", ((n = 0) => (url: string) => usersRoute([USERS.slice(0, 3), USERS.slice(3)], 6 + n++)(url, {}))()],
    ["no owner is among the users", usersRoute([USERS.slice(1)])],
    ["a candidate has no seat_uid", usersRoute([[USERS[0], { email: "x@example.com", access_seat: true }]])],
    ["a user has no email", usersRoute([[USERS[0], { seat_uid: "s", access_seat: true }]])],
    ["the response is not JSON", () => new Response("<html>")],
  ] as Array<[string, Route]>)("skips the seat step when %s", async (_n, users) => {
    const { e } = await seatSetup({ SEAT_CLEANUP: "apply" });
    const f = cronFetch({ users });
    const report = await runCleanup(e, f.fetch, NOW);
    expect(report.seats.status).toBe("skipped");
    expect(f.calls.some((c) => c.url.includes("/access/seats"))).toBe(false);
  });

  it.each([
    ["OWNER_EMAILS is missing", { OWNER_EMAILS: undefined }],
    ["OWNER_EMAILS is empty", { OWNER_EMAILS: "[]" }],
    ["KEEP_EMAILS is malformed", { KEEP_EMAILS: "friend@example.com" }],
    ["ACCOUNT_ID is malformed", { ACCOUNT_ID: "../x" }],
  ] as Array<[string, Partial<Env>]>)("skips the seat step without calling the API when %s", async (_n, over) => {
    const { e } = await seatSetup({ SEAT_CLEANUP: "apply", ...over });
    const f = cronFetch({ users: usersRoute([USERS]) });
    const report = await runCleanup(e, f.fetch, NOW);
    expect(report.seats.status).toBe("skipped");
    expect(f.calls.some((c) => c.url.includes("api.cloudflare.com"))).toBe(false);
  });

  it("skips the seat step when the KV listing is partial or fails", async () => {
    for (const breakIt of [(kv: FakeKv) => (kv.failList = true), (kv: FakeKv) => ((kv.pageSize = 1), (kv.brokenCursor = true))]) {
      resetCaches();
      const { e, kv } = await seatSetup({ SEAT_CLEANUP: "apply" });
      breakIt(kv);
      const f = cronFetch({ users: usersRoute([USERS]) });
      const report = await runCleanup(e, f.fetch, NOW);
      expect(report.recordsComplete).toBe(false);
      expect(report.seats.status).toBe("skipped");
      expect(f.calls.some((c) => c.url.includes("api.cloudflare.com"))).toBe(false);
    }
  });

  it("does nothing with seats without SEAT_TOKEN", async () => {
    const { e } = await seatSetup({ SEAT_TOKEN: undefined });
    const f = cronFetch({ users: usersRoute([USERS]) });
    expect((await runCleanup(e, f.fetch, NOW)).seats.status).toBe("no-token");
    expect(f.calls.some((c) => c.url.includes("api.cloudflare.com"))).toBe(false);
  });

  it("reports a failed PATCH", async () => {
    const { e } = await seatSetup({ SEAT_CLEANUP: "apply" });
    const f = cronFetch({ users: usersRoute([USERS]), seats: () => new Response(JSON.stringify({ success: false }), { status: 403 }) });
    expect((await runCleanup(e, f.fetch, NOW)).seats).toMatchObject({ status: "failed", freed: 0 });
  });

  it("logs counts only: no emails or tokens", async () => {
    const { e } = await seatSetup();
    const lines: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => void lines.push(a.map(String).join(" "));
    try {
      await runCleanup(e, cronFetch({ users: usersRoute([USERS]) }).fetch, NOW);
    } finally {
      console.log = orig;
    }
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toMatch(/@|seat-token|s-stranger/);
    expect(TEAM).toBeTruthy();
  });
});

describe("review fixes", () => {
  const KELVIN = "Kelly@example.com"; // String#toLowerCase turns U+212A into "k"

  it("refuses a non-ASCII JWT email instead of folding it (L1)", async () => {
    const kv = new FakeKv();
    await kv.putAll(await passkey.share({ email: "kelly@example.com" }));
    await expectForbidden((await guest(HOST, env(kv), { token: guestJwt({ email: KELVIN }) })).res);
    expect((await guest(HOST, env(kv), { token: guestJwt({ email: "KELLY@example.com" }) })).res.status).toBe(200);
  });

  it("refuses a non-ASCII evaluator email (L1)", async () => {
    const kv = new FakeKv();
    await kv.putAll(await passkey.share({ email: "kelly@example.com" }));
    expect(await decision(env(kv), evalToken({ identity: { email: KELVIN } }))).toBe(false);
    expect(await decision(env(kv), evalToken({ identity: { email: "Kelly@example.com" } }))).toBe(true);
  });

  it("allows a shared guest with the exact claim set Access sends (no iss), at both steps", async () => {
    const kv = new FakeKv();
    await kv.putAll(await passkey.share({ email: "kelly@example.com" }));
    // The shape the stage-1 probe logged: iat, exp, identity, nonce, aud, request_url. No iss.
    expect(await decision(env(kv), evalToken({ iss: undefined, identity: { email: "kelly@example.com" } }))).toBe(true);
  });

  it("checks the evaluator call's issuer (L3)", async () => {
    const { e } = await setup();
    expect((await evaluator(e, evalToken({ iss: "https://evil.cloudflareaccess.com" }))).res.status).toBe(400);
    // Access's evaluation tokens carry no `iss` at all (ADR-0026 §2 gate results): that must still be answered.
    expect((await evaluator(e, evalToken({ iss: undefined }))).res.status).toBe(200);
  });

  it("drops cached verdicts when the passkeys change (L4)", async () => {
    const { kv } = await setup();
    expect((await guest(HOST, env(kv))).res.status).toBe(200);
    await expectForbidden((await guest(HOST, env(kv, { SHIP_PASSKEYS: JSON.stringify([new SoftPasskey().config]) }), { offset: 5 })).res);
  });

  it("waits 10 s after a failed certs fetch before trying again", async () => {
    const { e } = await setup();
    let certs = 0;
    let fail = true;
    const f: FetchLike = async (url) => {
      if (url.includes("/cdn-cgi/access/certs")) {
        certs++;
        if (fail) return new Response("down", { status: 500 });
        return new Response(JSON.stringify({ keys: [{ kty: "RSA", kid: team.kid, ...team.jwk }] }));
      }
      return new Response("ok");
    };
    const req = () => new Request(`https://${HOST}/`, { headers: { "cf-access-jwt-assertion": guestJwt() } });
    expect((await handle(req(), e, f, at(0))).status).toBe(403);
    fail = false;
    expect((await handle(req(), e, f, at(9))).status).toBe(403);
    expect(certs).toBe(1);
    expect((await handle(req(), e, f, at(10))).status).toBe(200);
    expect(certs).toBe(2);
  });
});
