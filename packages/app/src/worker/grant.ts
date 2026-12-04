// The app's MCP grant (ADR-0030 §2-3): the app is a pre-registered OAuth client of the MCP server (ADR-0021 §2), and
// this Durable Object logic is the only place its tokens exist. The browser never sees them.
//
// Why server-side and single-flight: the MCP server rotates refresh tokens and treats a rotated-out one coming back as
// theft. That revokes the grant and deletes the owner's GitHub sign-in on the server (ADR-0021 §3, amended 2026-12-03),
// which would also cut off Claude's connector. So a refresh token is presented at most once, ever:
//   - token acquisition runs under one lock, so two calls can't refresh at once;
//   - before a refresh goes out, the grant is marked in flight; a definite answer clears the mark;
//   - a lost answer (network error, timeout, 5xx, unreadable body), or a mark found at start-up after an eviction,
//     drops the grant and asks the owner to reconnect, instead of presenting the same token again;
//   - a 401 from /mcp drops the grant (it was revoked or replaced); it never triggers a refresh.
// The grant also ends 8 hours after the owner connected (ADR-0024 §4). The MCP server enforces the same cap on its
// side (the client's `max_grant_s`), so the grant can't be refreshed past it with a copy of these tokens either.
import { z } from "zod";
import type { Config } from "./config.js";
import { b64url, constantTimeEqual, fromB64url, randomToken, sha256b64url, utf8, type FetchLike, type LogEntry, type WebKey } from "./util.js";

/** Tools the app's screens use (Inbox, Item and its actions, status). Everything else is refused here (ADR-0030 §1). */
export const APP_TOOLS = ["products", "inbox", "item", "status", "plan", "build", "steer", "fix_review", "discard", "ship", "share_preview", "revoke_share"] as const;
export type AppTool = (typeof APP_TOOLS)[number];
export const isAppTool = (name: unknown): name is AppTool => typeof name === "string" && (APP_TOOLS as readonly string[]).includes(name);

/** ADR-0024 §4: the grant lasts 8 hours from the owner's passkey consent, then the app asks them to reconnect. */
export const MAX_GRANT_S = 8 * 3600;
/** Refresh when the access token has less than this left (the MCP server's access tokens last 1 hour). */
export const REFRESH_MARGIN_S = 120;
/** A pending connection (from /api/connect to the callback) lasts 10 minutes. */
export const FLOW_TTL_S = 600;
const MAX_FLOWS = 20;
const MCP_TIMEOUT_MS = 15_000;
/** The MCP protocol version the app speaks (one the server lists in SUPPORTED_VERSIONS). */
export const MCP_PROTOCOL_VERSION = "2025-11-25";
const MAX_TEXT = 256 * 1024;

export interface StorageLike {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
  list<T>(options: { prefix: string; limit?: number }): Promise<Map<string, T>>;
}

export interface GrantDeps {
  /** Reaches the MCP server (the service binding in production); always `redirect: "manual"`. */
  mcpFetch: FetchLike;
  /** Milliseconds. */
  now: () => number;
  log: (e: LogEntry) => void;
}

/** What the Durable Object keeps: the tokens sealed under GRANT_ENC_KEY, and the times in the clear. */
interface StoredGrant {
  v: 1;
  iv: string;
  ct: string;
  accessExp: number;
  refreshExp: number;
  connectedAt: number;
  /** Set just before a refresh request goes out; cleared by a definite answer. */
  inFlight: boolean;
}

interface Tokens {
  access: string;
  refresh: string;
}

interface Flow {
  verifier: string;
  /** sha256 of the browser nonce in the `__Host-ghost-flow` cookie. */
  browser: string;
  exp: number;
}

/** Why the app isn't connected; each maps to fixed text in the client. */
export type DisconnectReason = "none" | "expired" | "revoked" | "uncertain" | "refresh_failed";

export type CallOutcome =
  | { kind: "ok"; text: string; isError: boolean; structured?: Record<string, unknown> }
  | { kind: "not_connected"; reason: DisconnectReason }
  | { kind: "upstream"; status?: number };

export type CallbackOutcome = { ok: true } | { ok: false; reason: "bad_state" | "expired" | "browser" | "issuer" | "exchange" };

/**
 * The owner's push devices (ADR-0031 §6): the app relays them to the MCP Worker, which stores them and sends the
 * notifications. Each is a POST to the MCP server's `/push/<op>` with this grant's access token.
 */
export type PushOp = "key" | "subscribe" | "unsubscribe";

/** What the MCP server's `/push/*` answers: codes, never text (packages/mcp push.ts). */
const PushAnswer = z.object({
  ok: z.boolean(),
  code: z.enum(["subscribed", "test_failed", "unsubscribed", "disabled", "bad_subscription", "bad_key", "unauthorized", "forbidden_client", "browser"]).optional(),
  enabled: z.boolean().optional(),
  vapidPublicKey: z.string().regex(/^[A-Za-z0-9_-]{87}$/).nullable().optional(),
});
export type PushAnswer = z.infer<typeof PushAnswer>;

export type PushOutcome =
  | { kind: "ok"; status: number; answer: PushAnswer }
  | { kind: "not_connected"; reason: DisconnectReason }
  | { kind: "upstream"; status?: number };

export interface SessionInfo {
  connected: boolean;
  connectedAt?: number;
  /** When the 8-hour cap ends the grant. */
  endsAt?: number;
}

const AAD = utf8("globalhost-app:mcp-grant:v1");

async function aesKey(raw: Uint8Array): Promise<WebKey> {
  return crypto.subtle.importKey("raw", raw as Uint8Array<ArrayBuffer>, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export async function sealTokens(raw: Uint8Array, t: Tokens): Promise<{ iv: string; ct: string }> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: AAD }, await aesKey(raw), utf8(JSON.stringify(t)));
  return { iv: b64url(iv), ct: b64url(new Uint8Array(ct)) };
}

const TokensSchema = z.strictObject({ access: z.string().min(1).max(500), refresh: z.string().min(1).max(500) });

export async function openTokens(raw: Uint8Array, box: { iv: string; ct: string }): Promise<Tokens | undefined> {
  try {
    const pt = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromB64url(box.iv) as Uint8Array<ArrayBuffer>, additionalData: AAD },
      await aesKey(raw),
      fromB64url(box.ct) as Uint8Array<ArrayBuffer>,
    );
    const parsed = TokensSchema.safeParse(JSON.parse(new TextDecoder().decode(pt)));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** The MCP server's token response (RFC 6749 §5.1, packages/mcp tokenResponse). */
const TokenResponse = z.object({
  access_token: z.string().regex(/^[\x21-\x7e]{20,500}$/),
  token_type: z.string().regex(/^bearer$/i),
  // Can be short: the MCP server never issues an access token past the grant's cap.
  expires_in: z.number().int().min(1).max(86_400),
  refresh_token: z.string().regex(/^[\x21-\x7e]{20,500}$/),
});

const TokenError = z.object({ error: z.string().max(100) });

/** One JSON-RPC answer to tools/call (packages/mcp handleMcp). */
const RpcAnswer = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]).nullable(),
  result: z
    .object({
      content: z.array(z.object({ type: z.string(), text: z.string().optional() }).loose()).max(50),
      isError: z.boolean().optional(),
    })
    .loose()
    .optional(),
  error: z.object({ code: z.number(), message: z.string().max(500) }).loose().optional(),
});

type Access = { ok: true; token: string } | { ok: false; outcome: CallOutcome };

export class GrantLogic {
  /** Serializes token acquisition (and so every refresh) within this one Durable Object. */
  private lock: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly storage: StorageLike,
    private readonly cfg: Config,
    private readonly deps: GrantDeps,
  ) {}

  private sec(): number {
    return Math.floor(this.deps.now() / 1000);
  }

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lock.then(fn, fn);
    this.lock = run.catch(() => undefined);
    return run;
  }

  private post(path: string, body: string, headers: Record<string, string>): Promise<Response> {
    return this.deps.mcpFetch(`${this.cfg.mcpOrigin}${path}`, {
      method: "POST",
      headers,
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(MCP_TIMEOUT_MS),
    });
  }

  // ---- connecting ---------------------------------------------------------------------------------------------

  /** Starts a connection: a PKCE verifier and state bound to the browser's nonce. Returns the MCP authorize URL. */
  async connect(browserHash: string): Promise<{ authorizeUrl: string }> {
    const now = this.sec();
    const flows = await this.storage.list<Flow>({ prefix: "flow:" });
    for (const [k, f] of flows) if (f.exp <= now) await this.storage.delete(k);
    const live = [...flows.entries()].filter(([, f]) => f.exp > now).sort(([, a], [, b]) => a.exp - b.exp);
    // Bounded: the oldest pending connections go first.
    while (live.length >= MAX_FLOWS) await this.storage.delete(live.shift()![0]);
    const verifier = randomToken(32);
    const state = randomToken(24);
    await this.storage.put(`flow:${state}`, { verifier, browser: browserHash, exp: now + FLOW_TTL_S } satisfies Flow);
    const q = new URLSearchParams({
      response_type: "code",
      client_id: this.cfg.clientId,
      redirect_uri: this.cfg.redirectUri,
      code_challenge: await sha256b64url(verifier),
      code_challenge_method: "S256",
      state,
      resource: this.cfg.resource,
    });
    return { authorizeUrl: `${this.cfg.mcpOrigin}/authorize?${q.toString()}` };
  }

  /** The redirect back from the MCP server's consent page: checks state, browser and issuer, then redeems the code. */
  async callback(a: { state: string; code: string; iss: string | null; browserHash: string }): Promise<CallbackOutcome> {
    if (!/^[A-Za-z0-9_-]{32}$/.test(a.state)) return { ok: false, reason: "bad_state" };
    const key = `flow:${a.state}`;
    const flow = await this.storage.get<Flow>(key);
    if (!flow) return { ok: false, reason: "bad_state" };
    // Single use, whatever happens next.
    await this.storage.delete(key);
    if (flow.exp <= this.sec()) return { ok: false, reason: "expired" };
    if (!constantTimeEqual(flow.browser, a.browserHash)) return { ok: false, reason: "browser" };
    // RFC 9207: the MCP server names itself (authorization_response_iss_parameter_supported), so a code from any other
    // authorization server is refused before it is sent anywhere.
    if (a.iss !== this.cfg.mcpOrigin) return { ok: false, reason: "issuer" };
    if (!/^[A-Za-z0-9_-]{20,200}$/.test(a.code)) return { ok: false, reason: "exchange" };
    const form = new URLSearchParams({
      grant_type: "authorization_code",
      code: a.code,
      redirect_uri: this.cfg.redirectUri,
      client_id: this.cfg.clientId,
      code_verifier: flow.verifier,
      resource: this.cfg.resource,
    });
    // Taken before the exchange, so the app's 8 hours end no later than the server's (counted from its own exchange).
    const connectedAt = this.sec();
    let parsed: z.infer<typeof TokenResponse> | undefined;
    try {
      const resp = await this.post("/token", form.toString(), { "content-type": "application/x-www-form-urlencoded", accept: "application/json" });
      if (resp.status === 200) {
        const r = TokenResponse.safeParse(await resp.json());
        if (r.success) parsed = r.data;
      }
    } catch {
      parsed = undefined;
    }
    if (!parsed) {
      this.deps.log({ event: "grant", step: "exchange", outcome: "error" });
      return { ok: false, reason: "exchange" };
    }
    // A code is redeemed once: nothing here retries it, so a lost answer just means connecting again.
    await this.withLock(() => this.store({ access: parsed.access_token, refresh: parsed.refresh_token }, parsed.expires_in, connectedAt));
    this.deps.log({ event: "grant", step: "exchange", outcome: "ok" });
    return { ok: true };
  }

  private async store(t: Tokens, expiresIn: number, connectedAt: number): Promise<void> {
    const now = this.sec();
    const box = await sealTokens(this.cfg.grantKey, t);
    const g: StoredGrant = {
      v: 1,
      ...box,
      accessExp: now + expiresIn,
      // The MCP server caps the grant at the same 8 hours (max_grant_s), from a moment no earlier than connectedAt.
      refreshExp: connectedAt + MAX_GRANT_S,
      connectedAt,
      inFlight: false,
    };
    await this.storage.put("grant", g);
  }

  /**
   * Whether a grant is live. Read under the refresh lock: a refresh marks the grant in flight, and reading it then said
   * "not connected" while that refresh was about to succeed (the header showed "Not connected" over data the app had
   * just loaded). After the lock, an in-flight mark is a refresh that never got an answer: not connected.
   */
  session(): Promise<SessionInfo> {
    return this.withLock(() => this.readSession());
  }

  private async readSession(): Promise<SessionInfo> {
    const g = await this.storage.get<StoredGrant>("grant");
    if (!g || g.inFlight || this.sec() >= g.connectedAt + MAX_GRANT_S) return { connected: false };
    return { connected: true, connectedAt: g.connectedAt, endsAt: g.connectedAt + MAX_GRANT_S };
  }

  /**
   * Forgets the grant here first, always, then ends it at the MCP server too (RFC 7009 `/revoke`), best-effort: a lost
   * or refused answer still leaves the app disconnected, and the server's own 8-hour cap ends the grant regardless.
   * The refresh token is sent, never to /token: the server ends the whole grant for any of its tokens, a rotated-out
   * one included, so a refresh left in flight by an eviction is covered too. Returns whether the server confirmed.
   */
  async disconnect(): Promise<{ revoked: boolean }> {
    // Only a failed delete reaches the caller: the grant would still be here. Reading or opening it is best-effort, so a
    // record that can't be read is still deleted and the owner still disconnected, just without a revoke.
    const tokens = await this.withLock(async () => {
      const g = await this.storage.get<StoredGrant>("grant").catch(() => undefined);
      await this.storage.delete("grant");
      return g ? await openTokens(this.cfg.grantKey, g).catch(() => undefined) : undefined;
    });
    if (!tokens) {
      this.deps.log({ event: "grant", step: "disconnect", outcome: "ok", reason: "none" });
      return { revoked: false };
    }
    let revoked: boolean;
    try {
      const form = new URLSearchParams({ token: tokens.refresh, token_type_hint: "refresh_token", client_id: this.cfg.clientId });
      const resp = await this.post("/revoke", form.toString(), { "content-type": "application/x-www-form-urlencoded", accept: "application/json" });
      revoked = resp.status === 200;
      await resp.body?.cancel().catch(() => undefined);
    } catch {
      revoked = false;
    }
    this.deps.log({ event: "grant", step: "disconnect", outcome: revoked ? "ok" : "error", reason: revoked ? "revoked" : "revoke_failed" });
    return { revoked };
  }

  // ---- calling tools ------------------------------------------------------------------------------------------

  private async drop(reason: DisconnectReason): Promise<Access> {
    await this.storage.delete("grant");
    this.deps.log({ event: "grant", step: "drop", outcome: "refused", reason });
    return { ok: false, outcome: { kind: "not_connected", reason } };
  }

  /** A usable access token, refreshing at most once and never presenting a refresh token twice. */
  private access(): Promise<Access> {
    return this.withLock(async (): Promise<Access> => {
      const g = await this.storage.get<StoredGrant>("grant");
      if (!g) return { ok: false, outcome: { kind: "not_connected", reason: "none" } };
      // A refresh started and never got a definite answer (evicted mid-request): its token may be used already.
      if (g.inFlight) return this.drop("uncertain");
      const now = this.sec();
      if (now >= g.connectedAt + MAX_GRANT_S) return this.drop("expired");
      const tokens = await openTokens(this.cfg.grantKey, g);
      if (!tokens) return this.drop("none");
      if (g.accessExp - now > REFRESH_MARGIN_S) return { ok: true, token: tokens.access };
      // Near the cap the server's access token already runs to the end: a refresh would gain nothing, so use it up.
      if (g.accessExp > now && g.accessExp >= g.refreshExp - REFRESH_MARGIN_S) return { ok: true, token: tokens.access };
      if (now >= g.refreshExp) return this.drop("expired");
      return this.refresh(g, tokens);
    });
  }

  private async refresh(g: StoredGrant, tokens: Tokens): Promise<Access> {
    await this.storage.put("grant", { ...g, inFlight: true } satisfies StoredGrant);
    const form = new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens.refresh, client_id: this.cfg.clientId, resource: this.cfg.resource });
    let resp: Response;
    let body: unknown;
    try {
      resp = await this.post("/token", form.toString(), { "content-type": "application/x-www-form-urlencoded", accept: "application/json" });
      body = await resp.json().catch(() => undefined);
    } catch {
      return this.drop("uncertain");
    }
    if (resp.status === 200) {
      const r = TokenResponse.safeParse(body);
      // A 200 means the server rotated: an answer we can't read leaves us without the new pair, and the old one is spent.
      if (!r.success) return this.drop("uncertain");
      await this.store({ access: r.data.access_token, refresh: r.data.refresh_token }, r.data.expires_in, g.connectedAt);
      this.deps.log({ event: "grant", step: "refresh", outcome: "ok" });
      return { ok: true, token: r.data.access_token };
    }
    // The server's own slow_down comes before it looks at the token (packages/mcp token()): nothing was spent.
    if (resp.status === 429 && TokenError.safeParse(body).success && (body as { error: string }).error === "slow_down") {
      await this.storage.put("grant", { ...g, inFlight: false } satisfies StoredGrant);
      return { ok: false, outcome: { kind: "upstream", status: 429 } };
    }
    // A definite refusal (invalid_grant and friends): the grant is over at the server.
    if (resp.status >= 400 && resp.status < 500 && TokenError.safeParse(body).success) return this.drop("refresh_failed");
    // 5xx, a redirect, anything else: the token may or may not have been used.
    return this.drop("uncertain");
  }

  /** Revoked or replaced at the server (a new grant for this client, revoke-all): reconnect, never refresh. */
  private async dropIfCurrent(token: string): Promise<void> {
    await this.withLock(async () => {
      const g = await this.storage.get<StoredGrant>("grant");
      const current = g ? await openTokens(this.cfg.grantKey, g) : undefined;
      // Only drop the grant this call used; a concurrent reconnect may have stored a new one.
      if (current?.access === token) await this.storage.delete("grant");
    });
  }

  /**
   * Relays one push-device request to the MCP server with this grant (ADR-0031 §6). The Worker has already checked
   * Access, the origin and the body's shape; the MCP server checks the grant's client and the subscription again.
   */
  async push(op: PushOp, body: Record<string, unknown>): Promise<PushOutcome> {
    const a = await this.access();
    if (!a.ok) return a.outcome.kind === "ok" ? { kind: "upstream" } : a.outcome;
    let resp: Response;
    try {
      resp = await this.post(`/push/${op}`, JSON.stringify(body), { authorization: `Bearer ${a.token}`, "content-type": "application/json", accept: "application/json" });
    } catch {
      this.deps.log({ event: "push", step: op, outcome: "error", reason: "network" });
      return { kind: "upstream" };
    }
    if (resp.status === 401) {
      await this.dropIfCurrent(a.token);
      this.deps.log({ event: "push", step: op, outcome: "refused", reason: "mcp_401", status: 401 });
      return { kind: "not_connected", reason: "revoked" };
    }
    let answer: PushAnswer;
    try {
      const text = await resp.text();
      if (text.length > 4096) throw new Error("too large");
      answer = PushAnswer.parse(JSON.parse(text));
    } catch {
      this.deps.log({ event: "push", step: op, outcome: "error", reason: "mcp_shape", status: resp.status });
      return { kind: "upstream", status: resp.status };
    }
    this.deps.log({ event: "push", step: op, outcome: answer.ok ? "ok" : "refused", ...(answer.code ? { reason: answer.code } : {}), status: resp.status });
    return { kind: "ok", status: resp.status, answer };
  }

  /** One tools/call through the grant. Arguments are passed through; the MCP server validates them. */
  async call(name: string, args: Record<string, unknown>): Promise<CallOutcome> {
    if (!isAppTool(name)) return { kind: "upstream", status: 400 };
    const a = await this.access();
    if (!a.ok) return a.outcome;
    const id = randomToken(9);
    let resp: Response;
    try {
      resp = await this.post("/mcp", JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }), {
        authorization: `Bearer ${a.token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": MCP_PROTOCOL_VERSION,
      });
    } catch {
      this.deps.log({ event: "tool", tool: name, outcome: "error", reason: "network" });
      return { kind: "upstream" };
    }
    if (resp.status === 401) {
      await this.dropIfCurrent(a.token);
      this.deps.log({ event: "tool", tool: name, outcome: "refused", reason: "mcp_401", status: 401 });
      return { kind: "not_connected", reason: "revoked" };
    }
    if (resp.status !== 200) {
      this.deps.log({ event: "tool", tool: name, outcome: "error", reason: "mcp_status", status: resp.status });
      return { kind: "upstream", status: resp.status };
    }
    let answer: z.infer<typeof RpcAnswer>;
    try {
      const text = await resp.text();
      if (text.length > MAX_TEXT) throw new Error("too large");
      answer = RpcAnswer.parse(JSON.parse(text));
    } catch {
      this.deps.log({ event: "tool", tool: name, outcome: "error", reason: "mcp_shape" });
      return { kind: "upstream" };
    }
    if (answer.id !== id || !answer.result) {
      this.deps.log({ event: "tool", tool: name, outcome: "error", reason: "mcp_rpc" });
      return { kind: "upstream" };
    }
    const text = answer.result.content
      .filter((c) => c.type === "text" && typeof c.text === "string")
      .map((c) => c.text as string)
      .join("\n");
    this.deps.log({ event: "tool", tool: name, outcome: answer.result.isError ? "refused" : "ok" });
    // structuredContent (inbox and item, when asked): passed through as data; the browser validates it and shows every
    // string in it as text. Anything but a plain object is dropped.
    const sc: unknown = answer.result.structuredContent;
    const structured = typeof sc === "object" && sc !== null && !Array.isArray(sc) ? (sc as Record<string, unknown>) : undefined;
    return { kind: "ok", text, isError: answer.result.isError === true, ...(structured ? { structured } : {}) };
  }
}
