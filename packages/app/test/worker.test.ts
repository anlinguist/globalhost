// The app Worker's front door: Cloudflare Access is checked on every path (adversarial JWTs), writes need the app's own
// origin, only the screens' tools pass, and the OAuth callback is bound to the browser that started it.
import { webcrypto } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_GRANT_S } from "../src/worker/grant.js";
import { APP, AUD, MCP, OWNER, SAME_ORIGIN, TEAM, connect, jsonResp, makeHarness, ownerClaims, rpcText, tokenBody, type Harness } from "./helpers.js";

let h: Harness;
beforeEach(async () => {
  h = await makeHarness();
});
afterEach(() => vi.useRealTimers());

const now = () => Math.floor(Date.now() / 1000);

describe("Cloudflare Access", () => {
  const paths: Array<[string, RequestInit]> = [
    ["/", { method: "GET" }],
    ["/app.js", { method: "GET" }],
    ["/api/session", { method: "GET" }],
    ["/api/tool", { method: "POST", headers: SAME_ORIGIN, body: JSON.stringify({ name: "inbox" }) }],
    ["/api/connect", { method: "POST", headers: SAME_ORIGIN, body: "{}" }],
    ["/oauth/callback?code=x&state=y", { method: "GET" }],
  ];

  it("serves nothing without a valid owner JWT for this application", async () => {
    const t = h.team;
    const bad: Array<[string, string | null]> = [
      ["missing", null],
      ["garbage", "not-a-jwt"],
      ["wrong key", await t.sign(ownerClaims(), { key: t.otherKey })],
      ["unknown kid", await t.sign(ownerClaims(), { kid: "other-kid" })],
      ["alg none", await t.sign(ownerClaims(), { alg: "none" })],
      ["expired", await t.sign({ ...ownerClaims(), exp: now() - 120 })],
      ["not yet valid", await t.sign({ ...ownerClaims(), nbf: now() + 600 })],
      ["another team", await t.sign({ ...ownerClaims(), iss: "https://evil.cloudflareaccess.com" })],
      ["no issuer", await t.sign({ ...ownerClaims(), iss: undefined })],
      // A preview host's JWT (the previews' application has its own AUD) must not open the app.
      ["previews AUD", await t.sign({ ...ownerClaims(), aud: ["b".repeat(64)] })],
      ["no AUD", await t.sign({ ...ownerClaims(), aud: undefined })],
      ["a guest", await t.sign({ ...ownerClaims(), email: "guest@example.com" })],
      ["service token (no email)", await t.sign({ ...ownerClaims(), email: undefined, common_name: "x.access" })],
      ["owner email with a Kelvin sign", await t.sign({ ...ownerClaims(), email: OWNER.replace("o", "K") })],
    ];
    for (const [name, jwt] of bad) {
      for (const [path, init] of paths) {
        const r = await h.fetch(path, { ...init, jwt });
        expect(r.status, `${name} ${path}`).toBe(403);
        expect(r.headers.get("content-security-policy"), `${name} ${path}`).toContain("default-src 'none'");
      }
    }
    expect(h.mcpCalls).toEqual([]);
  });

  it("accepts the owner, case-insensitively, with aud as a string or a list", async () => {
    for (const claims of [ownerClaims(), { ...ownerClaims(), aud: AUD }, { ...ownerClaims(), email: OWNER.toUpperCase() }]) {
      const r = await h.fetch("/api/session", { jwt: await h.team.sign(claims) });
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({ connected: false });
    }
  });

  it("fails closed when ACCESS_AUD or the owner emails aren't set", async () => {
    for (const o of [{ ACCESS_AUD: "" }, { OWNER_EMAILS: "" }, { GRANT_ENC_KEY: "" }, { GRANT_ENC_KEY: Buffer.alloc(16).toString("base64") }, { MCP_ORIGIN: APP }]) {
      const hh = await makeHarness(o);
      const r = await hh.fetch("/");
      expect(r.status, JSON.stringify(o)).toBe(500);
    }
  });

  it("serves only its own origin", async () => {
    const r = await h.fetch("/", {});
    expect(r.status).toBe(200);
    const other = new Request("https://globalhost-app.example.workers.dev/", { headers: { "cf-access-jwt-assertion": await h.team.sign(ownerClaims()) } });
    const { handle } = await import("../src/worker/index.js");
    expect((await handle(other, h.env, h.deps)).status).toBe(404);
  });
});

describe("writes need the app's own origin", () => {
  it("refuses cross-site and other-origin POSTs (CSRF)", async () => {
    const variants: Array<Record<string, string>> = [
      { "content-type": "application/json" },
      { ...SAME_ORIGIN, origin: "https://evil.example" },
      { ...SAME_ORIGIN, origin: MCP },
      { ...SAME_ORIGIN, origin: "https://numu-know-web-pr-1.globalhost.ai" },
      { ...SAME_ORIGIN, "sec-fetch-site": "same-site" },
      { ...SAME_ORIGIN, "sec-fetch-site": "cross-site" },
      { ...SAME_ORIGIN, origin: "null" },
    ];
    for (const headers of variants) {
      for (const path of ["/api/tool", "/api/connect", "/api/disconnect"]) {
        const r = await h.fetch(path, { method: "POST", headers, body: JSON.stringify({ name: "inbox" }) });
        expect(r.status, `${path} ${JSON.stringify(headers)}`).toBe(403);
      }
    }
    expect(h.mcpCalls).toEqual([]);
  });

  it("allows GET only where it reads", async () => {
    expect((await h.fetch("/api/tool")).status).toBe(405);
    expect((await h.fetch("/api/connect")).status).toBe(405);
    expect((await h.fetch("/", { method: "POST", headers: SAME_ORIGIN, body: "{}" })).status).toBe(405);
    expect((await h.fetch("/api/push/subscribe")).status).toBe(405);
    expect((await h.fetch("/api/push/unknown", { method: "POST", headers: SAME_ORIGIN, body: "{}" })).status).toBe(404);
  });
});

describe("the tool proxy", () => {
  it("passes only the screens' tools", async () => {
    await connect(h);
    h.setMcp(() => {
      throw new Error("must not reach MCP");
    });
    for (const name of ["file_idea", "new_product", "start_product", "products", "Inbox", "inbox ", "fix-review", "__proto__", "toString", 1, null]) {
      const r = await h.fetch("/api/tool", { method: "POST", headers: SAME_ORIGIN, body: JSON.stringify({ name, arguments: {} }) });
      expect(r.status, String(name)).toBe(400);
    }
    expect(h.mcpCalls).toEqual([]);
  });

  it("refuses malformed bodies before any MCP call", async () => {
    await connect(h);
    const cases: Array<[string, Record<string, string>]> = [
      ["not json", SAME_ORIGIN],
      ["[]", SAME_ORIGIN],
      [JSON.stringify({ name: "inbox", arguments: [] }), SAME_ORIGIN],
      [JSON.stringify({ name: "inbox", arguments: "x" }), SAME_ORIGIN],
      [JSON.stringify({ name: "inbox" }), { ...SAME_ORIGIN, "content-type": "text/plain" }],
      [JSON.stringify({ name: "steer", arguments: { body: "x".repeat(20_000) } }), SAME_ORIGIN],
    ];
    for (const [body, headers] of cases) {
      const r = await h.fetch("/api/tool", { method: "POST", headers, body });
      expect(r.status, body.slice(0, 40)).toBeGreaterThanOrEqual(400);
      expect(r.status).toBeLessThan(500);
    }
    expect(h.mcpCalls).toEqual([]);
  });

  it("passes structuredContent through as data, and drops it unless it's a plain object", async () => {
    await connect(h);
    const structured = { version: 1, items: [{ repo: "anlinguist/numu-know", number: 7, title: { text: "<img src=x onerror=alert(1)>", trusted: false, by: "other", source: "issue-title" } }], recent: [] };
    const answer = (body: string, sc: unknown) => {
      const id = (JSON.parse(body) as { id: string }).id;
      return new Response(JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "t" }], structuredContent: sc } }), { headers: { "content-type": "application/json" } });
    };
    h.setMcp((_path, init) => answer(String(init.body), structured));
    const r = await h.fetch("/api/tool", { method: "POST", headers: SAME_ORIGIN, body: JSON.stringify({ name: "inbox", arguments: { structured: true } }) });
    expect(await r.json()).toEqual({ ok: true, text: "t", isError: false, structured });
    expect(JSON.parse(String(h.mcpCalls.at(-1)!.body)).params).toEqual({ name: "inbox", arguments: { structured: true } });
    for (const bad of [[1, 2], "x", 3, null]) {
      h.setMcp((_path, init) => answer(String(init.body), bad));
      const b = await h.fetch("/api/tool", { method: "POST", headers: SAME_ORIGIN, body: JSON.stringify({ name: "inbox", arguments: {} }) });
      expect(await b.json()).toEqual({ ok: true, text: "t", isError: false });
    }
  });

  it("calls tools/call with the grant's token and returns the text", async () => {
    await connect(h);
    h.setMcp((path, init) => rpcText(String(init.body), "## anlinguist/numu-know\n- plan to approve: issue anlinguist/numu-know#7"));
    const r = await h.fetch("/api/tool", { method: "POST", headers: SAME_ORIGIN, body: JSON.stringify({ name: "inbox", arguments: {} }) });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true, text: "## anlinguist/numu-know\n- plan to approve: issue anlinguist/numu-know#7", isError: false });
    const call = h.mcpCalls.at(-1)!;
    expect(call.path).toBe("/mcp");
    expect(call.headers.get("authorization")).toBe(`Bearer ${String(tokenBody(1).access_token)}`);
    expect(call.headers.get("mcp-protocol-version")).toBe("2025-11-25");
    expect(call.headers.get("origin")).toBeNull();
    expect(JSON.parse(call.body)).toMatchObject({ jsonrpc: "2.0", method: "tools/call", params: { name: "inbox", arguments: {} } });
  });

  it("says not connected before any grant, without calling MCP", async () => {
    const r = await h.fetch("/api/tool", { method: "POST", headers: SAME_ORIGIN, body: JSON.stringify({ name: "inbox" }) });
    expect(r.status).toBe(401);
    expect(await r.json()).toEqual({ ok: false, error: "not_connected", reason: "none" });
    expect(h.mcpCalls).toEqual([]);
  });

  it("never returns or logs a token", async () => {
    await connect(h);
    h.setMcp((path, init) => rpcText(String(init.body), "ok"));
    const r = await h.fetch("/api/tool", { method: "POST", headers: SAME_ORIGIN, body: JSON.stringify({ name: "status" }) });
    const text = await r.text();
    expect(text).not.toContain("gha_mcp_");
    expect(text).not.toContain("ghr_mcp_");
    expect(JSON.stringify(h.logs)).not.toMatch(/gh[ar]_mcp_|owner@example/);
    // At rest, the Durable Object holds ciphertext only.
    expect(JSON.stringify([...h.storage.map.values()])).not.toMatch(/gh[ar]_mcp_/);
  });
});

describe("connecting (OAuth 2.1 + PKCE as the pre-registered client)", () => {
  async function start(): Promise<{ cookie: string; url: URL }> {
    const r = await h.fetch("/api/connect", { method: "POST", headers: SAME_ORIGIN, body: "{}" });
    expect(r.status).toBe(200);
    const setCookie = r.headers.get("set-cookie") ?? "";
    expect(setCookie).toMatch(/^__Host-ghost-flow=[A-Za-z0-9_-]{32}; Path=\/; Max-Age=600; Secure; HttpOnly; SameSite=Lax$/);
    const { authorizeUrl } = (await r.json()) as { authorizeUrl: string };
    return { cookie: /__Host-ghost-flow=([^;]+)/.exec(setCookie)![1]!, url: new URL(authorizeUrl) };
  }

  it("sends the browser to the MCP server's authorize endpoint with S256 PKCE", async () => {
    const { url } = await start();
    expect(url.origin + url.pathname).toBe(`${MCP}/authorize`);
    const q = url.searchParams;
    expect(q.get("response_type")).toBe("code");
    expect(q.get("client_id")).toBe("ghost-app");
    expect(q.get("redirect_uri")).toBe(`${APP}/oauth/callback`);
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(q.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(q.get("state")).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(q.get("resource")).toBe(`${MCP}/mcp`);
    expect(h.mcpCalls).toEqual([]);
  });

  it("redeems the code with the verifier that matches the challenge", async () => {
    const { cookie, url } = await start();
    h.setMcp(() => jsonResp(tokenBody(1)));
    const r = await h.fetch(`/oauth/callback?code=${"c".repeat(43)}&state=${url.searchParams.get("state")}&iss=${encodeURIComponent(MCP)}`, { headers: { cookie: `__Host-ghost-flow=${cookie}` } });
    expect(r.status).toBe(303);
    expect(r.headers.get("location")).toBe("/#/inbox");
    expect(r.headers.get("set-cookie")).toContain("Max-Age=0");
    const form = new URLSearchParams(h.mcpCalls[0]!.body);
    expect(h.mcpCalls[0]!.path).toBe("/token");
    expect(h.mcpCalls[0]!.headers.get("authorization")).toBeNull();
    expect(Object.fromEntries(form)).toMatchObject({ grant_type: "authorization_code", client_id: "ghost-app", redirect_uri: `${APP}/oauth/callback`, resource: `${MCP}/mcp` });
    const digest = new Uint8Array(await webcrypto.subtle.digest("SHA-256", new TextEncoder().encode(form.get("code_verifier")!)));
    expect(Buffer.from(digest).toString("base64url")).toBe(url.searchParams.get("code_challenge"));
    expect(await (await h.fetch("/api/session")).json()).toMatchObject({ connected: true });
  });

  it("refuses a callback from another browser, a replayed state, another issuer, or a stale flow", async () => {
    const { cookie, url } = await start();
    const state = url.searchParams.get("state")!;
    h.setMcp(() => {
      throw new Error("must not redeem");
    });
    const code = "c".repeat(43);
    const iss = encodeURIComponent(MCP);
    // No cookie, or a different browser's.
    expect((await h.fetch(`/oauth/callback?code=${code}&state=${state}&iss=${iss}`)).status).toBe(400);
    const other = await start();
    expect((await h.fetch(`/oauth/callback?code=${code}&state=${state}&iss=${iss}`, { headers: { cookie: `__Host-ghost-flow=${other.cookie}` } })).status).toBe(400);
    // The state was used up by that attempt, even with the right cookie now.
    expect((await h.fetch(`/oauth/callback?code=${code}&state=${state}&iss=${iss}`, { headers: { cookie: `__Host-ghost-flow=${cookie}` } })).status).toBe(400);
    // Another issuer (mix-up), or none.
    const b = await start();
    const s2 = b.url.searchParams.get("state")!;
    expect((await h.fetch(`/oauth/callback?code=${code}&state=${s2}&iss=${encodeURIComponent("https://evil.example")}`, { headers: { cookie: `__Host-ghost-flow=${b.cookie}` } })).status).toBe(400);
    const c = await start();
    expect((await h.fetch(`/oauth/callback?code=${code}&state=${c.url.searchParams.get("state")}`, { headers: { cookie: `__Host-ghost-flow=${c.cookie}` } })).status).toBe(400);
    // Older than 10 minutes.
    const d = await start();
    vi.useFakeTimers({ now: Date.now() + 601_000 });
    const late = await h.fetch(`/oauth/callback?code=${code}&state=${d.url.searchParams.get("state")}&iss=${iss}`, { headers: { cookie: `__Host-ghost-flow=${d.cookie}` } });
    expect(late.status).toBe(400);
    expect(await late.text()).toContain("10 minutes");
    expect(h.mcpCalls).toEqual([]);
    expect(await (await h.fetch("/api/session", { jwt: await h.team.sign(ownerClaims(now())) })).json()).toEqual({ connected: false });
  });

  it("shows fixed text for an error redirect and echoes nothing from the URL", async () => {
    const r = await h.fetch(`/oauth/callback?error=access_denied&error_description=${encodeURIComponent("<script>alert(1)</script>")}`);
    expect(r.status).toBe(400);
    const html = await r.text();
    expect(html).not.toContain("<script");
    expect(html).not.toContain("alert");
    expect(r.headers.get("content-security-policy")).toContain("script-src 'self'");
  });

  it("disconnect forgets the grant; the session ends 8 hours after connecting", async () => {
    await connect(h);
    expect(await (await h.fetch("/api/session")).json()).toMatchObject({ connected: true });
    vi.useFakeTimers({ now: Date.now() + MAX_GRANT_S * 1000 + 1000 });
    expect(await (await h.fetch("/api/session", { jwt: await h.team.sign(ownerClaims(now())) })).json()).toEqual({ connected: false });
    vi.useRealTimers();
    const h2 = await makeHarness();
    await connect(h2);
    expect((await h2.fetch("/api/disconnect", { method: "POST", headers: SAME_ORIGIN, body: "{}" })).status).toBe(200);
    expect(await (await h2.fetch("/api/session")).json()).toEqual({ connected: false });
  });
});

describe("the Access certs", () => {
  it("are fetched from the team's certs URL without following redirects", async () => {
    const seen: Array<{ url: string; redirect: RequestInit["redirect"] }> = [];
    const base = h.deps.fetch;
    h.deps.fetch = async (u, i) => {
      seen.push({ url: u, redirect: i.redirect });
      return base(u, i);
    };
    await h.fetch("/api/session");
    expect(seen).toEqual([{ url: `https://${TEAM}/cdn-cgi/access/certs`, redirect: "manual" }]);
  });
});
