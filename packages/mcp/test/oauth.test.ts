// The authorization server, including the adversarial cases ADR-0021 §2-3 names.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ADMIN_SECRET,
  SETUP_SECRET,
  authorizeUrl,
  Browser,
  CLAUDE_CALLBACK,
  connect,
  GH_OTHER_TOKEN,
  GH_USER_TOKEN,
  githubState,
  makeEnv,
  makeWorld,
  mcp,
  ORIGIN,
  pageData,
  registerOwnerPasskey,
  SoftPasskey,
  toConsent,
  tokenRequest,
  VERIFIER,
} from "./helpers.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("metadata", () => {
  it("advertises pre-registered public clients with S256 PKCE and no registration endpoint", async () => {
    const { env } = makeEnv();
    const world = makeWorld();
    const as = await (await new Browser(env, world).request("/.well-known/oauth-authorization-server")).json();
    expect(as).toMatchObject({
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/authorize`,
      token_endpoint: `${ORIGIN}/token`,
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
    });
    expect(as).not.toHaveProperty("registration_endpoint");
    expect(as).not.toHaveProperty("client_id_metadata_document_supported");
    const pr = await (await new Browser(env, world).request("/.well-known/oauth-protected-resource")).json();
    expect(pr).toMatchObject({ resource: `${ORIGIN}/mcp`, authorization_servers: [ORIGIN] });
  });

  it("answers /mcp without a token with 401 and a resource_metadata pointer", async () => {
    const { env } = makeEnv();
    const r = await mcp(env, makeWorld(), null, "initialize", {});
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource"`);
  });

  it("serves nothing on a host other than the configured origin", async () => {
    const { env } = makeEnv();
    const world = makeWorld();
    const { handle } = await import("../src/index.js");
    const r = await handle(new Request("https://globalhost-mcp.example.workers.dev/.well-known/oauth-authorization-server"), env, world.deps);
    expect(r.status).toBe(404);
  });

  it("fails closed on bad configuration", async () => {
    const world = makeWorld();
    for (const bad of [{ RP_ID: "globalhost.ai" }, { MCP_CLIENTS: "{}" }, { TOKEN_ENC_KEY: "c2hvcnQ=" }, { ADMIN_SECRET: "short" }, { PUBLIC_ORIGIN: "http://mcp.globalhost.ai" }]) {
      const { env } = makeEnv(bad);
      const r = await new Browser(env, world).request("/.well-known/oauth-authorization-server");
      expect(r.status).toBe(500);
    }
  });
});

describe("/authorize refuses unknown clients before any sign-in", () => {
  it.each([
    ["unregistered redirect URI", { redirect_uri: "https://evil.example/callback" }],
    ["redirect URI with an extra path", { redirect_uri: `${CLAUDE_CALLBACK}/x` }],
    ["redirect URI with a query added", { redirect_uri: `${CLAUDE_CALLBACK}?next=evil` }],
    ["redirect URI on http", { redirect_uri: CLAUDE_CALLBACK.replace("https:", "http:") }],
    ["unknown client", { client_id: "someone-else" }],
    ["prototype key as client", { client_id: "__proto__" }],
    ["missing client", { client_id: "" }],
  ])("%s", async (_name, params) => {
    const { env, storage } = makeEnv();
    const world = makeWorld();
    const r = await new Browser(env, world).request(authorizeUrl(params));
    expect(r.status).toBe(400);
    expect(r.headers.get("location")).toBeNull();
    expect(r.headers.get("set-cookie")).toBeNull();
    // No pending authorization or GitHub state was created, and nothing reached GitHub.
    expect([...storage.map.keys()].filter((k) => k.startsWith("pending:") || k.startsWith("ostate:"))).toEqual([]);
    expect(world.calls).toEqual([]);
    expect(world.logs.at(-1)).toMatchObject({ step: "authorize", outcome: "refused" });
  });

  it.each([
    ["no PKCE", { code_challenge: undefined }],
    ["plain PKCE", { code_challenge_method: "plain" }],
    ["implicit flow", { response_type: "token" }],
    ["another resource", { resource: "https://evil.example/mcp" }],
  ])("refuses %s", async (_n, params) => {
    const { env } = makeEnv();
    const r = await new Browser(env, makeWorld()).request(authorizeUrl(params));
    expect(r.status).toBe(400);
    expect(r.headers.get("location")).toBeNull();
  });

  it("sends a registered client to GitHub sign-in with PKCE", async () => {
    const { env } = makeEnv();
    const r = await new Browser(env, makeWorld()).request(authorizeUrl());
    expect(r.status).toBe(302);
    const loc = new URL(r.headers.get("location")!);
    expect(loc.origin + loc.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(loc.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/github/callback`);
    expect(loc.searchParams.get("code_challenge_method")).toBe("S256");
    expect(r.headers.get("set-cookie")).toMatch(/^__Host-mcp_flow=[^;]+; Path=\/; Secure; HttpOnly; SameSite=Lax/);
  });
});

describe("GitHub sign-in", () => {
  it("refuses a second GitHub account, revokes its token and stores nothing", async () => {
    const { env, storage } = makeEnv();
    const world = makeWorld();
    await registerOwnerPasskey(env, world);
    world.signInAs = { id: 12345, login: "someone-else", token: GH_OTHER_TOKEN };
    storage.map.delete("ghtoken");
    const browser = new Browser(env, world);
    const a = await browser.request(authorizeUrl());
    const cb = await browser.request(`/github/callback?code=ok&state=${githubState(a)}`);
    expect(cb.status).toBe(403);
    const html = await cb.text();
    expect(html).toContain("only accepts its owner");
    expect(html).not.toContain("passkey");
    expect(storage.map.has("ghtoken")).toBe(false);
    expect(world.calls.some((c) => c.method === "DELETE" && c.url.includes("/applications/") && c.body?.includes(GH_OTHER_TOKEN))).toBe(true);
    expect(world.logs.at(-1)).toMatchObject({ step: "callback", outcome: "refused", reason: "not_owner" });
  });

  it("refuses a user with the owner's login but another id", async () => {
    const { env } = makeEnv();
    const world = makeWorld();
    world.signInAs = { id: 4242, login: "anlinguist", token: GH_OTHER_TOKEN };
    const browser = new Browser(env, world);
    const a = await browser.request(authorizeUrl());
    expect((await browser.request(`/github/callback?code=ok&state=${githubState(a)}`)).status).toBe(403);
  });

  it("stores the user token and GitHub's refresh token only encrypted, with their expiries (ADR-0021 §3, 2026-12-03)", async () => {
    const { env, storage } = makeEnv();
    const world = makeWorld();
    await registerOwnerPasskey(env, world);
    const dump = JSON.stringify([...storage.map]);
    expect(dump).not.toContain(GH_USER_TOKEN);
    expect(dump).not.toContain("ghr_TESTREFRESH");
    const sealed = storage.map.get("ghtoken") as { exp: number; refresh: { iv: string; ct: string; exp: number } };
    const now = Math.floor(Date.now() / 1000);
    expect(sealed.exp - now).toBeLessThanOrEqual(8 * 3600);
    expect(sealed.refresh.exp - now).toBe(15897600);
    expect(sealed.refresh.ct).not.toBe((sealed as unknown as { ct: string }).ct);
  });

  it("refuses a replayed callback state and one opened in another browser", async () => {
    const { env } = makeEnv();
    const world = makeWorld();
    await registerOwnerPasskey(env, world);
    const browser = new Browser(env, world);
    const a = await browser.request(authorizeUrl());
    const state = githubState(a);
    // Another browser (no flow cookie) can't complete it...
    const other = await new Browser(env, world, "198.51.100.1").request(`/github/callback?code=ok&state=${state}`);
    expect(other.status).toBe(400);
    // ...and the state was consumed by that attempt, so it can't be replayed either.
    const again = await browser.request(`/github/callback?code=ok&state=${state}`);
    expect(again.status).toBe(400);
  });
});

describe("passkey registration", () => {
  it("needs the setup secret before GitHub sign-in", async () => {
    const { env } = makeEnv();
    const world = makeWorld();
    const r = await new Browser(env, world).request("/setup", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN },
      body: "secret=wrong",
    });
    expect(r.status).toBe(403);
    expect(r.headers.get("location")).toBeNull();
    expect(world.calls).toEqual([]);
  });

  it("closes after the first passkey", async () => {
    const { env } = makeEnv();
    const world = makeWorld();
    await registerOwnerPasskey(env, world);
    const browser = new Browser(env, world);
    expect((await browser.request("/setup")).status).toBe(403);
    const r = await browser.request("/setup", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN },
      body: `secret=${encodeURIComponent(SETUP_SECRET)}`,
    });
    expect(r.status).toBe(403);
    await expect(registerOwnerPasskey(env, world)).rejects.toThrow();
  });

  it("closes for a second registration racing the first", async () => {
    const { env, storage } = makeEnv();
    const world = makeWorld();
    // Two setup flows both reach the registration page while registration is open.
    const flows = [];
    for (const ip of ["203.0.113.1", "203.0.113.2"]) {
      const b = new Browser(env, world, ip);
      const s = await b.request("/setup", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN }, body: `secret=${encodeURIComponent(SETUP_SECRET)}` });
      const cb = await b.request(`/github/callback?code=ok&state=${githubState(s)}`);
      flows.push({ b, data: await pageData<{ flow: string; options: { challenge: string } }>(cb) });
    }
    const k1 = await new SoftPasskey().init();
    const k2 = await new SoftPasskey().init();
    expect((await flows[0]!.b.postJson("/setup/finish", { flow: flows[0]!.data.flow, response: await k1.register(flows[0]!.data.options.challenge) })).status).toBe(200);
    expect((await flows[1]!.b.postJson("/setup/finish", { flow: flows[1]!.data.flow, response: await k2.register(flows[1]!.data.options.challenge) })).status).toBe(403);
    expect([...storage.map.keys()].filter((k) => k.startsWith("passkey:"))).toEqual([`passkey:${k1.id}`]);
  });

  it("refuses a registration without user verification", async () => {
    const { env } = makeEnv();
    const world = makeWorld();
    const b = new Browser(env, world);
    const s = await b.request("/setup", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN }, body: `secret=${encodeURIComponent(SETUP_SECRET)}` });
    const data = await pageData<{ flow: string; options: { challenge: string } }>(await b.request(`/github/callback?code=ok&state=${githubState(s)}`));
    const k = await new SoftPasskey().init();
    expect((await b.postJson("/setup/finish", { flow: data.flow, response: await k.register(data.options.challenge, { uv: false }) })).status).toBe(403);
  });
});

describe("consent", () => {
  it("names the client and redirect host and warns", async () => {
    const { env } = makeEnv();
    const world = makeWorld();
    await registerOwnerPasskey(env, world);
    const browser = new Browser(env, world);
    const a = await browser.request(authorizeUrl());
    const cb = await browser.request(`/github/callback?code=ok&state=${githubState(a)}`);
    const html = await cb.text();
    expect(html).toContain("Connect Claude to globalhost");
    expect(html).toContain("<code>claude.ai</code>");
    expect(html).toContain("Continue only if you just pressed Connect");
    expect(cb.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  });

  it("refuses consent without a passkey response", async () => {
    const { env } = makeEnv();
    const world = makeWorld();
    await registerOwnerPasskey(env, world);
    const { browser, data } = await toConsent(env, world);
    const r = await browser.postJson("/consent", { flow: data.flow });
    expect(r.status).toBe(400);
    expect(await r.json()).not.toHaveProperty("redirect");
  });

  it("refuses an assertion from an unregistered passkey", async () => {
    const { env } = makeEnv();
    const world = makeWorld();
    await registerOwnerPasskey(env, world);
    const { browser, data } = await toConsent(env, world);
    const stranger = await new SoftPasskey().init();
    const r = await browser.postJson("/consent", { flow: data.flow, response: await stranger.assert(data.options.challenge) });
    expect(r.status).toBe(403);
  });

  it("refuses an assertion signed by another key under the owner's credential id", async () => {
    const { env } = makeEnv();
    const world = makeWorld();
    const key = await registerOwnerPasskey(env, world);
    const { browser, data } = await toConsent(env, world);
    const forger = await new SoftPasskey().init();
    (forger as unknown as { credId: Uint8Array }).credId.set(key.credId);
    expect(forger.id).toBe(key.id);
    const r = await browser.postJson("/consent", { flow: data.flow, response: await forger.assert(data.options.challenge) });
    expect(r.status).toBe(403);
    expect(world.logs.at(-1)).toMatchObject({ step: "consent", reason: "passkey_failed" });
  });

  it("refuses an assertion without user verification, or for another origin", async () => {
    const { env } = makeEnv();
    const world = makeWorld();
    const key = await registerOwnerPasskey(env, world);
    for (const opts of [{ uv: false }, { origin: "https://evil.example" }]) {
      const { browser, data } = await toConsent(env, world);
      const r = await browser.postJson("/consent", { flow: data.flow, response: await key.assert(data.options.challenge, opts) });
      expect(r.status).toBe(403);
    }
  });

  it("refuses a replayed challenge", async () => {
    const { env } = makeEnv();
    const world = makeWorld();
    const key = await registerOwnerPasskey(env, world);
    const { browser, data } = await toConsent(env, world);
    const assertion = await key.assert(data.options.challenge);
    const first = await browser.postJson("/consent", { flow: data.flow, response: assertion });
    expect(first.status).toBe(200);
    const replay = await browser.postJson("/consent", { flow: data.flow, response: assertion });
    expect(replay.status).toBe(400);
    expect(await replay.json()).not.toHaveProperty("redirect");
  });

  it("refuses a challenge answered for a different authorization", async () => {
    const { env } = makeEnv();
    const world = makeWorld();
    const key = await registerOwnerPasskey(env, world);
    const one = await toConsent(env, world);
    const two = await toConsent(env, world, one.browser);
    // Flow two's page, flow one's challenge.
    const r = await one.browser.postJson("/consent", { flow: two.data.flow, response: await key.assert(one.data.options.challenge) });
    expect(r.status).toBe(400);
  });

  it("refuses an expired challenge", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { env } = makeEnv();
    const world = makeWorld();
    const key = await registerOwnerPasskey(env, world);
    const { browser, data } = await toConsent(env, world);
    vi.setSystemTime(Date.now() + 301_000);
    const r = await browser.postJson("/consent", { flow: data.flow, response: await key.assert(data.options.challenge) });
    expect(r.status).toBe(400);
  });

  it("refuses a cross-origin consent post", async () => {
    const { env } = makeEnv();
    const world = makeWorld();
    const key = await registerOwnerPasskey(env, world);
    const { browser, data } = await toConsent(env, world);
    const r = await browser.postJson("/consent", { flow: data.flow, response: await key.assert(data.options.challenge) }, "https://evil.example");
    expect(r.status).toBe(403);
  });

  it("refuses consent from a browser that didn't start the flow", async () => {
    const { env } = makeEnv();
    const world = makeWorld();
    const key = await registerOwnerPasskey(env, world);
    const { data } = await toConsent(env, world);
    const r = await new Browser(env, world, "198.51.100.9").postJson("/consent", { flow: data.flow, response: await key.assert(data.options.challenge) });
    expect(r.status).toBe(400);
  });

  it("deny redirects with access_denied and no code", async () => {
    const { env } = makeEnv();
    const world = makeWorld();
    await registerOwnerPasskey(env, world);
    const { browser, data } = await toConsent(env, world);
    const body = (await (await browser.postJson("/consent", { flow: data.flow, deny: true })).json()) as { redirect: string };
    const u = new URL(body.redirect);
    expect(u.origin + u.pathname).toBe(CLAUDE_CALLBACK);
    expect(u.searchParams.get("error")).toBe("access_denied");
    expect(u.searchParams.get("code")).toBeNull();
  });

  it("shows no consent before a passkey is registered", async () => {
    const { env } = makeEnv();
    const world = makeWorld();
    const browser = new Browser(env, world);
    const a = await browser.request(authorizeUrl());
    const cb = await browser.request(`/github/callback?code=ok&state=${githubState(a)}`);
    expect(cb.status).toBe(409);
  });
});

describe("tokens and grants", () => {
  it("issues a 1-hour access token and a refresh token that works on /mcp", async () => {
    const { env } = makeEnv();
    const world = makeWorld();
    const key = await registerOwnerPasskey(env, world);
    const t = await connect(env, world, key);
    expect(t.expires_in).toBe(3600);
    const r = await mcp(env, world, t.access_token, "ping");
    expect(r.status).toBe(200);
  });

  it("refuses a reused code, a wrong verifier and a mismatched redirect URI", async () => {
    const { env } = makeEnv();
    const world = makeWorld();
    const key = await registerOwnerPasskey(env, world);
    const get = async () => {
      const { browser, data } = await toConsent(env, world);
      const c = (await (await browser.postJson("/consent", { flow: data.flow, response: await key.assert(data.options.challenge) })).json()) as { redirect: string };
      return new URL(c.redirect).searchParams.get("code")!;
    };
    const base = { grant_type: "authorization_code", client_id: "claude-ai", redirect_uri: CLAUDE_CALLBACK, code_verifier: VERIFIER };
    const c1 = await get();
    expect((await tokenRequest(env, world, { ...base, code: c1, code_verifier: "w".repeat(43) })).status).toBe(400);
    // The failed attempt consumed the code.
    expect((await tokenRequest(env, world, { ...base, code: c1 })).status).toBe(400);
    const c2 = await get();
    expect((await tokenRequest(env, world, { ...base, code: c2, redirect_uri: "https://evil.example/cb" })).status).toBe(400);
    const c3 = await get();
    expect((await tokenRequest(env, world, { ...base, code: c3 })).status).toBe(200);
    expect((await tokenRequest(env, world, { ...base, code: c3 })).status).toBe(400);
  });

  it("a new grant revokes the old one", async () => {
    const { env } = makeEnv();
    const world = makeWorld();
    const key = await registerOwnerPasskey(env, world);
    const first = await connect(env, world, key);
    const second = await connect(env, world, key);
    expect((await mcp(env, world, first.access_token, "ping")).status).toBe(401);
    expect((await tokenRequest(env, world, { grant_type: "refresh_token", client_id: "claude-ai", refresh_token: first.refresh_token })).status).toBe(400);
    expect((await mcp(env, world, second.access_token, "ping")).status).toBe(200);
    expect(world.logs.some((l) => l.step === "token" && l.reason === "grant_replaced")).toBe(true);
  });

  it("rotates refresh tokens, and a reused one revokes the grant", async () => {
    const { env } = makeEnv();
    const world = makeWorld();
    const key = await registerOwnerPasskey(env, world);
    const t = await connect(env, world, key);
    const r1 = await tokenRequest(env, world, { grant_type: "refresh_token", client_id: "claude-ai", refresh_token: t.refresh_token });
    expect(r1.status).toBe(200);
    const t2 = (await r1.json()) as { access_token: string; refresh_token: string };
    expect(t2.refresh_token).not.toBe(t.refresh_token);
    expect((await mcp(env, world, t.access_token, "ping")).status).toBe(401);
    expect((await mcp(env, world, t2.access_token, "ping")).status).toBe(200);
    // Replaying the old refresh token: theft, so the whole grant goes.
    expect((await tokenRequest(env, world, { grant_type: "refresh_token", client_id: "claude-ai", refresh_token: t.refresh_token })).status).toBe(400);
    expect((await mcp(env, world, t2.access_token, "ping")).status).toBe(401);
  });

  it("expires access tokens after an hour and refresh tokens after 7 days", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { env } = makeEnv();
    const world = makeWorld();
    const key = await registerOwnerPasskey(env, world);
    const t = await connect(env, world, key);
    vi.setSystemTime(Date.now() + 3601_000);
    expect((await mcp(env, world, t.access_token, "ping")).status).toBe(401);
    vi.setSystemTime(Date.now() + 7 * 24 * 3600_000);
    expect((await tokenRequest(env, world, { grant_type: "refresh_token", client_id: "claude-ai", refresh_token: t.refresh_token })).status).toBe(400);
  });

  it("refuses client secrets and unknown clients at the token endpoint", async () => {
    const { env } = makeEnv();
    const world = makeWorld();
    expect((await tokenRequest(env, world, { grant_type: "refresh_token", client_id: "nope", refresh_token: "x" })).status).toBe(401);
    const { handle } = await import("../src/index.js");
    const r = await handle(
      new Request(`${ORIGIN}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", authorization: "Basic eDp5" }, body: "grant_type=refresh_token&client_id=claude-ai" }),
      env,
      world.deps,
    );
    expect(r.status).toBe(401);
  });

  it("comments on the ops issue for each new grant, with fixed text", async () => {
    const { env } = makeEnv({ GRANT_NOTIFY_ISSUE: "anlinguist/globalhost-ops#3" });
    const world = makeWorld();
    const posted: string[] = [];
    world.routes.push((url, init) => {
      if (url.pathname === "/repos/anlinguist/globalhost-ops/issues/3/comments" && init.method === "POST") {
        posted.push(String(init.body));
        return new Response("{}", { status: 201 });
      }
      return undefined;
    });
    const pending: Promise<unknown>[] = [];
    world.deps.waitUntil = (p) => pending.push(p);
    const key = await registerOwnerPasskey(env, world);
    await connect(env, world, key);
    await Promise.all(pending);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toContain("a new grant was issued to the client **Claude**");
  });
});

describe("admin", () => {
  it("revokes every grant and the GitHub token with the admin secret only", async () => {
    const { env, storage } = makeEnv();
    const world = makeWorld();
    const key = await registerOwnerPasskey(env, world);
    const t = await connect(env, world, key);
    const b = new Browser(env, world);
    expect((await b.request("/admin/revoke-all", { method: "POST", headers: { authorization: "Bearer wrong" } })).status).toBe(401);
    expect((await mcp(env, world, t.access_token, "ping")).status).toBe(200);
    const r = await b.request("/admin/revoke-all", { method: "POST", headers: { authorization: `Bearer ${ADMIN_SECRET}` } });
    expect(await r.json()).toMatchObject({ grantsRevoked: 1, passkeysRemoved: 0 });
    expect((await mcp(env, world, t.access_token, "ping")).status).toBe(401);
    expect(storage.map.has("ghtoken")).toBe(false);
    // Passkeys stay: registration is still closed.
    expect((await b.request("/setup")).status).toBe(403);
  });

  it("reopen-registration removes passkeys and grants", async () => {
    const { env } = makeEnv();
    const world = makeWorld();
    await registerOwnerPasskey(env, world);
    const b = new Browser(env, world);
    const r = await b.request("/admin/reopen-registration", { method: "POST", headers: { authorization: `Bearer ${ADMIN_SECRET}` } });
    expect(await r.json()).toMatchObject({ passkeysRemoved: 1 });
    expect((await b.request("/setup")).status).toBe(200);
  });
});

describe("rate limits", () => {
  it("limits /authorize per client IP", async () => {
    const { env } = makeEnv();
    const world = makeWorld();
    const b = new Browser(env, world);
    const statuses = [];
    for (let i = 0; i < 22; i++) statuses.push((await b.request(authorizeUrl())).status);
    expect(statuses.slice(0, 20).every((s) => s === 302)).toBe(true);
    expect(statuses.slice(20)).toEqual([429, 429]);
    // Another IP still gets through.
    expect((await new Browser(env, world, "198.51.100.3").request(authorizeUrl())).status).toBe(302);
  });

  it("limits setup-secret guesses", async () => {
    const { env } = makeEnv();
    const world = makeWorld();
    const b = new Browser(env, world);
    const statuses = [];
    for (let i = 0; i < 6; i++) {
      statuses.push(
        (await b.request("/setup", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN }, body: "secret=guess" })).status,
      );
    }
    expect(statuses).toEqual([403, 403, 403, 403, 403, 429]);
  });
});
