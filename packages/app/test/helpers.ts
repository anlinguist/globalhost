// Test harness: an Access team with a real RSA key, an in-memory Durable Object, a fake assets binding and a fake MCP
// server. No network: every outside call goes through a fake fetch that fails the test on an unexpected URL.
import { webcrypto } from "node:crypto";
import { resetAccessCache } from "../src/worker/access.js";
import type { Env } from "../src/worker/config.js";
import type { StorageLike } from "../src/worker/grant.js";
import { AppState, handle, type Deps } from "../src/worker/index.js";
import type { FetchLike, LogEntry } from "../src/worker/util.js";

export const APP = "https://app.globalhost.ai";
export const MCP = "https://mcp.globalhost.ai";
export const TEAM = "test-team.cloudflareaccess.com";
export const AUD = "a".repeat(64);
export const OWNER = "owner@example.com";
export const KEY_B64 = Buffer.alloc(32, 9).toString("base64");

export class MemoryStorage implements StorageLike {
  readonly map = new Map<string, unknown>();
  async get<T>(key: string): Promise<T | undefined> {
    const v = this.map.get(key);
    return v === undefined ? undefined : (structuredClone(v) as T);
  }
  async put(key: string, value: unknown): Promise<void> {
    this.map.set(key, structuredClone(value));
  }
  async delete(key: string): Promise<boolean> {
    return this.map.delete(key);
  }
  async list<T>(options: { prefix: string; limit?: number }): Promise<Map<string, T>> {
    const out = new Map<string, T>();
    for (const k of [...this.map.keys()].filter((k) => k.startsWith(options.prefix)).sort().slice(0, options.limit ?? Infinity)) {
      out.set(k, structuredClone(this.map.get(k)) as T);
    }
    return out;
  }
}

// ---- Access -----------------------------------------------------------------------------------------------------------

const b64u = (b: Uint8Array | string) => Buffer.from(b).toString("base64url");

export interface AccessTeam {
  kid: string;
  jwks: unknown;
  sign(claims: Record<string, unknown>, opts?: { kid?: string; key?: webcrypto.CryptoKey; alg?: string }): Promise<string>;
  otherKey: webcrypto.CryptoKey;
}

async function rsa(): Promise<webcrypto.CryptoKeyPair> {
  return webcrypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
}

export async function makeAccessTeam(): Promise<AccessTeam> {
  const pair = await rsa();
  const other = await rsa();
  const jwk = await webcrypto.subtle.exportKey("jwk", pair.publicKey);
  const kid = "test-kid-1";
  return {
    kid,
    jwks: { keys: [{ kty: "RSA", kid, n: jwk.n, e: jwk.e, alg: "RS256" }] },
    otherKey: other.privateKey,
    async sign(claims, opts = {}) {
      const head = b64u(JSON.stringify({ alg: opts.alg ?? "RS256", kid: opts.kid ?? kid, typ: "JWT" }));
      const body = b64u(JSON.stringify(claims));
      const sig = await webcrypto.subtle.sign("RSASSA-PKCS1-v1_5", opts.key ?? pair.privateKey, new TextEncoder().encode(`${head}.${body}`));
      return `${head}.${body}.${b64u(new Uint8Array(sig))}`;
    },
  };
}

export function ownerClaims(now = Math.floor(Date.now() / 1000)): Record<string, unknown> {
  return { aud: [AUD], email: OWNER, exp: now + 3600, iat: now, nbf: now - 1, iss: `https://${TEAM}`, sub: "owner-sub", type: "app" };
}

// ---- the app under test --------------------------------------------------------------------------------------------------

export interface McpCall {
  path: string;
  headers: Headers;
  body: string;
}

export interface Harness {
  env: Env;
  deps: Deps;
  storage: MemoryStorage;
  team: AccessTeam;
  logs: LogEntry[];
  mcpCalls: McpCall[];
  /** Replaces the fake MCP server. */
  setMcp(fn: (path: string, init: RequestInit) => Promise<Response> | Response): void;
  /** A request to the app with the owner's Access JWT (unless `jwt` is given, or null for none). */
  req(path: string, init?: RequestInit & { jwt?: string | null }): Promise<Request>;
  fetch(path: string, init?: RequestInit & { jwt?: string | null }): Promise<Response>;
}

export const jsonResp = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export async function makeHarness(overrides: Partial<Env> = {}): Promise<Harness> {
  resetAccessCache();
  const team = await makeAccessTeam();
  const logs: LogEntry[] = [];
  const storage = new MemoryStorage();
  const mcpCalls: McpCall[] = [];
  let mcp: (path: string, init: RequestInit) => Promise<Response> | Response = () => {
    throw new Error("unexpected MCP call");
  };
  const mcpFetch: FetchLike = async (input, init) => {
    const u = new URL(input);
    if (u.origin !== MCP) throw new Error(`MCP fetch to another origin: ${u.origin}`);
    if (init.redirect !== "manual") throw new Error("MCP fetch must not follow redirects");
    mcpCalls.push({ path: u.pathname, headers: new Headers(init.headers), body: typeof init.body === "string" ? init.body : "" });
    return mcp(u.pathname, init);
  };
  const log = (e: LogEntry) => logs.push(e);
  const env: Env = {
    STATE: undefined as unknown as Env["STATE"],
    ASSETS: {
      fetch: async (r: Request) => {
        const p = new URL(r.url).pathname;
        if (p === "/" || p === "/app.js") {
          return new Response(p === "/" ? "<!doctype html><title>t</title>" : "export {};", {
            headers: { "content-type": p === "/" ? "text/html" : "text/javascript", "access-control-allow-origin": "*" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    },
    APP_ORIGIN: APP,
    MCP_ORIGIN: MCP,
    OAUTH_CLIENT_ID: "ghost-app",
    ACCESS_TEAM_DOMAIN: TEAM,
    ACCESS_AUD: AUD,
    OWNER_EMAILS: OWNER,
    GRANT_ENC_KEY: KEY_B64,
    ...overrides,
  };
  const dobj = new AppState({ storage }, env, { mcpFetch, now: () => Date.now(), log });
  env.STATE = { idFromName: (n) => n, get: () => ({ fetch: (r) => dobj.fetch(r) }) };
  const deps: Deps = {
    now: () => Date.now(),
    log,
    fetch: async (input) => {
      if (input === `https://${TEAM}/cdn-cgi/access/certs`) return jsonResp(team.jwks);
      throw new Error(`unexpected fetch ${input}`);
    },
  };
  const h: Harness = {
    env,
    deps,
    storage,
    team,
    logs,
    mcpCalls,
    setMcp(fn) {
      mcp = fn;
    },
    async req(path, init = {}) {
      const { jwt, ...rest } = init;
      const headers = new Headers(rest.headers);
      const token = jwt === undefined ? await team.sign(ownerClaims()) : jwt;
      if (token !== null) headers.set("cf-access-jwt-assertion", token);
      return new Request(`${APP}${path}`, { ...rest, headers });
    },
    async fetch(path, init = {}) {
      return handle(await h.req(path, init), env, deps);
    },
  };
  return h;
}

/** Headers of a same-origin fetch from the app's page. */
export const SAME_ORIGIN = { origin: APP, "sec-fetch-site": "same-origin", "content-type": "application/json" } as const;

/** A token response like packages/mcp tokenResponse. */
export function tokenBody(n: number, expiresIn = 3600): Record<string, unknown> {
  return {
    access_token: `gha_mcp_${"A".repeat(40)}${String(n).padStart(3, "0")}`,
    token_type: "Bearer",
    expires_in: expiresIn,
    refresh_token: `ghr_mcp_${"R".repeat(40)}${String(n).padStart(3, "0")}`,
    scope: "factory:read",
  };
}

/** A tools/call answer for the request body `body`. */
export function rpcText(body: string, text: string, isError = false): Response {
  const id = (JSON.parse(body) as { id: string }).id;
  return jsonResp({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) } });
}

/** Connects the harness's app: /api/connect, then the callback with a code the fake MCP accepts. */
export async function connect(h: Harness, n = 1): Promise<void> {
  const r = await h.fetch("/api/connect", { method: "POST", headers: SAME_ORIGIN, body: "{}" });
  const cookie = /__Host-ghost-flow=([^;]+)/.exec(r.headers.get("set-cookie") ?? "")![1]!;
  const { authorizeUrl } = (await r.json()) as { authorizeUrl: string };
  const state = new URL(authorizeUrl).searchParams.get("state")!;
  const prev = h.mcpCalls.length;
  h.setMcp((path) => (path === "/token" ? jsonResp(tokenBody(n)) : new Response(null, { status: 500 })));
  const cb = await h.fetch(`/oauth/callback?code=${"c".repeat(43)}&state=${state}&iss=${encodeURIComponent(MCP)}`, { headers: { cookie: `__Host-ghost-flow=${cookie}` } });
  if (cb.status !== 303) throw new Error(`connect failed: ${cb.status}`);
  h.mcpCalls.splice(prev);
}
