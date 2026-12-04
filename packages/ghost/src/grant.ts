/**
 * The owner's MCP grant (ADR-0024 §4): this backend is a pre-registered OAuth client of the MCP server (ADR-0021 §2),
 * and this module is the only place its tokens exist. The browser never sees them, and neither does the Managed
 * Agents session: tool calls come back to the backend, which calls the MCP server itself.
 *
 * At rest the grant is KMS-sealed in Secret Manager (GrantVault). The refresh token lives as ADR-0021 says (7-day,
 * rotating); there is no 8-hour reconnect (ADR-0024's 2026-12-03 note).
 *
 * The MCP server treats a rotated-out refresh token coming back as theft, which revokes the grant and the owner's
 * GitHub sign-in (cutting off Claude's connector too). So a refresh token is presented at most once, ever:
 *   - in this process, token acquisition runs under one lock;
 *   - across processes (Cloud Run overlaps revisions while it rolls out), a refresh first takes a create-only lease
 *     object in the control bucket. A lease held by someone else and younger than LEASE_STALE_MS means "busy, try
 *     again"; an older one means a refresh may have gone out and never been answered, so the grant is dropped;
 *   - a lost answer (network error, timeout, 5xx, unreadable body), or a new grant we couldn't store, drops the grant
 *     and asks the owner to reconnect rather than presenting the same token again;
 *   - a 401 from /mcp drops the grant (revoked or replaced) without refreshing.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { FetchLike, GrantVault, ObjectStore } from "./gcp.js";
import type { Logger } from "./log.js";

export const REFRESH_MARGIN_S = 120;
export const FLOW_TTL_S = 600;
const MAX_FLOWS = 20;
const MCP_TIMEOUT_MS = 30_000;
export const MCP_PROTOCOL_VERSION = "2025-11-25";
const MAX_TEXT = 256 * 1024;
export const LEASE_OBJECT = "ghost-state/grant-refresh.lock";
export const LEASE_STALE_MS = 90_000;

export interface GrantConfig {
  mcpOrigin: string;
  clientId: string;
  redirectUri: string;
  resource: string;
}

export interface GrantDeps {
  vault: GrantVault;
  store: ObjectStore;
  mcpFetch: FetchLike;
  now: () => number;
  log: Logger;
}

const StoredGrant = z.strictObject({
  v: z.literal(1),
  access: z.string().min(1).max(500),
  refresh: z.string().min(1).max(500),
  accessExp: z.number(),
  connectedAt: z.number(),
});
type StoredGrant = z.infer<typeof StoredGrant>;

const TokenResponse = z.object({
  access_token: z.string().regex(/^[\x21-\x7e]{20,500}$/),
  token_type: z.string().regex(/^bearer$/i),
  expires_in: z.number().int().min(1).max(86_400),
  refresh_token: z.string().regex(/^[\x21-\x7e]{20,500}$/),
});
const TokenError = z.object({ error: z.string().max(100) });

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

export type DisconnectReason = "none" | "revoked" | "uncertain" | "refresh_failed";

export type CallOutcome =
  | { kind: "ok"; text: string; isError: boolean; structured?: Record<string, unknown> }
  | { kind: "not_connected"; reason: DisconnectReason }
  | { kind: "upstream"; status?: number };

export type CallbackOutcome = { ok: true } | { ok: false; reason: "bad_state" | "expired" | "browser" | "issuer" | "exchange" };

type Access = { ok: true; token: string } | { ok: false; outcome: CallOutcome };

interface Flow {
  verifier: string;
  browser: string;
  exp: number;
}

const b64url = (b: Buffer) => b.toString("base64url");
export const randomToken = (bytes: number) => b64url(randomBytes(bytes));
export const sha256b64url = (s: string) => b64url(createHash("sha256").update(s).digest());
const sameText = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export class McpGrant {
  private lock: Promise<unknown> = Promise.resolve();
  private readonly flows = new Map<string, Flow>();

  constructor(
    private readonly cfg: GrantConfig,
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
    return this.deps.mcpFetch(`${this.cfg.mcpOrigin}${path}`, { method: "POST", headers, body, redirect: "manual", signal: AbortSignal.timeout(MCP_TIMEOUT_MS) });
  }

  private async read(): Promise<StoredGrant | null> {
    const raw = await this.deps.vault.load();
    if (raw === null) return null;
    try {
      const r = StoredGrant.safeParse(JSON.parse(raw));
      return r.success ? r.data : null;
    } catch {
      return null;
    }
  }

  private write(g: StoredGrant | null): Promise<void> {
    return this.deps.vault.save(g === null ? null : JSON.stringify(g));
  }

  // ---- connecting ---------------------------------------------------------------------------------------------------

  /** PKCE verifier and state bound to the browser's nonce (a `__Host-` cookie). Returns the MCP authorize URL. */
  connect(browserHash: string): { authorizeUrl: string } {
    const now = this.sec();
    for (const [k, f] of this.flows) if (f.exp <= now) this.flows.delete(k);
    while (this.flows.size >= MAX_FLOWS) this.flows.delete(this.flows.keys().next().value as string);
    const verifier = randomToken(32);
    const state = randomToken(24);
    this.flows.set(state, { verifier, browser: browserHash, exp: now + FLOW_TTL_S });
    const q = new URLSearchParams({
      response_type: "code",
      client_id: this.cfg.clientId,
      redirect_uri: this.cfg.redirectUri,
      code_challenge: sha256b64url(verifier),
      code_challenge_method: "S256",
      state,
      resource: this.cfg.resource,
    });
    return { authorizeUrl: `${this.cfg.mcpOrigin}/authorize?${q}` };
  }

  async callback(a: { state: string; code: string; iss: string | null; browserHash: string }): Promise<CallbackOutcome> {
    if (!/^[A-Za-z0-9_-]{32}$/.test(a.state)) return { ok: false, reason: "bad_state" };
    const flow = this.flows.get(a.state);
    if (!flow) return { ok: false, reason: "bad_state" };
    this.flows.delete(a.state);
    if (flow.exp <= this.sec()) return { ok: false, reason: "expired" };
    if (!sameText(flow.browser, a.browserHash)) return { ok: false, reason: "browser" };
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
      this.deps.log("WARNING", "grant", { step: "exchange", outcome: "error" });
      return { ok: false, reason: "exchange" };
    }
    const p = parsed;
    try {
      await this.withLock(() => this.write({ v: 1, access: p.access_token, refresh: p.refresh_token, accessExp: connectedAt + p.expires_in, connectedAt }));
    } catch {
      this.deps.log("ERROR", "grant", { step: "exchange", outcome: "error", reason: "store" });
      return { ok: false, reason: "exchange" };
    }
    this.deps.log("INFO", "grant", { step: "exchange", outcome: "ok" });
    return { ok: true };
  }

  async connected(): Promise<boolean> {
    return (await this.read().catch(() => null)) !== null;
  }

  /** Forgets the grant here, then ends it at the MCP server (RFC 7009 `/revoke`), best-effort. */
  async disconnect(): Promise<{ revoked: boolean }> {
    const g = await this.withLock(async () => {
      const cur = await this.read().catch(() => null);
      await this.write(null);
      return cur;
    });
    if (!g) return { revoked: false };
    let revoked: boolean;
    try {
      const form = new URLSearchParams({ token: g.refresh, token_type_hint: "refresh_token", client_id: this.cfg.clientId });
      const resp = await this.post("/revoke", form.toString(), { "content-type": "application/x-www-form-urlencoded", accept: "application/json" });
      revoked = resp.status === 200;
      await resp.body?.cancel().catch(() => undefined);
    } catch {
      revoked = false;
    }
    this.deps.log("INFO", "grant", { step: "disconnect", outcome: revoked ? "ok" : "error" });
    return { revoked };
  }

  // ---- tokens -------------------------------------------------------------------------------------------------------

  private async drop(reason: DisconnectReason): Promise<Access> {
    await this.write(null).catch(() => undefined);
    this.deps.log("WARNING", "grant", { step: "drop", outcome: "refused", reason });
    return { ok: false, outcome: { kind: "not_connected", reason } };
  }

  private access(): Promise<Access> {
    return this.withLock(async (): Promise<Access> => {
      let g: StoredGrant | null;
      try {
        g = await this.read();
      } catch {
        return { ok: false, outcome: { kind: "upstream", status: 503 } };
      }
      if (!g) return { ok: false, outcome: { kind: "not_connected", reason: "none" } };
      if (g.accessExp - this.sec() > REFRESH_MARGIN_S) return { ok: true, token: g.access };
      return this.refresh();
    });
  }

  private async refresh(): Promise<Access> {
    const leaseBody = JSON.stringify({ at: this.deps.now(), by: randomToken(9) });
    const taken = await this.deps.store.write(LEASE_OBJECT, leaseBody, "0").catch(() => "error" as const);
    if (taken === "error") return { ok: false, outcome: { kind: "upstream", status: 503 } };
    if (taken === "conflict") {
      const held = await this.deps.store.read(LEASE_OBJECT).catch(() => null);
      let at: number;
      try {
        at = Number((JSON.parse(held?.body ?? "{}") as { at?: unknown }).at) || 0;
      } catch {
        at = 0;
      }
      if (held && this.deps.now() - at < LEASE_STALE_MS) return { ok: false, outcome: { kind: "upstream", status: 503 } };
      // A refresh started and never finished: its token may be spent. Never present it again.
      await this.deps.store.delete(LEASE_OBJECT, held?.generation).catch(() => undefined);
      return this.drop("uncertain");
    }
    const release = () => this.deps.store.delete(LEASE_OBJECT).catch(() => undefined);
    // Another process may have refreshed just before we took the lease.
    let g: StoredGrant | null;
    try {
      g = await this.read();
    } catch {
      await release();
      return { ok: false, outcome: { kind: "upstream", status: 503 } };
    }
    if (!g) {
      await release();
      return { ok: false, outcome: { kind: "not_connected", reason: "none" } };
    }
    if (g.accessExp - this.sec() > REFRESH_MARGIN_S) {
      await release();
      return { ok: true, token: g.access };
    }
    const form = new URLSearchParams({ grant_type: "refresh_token", refresh_token: g.refresh, client_id: this.cfg.clientId, resource: this.cfg.resource });
    let resp: Response;
    let body: unknown;
    try {
      resp = await this.post("/token", form.toString(), { "content-type": "application/x-www-form-urlencoded", accept: "application/json" });
      body = await resp.json().catch(() => undefined);
    } catch {
      const out = await this.drop("uncertain");
      await release();
      return out;
    }
    if (resp.status === 200) {
      const r = TokenResponse.safeParse(body);
      if (!r.success) {
        const out = await this.drop("uncertain");
        await release();
        return out;
      }
      try {
        await this.write({ v: 1, access: r.data.access_token, refresh: r.data.refresh_token, accessExp: this.sec() + r.data.expires_in, connectedAt: g.connectedAt });
      } catch {
        // The old pair is spent and the new one couldn't be kept: reconnect.
        const out = await this.drop("uncertain");
        await release();
        return out;
      }
      await release();
      this.deps.log("INFO", "grant", { step: "refresh", outcome: "ok" });
      return { ok: true, token: r.data.access_token };
    }
    if (resp.status === 429 && TokenError.safeParse(body).success && (body as { error: string }).error === "slow_down") {
      await release();
      return { ok: false, outcome: { kind: "upstream", status: 429 } };
    }
    const out = await this.drop(resp.status >= 400 && resp.status < 500 && TokenError.safeParse(body).success ? "refresh_failed" : "uncertain");
    await release();
    return out;
  }

  private async dropIfCurrent(token: string): Promise<void> {
    await this.withLock(async () => {
      const g = await this.read().catch(() => null);
      if (g?.access === token) await this.write(null).catch(() => undefined);
    });
  }

  /** One tools/call. The tool name and arguments were validated by the policy before this. */
  async call(name: string, args: Record<string, unknown>): Promise<CallOutcome> {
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
      this.deps.log("WARNING", "mcp", { tool: name, outcome: "error", reason: "network" });
      return { kind: "upstream" };
    }
    if (resp.status === 401) {
      await this.dropIfCurrent(a.token);
      this.deps.log("WARNING", "mcp", { tool: name, outcome: "refused", reason: "mcp_401" });
      return { kind: "not_connected", reason: "revoked" };
    }
    if (resp.status !== 200) {
      this.deps.log("WARNING", "mcp", { tool: name, outcome: "error", status: resp.status });
      return { kind: "upstream", status: resp.status };
    }
    let answer: z.infer<typeof RpcAnswer>;
    try {
      const text = await resp.text();
      if (text.length > MAX_TEXT) throw new Error("too large");
      answer = RpcAnswer.parse(JSON.parse(text));
    } catch {
      return { kind: "upstream" };
    }
    if (answer.id !== id || !answer.result) return { kind: "upstream" };
    const text = answer.result.content
      .filter((c) => c.type === "text" && typeof c.text === "string")
      .map((c) => c.text as string)
      .join("\n");
    const sc: unknown = answer.result.structuredContent;
    const structured = typeof sc === "object" && sc !== null && !Array.isArray(sc) ? (sc as Record<string, unknown>) : undefined;
    this.deps.log("INFO", "mcp", { tool: name, outcome: answer.result.isError ? "refused" : "ok" });
    return { kind: "ok", text, isError: answer.result.isError === true, ...(structured ? { structured } : {}) };
  }
}
