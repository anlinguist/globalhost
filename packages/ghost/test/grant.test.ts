import { describe, expect, it } from "vitest";
import { MemoryStore, MemoryVault } from "../src/gcp.js";
import { LEASE_OBJECT, McpGrant, sha256b64url } from "../src/grant.js";
import { silentLogger } from "../src/log.js";

const MCP = "https://mcp.globalhost.ai";
const CFG = { mcpOrigin: MCP, clientId: "globalhost-ghost", redirectUri: "https://app.globalhost.ai/api/ghost/oauth/callback", resource: `${MCP}/mcp` };
const A1 = "access-token-one-aaaaaaaaaaaaaaaa";
const R1 = "refresh-token-one-bbbbbbbbbbbbbbb";
const A2 = "access-token-two-cccccccccccccccc";
const R2 = "refresh-token-two-ddddddddddddddd";

type Handler = (path: string, body: string, headers: Record<string, string>) => Response | Promise<Response>;

function make(handler: Handler) {
  let t = Date.parse("2026-12-03T12:00:00Z");
  const vault = new MemoryVault();
  const store = new MemoryStore();
  const seen: { path: string; body: string; headers: Record<string, string> }[] = [];
  const mcpFetch = async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = String(init?.body ?? "");
    seen.push({ path, body, headers });
    return handler(path, body, headers);
  };
  const grant = new McpGrant(CFG, { vault, store, mcpFetch, now: () => t, log: silentLogger });
  const store1 = (access: string, refresh: string, expIn: number) => {
    vault.value = JSON.stringify({ v: 1, access, refresh, accessExp: Math.floor(t / 1000) + expIn, connectedAt: Math.floor(t / 1000) });
  };
  return { grant, vault, store, seen, store1, advance: (ms: number) => (t += ms), now: () => t };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const tokens = (access: string, refresh: string) => json(200, { access_token: access, token_type: "Bearer", expires_in: 3600, refresh_token: refresh });
const rpc = (body: string, result: unknown) => json(200, { jsonrpc: "2.0", id: (JSON.parse(body) as { id: string }).id, result });

describe("connecting", () => {
  it("binds the flow to the browser and checks iss, then stores the grant sealed", async () => {
    const g = make((path) => (path === "/token" ? tokens(A1, R1) : json(404, {})));
    const { authorizeUrl } = g.grant.connect(sha256b64url("nonce"));
    const u = new URL(authorizeUrl);
    expect(u.origin + u.pathname).toBe(`${MCP}/authorize`);
    expect(u.searchParams.get("code_challenge_method")).toBe("S256");
    expect(u.searchParams.get("resource")).toBe(`${MCP}/mcp`);
    const state = u.searchParams.get("state")!;
    const code = "c".repeat(32);
    expect(await g.grant.callback({ state, code, iss: MCP, browserHash: sha256b64url("other browser") })).toEqual({ ok: false, reason: "browser" });
    // The state was single-use: the right browser can't reuse it now.
    expect(await g.grant.callback({ state, code, iss: MCP, browserHash: sha256b64url("nonce") })).toEqual({ ok: false, reason: "bad_state" });

    const s2 = new URL(g.grant.connect(sha256b64url("nonce")).authorizeUrl).searchParams.get("state")!;
    expect(await g.grant.callback({ state: s2, code, iss: "https://evil.example", browserHash: sha256b64url("nonce") })).toEqual({ ok: false, reason: "issuer" });
    const s3 = new URL(g.grant.connect(sha256b64url("nonce")).authorizeUrl).searchParams.get("state")!;
    expect(await g.grant.callback({ state: s3, code, iss: MCP, browserHash: sha256b64url("nonce") })).toEqual({ ok: true });
    const tokenCall = g.seen.find((s) => s.path === "/token")!;
    expect(new URLSearchParams(tokenCall.body).get("code_verifier")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(JSON.parse(g.vault.value!)).toMatchObject({ v: 1, access: A1, refresh: R1 });
  });

  it("an expired flow is refused", async () => {
    const g = make(() => tokens(A1, R1));
    const state = new URL(g.grant.connect("h").authorizeUrl).searchParams.get("state")!;
    g.advance(601_000);
    expect(await g.grant.callback({ state, code: "c".repeat(32), iss: MCP, browserHash: "h" })).toEqual({ ok: false, reason: "expired" });
  });
});

describe("calling tools", () => {
  it("sends the bearer only to the MCP server and returns text and structured content", async () => {
    const g = make((path, body) => rpc(body, { content: [{ type: "text", text: "hello" }], structuredContent: { version: 1, items: [] } }));
    g.store1(A1, R1, 3600);
    const out = await g.grant.call("inbox", { structured: true });
    expect(out).toEqual({ kind: "ok", text: "hello", isError: false, structured: { version: 1, items: [] } });
    expect(g.seen[0]!.headers.authorization).toBe(`Bearer ${A1}`);
    expect(g.seen[0]!.headers["mcp-protocol-version"]).toBe("2025-11-25");
  });

  it("a 401 drops the grant without refreshing", async () => {
    const g = make(() => json(401, {}));
    g.store1(A1, R1, 3600);
    expect(await g.grant.call("status", {})).toEqual({ kind: "not_connected", reason: "revoked" });
    expect(g.vault.value).toBeNull();
    expect(g.seen.map((s) => s.path)).toEqual(["/mcp"]);
  });

  it("an answer for another request id is not trusted", async () => {
    const g = make(() => json(200, { jsonrpc: "2.0", id: "other", result: { content: [{ type: "text", text: "x" }] } }));
    g.store1(A1, R1, 3600);
    expect(await g.grant.call("status", {})).toEqual({ kind: "upstream" });
  });
});

describe("refresh discipline", () => {
  it("refreshes under a lease, stores the rotated pair and releases the lease", async () => {
    const g = make((path, body) => (path === "/token" ? tokens(A2, R2) : rpc(body, { content: [{ type: "text", text: "ok" }] })));
    g.store1(A1, R1, 60);
    expect(await g.grant.call("status", {})).toMatchObject({ kind: "ok" });
    expect(JSON.parse(g.vault.value!)).toMatchObject({ access: A2, refresh: R2 });
    expect(g.store.objects.has(LEASE_OBJECT)).toBe(false);
    expect(new URLSearchParams(g.seen[0]!.body).get("refresh_token")).toBe(R1);
  });

  it("concurrent calls present the refresh token once", async () => {
    const g = make((path, body) => (path === "/token" ? tokens(A2, R2) : rpc(body, { content: [{ type: "text", text: "ok" }] })));
    g.store1(A1, R1, 60);
    await Promise.all([g.grant.call("status", {}), g.grant.call("products", {}), g.grant.call("inbox", {})]);
    expect(g.seen.filter((s) => s.path === "/token")).toHaveLength(1);
  });

  it("a fresh lease held by another process means busy, and nothing is presented", async () => {
    const g = make(() => tokens(A2, R2));
    g.store1(A1, R1, 60);
    await g.store.write(LEASE_OBJECT, JSON.stringify({ at: g.now() - 10_000 }), "0");
    expect(await g.grant.call("status", {})).toEqual({ kind: "upstream", status: 503 });
    expect(g.seen).toEqual([]);
    expect(g.vault.value).not.toBeNull();
  });

  it("a stale lease means a refresh may be spent: the grant is dropped, never re-presented", async () => {
    const g = make(() => tokens(A2, R2));
    g.store1(A1, R1, 60);
    await g.store.write(LEASE_OBJECT, JSON.stringify({ at: g.now() - 120_000 }), "0");
    expect(await g.grant.call("status", {})).toEqual({ kind: "not_connected", reason: "uncertain" });
    expect(g.seen).toEqual([]);
    expect(g.vault.value).toBeNull();
    expect(g.store.objects.has(LEASE_OBJECT)).toBe(false);
  });

  it("a lost answer drops the grant", async () => {
    const g = make(() => {
      throw new Error("socket hang up");
    });
    g.store1(A1, R1, 60);
    expect(await g.grant.call("status", {})).toEqual({ kind: "not_connected", reason: "uncertain" });
    expect(g.vault.value).toBeNull();
  });

  it("a rotated pair that can't be stored drops the grant", async () => {
    const g = make(() => tokens(A2, R2));
    g.store1(A1, R1, 60);
    g.vault.failNextSave = true;
    expect(await g.grant.call("status", {})).toEqual({ kind: "not_connected", reason: "uncertain" });
  });

  it("slow_down is the only retryable answer", async () => {
    const g = make(() => json(429, { error: "slow_down" }));
    g.store1(A1, R1, 60);
    expect(await g.grant.call("status", {})).toEqual({ kind: "upstream", status: 429 });
    expect(g.vault.value).not.toBeNull();

    const h = make(() => json(400, { error: "invalid_grant" }));
    h.store1(A1, R1, 60);
    expect(await h.grant.call("status", {})).toEqual({ kind: "not_connected", reason: "refresh_failed" });
    expect(h.vault.value).toBeNull();
  });

  it("disconnect clears the grant and revokes the refresh token", async () => {
    const g = make(() => json(200, {}));
    g.store1(A1, R1, 3600);
    expect(await g.grant.disconnect()).toEqual({ revoked: true });
    expect(g.vault.value).toBeNull();
    expect(g.seen[0]!.path).toBe("/revoke");
    expect(new URLSearchParams(g.seen[0]!.body).get("token")).toBe(R1);
  });
});
