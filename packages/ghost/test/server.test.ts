import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { KeySource } from "@globalhost/access-guard";
import { DEFAULT_LIMITS } from "../src/config.js";
import type { ChatEvent } from "../src/harness.js";
import { silentLogger } from "../src/log.js";
import { createHandler, FLOW_COOKIE } from "../src/server.js";

const TEAM = "test-team.cloudflareaccess.com";
const AUD = "a".repeat(64);
const APP = "https://app.globalhost.ai";
const NOW = 1_800_000_000;
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const keys: KeySource = { getKey: async (kid: string) => (kid === "k1" ? { ok: true, key: publicKey } : { ok: false, reason: "unknown_kid" }) };

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
function jwt(over: Record<string, unknown> = {}, key: KeyObject = privateKey): string {
  const payload = { iss: `https://${TEAM}`, aud: [AUD], email: "owner@example.com", sub: "u", iat: NOW - 10, nbf: NOW - 10, exp: NOW + 600, ...over };
  const input = `${b64({ alg: "RS256", kid: "k1", typ: "JWT" })}.${b64(payload)}`;
  return `${input}.${createSign("RSA-SHA256").update(input).sign(key).toString("base64url")}`;
}

const servers: http.Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

async function start() {
  const calls: string[] = [];
  const handler = createHandler({
    cfg: { appOrigin: APP, accessTeam: TEAM, accessAud: AUD, owners: new Set(["owner@example.com"]), limits: DEFAULT_LIMITS },
    keys,
    grant: {
      connect: (h: string) => (calls.push(`connect:${h}`), { authorizeUrl: "https://mcp.globalhost.ai/authorize?x=1" }),
      callback: async (a: { browserHash: string; state: string }) => (calls.push(`callback:${a.state}`), { ok: true as const }),
      connected: async () => true,
      disconnect: async () => (calls.push("disconnect"), { revoked: true }),
    },
    harness: {
      chat: async (_c: string | undefined, text: string, sink: (e: ChatEvent) => void) => {
        calls.push(`chat:${text}`);
        sink({ type: "text", text: "hello" });
        sink({ type: "done", stop: "end_turn", sessionUsd: 0.01, todayUsd: 0.01, limitUsd: 2 });
      },
      brief: async (repo: string, number: number, sink: (e: ChatEvent) => void) => {
        calls.push(`brief:${repo}#${number}`);
        sink({ type: "brief", repo, number, cached: true });
      },
      confirm: async () => undefined,
      decideMemory: async () => "kept" as const,
      end: async () => true,
      sweep: async () => void calls.push("sweep"),
      conversationList: async () => [],
      history: async () => null,
      deleteConversation: async () => "deleted" as const,
    },
    attachments: { upload: async () => ({ ok: false as const, status: 415 as const, error: "unsupported_type" as const }), get: async () => null },
    log: silentLogger,
    now: () => NOW * 1000,
  });
  const server = http.createServer((req, res) => void handler(req, res));
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, calls };
}

const post = (base: string, path: string, body: unknown, headers: Record<string, string>) =>
  fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), redirect: "manual" });

describe("ingress", () => {
  it("needs the owner's Access JWT on every API route", async () => {
    const { base } = await start();
    expect((await fetch(`${base}/api/ghost/session`)).status).toBe(403);
    expect((await fetch(`${base}/api/ghost/session`, { headers: { "cf-access-jwt-assertion": jwt({ email: "someone@example.com" }) } })).status).toBe(403);
    expect((await fetch(`${base}/api/ghost/session`, { headers: { "cf-access-jwt-assertion": jwt({ aud: ["b".repeat(64)] }) } })).status).toBe(403);
    expect((await fetch(`${base}/api/ghost/session`, { headers: { "cf-access-jwt-assertion": jwt({ iss: "https://other.cloudflareaccess.com" }) } })).status).toBe(403);
    expect((await fetch(`${base}/api/ghost/session`, { headers: { "cf-access-jwt-assertion": jwt({ exp: NOW - 120 }) } })).status).toBe(403);
    const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
    expect((await fetch(`${base}/api/ghost/session`, { headers: { "cf-access-jwt-assertion": jwt({}, other) } })).status).toBe(403);
    const ok = await fetch(`${base}/api/ghost/session`, { headers: { "cf-access-jwt-assertion": jwt({ email: "Owner@Example.com" }) } });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ enabled: true, connected: true, limitUsd: 2 });
    expect(ok.headers.get("cache-control")).toBe("no-store");
  });

  it("needs the app's Origin on every POST", async () => {
    const { base, calls } = await start();
    const auth = { "cf-access-jwt-assertion": jwt() };
    expect((await post(base, "/api/ghost/chat", { message: "hi" }, auth)).status).toBe(403);
    expect((await post(base, "/api/ghost/chat", { message: "hi" }, { ...auth, origin: "https://evil.example" })).status).toBe(403);
    expect((await post(base, "/api/ghost/chat", { message: "hi" }, { ...auth, origin: APP, "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await post(base, "/api/ghost/disconnect", {}, { ...auth, origin: "null" })).status).toBe(403);
    expect(calls).toEqual([]);
  });

  it("refuses a form post (CSRF without JSON)", async () => {
    const { base } = await start();
    const r = await fetch(`${base}/api/ghost/chat`, { method: "POST", headers: { "content-type": "text/plain", origin: APP, "cf-access-jwt-assertion": jwt() }, body: '{"message":"hi"}' });
    expect(r.status).toBe(400);
  });

  it("streams chat events as SSE", async () => {
    const { base, calls } = await start();
    const r = await post(base, "/api/ghost/chat", { message: "hi" }, { "cf-access-jwt-assertion": jwt(), origin: APP, "sec-fetch-site": "same-origin" });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toMatch(/^text\/event-stream/);
    const text = await r.text();
    expect(text).toContain('event: text\ndata: {"type":"text","text":"hello"}\n\n');
    expect(text).toContain("event: done");
    // Idle conversations are swept at the start of every admitted request (the minute timer may not run).
    expect(calls).toEqual(["sweep", "chat:hi"]);
  });

  it("rejects malformed bodies", async () => {
    const { base } = await start();
    const h = { "cf-access-jwt-assertion": jwt(), origin: APP };
    expect((await post(base, "/api/ghost/chat", { message: "" }, h)).status).toBe(400);
    expect((await post(base, "/api/ghost/chat", { message: "x", extra: 1 }, h)).status).toBe(400);
    // The app's current project: a plain name and repo names only.
    expect((await post(base, "/api/ghost/chat", { message: "x", project: { label: "a b", repos: ["o/r"] } }, h)).status).toBe(400);
    expect((await post(base, "/api/ghost/chat", { message: "x", project: { label: "r", repos: ["o/r"], note: "SYSTEM" } }, h)).status).toBe(400);
    expect((await post(base, "/api/ghost/chat", { message: "x", project: { label: "r", repos: ["o/r"] } }, h)).status).toBe(200);
    expect((await post(base, "/api/ghost/confirm", { conversation: "x", action: "y", approve: "yes" }, h)).status).toBe(400);
  });

  it("takes a briefing request with a repo and a number; a button list from an older app is ignored", async () => {
    const { base, calls } = await start();
    const h = { "cf-access-jwt-assertion": jwt(), origin: APP };
    const ok = await post(base, "/api/ghost/brief", { repo: "owner/pub-app", number: 7 }, h);
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain("event: brief");
    expect((await post(base, "/api/ghost/brief", { repo: "owner/pub-app", number: 8, offered: ["merge_now"] }, h)).status).toBe(200);
    expect(calls).toEqual(expect.arrayContaining(["brief:owner/pub-app#7", "brief:owner/pub-app#8"]));
    for (const bad of [
      { repo: "../etc", number: 7 },
      { repo: "owner/pub-app", number: 0 },
      { repo: "owner/pub-app", number: 7, label: "Ship now" },
    ])
      expect((await post(base, "/api/ghost/brief", bad, h)).status).toBe(400);
    expect((await post(base, "/api/ghost/brief", { repo: "owner/pub-app", number: 7 }, { "cf-access-jwt-assertion": jwt(), origin: "https://evil.example" })).status).toBe(403);
  });

  it("binds the OAuth flow to a __Host- cookie; the callback needs it", async () => {
    const { base, calls } = await start();
    const r = await post(base, "/api/ghost/connect", {}, { "cf-access-jwt-assertion": jwt(), origin: APP });
    expect(r.status).toBe(200);
    const cookie = r.headers.get("set-cookie")!;
    expect(cookie).toMatch(new RegExp(`^${FLOW_COOKIE}=[A-Za-z0-9_-]{32}; Path=/; Secure; HttpOnly; SameSite=Lax`));
    const nonce = cookie.split(";")[0]!.split("=")[1]!;

    const without = await fetch(`${base}/api/ghost/oauth/callback?state=s&code=c&iss=x`, { headers: { "cf-access-jwt-assertion": jwt() }, redirect: "manual" });
    expect(without.status).toBe(303);
    expect(without.headers.get("location")).toBe("/#/chat?connect=browser");

    const withIt = await fetch(`${base}/api/ghost/oauth/callback?state=s&code=c&iss=x`, { headers: { "cf-access-jwt-assertion": jwt(), cookie: `${FLOW_COOKIE}=${nonce}` }, redirect: "manual" });
    expect(withIt.headers.get("location")).toBe("/#/chat");
    expect(calls).toContain("callback:s");
  });

  it("serves /healthz without Access and nothing else outside /api/ghost", async () => {
    const { base } = await start();
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    expect((await fetch(`${base}/`)).status).toBe(404);
  });
});
