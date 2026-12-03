// Test harness: an in-memory Durable Object, a fake GitHub, a software passkey, and a browser-ish cookie jar.
// No network: every outside call goes through the fake fetch, which fails the test on an unexpected URL.
import { createHash, type webcrypto } from "node:crypto";
import type { Env } from "../src/config.js";
import { handle, unauthLimiter } from "../src/index.js";
import { McpState, type StorageLike } from "../src/state.js";
import { b64url, fromB64url, type Deps, type LogEntry } from "../src/util.js";

export const ORIGIN = "https://mcp.globalhost.ai";
export const OWNER_ID = 47403803;
export const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";
// Obviously fake, low-entropy test values.
export const ADMIN_SECRET = "test-admin-".padEnd(40, "x");
export const SETUP_SECRET = "test-setup-".padEnd(40, "z");
export const GH_CLIENT_SECRET = "test-gh-client-secret-".padEnd(40, "y");
export const GH_USER_TOKEN = "ghu_TESTTOKENowner000000000000000000000";
export const GH_OTHER_TOKEN = "ghu_TESTTOKENother000000000000000000000";

export class MemoryStorage implements StorageLike {
  readonly map = new Map<string, unknown>();
  /** The Durable Object alarm's scheduled time (ms), as setAlarm left it. */
  alarm: number | null = null;
  async setAlarm(scheduledTime: number): Promise<void> {
    this.alarm = scheduledTime;
  }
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
    const keys = [...this.map.keys()].filter((k) => k.startsWith(options.prefix)).sort();
    const out = new Map<string, T>();
    for (const k of keys.slice(0, options.limit ?? Infinity)) out.set(k, structuredClone(this.map.get(k)) as T);
    return out;
  }
}

export function makeEnv(overrides: Partial<Env> = {}): { env: Env; storage: MemoryStorage; doCalls: { n: number } } {
  unauthLimiter.reset();
  const storage = new MemoryStorage();
  const dobj = new McpState({ storage });
  const doCalls = { n: 0 };
  const env: Env = {
    STATE: {
      idFromName: (n) => n,
      get: () => ({
        fetch: (req) => {
          doCalls.n++;
          return dobj.fetch(req);
        },
      }),
    },
    PUBLIC_ORIGIN: ORIGIN,
    RP_ID: "mcp.globalhost.ai",
    OWNER_GITHUB_ID: String(OWNER_ID),
    BOT_LOGIN: "globalhost-ai[bot]",
    MCP_CLIENTS: JSON.stringify({ "claude-ai": { name: "Claude", redirect_uris: [CLAUDE_CALLBACK] } }),
    PAUSE_MIRROR_URL: "",
    GRANT_NOTIFY_ISSUE: "",
    GITHUB_APP_CLIENT_ID: "Iv23liTESTCLIENT",
    GITHUB_APP_CLIENT_SECRET: GH_CLIENT_SECRET,
    TOKEN_ENC_KEY: Buffer.alloc(32, 7).toString("base64"),
    ADMIN_SECRET,
    SETUP_SECRET,
    ...overrides,
  };
  return { env, storage, doCalls };
}

// ---- fake outside world ------------------------------------------------------------------------------------

export type Route = (url: URL, init: RequestInit) => Response | Promise<Response> | undefined;

export interface World {
  deps: Deps;
  logs: LogEntry[];
  rawLogs: string[];
  calls: Array<{ url: string; method: string; auth: string | null; body: string | null }>;
  routes: Route[];
  /** Which GitHub user the next code exchange signs in as. */
  signInAs: { id: number; login: string; token: string };
  /** What GitHub answers to DELETE /applications/{client_id}/token|grant. */
  revokeStatus: number;
  /** Every refresh token presented to GitHub's token endpoint (grant_type=refresh_token), in order. */
  refreshCalls: string[];
  /** Overrides GitHub's answer to a refresh (default: a rotated pair). */
  onRefresh?: (form: URLSearchParams) => Response | Promise<Response>;
}

export const jsonResp = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Time comes from Date.now (as in the Durable Object); tests move it with vi.setSystemTime. */
export function makeWorld(): World {
  const world: World = {
    logs: [],
    rawLogs: [],
    calls: [],
    routes: [],
    signInAs: { id: OWNER_ID, login: "anlinguist", token: GH_USER_TOKEN },
    revokeStatus: 204,
    refreshCalls: [],
    deps: undefined as unknown as Deps,
  };
  world.deps = {
    now: () => Date.now(),
    log: (e) => {
      world.logs.push(e);
      world.rawLogs.push(JSON.stringify(e));
    },
    fetch: async (input, init = {}) => {
      const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
      const headers = new Headers(init.headers);
      world.calls.push({ url: url.toString(), method: init.method ?? "GET", auth: headers.get("authorization"), body: typeof init.body === "string" ? init.body : null });
      if (url.origin === "https://github.com" && url.pathname === "/login/oauth/access_token") {
        const form = new URLSearchParams(String(init.body));
        if (form.get("grant_type") === "refresh_token") {
          world.refreshCalls.push(form.get("refresh_token") ?? "");
          if (world.onRefresh) return world.onRefresh(form);
          // GitHub rotates the refresh token on every use; the access token stays the one the fixtures accept.
          return jsonResp({
            access_token: world.signInAs.token,
            token_type: "bearer",
            expires_in: 28800,
            refresh_token: `ghr_TESTROTATED${world.refreshCalls.length}`.padEnd(40, "0"),
            refresh_token_expires_in: 15897600,
          });
        }
        if (form.get("code") === "bad") return jsonResp({ error: "bad_verification_code" });
        return jsonResp({ access_token: world.signInAs.token, token_type: "bearer", expires_in: 28800, refresh_token: "ghr_TESTREFRESH000000000000000000000000", refresh_token_expires_in: 15897600 });
      }
      if (url.origin === "https://api.github.com" && url.pathname === "/user") {
        const auth = headers.get("authorization");
        if (auth === `Bearer ${world.signInAs.token}`) return jsonResp({ id: world.signInAs.id, login: world.signInAs.login, type: "User" });
        return jsonResp({ message: "Bad credentials" }, 401);
      }
      if (url.pathname.startsWith("/applications/") && init.method === "DELETE") return new Response(null, { status: world.revokeStatus });
      for (const r of world.routes) {
        const resp = await r(url, init);
        if (resp) return resp;
      }
      throw new Error(`unexpected fetch ${init.method ?? "GET"} ${url}`);
    },
  };
  return world;
}

// ---- a browser: cookies and redirects ----------------------------------------------------------------------

export class Browser {
  cookies = new Map<string, string>();
  constructor(
    private readonly env: Env,
    private readonly world: World,
    readonly ip = "203.0.113.7",
  ) {}

  async request(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.cookies.size) headers.set("cookie", [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    headers.set("cf-connecting-ip", this.ip);
    const resp = await handle(new Request(new URL(path, ORIGIN), { ...init, headers }), this.env, this.world.deps);
    const sc = resp.headers.get("set-cookie");
    if (sc) {
      const [pair] = sc.split(";");
      const i = pair!.indexOf("=");
      this.cookies.set(pair!.slice(0, i), pair!.slice(i + 1));
    }
    return resp;
  }

  postJson(path: string, body: unknown, origin = ORIGIN): Promise<Response> {
    return this.request(path, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify(body) });
  }
}

/** Pulls the embedded page data (`<script id="data">`) out of an HTML response. */
export async function pageData<T = Record<string, unknown>>(resp: Response): Promise<T> {
  const html = await resp.text();
  const m = /<script id="data" type="application\/json">(.*?)<\/script>/s.exec(html);
  if (!m) throw new Error(`no page data in: ${html.slice(0, 300)}`);
  return JSON.parse(m[1]!) as T;
}

/** From a 302 to GitHub, the `state` the callback must echo. */
export function githubState(resp: Response): string {
  const loc = new URL(resp.headers.get("location") ?? "");
  if (loc.origin !== "https://github.com") throw new Error(`not a GitHub redirect: ${loc}`);
  return loc.searchParams.get("state") ?? "";
}

// ---- a software passkey (ES256, "none" attestation) --------------------------------------------------------

function cbor(value: unknown): Uint8Array {
  const parts: number[] = [];
  const head = (major: number, n: number) => {
    if (n < 24) parts.push((major << 5) | n);
    else if (n < 256) parts.push((major << 5) | 24, n);
    else parts.push((major << 5) | 25, n >> 8, n & 255);
  };
  const enc = (v: unknown): void => {
    if (typeof v === "number") {
      if (v >= 0) head(0, v);
      else head(1, -1 - v);
    } else if (typeof v === "string") {
      const b = new TextEncoder().encode(v);
      head(3, b.length);
      parts.push(...b);
    } else if (v instanceof Uint8Array) {
      head(2, v.length);
      parts.push(...v);
    } else if (v instanceof Map) {
      head(5, v.size);
      for (const [k, x] of v) {
        enc(k);
        enc(x);
      }
    } else throw new Error("cbor: unsupported");
  };
  enc(value);
  return new Uint8Array(parts);
}

const sha256 = (data: Uint8Array) => new Uint8Array(createHash("sha256").update(data).digest());
const concat = (...xs: Uint8Array[]) => {
  const out = new Uint8Array(xs.reduce((n, x) => n + x.length, 0));
  let o = 0;
  for (const x of xs) {
    out.set(x, o);
    o += x.length;
  }
  return out;
};

/** WebCrypto's raw r||s ECDSA signature to the DER form WebAuthn uses. */
function rawToDer(sig: Uint8Array): Uint8Array {
  const int = (b: Uint8Array) => {
    let i = 0;
    while (i < b.length - 1 && b[i] === 0) i++;
    let v = b.slice(i);
    if (v[0]! & 0x80) v = concat(new Uint8Array([0]), v);
    return concat(new Uint8Array([0x02, v.length]), v);
  };
  const body = concat(int(sig.slice(0, 32)), int(sig.slice(32)));
  return concat(new Uint8Array([0x30, body.length]), body);
}

export class SoftPasskey {
  readonly credId = crypto.getRandomValues(new Uint8Array(16));
  counter = 0;
  private keys!: webcrypto.CryptoKeyPair;
  constructor(
    readonly rpId = "mcp.globalhost.ai",
    readonly origin = ORIGIN,
  ) {}

  get id(): string {
    return b64url(this.credId);
  }

  async init(): Promise<this> {
    this.keys = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as webcrypto.CryptoKeyPair;
    return this;
  }

  private clientData(type: string, challenge: string, origin = this.origin, extra: { crossOrigin?: boolean; topOrigin?: string } = {}): Uint8Array {
    return new TextEncoder().encode(JSON.stringify({ type, challenge, origin, crossOrigin: extra.crossOrigin ?? false, ...(extra.topOrigin ? { topOrigin: extra.topOrigin } : {}) }));
  }

  /** The public key as `{ id, jwk }`: what the ship page's /register prints for owner-passkeys and SHIP_PASSKEYS. */
  async publicJwk(): Promise<{ id: string; jwk: { kty: "EC"; crv: "P-256"; x: string; y: string } }> {
    const jwk = await crypto.subtle.exportKey("jwk", this.keys.publicKey);
    return { id: this.id, jwk: { kty: "EC", crv: "P-256", x: jwk.x!, y: jwk.y! } };
  }

  async register(challenge: string, opts: { uv?: boolean } = {}) {
    const jwk = await crypto.subtle.exportKey("jwk", this.keys.publicKey);
    const cose = cbor(
      new Map<number, unknown>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, fromB64url(jwk.x!)],
        [-3, fromB64url(jwk.y!)],
      ]),
    );
    const flags = 0x01 | (opts.uv === false ? 0 : 0x04) | 0x40;
    const authData = concat(
      sha256(new TextEncoder().encode(this.rpId)),
      new Uint8Array([flags, 0, 0, 0, 0]),
      new Uint8Array(16),
      new Uint8Array([0, this.credId.length]),
      this.credId,
      cose,
    );
    const attestationObject = cbor(
      new Map<string, unknown>([
        ["fmt", "none"],
        ["attStmt", new Map()],
        ["authData", authData],
      ]),
    );
    return {
      id: this.id,
      rawId: this.id,
      type: "public-key",
      clientExtensionResults: {},
      response: { clientDataJSON: b64url(this.clientData("webauthn.create", challenge)), attestationObject: b64url(attestationObject), transports: ["internal"] },
    };
  }

  async assert(challenge: string, opts: { uv?: boolean; origin?: string; crossOrigin?: boolean; topOrigin?: string } = {}) {
    this.counter++;
    const flags = 0x01 | (opts.uv === false ? 0 : 0x04);
    const c = this.counter;
    const authData = concat(sha256(new TextEncoder().encode(this.rpId)), new Uint8Array([flags, (c >>> 24) & 255, (c >>> 16) & 255, (c >>> 8) & 255, c & 255]));
    const clientDataJSON = this.clientData("webauthn.get", challenge, opts.origin, opts);
    const sig = new Uint8Array(
      await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, this.keys.privateKey, concat(authData, sha256(clientDataJSON))),
    );
    return {
      id: this.id,
      rawId: this.id,
      type: "public-key",
      clientExtensionResults: {},
      response: { clientDataJSON: b64url(clientDataJSON), authenticatorData: b64url(authData), signature: b64url(rawToDer(sig)) },
    };
  }
}

// ---- end-to-end helpers ------------------------------------------------------------------------------------

/** Runs the whole setup: secret, GitHub sign-in as the owner, passkey registration. */
export async function registerOwnerPasskey(env: Env, world: World, secret = SETUP_SECRET): Promise<SoftPasskey> {
  const browser = new Browser(env, world);
  const key = await new SoftPasskey().init();
  const start = await browser.request("/setup", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN }, body: `secret=${encodeURIComponent(secret)}` });
  const cb = await browser.request(`/github/callback?code=ok&state=${githubState(start)}`);
  const data = await pageData<{ flow: string; options: { challenge: string } }>(cb);
  const fin = await browser.postJson("/setup/finish", { flow: data.flow, response: await key.register(data.options.challenge) });
  if (fin.status !== 200) throw new Error(`setup failed: ${fin.status} ${await fin.text()}`);
  return key;
}

export const VERIFIER = "v".repeat(20) + "erifier-for-pkce-tests-0123456789";
export const challengeFor = (verifier: string) => b64url(sha256(new TextEncoder().encode(verifier)));

export function authorizeUrl(params: Partial<Record<string, string>> = {}): string {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: "claude-ai",
    redirect_uri: CLAUDE_CALLBACK,
    code_challenge: challengeFor(VERIFIER),
    code_challenge_method: "S256",
    state: "client-state-1",
    resource: `${ORIGIN}/mcp`,
    ...params,
  });
  for (const [k, v] of Object.entries(params)) if (v === undefined) q.delete(k);
  return `/authorize?${q}`;
}

/** Authorize -> GitHub -> consent page. Returns the browser and the consent page data. */
export async function toConsent(env: Env, world: World, browser = new Browser(env, world)) {
  const a = await browser.request(authorizeUrl());
  if (a.status !== 302) throw new Error(`authorize: ${a.status} ${await a.text()}`);
  const cb = await browser.request(`/github/callback?code=ok&state=${githubState(a)}`);
  if (cb.status !== 200) throw new Error(`callback: ${cb.status} ${await cb.text()}`);
  const data = await pageData<{ flow: string; options: { challenge: string } }>(cb);
  return { browser, data };
}

/** The full grant: consent with the passkey, then the token exchange. */
export async function connect(env: Env, world: World, key: SoftPasskey): Promise<{ access_token: string; refresh_token: string; expires_in: number }> {
  const { browser, data } = await toConsent(env, world);
  const c = await browser.postJson("/consent", { flow: data.flow, response: await key.assert(data.options.challenge) });
  const body = (await c.json()) as { redirect?: string; message?: string };
  if (!body.redirect) throw new Error(`consent: ${c.status} ${body.message}`);
  const code = new URL(body.redirect).searchParams.get("code")!;
  const t = await tokenRequest(env, world, { grant_type: "authorization_code", client_id: "claude-ai", code, redirect_uri: CLAUDE_CALLBACK, code_verifier: VERIFIER, resource: `${ORIGIN}/mcp` });
  if (t.status !== 200) throw new Error(`token: ${t.status} ${await t.text()}`);
  return (await t.json()) as { access_token: string; refresh_token: string; expires_in: number };
}

export function tokenRequest(env: Env, world: World, form: Record<string, string>, ip = "160.79.104.10"): Promise<Response> {
  return handle(
    new Request(`${ORIGIN}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": ip },
      body: new URLSearchParams(form).toString(),
    }),
    env,
    world.deps,
  );
}

let rpcId = 0;
export async function mcp(env: Env, world: World, accessToken: string | null, method: string, params?: unknown): Promise<Response> {
  return handle(
    new Request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, ...(params === undefined ? {} : { params }) }),
    }),
    env,
    world.deps,
  );
}

export async function callTool(env: Env, world: World, accessToken: string, name: string, args: unknown = {}) {
  const r = await mcp(env, world, accessToken, "tools/call", { name, arguments: args });
  const body = (await r.json()) as { result?: { content: Array<{ text: string }>; isError?: boolean }; error?: { message: string } };
  if (!body.result) throw new Error(`tools/call ${name}: ${JSON.stringify(body.error)}`);
  return { text: body.result.content.map((c) => c.text).join("\n"), isError: body.result.isError ?? false };
}
