// The one Durable Object (ADR-0021 §1): OAuth grants, pending authorizations, single-use challenges and codes,
// passkey credentials, the encrypted GitHub user token, and rate-limit counters.
//
// A Durable Object runs one request at a time per object for storage purposes (input gates), and these methods
// never make an outside call, so each method is atomic: a challenge or code read-and-deleted here can't be
// used twice. Tokens are stored only as SHA-256 hashes; the GitHub token only as AES-GCM ciphertext.
import { z } from "zod";
import { randomToken, sha256b64url } from "./util.js";

/** The subset of DurableObjectStorage this uses; an in-memory Map implements it in tests. */
export interface StorageLike {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
  list<T = unknown>(options: { prefix: string; limit?: number }): Promise<Map<string, T>>;
}

export const ACCESS_TTL_S = 3600;
export const REFRESH_TTL_S = 7 * 24 * 3600;
export const CODE_TTL_S = 60;
export const FLOW_TTL_S = 600;
export const CHALLENGE_TTL_S = 300;

export type ChallengeKind = "consent" | "register";

export interface PendingAuth {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state: string | null;
  resource: string | null;
  scope: string | null;
  /** Ties the flow to the browser that started it (an HttpOnly cookie). */
  browser: string;
  /** Set once the owner's GitHub sign-in completed for this flow. */
  githubVerified: boolean;
}

export interface OAuthState {
  purpose: "authorize" | "setup" | "signin";
  /** The pending authorization or setup flow this sign-in belongs to. */
  flowId: string | null;
  browser: string;
  /** PKCE verifier for the GitHub leg. */
  verifier: string;
}

export interface SetupFlow {
  browser: string;
  githubVerified: boolean;
}

export interface Passkey {
  id: string;
  publicKey: string;
  counter: number;
  transports: string[];
  createdAt: number;
}

export interface Grant {
  grantId: string;
  clientId: string;
  createdAt: number;
  accessHash: string;
  accessExp: number;
  refreshHash: string;
  refreshExp: number;
  /** The refresh token this one replaced: presenting it again means theft, so the grant is revoked. */
  prevRefreshHash: string | null;
}

export interface EncryptedToken {
  iv: string;
  ct: string;
  exp: number;
  login: string;
}

export interface IssuedTokens {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  /** True when this replaced (and revoked) a live grant for the same client. */
  replaced: boolean;
}

interface Expiring<T> {
  v: T;
  exp: number;
}

type TokenIndex = { clientId: string; grantId: string };

const TEMP_PREFIXES = ["pending:", "ostate:", "setup:", "chal:", "code:", "rl:"];

export class StateLogic {
  constructor(
    private readonly storage: StorageLike,
    private readonly now: () => number = Date.now,
  ) {}

  private sec(): number {
    return Math.floor(this.now() / 1000);
  }

  private async putTemp<T>(key: string, v: T, ttl: number): Promise<void> {
    await this.storage.put(key, { v, exp: this.sec() + ttl } satisfies Expiring<T>);
  }

  private async getTemp<T>(key: string): Promise<T | undefined> {
    const rec = await this.storage.get<Expiring<T>>(key);
    if (!rec) return undefined;
    if (rec.exp <= this.sec()) {
      await this.storage.delete(key);
      return undefined;
    }
    return rec.v;
  }

  private async takeTemp<T>(key: string): Promise<T | undefined> {
    const v = await this.getTemp<T>(key);
    if (v !== undefined) await this.storage.delete(key);
    return v;
  }

  /** Deletes expired temporary records, a bounded batch per prefix, so storage stays tiny. */
  async sweep(): Promise<void> {
    const now = this.sec();
    for (const prefix of TEMP_PREFIXES) {
      const batch = await this.storage.list<Expiring<unknown>>({ prefix, limit: 50 });
      for (const [k, rec] of batch) if (rec.exp <= now) await this.storage.delete(k);
    }
  }

  // ---- rate limits ---------------------------------------------------------------------------------------

  /** Fixed-window counter: true while `bucket` has had fewer than `limit` hits in this window. */
  async rateLimit(bucket: string, limit: number, windowS: number): Promise<boolean> {
    const window = Math.floor(this.sec() / windowS);
    const key = `rl:${bucket}:${window}`;
    const count = (await this.getTemp<number>(key)) ?? 0;
    if (count >= limit) return false;
    await this.putTemp(key, count + 1, windowS);
    return true;
  }

  // ---- authorization flows -------------------------------------------------------------------------------

  async createPending(p: Omit<PendingAuth, "githubVerified">): Promise<string> {
    await this.sweep();
    const id = randomToken(18);
    await this.putTemp<PendingAuth>(`pending:${id}`, { ...p, githubVerified: false }, FLOW_TTL_S);
    return id;
  }

  getPending(id: string): Promise<PendingAuth | undefined> {
    return this.getTemp<PendingAuth>(`pending:${id}`);
  }

  async markPendingVerified(id: string): Promise<boolean> {
    const p = await this.getPending(id);
    if (!p) return false;
    await this.putTemp<PendingAuth>(`pending:${id}`, { ...p, githubVerified: true }, FLOW_TTL_S);
    return true;
  }

  takePending(id: string): Promise<PendingAuth | undefined> {
    return this.takeTemp<PendingAuth>(`pending:${id}`);
  }

  async createSetup(browser: string): Promise<string> {
    await this.sweep();
    const id = randomToken(18);
    await this.putTemp<SetupFlow>(`setup:${id}`, { browser, githubVerified: false }, FLOW_TTL_S);
    return id;
  }

  getSetup(id: string): Promise<SetupFlow | undefined> {
    return this.getTemp<SetupFlow>(`setup:${id}`);
  }

  async markSetupVerified(id: string): Promise<boolean> {
    const s = await this.getSetup(id);
    if (!s) return false;
    await this.putTemp<SetupFlow>(`setup:${id}`, { ...s, githubVerified: true }, FLOW_TTL_S);
    return true;
  }

  takeSetup(id: string): Promise<SetupFlow | undefined> {
    return this.takeTemp<SetupFlow>(`setup:${id}`);
  }

  async createOAuthState(s: OAuthState): Promise<string> {
    const id = randomToken(24);
    await this.putTemp<OAuthState>(`ostate:${id}`, s, FLOW_TTL_S);
    return id;
  }

  /** Single use: a GitHub callback's `state` works once. */
  takeOAuthState(id: string): Promise<OAuthState | undefined> {
    return this.takeTemp<OAuthState>(`ostate:${id}`);
  }

  // ---- WebAuthn challenges -------------------------------------------------------------------------------

  async putChallenge(challenge: string, kind: ChallengeKind, binding: string): Promise<void> {
    await this.putTemp(`chal:${challenge}`, { kind, binding }, CHALLENGE_TTL_S);
  }

  /** Single use, bound to its purpose and flow: true only the first time, before expiry, for the same binding. */
  async takeChallenge(challenge: string, kind: ChallengeKind, binding: string): Promise<boolean> {
    const rec = await this.takeTemp<{ kind: ChallengeKind; binding: string }>(`chal:${challenge}`);
    return rec !== undefined && rec.kind === kind && rec.binding === binding;
  }

  // ---- passkeys ------------------------------------------------------------------------------------------

  async listPasskeys(): Promise<Passkey[]> {
    return [...(await this.storage.list<Passkey>({ prefix: "passkey:" })).values()];
  }

  async registrationOpen(): Promise<boolean> {
    return (await this.storage.list({ prefix: "passkey:", limit: 1 })).size === 0;
  }

  /** Stores the first passkey; refuses once any exists, so registration closes after one. */
  async addFirstPasskey(p: Passkey): Promise<boolean> {
    if (!(await this.registrationOpen())) return false;
    await this.storage.put(`passkey:${p.id}`, p);
    return true;
  }

  async updatePasskeyCounter(id: string, counter: number): Promise<void> {
    const p = await this.storage.get<Passkey>(`passkey:${id}`);
    if (p) await this.storage.put(`passkey:${id}`, { ...p, counter });
  }

  async deletePasskeys(): Promise<number> {
    const all = await this.storage.list({ prefix: "passkey:" });
    for (const k of all.keys()) await this.storage.delete(k);
    return all.size;
  }

  // ---- authorization codes -------------------------------------------------------------------------------

  async createCode(c: { clientId: string; redirectUri: string; codeChallenge: string; resource: string | null; scope: string | null }): Promise<string> {
    const code = randomToken(32);
    await this.putTemp(`code:${await sha256b64url(code)}`, c, CODE_TTL_S);
    return code;
  }

  async takeCode(code: string): Promise<{ clientId: string; redirectUri: string; codeChallenge: string; resource: string | null; scope: string | null } | undefined> {
    return this.takeTemp(`code:${await sha256b64url(code)}`);
  }

  // ---- grants --------------------------------------------------------------------------------------------

  private async dropGrant(g: Grant): Promise<void> {
    await this.storage.delete(`at:${g.accessHash}`);
    await this.storage.delete(`rt:${g.refreshHash}`);
    if (g.prevRefreshHash) await this.storage.delete(`rt:${g.prevRefreshHash}`);
    await this.storage.delete(`grant:${g.clientId}`);
  }

  private async mint(clientId: string, grantId: string, createdAt: number, prevRefreshHash: string | null): Promise<{ grant: Grant; tokens: Omit<IssuedTokens, "replaced"> }> {
    const accessToken = `gha_mcp_${randomToken(32)}`;
    const refreshToken = `ghr_mcp_${randomToken(32)}`;
    const now = this.sec();
    const grant: Grant = {
      grantId,
      clientId,
      createdAt,
      accessHash: await sha256b64url(accessToken),
      accessExp: now + ACCESS_TTL_S,
      refreshHash: await sha256b64url(refreshToken),
      refreshExp: now + REFRESH_TTL_S,
      prevRefreshHash,
    };
    const idx: TokenIndex = { clientId, grantId };
    await this.storage.put(`grant:${clientId}`, grant);
    await this.storage.put(`at:${grant.accessHash}`, idx);
    await this.storage.put(`rt:${grant.refreshHash}`, idx);
    if (prevRefreshHash) await this.storage.put(`rt:${prevRefreshHash}`, idx);
    return { grant, tokens: { accessToken, refreshToken, expiresIn: ACCESS_TTL_S } };
  }

  /** One live grant per client: a new one revokes the old (ADR-0021 §2). */
  async issueGrant(clientId: string): Promise<IssuedTokens> {
    const old = await this.storage.get<Grant>(`grant:${clientId}`);
    if (old) await this.dropGrant(old);
    const { tokens } = await this.mint(clientId, randomToken(12), this.sec(), null);
    return { ...tokens, replaced: old !== undefined };
  }

  /**
   * Rotates a refresh token. A token that isn't the grant's current one fails; presenting the one it replaced
   * (a reuse, so one copy was stolen) revokes the whole grant.
   */
  async refresh(clientId: string, refreshToken: string): Promise<{ ok: true; tokens: IssuedTokens } | { ok: false; reason: string }> {
    const hash = await sha256b64url(refreshToken);
    const idx = await this.storage.get<TokenIndex>(`rt:${hash}`);
    if (!idx) return { ok: false, reason: "unknown" };
    const grant = await this.storage.get<Grant>(`grant:${idx.clientId}`);
    if (!grant || grant.grantId !== idx.grantId) {
      await this.storage.delete(`rt:${hash}`);
      return { ok: false, reason: "revoked" };
    }
    if (grant.clientId !== clientId) return { ok: false, reason: "client mismatch" };
    if (hash === grant.prevRefreshHash) {
      await this.dropGrant(grant);
      return { ok: false, reason: "reused" };
    }
    if (hash !== grant.refreshHash) return { ok: false, reason: "stale" };
    if (grant.refreshExp <= this.sec()) {
      await this.dropGrant(grant);
      return { ok: false, reason: "expired" };
    }
    await this.storage.delete(`at:${grant.accessHash}`);
    if (grant.prevRefreshHash) await this.storage.delete(`rt:${grant.prevRefreshHash}`);
    const { tokens } = await this.mint(clientId, grant.grantId, grant.createdAt, grant.refreshHash);
    return { ok: true, tokens: { ...tokens, replaced: false } };
  }

  /** The grant an access token belongs to, if it's current and unexpired. */
  async checkAccess(accessToken: string): Promise<{ clientId: string; grantId: string } | undefined> {
    const hash = await sha256b64url(accessToken);
    const idx = await this.storage.get<TokenIndex>(`at:${hash}`);
    if (!idx) return undefined;
    const grant = await this.storage.get<Grant>(`grant:${idx.clientId}`);
    if (!grant || grant.grantId !== idx.grantId || grant.accessHash !== hash || grant.accessExp <= this.sec()) return undefined;
    return idx;
  }

  async listGrants(): Promise<Array<Pick<Grant, "clientId" | "createdAt" | "accessExp" | "refreshExp">>> {
    const all = await this.storage.list<Grant>({ prefix: "grant:" });
    return [...all.values()].map((g) => ({ clientId: g.clientId, createdAt: g.createdAt, accessExp: g.accessExp, refreshExp: g.refreshExp }));
  }

  async revokeAll(): Promise<number> {
    const all = await this.storage.list<Grant>({ prefix: "grant:" });
    for (const g of all.values()) await this.dropGrant(g);
    // Orphaned index entries (none expected) go too.
    for (const prefix of ["at:", "rt:", "code:"]) {
      for (const k of (await this.storage.list({ prefix })).keys()) await this.storage.delete(k);
    }
    await this.storage.delete("ghtoken");
    return all.size;
  }

  // ---- the GitHub user token (ciphertext only) -----------------------------------------------------------

  async putGitHubToken(t: EncryptedToken): Promise<void> {
    await this.storage.put("ghtoken", t);
  }

  async getGitHubToken(): Promise<EncryptedToken | undefined> {
    return this.storage.get<EncryptedToken>("ghtoken");
  }

  async deleteGitHubToken(): Promise<void> {
    await this.storage.delete("ghtoken");
  }
}

// ---- the Durable Object and its client ---------------------------------------------------------------------

/** The methods callable through the Durable Object's fetch. Anything else is refused. */
const OPS = [
  "rateLimit",
  "createPending",
  "getPending",
  "markPendingVerified",
  "takePending",
  "createSetup",
  "getSetup",
  "markSetupVerified",
  "takeSetup",
  "createOAuthState",
  "takeOAuthState",
  "putChallenge",
  "takeChallenge",
  "listPasskeys",
  "registrationOpen",
  "addFirstPasskey",
  "updatePasskeyCounter",
  "deletePasskeys",
  "createCode",
  "takeCode",
  "issueGrant",
  "refresh",
  "checkAccess",
  "listGrants",
  "revokeAll",
  "putGitHubToken",
  "getGitHubToken",
  "deleteGitHubToken",
] as const satisfies ReadonlyArray<keyof StateLogic>;
type Op = (typeof OPS)[number];

const OpRequest = z.object({ op: z.enum(OPS), args: z.array(z.unknown()).max(5) });

/**
 * The Durable Object class. It's reachable only through the Worker's `STATE` binding, never from the internet.
 * Written against the plain fetch interface (no `cloudflare:workers` import) so it runs under vitest in Node.
 */
export class McpState {
  private readonly logic: StateLogic;

  constructor(ctx: { storage: StorageLike }) {
    this.logic = new StateLogic(ctx.storage);
  }

  async fetch(req: Request): Promise<Response> {
    if (req.method !== "POST") return new Response(null, { status: 405 });
    const parsed = OpRequest.safeParse(await req.json().catch(() => null));
    if (!parsed.success) return new Response(null, { status: 400 });
    const { op, args } = parsed.data;
    const fn = this.logic[op] as (...a: unknown[]) => Promise<unknown>;
    const result = await fn.apply(this.logic, args);
    return new Response(JSON.stringify({ result: result ?? null }), { headers: { "content-type": "application/json" } });
  }
}

type Promised<T> = T extends Promise<unknown> ? T : Promise<T>;
export type StateApi = { [K in Op]: (...args: Parameters<StateLogic[K]>) => Promised<ReturnType<StateLogic[K]>> };

/** A typed client for the Durable Object: each call is one fetch to the single, global object. */
export function stateClient(ns: { idFromName(name: string): unknown; get(id: unknown): { fetch(req: Request): Promise<Response> } }): StateApi {
  const stub = ns.get(ns.idFromName("global"));
  const call = async (op: Op, args: unknown[]): Promise<unknown> => {
    const resp = await stub.fetch(
      new Request("https://state.internal/op", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ op, args }),
      }),
    );
    if (!resp.ok) throw new Error(`state ${op}: HTTP ${resp.status}`);
    const body = (await resp.json()) as { result: unknown };
    // JSON turns undefined into null; callers expect undefined for "absent".
    return body.result === null ? undefined : body.result;
  };
  return Object.fromEntries(OPS.map((op) => [op, (...args: unknown[]) => call(op, args)])) as unknown as StateApi;
}
