// The one Durable Object (ADR-0021 §1): OAuth grants, pending authorizations, single-use challenges and codes,
// passkey credentials, the encrypted GitHub user and refresh tokens, and rate-limit counters.
//
// A Durable Object runs one request at a time per object for storage purposes (input gates), and these methods
// never make an outside call, so each method is atomic: a challenge or code read-and-deleted here can't be
// used twice. Tokens are stored only as SHA-256 hashes; the GitHub tokens only as AES-GCM ciphertext.
//
// Refreshing the GitHub token does call out (GitHub's token endpoint), so it can't happen inside one method. It is
// serialized with a lease instead: beginGitHubRefresh hands the sealed refresh token to one caller at a time, and only
// that caller's finishGitHubRefresh may store the rotated pair. GitHub invalidates a refresh token when it's used, so
// two refreshes from the same token would break the chain.
import { z } from "zod";
import { randomToken, sha256b64url } from "./util.js";

/** The subset of DurableObjectStorage this uses; an in-memory Map implements it in tests. */
export interface StorageLike {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
  list<T = unknown>(options: { prefix: string; limit?: number }): Promise<Map<string, T>>;
  /** The Durable Object's single alarm (ms since epoch); it calls McpState.alarm(). */
  setAlarm?(scheduledTime: number): Promise<void>;
}

export const ACCESS_TTL_S = 3600;
export const REFRESH_TTL_S = 7 * 24 * 3600;
export const CODE_TTL_S = 60;
export const FLOW_TTL_S = 600;
export const CHALLENGE_TTL_S = 300;
export const USED_CODE_TTL_S = 3600;
/** A ship link (the ship page's challenge inputs) lasts 10 minutes, the ship page's LINK_MAX_AGE_S. */
export const SHIP_CONFIRM_TTL_S = 600;
/** A share link (the share page's fields) lasts 10 minutes, core SHARE_LINK_MAX_AGE_S. */
export const SHARE_CONFIRM_TTL_S = 600;
const MAX_RETIRED = 400;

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
  /** SHA-256 of the SETUP_SECRET this flow started with; recorded as used when the passkey is stored. */
  secretHash: string;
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
  /** Every refresh token this grant has rotated out: presenting one again means theft, so the grant is revoked. */
  retired: string[];
  /**
   * When the grant ends whatever its refreshes (the client's `max_grant_s` after the code exchange). No token outlives
   * it and a refresh at or past it ends the grant. Absent: no cap beyond the rolling refresh lifetime.
   */
  endsAt?: number;
}

export interface SealedBox {
  iv: string;
  ct: string;
}

/**
 * The owner's GitHub tokens, one record under one key so a rotation is stored atomically: the access token (8 hours)
 * and, since ADR-0021's 2026-12-03 amendment, GitHub's refresh token (about 6 months, rotated on every use), each
 * AES-GCM sealed with its own associated data. `gen` counts stores, so a caller can tell the pair changed under it.
 */
export interface EncryptedToken extends SealedBox {
  exp: number;
  login: string;
  refresh?: SealedBox & { exp: number };
  gen?: number;
  /**
   * Set when a refresh request was sent and its outcome isn't known (a lost answer, a timeout, a failed store): GitHub
   * may have consumed the stored refresh token. A rejection after that is a broken chain, not a theft signal.
   */
  uncertain?: boolean;
  /** When the owner signed in (seconds); kept across refreshes. */
  signedInAt?: number;
}

/** Why the GitHub tokens were wiped (other than by a fresh sign-in or the admin call): shown by tools and `status`. */
export interface GitHubWipe {
  reason: GitHubWipeReason;
  at: number;
}
export type GitHubWipeReason = "refresh_rejected" | "chain_broken" | "github_401" | "undecryptable" | "grant_reused" | "grant_expired" | "grant_revoked";

/** A refresh lease lasts this long: past it, a crashed refresher's lease can be taken over. */
export const GH_REFRESH_LEASE_S = 30;

export type BeginRefresh =
  | { status: "go"; token: EncryptedToken }
  /** Another caller holds the lease: wait, then look again. */
  | { status: "busy" }
  /** The pair changed since the caller read it (someone refreshed or signed in): use the stored one. */
  | { status: "changed" }
  /** No refresh token to use (none stored, or it expired). */
  | { status: "gone" };

const GH = "ghtoken";
const GH_LEASE = "ghlease";
const GH_WIPE = "ghwipe";
/** The last generation handed out: survives a wipe, so a later sign-in is always a newer generation. */
const GH_GEN = "ghgen";

/** A copy of a token record without the `uncertain` mark. */
function settled(t: EncryptedToken): EncryptedToken {
  const copy = { ...t };
  delete copy.uncertain;
  return copy;
}

export interface CodeRecord {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  /** The canonical resource indicator from /authorize, or null if none was sent. */
  resource: string | null;
  scope: string | null;
}

export interface IssuedTokens {
  grantId: string;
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

const TEMP_PREFIXES = ["pending:", "ostate:", "setup:", "chal:", "code:", "usedcode:", "rl:", "shiplink:", "sharelink:", "njti:"];

/** At most this many devices get notifications (ADR-0031 §2); a new one past it replaces the oldest. */
export const MAX_PUSH_SUBSCRIPTIONS = 10;

/**
 * A device that gets push notifications (ADR-0031): the browser's PushSubscription, registered with the owner's passkey.
 * `id` is the SHA-256 of the endpoint, so the same device registering again replaces its record.
 */
export interface PushSubscriptionRecord {
  id: string;
  endpoint: string;
  /** base64url, 65 bytes: the subscription's P-256 public key. */
  p256dh: string;
  /** base64url, 16 bytes: the subscription's auth secret. */
  auth: string;
  createdAt: number;
}

/**
 * A pending ship (ADR-0021 §6, ADR-0025 §4): what `ship` validated, and the issue time and nonce it put in the link to
 * the ship page. The page computes the challenge from these; /ship/confirm accepts an assertion only for exactly them.
 */
export interface ShipLink {
  repo: string;
  pr: number;
  sha: string;
  /** Seconds since epoch. */
  iat: number;
  /** Random, base64url: the link's key here. */
  nonce: string;
}

/**
 * A pending share (ADR-0026 §3): every field the share page signs. /share/confirm accepts an assertion only for
 * exactly these, once, within SHARE_CONFIRM_TTL_S.
 */
export interface PendingShare {
  epoch: number;
  repo: string;
  pr: number;
  hosts: string[];
  email: string;
  iat: number;
  exp: number;
  nonce: string;
}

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

  /**
   * Gives back one hit taken by rateLimit in this window, when the action it guarded never happened. Only for
   * per-target locks (`start_product:`), so no code path can refund the shared write budget or a sign-in limit.
   */
  async releaseLock(bucket: string, windowS: number): Promise<void> {
    if (!bucket.startsWith("start_product:")) throw new Error("releaseLock: not a lock bucket");
    const window = Math.floor(this.sec() / windowS);
    const key = `rl:${bucket}:${window}`;
    const count = (await this.getTemp<number>(key)) ?? 0;
    if (count <= 1) await this.storage.delete(key);
    else await this.putTemp(key, count - 1, windowS);
  }

  /** True while `bucket` is under `limit` in this window, without counting a hit. */
  async underLimit(bucket: string, limit: number, windowS: number): Promise<boolean> {
    const window = Math.floor(this.sec() / windowS);
    return ((await this.getTemp<number>(`rl:${bucket}:${window}`)) ?? 0) < limit;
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

  async createSetup(browser: string, secretHash: string): Promise<string> {
    await this.sweep();
    const id = randomToken(18);
    await this.putTemp<SetupFlow>(`setup:${id}`, { browser, githubVerified: false, secretHash }, FLOW_TTL_S);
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

  // ---- ship confirmations (P25-04) -----------------------------------------------------------------------

  async createShipLink(l: ShipLink): Promise<void> {
    await this.sweep();
    await this.putTemp<ShipLink>(`shiplink:${l.nonce}`, l, SHIP_CONFIRM_TTL_S);
  }

  getShipLink(nonce: string): Promise<ShipLink | undefined> {
    return this.getTemp<ShipLink>(`shiplink:${nonce}`);
  }

  /** Single use: a link approves at most one ship. */
  takeShipLink(nonce: string): Promise<ShipLink | undefined> {
    return this.takeTemp<ShipLink>(`shiplink:${nonce}`);
  }

  // ---- share confirmations (ADR-0026 §3) -----------------------------------------------------------------

  /** A pending share, keyed by its nonce. It holds the guest's email until it's used or expires (10 minutes). */
  async createShareLink(l: PendingShare): Promise<void> {
    await this.sweep();
    await this.putTemp<PendingShare>(`sharelink:${l.nonce}`, l, SHARE_CONFIRM_TTL_S);
  }

  getShareLink(nonce: string): Promise<PendingShare | undefined> {
    return this.getTemp<PendingShare>(`sharelink:${nonce}`);
  }

  /** Single use: a link confirms at most one share. Atomic (one Durable Object request, no outside call). */
  takeShareLink(nonce: string): Promise<PendingShare | undefined> {
    return this.takeTemp<PendingShare>(`sharelink:${nonce}`);
  }

  // ---- push notifications (ADR-0031) ---------------------------------------------------------------------

  /** Stores a device's subscription. Past MAX_PUSH_SUBSCRIPTIONS, the oldest other one is dropped. */
  async putPushSubscription(sub: PushSubscriptionRecord): Promise<void> {
    const all = [...(await this.storage.list<PushSubscriptionRecord>({ prefix: "pushsub:" })).values()].filter((s) => s.id !== sub.id);
    all.sort((a, b) => a.createdAt - b.createdAt);
    while (all.length >= MAX_PUSH_SUBSCRIPTIONS) await this.storage.delete(`pushsub:${all.shift()!.id}`);
    await this.storage.put(`pushsub:${sub.id}`, sub);
  }

  async listPushSubscriptions(): Promise<PushSubscriptionRecord[]> {
    return [...(await this.storage.list<PushSubscriptionRecord>({ prefix: "pushsub:" })).values()];
  }

  async deletePushSubscription(id: string): Promise<boolean> {
    return this.storage.delete(`pushsub:${id}`);
  }

  async deleteAllPushSubscriptions(): Promise<number> {
    const all = await this.storage.list({ prefix: "pushsub:" });
    for (const k of all.keys()) await this.storage.delete(k);
    return all.size;
  }

  /**
   * Records a GitHub OIDC token's `jti` (by hash) until shortly after it expires: true the first time, false on any
   * replay. So each notification needs its own token. Atomic: one Durable Object request, no outside call.
   */
  async useNotifyToken(jtiHash: string, expS: number): Promise<boolean> {
    const key = `njti:${jtiHash}`;
    if ((await this.getTemp<true>(key)) !== undefined) return false;
    await this.putTemp(key, true, Math.max(120, Math.min(7200, expS - this.sec() + 120)));
    return true;
  }

  // ---- passkeys ------------------------------------------------------------------------------------------

  async listPasskeys(): Promise<Passkey[]> {
    return [...(await this.storage.list<Passkey>({ prefix: "passkey:" })).values()];
  }

  async registrationOpen(): Promise<boolean> {
    return (await this.storage.list({ prefix: "passkey:", limit: 1 })).size === 0;
  }

  /**
   * Stores the first passkey; refuses once any exists, so registration closes after one. The setup secret that
   * started the flow is recorded as used, so that value never opens registration again.
   */
  async addFirstPasskey(p: Passkey, secretHash: string): Promise<boolean> {
    if (!(await this.registrationOpen())) return false;
    if (await this.setupSecretUsed(secretHash)) return false;
    await this.storage.put(`passkey:${p.id}`, p);
    await this.storage.put("setupsecret:used", secretHash);
    return true;
  }

  /** Whether this SETUP_SECRET (by hash) already registered a passkey. A new value must be set to register again. */
  async setupSecretUsed(secretHash: string): Promise<boolean> {
    return (await this.storage.get<string>("setupsecret:used")) === secretHash;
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

  async createCode(c: CodeRecord): Promise<string> {
    const code = randomToken(32);
    await this.putTemp(`code:${await sha256b64url(code)}`, c, CODE_TTL_S);
    return code;
  }

  /**
   * Redeems a code in one step: checks client, redirect URI, PKCE and resource, then issues the grant. The code
   * is consumed whatever the outcome. Presenting it again revokes the grant it issued (RFC 9700 §4.5.3.1).
   */
  async redeemCode(
    code: string,
    req: { clientId: string; redirectUri: string; codeVerifier: string; resource: string | null; maxGrantS?: number | null },
  ): Promise<{ ok: true; tokens: IssuedTokens; scope: string | null } | { ok: false; reason: string; droppedGitHub?: EncryptedToken }> {
    const hash = await sha256b64url(code);
    const stored = await this.takeTemp<CodeRecord>(`code:${hash}`);
    if (!stored) {
      const used = await this.getTemp<{ grantId: string | null; clientId: string }>(`usedcode:${hash}`);
      if (!used) return { ok: false, reason: "unknown" };
      if (used.grantId) {
        const g = await this.storage.get<Grant>(`grant:${used.clientId}`);
        if (g && g.grantId === used.grantId) {
          const droppedGitHub = await this.endGrant(g, "grant_reused");
          return { ok: false, reason: "reused", ...(droppedGitHub ? { droppedGitHub } : {}) };
        }
      }
      return { ok: false, reason: "reused" };
    }
    const mark = (grantId: string | null) => this.putTemp(`usedcode:${hash}`, { grantId, clientId: stored.clientId }, USED_CODE_TTL_S);
    const fail = async (reason: string) => {
      await mark(null);
      return { ok: false as const, reason };
    };
    if (stored.clientId !== req.clientId) return fail("client_mismatch");
    if (stored.redirectUri !== req.redirectUri) return fail("redirect_mismatch");
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(req.codeVerifier) || (await sha256b64url(req.codeVerifier)) !== stored.codeChallenge) return fail("pkce_failed");
    // An omitted resource means "the one authorized"; a given one must be exactly the one bound at /authorize.
    if (req.resource !== null && stored.resource !== req.resource) return fail("resource_mismatch");
    const issued = await this.issueGrant(stored.clientId, req.maxGrantS ?? null);
    await mark(issued.grantId);
    return { ok: true, tokens: issued, scope: stored.scope };
  }

  // ---- grants --------------------------------------------------------------------------------------------

  private async dropGrant(g: Grant): Promise<void> {
    await this.storage.delete(`at:${g.accessHash}`);
    await this.storage.delete(`rt:${g.refreshHash}`);
    for (const h of g.retired) await this.storage.delete(`rt:${h}`);
    await this.storage.delete(`grant:${g.clientId}`);
  }

  /**
   * Ends a grant other than by replacing it with a new one, and binds the GitHub tokens' lifetime to it: a theft signal
   * ("grant_reused": a rotated refresh token or a used code came back) always wipes them; an expiry wipes them once no
   * other client's grant is live. Returns the wiped record so the Worker can revoke it at GitHub.
   */
  private async endGrant(g: Grant, why: "grant_reused" | "grant_expired" | "grant_revoked"): Promise<EncryptedToken | undefined> {
    await this.dropGrant(g);
    if (why !== "grant_reused") {
      const now = this.sec();
      const others = await this.storage.list<Grant>({ prefix: "grant:" });
      if ([...others.values()].some((o) => o.refreshExp > now)) return undefined;
    }
    return this.wipeGitHubToken(why);
  }

  private async mint(clientId: string, grantId: string, createdAt: number, retired: string[], endsAt: number | undefined): Promise<{ grant: Grant; tokens: Omit<IssuedTokens, "replaced"> }> {
    const accessToken = `gha_mcp_${randomToken(32)}`;
    const refreshToken = `ghr_mcp_${randomToken(32)}`;
    const now = this.sec();
    const cap = (t: number) => (endsAt === undefined ? t : Math.min(t, endsAt));
    const grant: Grant = {
      grantId,
      clientId,
      createdAt,
      accessHash: await sha256b64url(accessToken),
      accessExp: cap(now + ACCESS_TTL_S),
      refreshHash: await sha256b64url(refreshToken),
      // Capped too: an orphaned grant (its client stopped refreshing) lapses at the cap, and onAlarm counts it dead then.
      refreshExp: cap(now + REFRESH_TTL_S),
      retired,
      ...(endsAt === undefined ? {} : { endsAt }),
    };
    const idx: TokenIndex = { clientId, grantId };
    await this.storage.put(`grant:${clientId}`, grant);
    await this.storage.put(`at:${grant.accessHash}`, idx);
    await this.storage.put(`rt:${grant.refreshHash}`, idx);
    // Checks, once this grant's refresh token has lapsed, whether any grant is still live (onAlarm).
    await this.storage.setAlarm?.((grant.refreshExp + 1) * 1000);
    return { grant, tokens: { accessToken, refreshToken, expiresIn: grant.accessExp - now, grantId } };
  }

  /** One live grant per client: a new one revokes the old (ADR-0021 §2). `maxGrantS` caps its whole life. */
  async issueGrant(clientId: string, maxGrantS: number | null = null): Promise<IssuedTokens> {
    const old = await this.storage.get<Grant>(`grant:${clientId}`);
    if (old) await this.dropGrant(old);
    const now = this.sec();
    const { tokens } = await this.mint(clientId, randomToken(12), now, [], maxGrantS === null ? undefined : now + maxGrantS);
    return { ...tokens, replaced: old !== undefined };
  }

  /**
   * Rotates a refresh token. Every refresh token the grant has retired stays indexed until the grant ends, so
   * presenting any earlier one (a reuse: some copy was stolen) revokes the whole grant.
   */
  async refresh(clientId: string, refreshToken: string): Promise<{ ok: true; tokens: IssuedTokens } | { ok: false; reason: string; droppedGitHub?: EncryptedToken }> {
    const hash = await sha256b64url(refreshToken);
    const idx = await this.storage.get<TokenIndex>(`rt:${hash}`);
    if (!idx) return { ok: false, reason: "unknown" };
    const grant = await this.storage.get<Grant>(`grant:${idx.clientId}`);
    if (!grant || grant.grantId !== idx.grantId) {
      await this.storage.delete(`rt:${hash}`);
      return { ok: false, reason: "revoked" };
    }
    if (grant.clientId !== clientId) return { ok: false, reason: "client_mismatch" };
    if (grant.retired.includes(hash)) {
      const droppedGitHub = await this.endGrant(grant, "grant_reused");
      return { ok: false, reason: "reused", ...(droppedGitHub ? { droppedGitHub } : {}) };
    }
    if (hash !== grant.refreshHash) return { ok: false, reason: "stale" };
    // refreshExp never passes endsAt; checked on its own too, so a cap holds even if that ever changes.
    if (grant.refreshExp <= this.sec() || (grant.endsAt !== undefined && grant.endsAt <= this.sec())) {
      const droppedGitHub = await this.endGrant(grant, "grant_expired");
      return { ok: false, reason: "expired", ...(droppedGitHub ? { droppedGitHub } : {}) };
    }
    await this.storage.delete(`at:${grant.accessHash}`);
    const retired = [...grant.retired, grant.refreshHash];
    // Bounded: at one refresh an hour a 7-day grant retires about 170; past the cap the oldest drop out.
    while (retired.length > MAX_RETIRED) await this.storage.delete(`rt:${retired.shift()!}`);
    const { tokens } = await this.mint(clientId, grant.grantId, grant.createdAt, retired, grant.endsAt);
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

  /**
   * RFC 7009 revocation by the client the grant belongs to: any token of the grant (its access token, its refresh
   * token, or a refresh token it rotated out) ends the whole grant. Like an expiry, the GitHub tokens go too once no
   * other client's grant is live (a client signing out can't cut off another client). "unknown" for a token that isn't
   * (or is no longer) indexed; "client_mismatch" for another client's token, which is left alone.
   */
  async revokeByToken(clientId: string, token: string): Promise<{ status: "revoked" | "unknown" | "client_mismatch"; droppedGitHub?: EncryptedToken }> {
    const hash = await sha256b64url(token);
    const idx = (await this.storage.get<TokenIndex>(`at:${hash}`)) ?? (await this.storage.get<TokenIndex>(`rt:${hash}`));
    if (!idx) return { status: "unknown" };
    const grant = await this.storage.get<Grant>(`grant:${idx.clientId}`);
    if (!grant || grant.grantId !== idx.grantId) return { status: "unknown" };
    if (grant.clientId !== clientId) return { status: "client_mismatch" };
    const droppedGitHub = await this.endGrant(grant, "grant_revoked");
    return { status: "revoked", ...(droppedGitHub ? { droppedGitHub } : {}) };
  }

  async listGrants(): Promise<Array<Pick<Grant, "clientId" | "createdAt" | "accessExp" | "refreshExp">>> {
    const all = await this.storage.list<Grant>({ prefix: "grant:" });
    return [...all.values()].map((g) => ({ clientId: g.clientId, createdAt: g.createdAt, accessExp: g.accessExp, refreshExp: g.refreshExp }));
  }

  /** Revokes every grant and deletes the sealed GitHub tokens (the Worker takes them first, to revoke them at GitHub). */
  async revokeAll(): Promise<number> {
    const all = await this.storage.list<Grant>({ prefix: "grant:" });
    for (const g of all.values()) await this.dropGrant(g);
    // Orphaned index entries (none expected) go too.
    for (const prefix of ["at:", "rt:", "code:", "usedcode:"]) {
      for (const k of (await this.storage.list({ prefix })).keys()) await this.storage.delete(k);
    }
    await this.wipeGitHubToken();
    return all.size;
  }

  // ---- the GitHub user and refresh tokens (ciphertext only) ----------------------------------------------

  /** The next generation number: higher than any handed out before, even across a wipe. */
  private async nextGen(current?: EncryptedToken): Promise<number> {
    const gen = Math.max((await this.storage.get<number>(GH_GEN)) ?? 0, current?.gen ?? 0) + 1;
    await this.storage.put(GH_GEN, gen);
    return gen;
  }

  /** A fresh sign-in: replaces both tokens, ends any refresh in flight (its result won't be stored), clears a wipe. */
  async putGitHubToken(t: EncryptedToken): Promise<void> {
    const old = await this.storage.get<EncryptedToken>(GH);
    const rest = settled(t);
    await this.storage.put(GH, { ...rest, gen: await this.nextGen(old), signedInAt: this.sec() } satisfies EncryptedToken);
    await this.storage.delete(GH_LEASE);
    await this.storage.delete(GH_WIPE);
  }

  async getGitHubToken(): Promise<EncryptedToken | undefined> {
    return this.storage.get<EncryptedToken>(GH);
  }

  /**
   * Deletes both tokens and any refresh lease, recording why when a reason is given. Returns what was deleted (still
   * sealed), so the Worker can revoke it at GitHub.
   */
  async wipeGitHubToken(reason?: GitHubWipeReason): Promise<EncryptedToken | undefined> {
    const old = await this.storage.get<EncryptedToken>(GH);
    await this.storage.delete(GH);
    await this.storage.delete(GH_LEASE);
    if (reason) await this.storage.put(GH_WIPE, { reason, at: this.sec() } satisfies GitHubWipe);
    else await this.storage.delete(GH_WIPE);
    return old;
  }

  async getGitHubWipe(): Promise<GitHubWipe | undefined> {
    return this.storage.get<GitHubWipe>(GH_WIPE);
  }

  /** Whether a refresh holds the lease right now (the admin call reports it). */
  async gitHubRefreshInFlight(): Promise<boolean> {
    const lease = await this.storage.get<{ id: string; until: number }>(GH_LEASE);
    return lease !== undefined && lease.until > this.sec();
  }

  /**
   * GitHub answered 401 to a user token that a refresh didn't fix. While the refresh token is live only the user token
   * goes (marked expired, so the next call refreshes): the refresh token may be fine, and dropping it would force a
   * sign-in. Without a live refresh token both go.
   */
  async onGitHub401(): Promise<"access_dropped" | "wiped"> {
    const t = await this.storage.get<EncryptedToken>(GH);
    if (t?.refresh && t.refresh.exp > this.sec()) {
      await this.storage.put(GH, { ...t, exp: 0 } satisfies EncryptedToken);
      return "access_dropped";
    }
    await this.wipeGitHubToken("github_401");
    return "wiped";
  }

  /**
   * Takes the refresh lease for generation `gen`. One caller holds it at a time; it hands that caller the sealed
   * record, and only that caller's finishGitHubRefresh can store the result. The returned record carries `uncertain`
   * as it was; the stored one is marked uncertain until the refresh's outcome is known, so a lost answer (or a
   * Worker that dies mid-refresh) is remembered.
   */
  async beginGitHubRefresh(gen: number, leaseId: string): Promise<BeginRefresh> {
    const t = await this.storage.get<EncryptedToken>(GH);
    if (!t) return { status: "gone" };
    if ((t.gen ?? 0) !== gen) return { status: "changed" };
    if (!t.refresh || t.refresh.exp <= this.sec()) return { status: "gone" };
    const lease = await this.storage.get<{ id: string; until: number }>(GH_LEASE);
    if (lease && lease.until > this.sec() && lease.id !== leaseId) return { status: "busy" };
    await this.storage.put(GH_LEASE, { id: leaseId, until: this.sec() + GH_REFRESH_LEASE_S });
    await this.storage.put(GH, { ...t, uncertain: true } satisfies EncryptedToken);
    return { status: "go", token: t };
  }

  /**
   * Ends a refresh that holds the lease. With `next`, stores the rotated pair as the next generation and returns that
   * generation. Without, releases the lease, leaving the record `uncertain` as given, and with a `wipe` reason deletes
   * both tokens (GitHub rejected the refresh token). False, with nothing changed, when the lease isn't this caller's
   * any more (a sign-in, the admin call or a takeover came in between).
   */
  async finishGitHubRefresh(leaseId: string, next: EncryptedToken | null, wipe?: GitHubWipeReason, uncertain = true): Promise<number | false> {
    const lease = await this.storage.get<{ id: string; until: number }>(GH_LEASE);
    if (!lease || lease.id !== leaseId) return false;
    const t = await this.storage.get<EncryptedToken>(GH);
    if (!t) {
      await this.storage.delete(GH_LEASE);
      return false;
    }
    if (next) {
      const rest = settled(next);
      const gen = await this.nextGen(t);
      await this.storage.put(GH, { ...rest, login: t.login, gen, ...(t.signedInAt ? { signedInAt: t.signedInAt } : {}) } satisfies EncryptedToken);
      await this.storage.delete(GH_LEASE);
      return gen;
    }
    if (wipe) await this.wipeGitHubToken(wipe);
    else {
      const rest = settled(t);
      await this.storage.put(GH, (uncertain ? { ...rest, uncertain: true } : rest) satisfies EncryptedToken);
      await this.storage.delete(GH_LEASE);
    }
    return t.gen ?? 0;
  }

  /**
   * The alarm set when a grant is minted: drops grants whose refresh token has lapsed, and once none is live, deletes
   * the GitHub tokens (lifetime binding), unless the owner signed in after the last grant lapsed (a /signin or a
   * connection in progress). It never calls out, so it can't revoke at GitHub; the tokens leave the server's state.
   */
  async onAlarm(): Promise<void> {
    const now = this.sec();
    const grants = [...(await this.storage.list<Grant>({ prefix: "grant:" })).values()];
    let lastExp = 0;
    for (const g of grants) {
      lastExp = Math.max(lastExp, g.refreshExp);
      if (g.refreshExp <= now) await this.dropGrant(g);
    }
    const live = grants.filter((g) => g.refreshExp > now);
    if (live.length > 0) {
      await this.storage.setAlarm?.((Math.max(...live.map((g) => g.refreshExp)) + 1) * 1000);
      return;
    }
    const t = await this.storage.get<EncryptedToken>(GH);
    if (t && (t.signedInAt ?? 0) <= lastExp) await this.wipeGitHubToken("grant_expired");
  }
}


// ---- the Durable Object and its client ---------------------------------------------------------------------

/** The methods callable through the Durable Object's fetch. Anything else is refused. */
const OPS = [
  "rateLimit",
  "underLimit",
  "releaseLock",
  "setupSecretUsed",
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
  "createShipLink",
  "getShipLink",
  "takeShipLink",
  "createShareLink",
  "getShareLink",
  "takeShareLink",
  "putPushSubscription",
  "listPushSubscriptions",
  "deletePushSubscription",
  "deleteAllPushSubscriptions",
  "useNotifyToken",
  "listPasskeys",
  "registrationOpen",
  "addFirstPasskey",
  "updatePasskeyCounter",
  "deletePasskeys",
  "createCode",
  "redeemCode",
  "issueGrant",
  "refresh",
  "checkAccess",
  "revokeByToken",
  "listGrants",
  "revokeAll",
  "putGitHubToken",
  "getGitHubToken",
  "wipeGitHubToken",
  "getGitHubWipe",
  "beginGitHubRefresh",
  "finishGitHubRefresh",
  "gitHubRefreshInFlight",
  "onGitHub401",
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

  /** The Durable Object alarm: grant lifetime binding (StateLogic.onAlarm). */
  async alarm(): Promise<void> {
    await this.logic.onAlarm();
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
