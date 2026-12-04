// The OAuth client wiring against the real MCP server code (packages/mcp, ADR-0021): the `ghost-app` client is in the
// server's committed allowlist with exactly the app's callback, and the app's code exchange, refresh rotation and
// tools/call work against the server's own /token and /mcp, including concurrent calls after expiry, without the
// server ever seeing a refresh token twice (which it would treat as theft). And the push-device relay (ADR-0031 §6):
// the app's grant, and only it, registers the owner's device with the server that sends the notifications.
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig as loadMcpConfig, redirectAllowed, type Env as McpEnv } from "../../mcp/src/config.js";
import { handle as mcpHandle } from "../../mcp/src/index.js";
import { McpState, type StorageLike as McpStorage } from "../../mcp/src/state.js";
import type { Deps as McpDeps, LogEntry as McpLog } from "../../mcp/src/util.js";
import { addPushService, newSubscription, newVapidJwk, openPush } from "../../mcp/test/push-helpers.js";
import type { World as McpWorld } from "../../mcp/test/helpers.js";
import { CALLBACK_PATH } from "../src/worker/config.js";
import { MAX_GRANT_S, openTokens } from "../src/worker/grant.js";
import { KEY_B64, MemoryStorage, SAME_ORIGIN, makeHarness, ownerClaims, type Harness } from "./helpers.js";

/** A string var from a wrangler.jsonc, decoded as wrangler would. */
function wranglerVar(path: string, name: string): string {
  const text = readFileSync(new URL(path, import.meta.url), "utf8");
  const m = new RegExp(`"${name}": "((?:[^"\\\\]|\\\\.)*)"`).exec(text);
  if (!m) throw new Error(`${name} not in ${path}`);
  return JSON.parse(`"${m[1]}"`) as string;
}

const MCP_WRANGLER = "../../mcp/wrangler.jsonc";
const APP_WRANGLER = "../wrangler.jsonc";

function mcpEnv(storage: McpStorage): McpEnv {
  const dobj = new McpState({ storage });
  return {
    STATE: { idFromName: (n) => n, get: () => ({ fetch: (req) => dobj.fetch(req) }) },
    PUBLIC_ORIGIN: wranglerVar(MCP_WRANGLER, "PUBLIC_ORIGIN"),
    RP_ID: wranglerVar(MCP_WRANGLER, "RP_ID"),
    OWNER_GITHUB_ID: wranglerVar(MCP_WRANGLER, "OWNER_GITHUB_ID"),
    BOT_LOGIN: wranglerVar(MCP_WRANGLER, "BOT_LOGIN"),
    // The committed allowlist, as deployed.
    MCP_CLIENTS: wranglerVar(MCP_WRANGLER, "MCP_CLIENTS"),
    PAUSE_MIRROR_URL: "",
    GRANT_NOTIFY_ISSUE: "",
    // Obviously fake test values.
    GITHUB_APP_CLIENT_ID: "Iv23liTESTCLIENT",
    GITHUB_APP_CLIENT_SECRET: "test-gh-client-secret-".padEnd(40, "y"),
    TOKEN_ENC_KEY: Buffer.alloc(32, 7).toString("base64"),
    ADMIN_SECRET: "test-admin-".padEnd(40, "x"),
    SETUP_SECRET: "test-setup-".padEnd(40, "z"),
  };
}

describe("the committed configuration", () => {
  it("registers ghost-app on the MCP server with exactly the app's callback", () => {
    const appOrigin = wranglerVar(APP_WRANGLER, "APP_ORIGIN");
    const clientId = wranglerVar(APP_WRANGLER, "OAUTH_CLIENT_ID");
    const cfg = loadMcpConfig(mcpEnv(new MemoryStorage()));
    const client = cfg.clients.get(clientId);
    expect(client).toBeDefined();
    expect(client!.redirect_uris).toEqual([`${appOrigin}${CALLBACK_PATH}`]);
    // The server enforces the app's 8-hour cap itself (ADR-0030 §3), not only the app.
    expect(client!.max_grant_s).toBe(MAX_GRANT_S);
    expect(redirectAllowed(client!, "https://app.globalhost.ai/oauth/callback")).toBe(true);
    for (const bad of ["https://app.globalhost.ai/oauth/callback/", "https://app.globalhost.ai/oauth/callback?x=1", "https://evil.globalhost.ai/oauth/callback", "http://app.globalhost.ai/oauth/callback"]) {
      expect(redirectAllowed(client!, bad), bad).toBe(false);
    }
    // Only the app manages the owner's push devices (ADR-0031 §6).
    expect(client!.push_devices).toBe(true);
    // Claude's connector is still there, unchanged, and can't register a device.
    expect(cfg.clients.get("claude-ai")!.redirect_uris).toEqual(["https://claude.ai/api/mcp/auth_callback"]);
    expect(cfg.clients.get("claude-ai")!.max_grant_s).toBeUndefined();
    expect(cfg.clients.get("claude-ai")!.push_devices).toBeUndefined();
    expect(wranglerVar(APP_WRANGLER, "MCP_ORIGIN")).toBe(cfg.origin);
  });

  it("the app's wrangler config binds the MCP Worker, the Durable Object and the assets behind the Worker", () => {
    const text = readFileSync(new URL(APP_WRANGLER, import.meta.url), "utf8");
    expect(text).toContain('"services": [{ "binding": "MCP", "service": "globalhost-mcp" }]');
    expect(text).toContain('"bindings": [{ "name": "STATE", "class_name": "AppState" }]');
    expect(text).toContain('"run_worker_first": true');
    expect(text).toContain('"workers_dev": false');
    expect(text).toContain('"invocation_logs": false');
    // Empty until `ghostApp: on` is applied; then the ghost-app Access application's AUD (64 hex, public).
    expect(wranglerVar(APP_WRANGLER, "ACCESS_AUD")).toMatch(/^(|[0-9a-f]{64})$/);
    expect(text).not.toMatch(/GRANT_ENC_KEY"\s*:|OWNER_EMAILS"\s*:/);
  });
});

describe("against the real MCP server", () => {
  let h: Harness;
  let mcpStorage: MemoryStorage;
  let env: McpEnv;
  const mcpLogs: McpLog[] = [];
  /** The MCP server's only outside calls here: push services (a fake that records what it gets). */
  const pushWorld = { routes: [] } as unknown as McpWorld;
  let pushService: ReturnType<typeof addPushService>;

  beforeEach(async () => {
    vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
    h = await makeHarness();
    mcpStorage = new MemoryStorage();
    env = { ...mcpEnv(mcpStorage), PUSH_NOTIFY: "on", VAPID_PRIVATE_KEY: JSON.stringify(await newVapidJwk()) };
    mcpLogs.length = 0;
    pushWorld.routes.length = 0;
    pushService = addPushService(pushWorld);
    const deps: McpDeps = {
      now: () => Date.now(),
      log: (e) => mcpLogs.push(e),
      fetch: async (u, init) => {
        for (const route of pushWorld.routes) {
          const r = await route(new URL(String(u)), init ?? {});
          if (r) return r;
        }
        throw new Error(`MCP server made an outside call: ${String(u)}`);
      },
      waitUntil: () => undefined,
    };
    h.setMcp((path, init) => mcpHandle(new Request(`${env.PUBLIC_ORIGIN}${path}`, init), env, deps));
  });
  afterEach(() => vi.useRealTimers());

  /** The MCP server's own Durable Object, as its Worker calls it. */
  async function mcpOp(op: string, args: unknown[]): Promise<unknown> {
    const stub = env.STATE.get(env.STATE.idFromName("global"));
    const r = await stub.fetch(new Request("https://state.internal/op", { method: "POST", body: JSON.stringify({ op, args }) }));
    return ((await r.json()) as { result: unknown }).result;
  }

  async function tool(name: string, args: Record<string, unknown> = {}) {
    const r = await h.fetch("/api/tool", { method: "POST", headers: SAME_ORIGIN, body: JSON.stringify({ name, arguments: args }), jwt: await h.team.sign(ownerClaims(Math.floor(Date.now() / 1000))) });
    return { status: r.status, body: (await r.json()) as { ok: boolean; text?: string; error?: string; reason?: string } };
  }

  /** Connects through the server's /token. The consent step (GitHub sign-in and passkey) is the server's own, tested in packages/mcp. */
  async function connectForReal(): Promise<void> {
    const r = await h.fetch("/api/connect", { method: "POST", headers: SAME_ORIGIN, body: "{}" });
    const cookie = /__Host-ghost-flow=([^;]+)/.exec(r.headers.get("set-cookie")!)![1]!;
    const q = new URL(((await r.json()) as { authorizeUrl: string }).authorizeUrl).searchParams;
    // What the server's consent records after the passkey: the code bound to this client, redirect, challenge and resource.
    const code = (await mcpOp("createCode", [
      { clientId: q.get("client_id"), redirectUri: q.get("redirect_uri"), codeChallenge: q.get("code_challenge"), resource: `${env.PUBLIC_ORIGIN}/mcp`, scope: null },
    ])) as string;
    const cb = await h.fetch(`/oauth/callback?code=${code}&state=${q.get("state")}&iss=${encodeURIComponent(env.PUBLIC_ORIGIN!)}`, { headers: { cookie: `__Host-ghost-flow=${cookie}` } });
    expect(cb.status).toBe(303);
  }

  const liveGrants = async () => (await mcpOp("listGrants", [])) as Array<{ clientId: string }>;

  it("exchanges the code, calls a tool, and is listed as its own grant", async () => {
    await connectForReal();
    const r = await tool("status");
    expect(r.status).toBe(200);
    expect(r.body.text).toContain("Live grants (1):");
    expect(r.body.text).toContain("- G.Host app (ghost-app): issued");
    expect(await liveGrants()).toEqual([expect.objectContaining({ clientId: "ghost-app" })]);
  });

  it("a code with the wrong verifier is refused by the server", async () => {
    const r = await h.fetch("/api/connect", { method: "POST", headers: SAME_ORIGIN, body: "{}" });
    const cookie = /__Host-ghost-flow=([^;]+)/.exec(r.headers.get("set-cookie")!)![1]!;
    const q = new URL(((await r.json()) as { authorizeUrl: string }).authorizeUrl).searchParams;
    const code = (await mcpOp("createCode", [{ clientId: "ghost-app", redirectUri: q.get("redirect_uri"), codeChallenge: "x".repeat(43), resource: `${env.PUBLIC_ORIGIN}/mcp`, scope: null }])) as string;
    const cb = await h.fetch(`/oauth/callback?code=${code}&state=${q.get("state")}&iss=${encodeURIComponent(env.PUBLIC_ORIGIN!)}`, { headers: { cookie: `__Host-ghost-flow=${cookie}` } });
    expect(cb.status).toBe(400);
    expect(await liveGrants()).toEqual([]);
  });

  it("refreshes through the server's rotation for hours, concurrently, without a reuse", async () => {
    await connectForReal();
    for (let hour = 1; hour <= 6; hour++) {
      vi.setSystemTime(Date.now() + 3600_000);
      const all = await Promise.all(Array.from({ length: 5 }, () => tool("status")));
      expect(all.map((x) => x.status), `hour ${hour}`).toEqual([200, 200, 200, 200, 200]);
    }
    expect(await liveGrants()).toHaveLength(1);
    const tokenOutcomes = mcpLogs.filter((l) => l.event === "oauth" && l.step === "token");
    expect(tokenOutcomes.filter((l) => l.reason === "refreshed")).toHaveLength(6);
    expect(tokenOutcomes.filter((l) => l.outcome !== "ok")).toEqual([]);
  });

  it("used all day, the app reaches its 8 hours without the server refusing a refresh, then asks to reconnect", async () => {
    await connectForReal();
    const t0 = Date.now();
    for (let m = 50; m < MAX_GRANT_S / 60; m += 50) {
      vi.setSystemTime(t0 + m * 60_000);
      expect((await tool("status")).status, `minute ${m}`).toBe(200);
    }
    // The last stretch runs on an access token the server capped at the end; no refresh is wasted on it.
    vi.setSystemTime(t0 + MAX_GRANT_S * 1000 - 30_000);
    expect((await tool("status")).status).toBe(200);
    vi.setSystemTime(t0 + MAX_GRANT_S * 1000);
    expect((await tool("status")).body).toMatchObject({ error: "not_connected", reason: "expired" });
    const tokenOutcomes = mcpLogs.filter((l) => l.event === "oauth" && l.step === "token");
    expect(tokenOutcomes.filter((l) => l.outcome !== "ok")).toEqual([]);
  });

  it("a stolen copy of the app's tokens can't be refreshed past 8 hours from the exchange", async () => {
    await connectForReal();
    const t0 = Date.now();
    const stored = h.storage.map.get("grant") as { iv: string; ct: string };
    let rt = (await openTokens(new Uint8Array(Buffer.from(KEY_B64, "base64")), stored))!.refresh;
    const refresh = async () => {
      const r = await mcpHandle(
        new Request(`${env.PUBLIC_ORIGIN}/token`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: rt, client_id: "ghost-app", resource: `${env.PUBLIC_ORIGIN}/mcp` }).toString(),
        }),
        env,
        { now: () => Date.now(), log: (e) => mcpLogs.push(e), fetch: async () => new Response(null, { status: 204 }), waitUntil: () => undefined },
      );
      return { status: r.status, body: (await r.json()) as { refresh_token?: string; expires_in?: number } };
    };
    // The thief keeps the chain going (the app is idle, so it never presents a rotated-out token)...
    for (let i = 1; i <= 9; i++) {
      vi.setSystemTime(t0 + i * 50 * 60_000);
      const r = await refresh();
      expect(r.status, `refresh ${i}`).toBe(200);
      expect(r.body.expires_in!).toBeLessThanOrEqual(MAX_GRANT_S - i * 50 * 60);
      rt = r.body.refresh_token!;
    }
    // ...but not past the cap the server holds.
    vi.setSystemTime(t0 + MAX_GRANT_S * 1000);
    expect((await refresh()).status).toBe(400);
    expect(mcpLogs.filter((l) => l.reason === "refresh_expired")).toHaveLength(1);
    expect(await liveGrants()).toEqual([]);
  });

  it("registers the owner's device with the server through the app's grant, and the server's test notification reaches it", async () => {
    await connectForReal();
    const key = (await (await h.fetch("/api/push/key")).json()) as { ok: boolean; enabled: boolean; vapidPublicKey: string };
    expect(key).toMatchObject({ ok: true, enabled: true });
    expect(key.vapidPublicKey).toMatch(/^[A-Za-z0-9_-]{87}$/);
    const { ua, json } = await newSubscription();
    const r = await h.fetch("/api/push/subscribe", { method: "POST", headers: SAME_ORIGIN, body: JSON.stringify({ subscription: json }) });
    expect(await r.json()).toEqual({ ok: true, code: "subscribed" });
    expect([...mcpStorage.map.keys()].filter((k) => k.startsWith("pushsub:"))).toHaveLength(1);
    expect(pushService.received).toHaveLength(1);
    expect(await openPush(ua, pushService.received[0]!.body)).toMatchObject({ title: "Notifications are on", tag: "globalhost-test" });
    const off = await h.fetch("/api/push/unsubscribe", { method: "POST", headers: SAME_ORIGIN, body: JSON.stringify({ endpoint: json.endpoint }) });
    expect(await off.json()).toEqual({ ok: true, code: "unsubscribed" });
    expect([...mcpStorage.map.keys()].filter((k) => k.startsWith("pushsub:"))).toEqual([]);
  });

  it("the server refuses a subscription the app's shape check let through (an unknown push service, a key off the curve)", async () => {
    await connectForReal();
    const { json } = await newSubscription();
    for (const subscription of [
      { ...json, endpoint: "https://push.evil.example/x" },
      { ...json, keys: { ...json.keys, p256dh: `B${"A".repeat(86)}` } },
    ]) {
      const r = await h.fetch("/api/push/subscribe", { method: "POST", headers: SAME_ORIGIN, body: JSON.stringify({ subscription }) });
      expect(r.status).toBe(400);
      expect(await r.json()).toEqual({ ok: false, error: "bad_subscription" });
    }
    expect([...mcpStorage.map.keys()].filter((k) => k.startsWith("pushsub:"))).toEqual([]);
    expect(pushService.received).toEqual([]);
  });

  it("with the server's push switch off, the app says so and registers nothing", async () => {
    env.PUSH_NOTIFY = "off";
    await connectForReal();
    expect(await (await h.fetch("/api/push/key")).json()).toEqual({ ok: true, enabled: false, vapidPublicKey: null });
    const r = await h.fetch("/api/push/subscribe", { method: "POST", headers: SAME_ORIGIN, body: JSON.stringify({ subscription: (await newSubscription()).json }) });
    expect(r.status).toBe(503);
    expect(pushService.received).toEqual([]);
  });

  it("a new grant for the client (another device connecting) makes this one reconnect, without a theft signal", async () => {
    await connectForReal();
    await mcpOp("issueGrant", ["ghost-app"]);
    expect((await tool("status")).body).toMatchObject({ error: "not_connected", reason: "revoked" });
    expect(mcpLogs.filter((l) => l.reason === "refresh_reused")).toEqual([]);
  });

  it("Disconnect ends the app's grant at the server too, over the service binding (no cf-connecting-ip)", async () => {
    await connectForReal();
    await mcpOp("issueGrant", ["claude-ai"]);
    // A refresh first, so the server holds a rotated-out token for the grant as well.
    vi.setSystemTime(Date.now() + 3600_000);
    expect((await tool("status")).status).toBe(200);
    const r = await h.fetch("/api/disconnect", { method: "POST", headers: SAME_ORIGIN, body: "{}", jwt: await h.team.sign(ownerClaims(Math.floor(Date.now() / 1000))) });
    expect(await r.json()).toEqual({ ok: true, revoked: true });
    // Only the app's grant: Claude's stays, and so does the owner's GitHub sign-in.
    expect(await liveGrants()).toEqual([expect.objectContaining({ clientId: "claude-ai" })]);
    expect(mcpLogs.some((l) => l.step === "revoke" && l.reason === "revoked")).toBe(true);
    expect(h.mcpCalls.at(-1)!.headers.get("cf-connecting-ip")).toBeNull();
  });
});
