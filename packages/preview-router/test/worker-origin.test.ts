// ADR-0035 decision 5: a part whose previews are Worker Previews. The router is the only check in front of such a
// preview (no guard behind it), and it holds the service token that opens the preview's own Access application.
import { beforeEach, describe, expect, it } from "vitest";
import { GUEST_FORBIDDEN_TEXT, handle, parseHost, parseWorkerMap, resetCaches, workerOriginHostFor, type Env } from "../src/index.js";
import { env, FakeKv, fakeFetch, GUEST_AUD, guestJwt, jwt, NOW, OWNER, OWNER_AUD, passkey, stranger, TEAM } from "./fixtures.js";

beforeEach(() => resetCaches());

const KEY = "numu-know-site";
const BASE = "numu-know-site-preview.acct.workers.dev";
const OK_HOST = "a-preview.b.workers.dev";
const CLIENT_ID = `${"ab".repeat(16)}.access`;
const CLIENT_SECRET = `cfast_${"x".repeat(40)}`;
const HOST = "numu-know-site-pr-58.globalhost.ai";
const SHARE_HOST = "numu-know-site-pr-58-share.globalhost.ai";
const ORIGIN = `pr-58-${BASE}`;

const workers = (over: Record<string, unknown> = {}) => JSON.stringify({ [KEY]: { host: BASE, clientId: CLIENT_ID }, ...over });
const secrets = (over: Record<string, unknown> = {}) => JSON.stringify({ [KEY]: CLIENT_SECRET, ...over });
const workerEnv = (kv?: FakeKv, over: Partial<Env> = {}): Env =>
  env(kv, { PREVIEW_WORKERS: workers(), PREVIEW_WORKER_SECRETS: secrets(), OWNER_ACCESS_AUD: OWNER_AUD, ...over });

const ownerJwt = (over: Record<string, unknown> = {}, opts: Parameters<typeof jwt>[1] = {}) =>
  jwt({ aud: [OWNER_AUD], email: OWNER, exp: NOW + 3600, iat: NOW - 10, nbf: NOW - 10, iss: `https://${TEAM}`, sub: "o1", type: "app", ...over }, opts);

async function get(host: string, e: Env, opts: { token?: string | null; headers?: Record<string, string>; path?: string } = {}) {
  const f = fakeFetch(() => new Response("preview", { headers: [["set-cookie", "CF_Authorization=abc; Path=/"], ["set-cookie", "sid=1; Domain=workers.dev"]] }));
  const headers: Record<string, string> = { ...opts.headers };
  const token = opts.token === undefined ? ownerJwt() : opts.token;
  if (token !== null) headers["cf-access-jwt-assertion"] = token;
  const res = await handle(new Request(`https://${host}${opts.path ?? "/"}`, { headers }), e, f.fetch, () => NOW * 1000);
  return { res, origin: f.calls.filter((c) => !c.url.includes("cloudflareaccess.com")) };
}

describe("Worker previews: the map", () => {
  it("keeps a well-formed entry that has a secret", () => {
    expect([...parseWorkerMap(workers(), secrets())]).toEqual([[KEY, { host: BASE, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }]]);
  });

  it("drops anything else", () => {
    const bad: Array<[string, unknown]> = [
      ["evil-web", { host: "evil.example.com", clientId: CLIENT_ID }],
      ["evil-web", { host: "a.b.workers.dev.evil.com", clientId: CLIENT_ID }],
      ["evil-web", { host: "a.b.workers.dev/x", clientId: CLIENT_ID }],
      ["evil-web", { host: "a.b.workers.dev:8443", clientId: CLIENT_ID }],
      ["evil-web", { host: "a@b.c.workers.dev", clientId: CLIENT_ID }],
      ["evil-web", { host: "x.a.b.workers.dev", clientId: CLIENT_ID }],
      ["evil-web", { host: "A.b.workers.dev", clientId: CLIENT_ID }],
      ["evil-web", { host: "a--b.c.workers.dev", clientId: CLIENT_ID }],
      ["evil-web", { host: `${"a".repeat(45)}-preview.b.workers.dev`, clientId: CLIENT_ID }],
      // Not a preview-only Worker: the token must never go to a name that could be production's.
      ["evil-web", { host: "numu-know-site.acct.workers.dev", clientId: CLIENT_ID }],
      ["evil-web", { host: "preview.acct.workers.dev", clientId: CLIENT_ID }],
      ["evil-web", { host: OK_HOST, clientId: "nope" }],
      ["evil-web", { host: OK_HOST, clientId: `${CLIENT_ID}\r\nx-evil: 1` }],
      ["evil-web", OK_HOST],
      ["evil-web", null],
      ["Evil-web", { host: OK_HOST, clientId: CLIENT_ID }],
      ["__proto__", { host: OK_HOST, clientId: CLIENT_ID }],
    ];
    for (const [key, value] of bad) {
      const raw = `{${JSON.stringify(key)}:${JSON.stringify(value)}}`;
      expect(parseWorkerMap(raw, `{${JSON.stringify(key)}:${JSON.stringify(CLIENT_SECRET)}}`).size, raw).toBe(0);
    }
    // No secret, a malformed one, one that is only inherited, or no secrets at all.
    expect(parseWorkerMap(workers(), "{}").size).toBe(0);
    expect(parseWorkerMap(workers(), secrets({ [KEY]: "short" })).size).toBe(0);
    expect(parseWorkerMap(workers(), secrets({ [KEY]: `${CLIENT_SECRET}\nx` })).size).toBe(0);
    expect(parseWorkerMap(JSON.stringify({ "to-string": { host: BASE, clientId: CLIENT_ID } }), "{}").size).toBe(0);
    expect(parseWorkerMap(workers(), undefined).size).toBe(0);
    expect(parseWorkerMap("[]", secrets()).size).toBe(0);
    expect(parseWorkerMap("not json", secrets()).size).toBe(0);
  });

  it("builds the origin from the PR number and the configured host only", () => {
    const w = { host: BASE, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET };
    expect(workerOriginHostFor(parseHost(HOST)!, w)).toBe(ORIGIN);
    expect(workerOriginHostFor(parseHost(SHARE_HOST)!, w)).toBe(ORIGIN);
    expect(workerOriginHostFor(parseHost("numu-know-site-dev.globalhost.ai")!, w)).toBeNull();
    // The longest name the map accepts still makes a 63-character label.
    const longest = `${"a".repeat(44)}-preview.b.workers.dev`;
    const kept = parseWorkerMap(JSON.stringify({ [KEY]: { host: longest, clientId: CLIENT_ID } }), secrets()).get(KEY)!;
    expect(workerOriginHostFor(parseHost("numu-know-site-pr-1234567.globalhost.ai")!, kept)!.split(".")[0]).toHaveLength(63);
  });
});

describe("Worker previews: the owner host", () => {
  it("forwards with the service token, and nothing else of Access's", async () => {
    const { res, origin } = await get(HOST, workerEnv(), {
      path: "/a/b?c=1",
      headers: {
        "cf-access-client-id": "client-sent",
        "cf-access-client-secret": "client-sent",
        "cf-access-authenticated-user-email": OWNER,
        "cf-access-anything-new": "x",
        cookie: "CF_Authorization=owner-session; theme=dark",
        "x-globalhost-share": "forged",
      },
    });
    expect(res.status).toBe(200);
    expect(origin).toHaveLength(1);
    expect(origin[0]!.url).toBe(`https://${ORIGIN}/a/b?c=1`);
    const h = new Headers(origin[0]!.init.headers);
    expect(h.get("cf-access-client-id")).toBe(CLIENT_ID);
    expect(h.get("cf-access-client-secret")).toBe(CLIENT_SECRET);
    expect([...h.keys()].filter((k) => k.startsWith("cf-access-")).sort()).toEqual(["cf-access-client-id", "cf-access-client-secret"]);
    expect(h.get("cookie")).toBe("theme=dark");
    expect(h.get("x-globalhost-share")).toBeNull();
    expect(h.get("x-forwarded-host")).toBe(HOST);
    // The preview's Access session cookie never reaches the browser; other cookies become host-only.
    const cookies = res.headers.getSetCookie();
    expect(cookies).toHaveLength(1);
    expect(cookies[0]).toMatch(/^sid=1/);
    expect(cookies[0]).not.toMatch(/domain/i);
    expect(res.headers.get("x-robots-tag")).toBe("noindex");
  });

  it("403s, and sends nothing, without a valid JWT of the owner's application", async () => {
    const cases: Array<string | null> = [
      null,
      "garbage",
      ownerJwt({ aud: [GUEST_AUD] }),
      ownerJwt({ exp: NOW - 3600 }),
      ownerJwt({ iss: "https://evil.cloudflareaccess.com" }),
      ownerJwt({}, { key: stranger.priv }),
      ownerJwt({}, { alg: "none" }),
      guestJwt(),
    ];
    for (const token of cases) {
      const { res, origin } = await get(HOST, workerEnv(), { token });
      expect(res.status).toBe(403);
      expect(origin).toEqual([]);
    }
  });

  it("403s when the owner application's AUD or the team domain isn't configured", async () => {
    for (const over of [{ OWNER_ACCESS_AUD: undefined }, { OWNER_ACCESS_AUD: "short" }, { ACCESS_TEAM_DOMAIN: "evil.example.com" }] as Partial<Env>[]) {
      resetCaches();
      const { res, origin } = await get(HOST, workerEnv(undefined, over));
      expect(res.status).toBe(403);
      expect(origin).toEqual([]);
    }
  });

  it("admits the screenshot job's service token, a policy of the owner's application, as the guard does", async () => {
    const { res, origin } = await get(HOST, workerEnv(), { token: ownerJwt({ email: undefined, common_name: "ci.access", type: "app" }) });
    expect(res.status).toBe(200);
    expect(origin).toHaveLength(1);
  });

  it("takes the JWT from the header only, never from a cookie", async () => {
    const { res, origin } = await get(HOST, workerEnv(), { token: null, headers: { cookie: `CF_Authorization=${ownerJwt()}` } });
    expect(res.status).toBe(403);
    expect(origin).toEqual([]);
  });

  it("refuses a WebSocket upgrade, and never passes a 101 back", async () => {
    const { res, origin } = await get(HOST, workerEnv(), { headers: { upgrade: "websocket", connection: "Upgrade" } });
    expect(res.status).toBe(501);
    expect(origin).toEqual([]);
    // Even if the origin answered 101 to a plain request, its headers (Access's cookie among them) don't go back.
    const f = fakeFetch(() => Object.defineProperty(new Response(null, { headers: { "set-cookie": "CF_Authorization=abc" } }), "status", { value: 101 }));
    const r = await handle(new Request(`https://${HOST}/`, { headers: { "cf-access-jwt-assertion": ownerJwt() } }), workerEnv(), f.fetch, () => NOW * 1000);
    expect(r.status).toBe(502);
    expect(r.headers.getSetCookie()).toEqual([]);
  });

  it("drops Access's own response cookies whatever their case", async () => {
    const f = fakeFetch(() => new Response("x", { headers: [["set-cookie", "cf_appsession=abc; Path=/"], ["set-cookie", "CF_Binding=abc"]] }));
    const r = await handle(new Request(`https://${HOST}/`, { headers: { "cf-access-jwt-assertion": ownerJwt() } }), workerEnv(), f.fetch, () => NOW * 1000);
    expect(r.status).toBe(200);
    expect(r.headers.getSetCookie()).toEqual([]);
  });

  it("404s a -dev host, an unknown part, and a part listed as both a service and a Worker", async () => {
    expect((await get("numu-know-site-dev.globalhost.ai", workerEnv())).res.status).toBe(404);
    expect((await get("numu-know-other-pr-58.globalhost.ai", workerEnv())).res.status).toBe(404);
    const both = workerEnv(undefined, { PREVIEW_WORKERS: workers({ "numu-know-web": { host: BASE, clientId: CLIENT_ID } }), PREVIEW_WORKER_SECRETS: secrets({ "numu-know-web": CLIENT_SECRET }) });
    const r = await get("numu-know-web-pr-58.globalhost.ai", both);
    expect(r.res.status).toBe(404);
    expect(r.origin).toEqual([]);
  });

  it("leaves Cloud Run parts as they were: no JWT check here, no service token", async () => {
    const { res, origin } = await get("numu-know-web-pr-58.globalhost.ai", workerEnv(), { token: null });
    expect(res.status).toBe(200);
    const h = new Headers(origin[0]!.init.headers);
    expect(origin[0]!.url).toContain("pr-58---");
    expect(h.get("cf-access-client-secret")).toBeNull();
  });

  it("can't be steered to another origin by the request", async () => {
    const { origin } = await get(HOST, workerEnv(), { path: "//evil.example.com/%2e%2e/x", headers: { host: "evil.example.com", "x-forwarded-host": "evil.example.com" } });
    expect(new URL(origin[0]!.url).host).toBe(ORIGIN);
  });
});

describe("Worker previews: the guest host", () => {
  async function shared() {
    const kv = new FakeKv();
    await kv.putAll(await passkey.share({ hosts: [SHARE_HOST] }));
    return workerEnv(kv);
  }

  it("serves a guest with a verified share, with the service token and no hop header", async () => {
    const { res, origin } = await get(SHARE_HOST, await shared(), { token: guestJwt() });
    expect(res.status).toBe(200);
    expect(origin[0]!.url).toBe(`https://${ORIGIN}/`);
    const h = new Headers(origin[0]!.init.headers);
    expect(h.get("cf-access-client-secret")).toBe(CLIENT_SECRET);
    expect(h.get("cf-access-jwt-assertion")).toBeNull();
    expect(h.get("x-globalhost-share")).toBeNull();
  });

  it("403s once the share epoch is raised", async () => {
    const e = { ...(await shared()), SHARE_EPOCH: "4" };
    const { res, origin } = await get(SHARE_HOST, e, { token: guestJwt() });
    expect(res.status).toBe(403);
    expect(origin).toEqual([]);
  });

  it("403s a guest without a share, a guest of another PR, and the owner's JWT", async () => {
    const e = await shared();
    for (const [host, token] of [
      [SHARE_HOST, guestJwt({ email: "other@example.com" })],
      ["numu-know-site-pr-59-share.globalhost.ai", guestJwt()],
      [SHARE_HOST, ownerJwt()],
      [SHARE_HOST, null],
    ] as Array<[string, string | null]>) {
      const { res, origin } = await get(host, e, { token });
      expect(res.status).toBe(403);
      expect(await res.text()).toBe(`${GUEST_FORBIDDEN_TEXT}\n`);
      expect(origin).toEqual([]);
    }
  });
});
