// RFC 7009 revocation (/revoke): a client ends its own grant, e.g. the G.Host app's Disconnect.
import { describe, expect, it } from "vitest";
import { StateLogic } from "../src/state.js";
import { sealTokens } from "../src/tokenbox.js";
import { Browser, connect, makeEnv, makeWorld, mcp, MemoryStorage, ORIGIN, registerOwnerPasskey, tokenRequest } from "./helpers.js";

const KEY = new Uint8Array(Buffer.alloc(32, 7));
const T0 = 1_000_000_000_000;

async function state() {
  const st = new MemoryStorage();
  const logic = new StateLogic(st, () => T0);
  await logic.putGitHubToken(await sealTokens(KEY, { token: "a", exp: T0 / 1000 + 10, login: "o", refresh: { token: "r", exp: T0 / 1000 + 1e7 } }));
  return { st, logic };
}

async function revokeRequest(env: Parameters<typeof tokenRequest>[0], world: Parameters<typeof tokenRequest>[1], form: Record<string, string>, headers: Record<string, string> = {}) {
  const { handle } = await import("../src/index.js");
  return handle(
    new Request(`${ORIGIN}/revoke`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "203.0.113.9", ...headers },
      body: new URLSearchParams(form).toString(),
    }),
    env,
    world.deps,
  );
}

describe("state: revokeByToken", () => {
  it("ends the whole grant from its refresh token, access token or a rotated-out refresh token", async () => {
    for (const which of ["access", "refresh", "retired"] as const) {
      const { st, logic } = await state();
      const g = await logic.issueGrant("ghost-app", 8 * 3600);
      const r = await logic.refresh("ghost-app", g.refreshToken);
      if (!r.ok) throw new Error("refresh");
      const tok = which === "access" ? r.tokens.accessToken : which === "refresh" ? r.tokens.refreshToken : g.refreshToken;
      expect(await logic.revokeByToken("ghost-app", tok), which).toMatchObject({ status: "revoked" });
      expect(st.map.has("grant:ghost-app")).toBe(false);
      expect(await logic.checkAccess(r.tokens.accessToken)).toBeUndefined();
      expect(await logic.refresh("ghost-app", r.tokens.refreshToken)).toMatchObject({ ok: false });
      // The last live grant: the GitHub sign-in goes with it, as on expiry.
      expect(st.map.has("ghtoken")).toBe(false);
      expect(st.map.get("ghwipe")).toMatchObject({ reason: "grant_revoked" });
    }
  });

  it("keeps the GitHub sign-in while another client's grant is live", async () => {
    const { st, logic } = await state();
    const claude = await logic.issueGrant("claude-ai");
    const app = await logic.issueGrant("ghost-app", 8 * 3600);
    const r = await logic.revokeByToken("ghost-app", app.refreshToken);
    expect(r).toEqual({ status: "revoked" });
    expect(st.map.has("ghtoken")).toBe(true);
    expect(await logic.checkAccess(claude.accessToken)).toBeDefined();
  });

  it("leaves another client's grant alone, and answers unknown for a token it doesn't hold", async () => {
    const { st, logic } = await state();
    const claude = await logic.issueGrant("claude-ai");
    expect(await logic.revokeByToken("ghost-app", claude.refreshToken)).toEqual({ status: "client_mismatch" });
    expect(await logic.revokeByToken("ghost-app", claude.accessToken)).toEqual({ status: "client_mismatch" });
    expect(st.map.has("grant:claude-ai")).toBe(true);
    expect(await logic.revokeByToken("claude-ai", `ghr_mcp_${"x".repeat(43)}`)).toEqual({ status: "unknown" });
    // Revoked twice: the second is unknown, not an error.
    await logic.revokeByToken("claude-ai", claude.refreshToken);
    expect(await logic.revokeByToken("claude-ai", claude.refreshToken)).toEqual({ status: "unknown" });
  });
});

describe("/revoke", () => {
  it("is advertised in the authorization server metadata, public clients only", async () => {
    const { env } = makeEnv();
    const as = await (await new Browser(env, makeWorld()).request("/.well-known/oauth-authorization-server")).json();
    expect(as).toMatchObject({ revocation_endpoint: `${ORIGIN}/revoke`, revocation_endpoint_auth_methods_supported: ["none"] });
  });

  it("revokes the client's grant: its tokens stop working on /mcp and /token; a repeat answers 200", async () => {
    const { env } = makeEnv();
    const world = makeWorld();
    const key = await registerOwnerPasskey(env, world);
    const t = await connect(env, world, key);
    const r = await revokeRequest(env, world, { token: t.refresh_token, token_type_hint: "refresh_token", client_id: "claude-ai" });
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect((await mcp(env, world, t.access_token, "ping")).status).toBe(401);
    expect((await tokenRequest(env, world, { grant_type: "refresh_token", client_id: "claude-ai", refresh_token: t.refresh_token })).status).toBe(400);
    expect((await revokeRequest(env, world, { token: t.refresh_token, client_id: "claude-ai" })).status).toBe(200);
    expect(world.logs.some((l) => l.step === "revoke" && l.reason === "revoked")).toBe(true);
    // No token in any log line.
    expect(world.rawLogs.join("\n")).not.toContain(t.refresh_token);
  });

  it("refuses unknown clients, client secrets, browser origins, bad hints and malformed tokens", async () => {
    const { env } = makeEnv();
    const world = makeWorld();
    const key = await registerOwnerPasskey(env, world);
    const t = await connect(env, world, key);
    expect((await revokeRequest(env, world, { token: t.refresh_token, client_id: "nope" })).status).toBe(401);
    expect((await revokeRequest(env, world, { token: t.refresh_token, client_id: "claude-ai" }, { authorization: "Basic eDp5" })).status).toBe(401);
    expect((await revokeRequest(env, world, { token: t.refresh_token, client_id: "claude-ai" }, { origin: "https://evil.example" })).status).toBe(403);
    expect((await revokeRequest(env, world, { token: t.refresh_token, client_id: "claude-ai", token_type_hint: "id_token" })).status).toBe(400);
    expect((await revokeRequest(env, world, { token: "short", client_id: "claude-ai" })).status).toBe(400);
    // None of those touched the grant.
    expect((await mcp(env, world, t.access_token, "ping")).status).toBe(200);
  });

  it("refuses another client's token and leaves its grant alone", async () => {
    const { env } = makeEnv({
      MCP_CLIENTS: JSON.stringify({
        "claude-ai": { name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] },
        other: { name: "Other", redirect_uris: ["https://other.example/cb"] },
      }),
    });
    const world = makeWorld();
    const key = await registerOwnerPasskey(env, world);
    const t = await connect(env, world, key);
    const r = await revokeRequest(env, world, { token: t.refresh_token, client_id: "other" });
    expect(r.status).toBe(401);
    expect(await r.json()).toMatchObject({ error: "invalid_client" });
    expect((await mcp(env, world, t.access_token, "ping")).status).toBe(200);
  });

  it("counts unknown tokens against the IP and stops at the token failure limit", async () => {
    const { env } = makeEnv();
    const world = makeWorld();
    let last = 0;
    for (let i = 0; i < 61; i++) last = (await revokeRequest(env, world, { token: `ghr_mcp_${String(i).padStart(43, "x")}`, client_id: "claude-ai" })).status;
    expect(last).toBe(429);
  });
});
