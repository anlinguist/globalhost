// The owner's GitHub sign-in, for everything that acts as the owner (tools, the ship and share confirmations, notices):
// the sealed tokens from the Durable Object, refreshed shortly before the user token expires and after a 401
// (ADR-0021 §3, amended 2026-12-03).
//
// A refresh is single-flight across every isolate: the Durable Object's lease (beginGitHubRefresh) lets one caller use
// the refresh token; the others wait for the rotated pair. GitHub rejecting the refresh token wipes both tokens and
// records why, so tools can say the token may have been used elsewhere. Nothing here logs a token.
import { GitHubReader, refreshUserToken, revokeGrant, revokeToken, TokenExpiredError, type Renew, type SignedOutReason } from "./github.js";
import type { Ctx } from "./oauth.js";
import type { EncryptedToken } from "./state.js";
import { open, sealTokens } from "./tokenbox.js";
import { randomToken } from "./util.js";

/** Refresh when the user token has less than this left. */
export const REFRESH_SKEW_S = 300;
/** How long a caller waits for another caller's refresh (about 8 s in all, well inside the 30 s lease). */
const WAITS_MS = [100, 200, 300, 500, 800, 1200, 2000, 3000];

export const AUTHORIZATIONS_URL = "https://github.com/settings/apps/authorizations";

export type OwnerToken =
  | { ok: true; token: string; exp: number; login: string; gen: number }
  | { ok: false; reason: Exclude<SignedOutReason, "github_401"> };

const sec = (ctx: Ctx) => Math.floor(ctx.deps.now() / 1000);
const sleep = (ctx: Ctx, ms: number) => (ctx.deps.sleep ?? ((m: number) => new Promise<void>((r) => setTimeout(r, m))))(ms);
const log = (ctx: Ctx, outcome: "ok" | "refused" | "error", reason?: string) => ctx.deps.log({ event: "oauth", step: "github_refresh", outcome, reason });

/** No tokens stored: "rejected" when GitHub refused the refresh token (until the next sign-in), else "missing". */
async function absent(ctx: Ctx): Promise<OwnerToken & { ok: false }> {
  const w = await ctx.state.getGitHubWipe();
  return { ok: false, reason: w?.reason === "refresh_rejected" ? "rejected" : "missing" };
}

async function useAccess(ctx: Ctx, sealed: EncryptedToken): Promise<OwnerToken> {
  const token = await open(ctx.cfg.tokenKey, "access", sealed);
  if (!token) return { ok: false, reason: "missing" };
  return { ok: true, token, exp: sealed.exp, login: sealed.login, gen: sealed.gen ?? 0 };
}

/** The stored user token as it is now, without refreshing. */
async function current(ctx: Ctx): Promise<OwnerToken> {
  const s = await ctx.state.getGitHubToken();
  if (!s) return absent(ctx);
  return s.exp > sec(ctx) ? useAccess(ctx, s) : { ok: false, reason: "expired" };
}

/** A usable user token: refreshed first when it has expired or has less than REFRESH_SKEW_S left. */
export async function ownerToken(ctx: Ctx): Promise<OwnerToken> {
  const sealed = await ctx.state.getGitHubToken();
  if (!sealed) return absent(ctx);
  const now = sec(ctx);
  if (sealed.exp - REFRESH_SKEW_S > now) return useAccess(ctx, sealed);
  if (sealed.refresh && sealed.refresh.exp > now) {
    const r = await refreshOwnerToken(ctx, sealed.gen ?? 0);
    // A refresh that couldn't finish leaves a still-valid token usable for its last minutes.
    if (!r.ok && r.reason === "unavailable" && sealed.exp > now) return useAccess(ctx, sealed);
    return r;
  }
  return sealed.exp > now ? useAccess(ctx, sealed) : { ok: false, reason: "expired" };
}

/**
 * Refreshes generation `gen` of the tokens, once across all callers: whoever gets the Durable Object's lease calls
 * GitHub; everyone else waits until the generation moves on and uses the stored result.
 */
export async function refreshOwnerToken(ctx: Ctx, gen: number): Promise<OwnerToken> {
  const leaseId = randomToken(16);
  for (let i = 0; ; i++) {
    const b = await ctx.state.beginGitHubRefresh(gen, leaseId);
    if (b.status === "go") return runRefresh(ctx, leaseId, b.token);
    if (b.status !== "busy") return current(ctx);
    if (i >= WAITS_MS.length) {
      log(ctx, "error", "refresh_busy");
      return { ok: false, reason: "unavailable" };
    }
    await sleep(ctx, WAITS_MS[i]!);
  }
}

async function runRefresh(ctx: Ctx, leaseId: string, sealed: EncryptedToken): Promise<OwnerToken> {
  const key = ctx.cfg.tokenKey;
  const refreshToken = sealed.refresh ? await open(key, "refresh", sealed.refresh) : undefined;
  if (!refreshToken) {
    // Wrong key (TOKEN_ENC_KEY rotated) or tampered: the pair is useless.
    await ctx.state.finishGitHubRefresh(leaseId, null, "undecryptable");
    log(ctx, "error", "undecryptable");
    return { ok: false, reason: "missing" };
  }
  const r = await refreshUserToken(ctx.deps.fetch, { clientId: ctx.cfg.githubClientId, clientSecret: ctx.cfg.githubClientSecret, refreshToken });
  if (!r.ok) {
    if (r.kind === "rejected") {
      // GitHub refused a refresh token only this server should hold: it was used elsewhere, revoked, or the chain broke.
      // Both tokens go, and tools say so until the next sign-in. Never retried.
      await ctx.state.finishGitHubRefresh(leaseId, null, "refresh_rejected");
      log(ctx, "refused", "refresh_rejected");
      return { ok: false, reason: "rejected" };
    }
    await ctx.state.finishGitHubRefresh(leaseId, null);
    log(ctx, "error", "refresh_unavailable");
    return { ok: false, reason: "unavailable" };
  }
  const now = sec(ctx);
  const t = r.tokens;
  const next = await sealTokens(key, { token: t.token, exp: now + t.expiresIn, login: sealed.login, refresh: { token: t.refresh.token, exp: now + t.refresh.expiresIn } });
  if (!(await ctx.state.finishGitHubRefresh(leaseId, next))) {
    // A sign-in or the admin call replaced or deleted the tokens meanwhile: this pair is neither kept nor used.
    log(ctx, "refused", "refresh_superseded");
    const work = revokeToken(ctx.deps.fetch, ctx.cfg.githubClientId, ctx.cfg.githubClientSecret, t.token);
    if (ctx.deps.waitUntil) ctx.deps.waitUntil(work);
    else await work;
    return current(ctx);
  }
  log(ctx, "ok", "refreshed");
  return { ok: true, token: t.token, exp: next.exp, login: sealed.login, gen: (sealed.gen ?? 0) + 1 };
}

/** The reader's 401 hook: a refresh of the generation that got the 401 (or the newer pair, if another caller already refreshed). */
function renewer(ctx: Ctx, gen: number): Renew {
  return async () => {
    const s = await ctx.state.getGitHubToken();
    if (!s) throw new TokenExpiredError((await absent(ctx)).reason);
    let r: OwnerToken;
    if ((s.gen ?? 0) !== gen) r = await current(ctx);
    else if (s.refresh && s.refresh.exp > sec(ctx)) r = await refreshOwnerToken(ctx, gen);
    else throw new TokenExpiredError("github_401");
    if (!r.ok) throw new TokenExpiredError(r.reason);
    return r.token;
  };
}

/** A GitHub reader as the owner that refreshes once on a 401, or why there's no usable sign-in. */
export async function ownerReader(ctx: Ctx): Promise<{ ok: true; gh: GitHubReader; login: string } | { ok: false; reason: Exclude<SignedOutReason, "github_401"> }> {
  const t = await ownerToken(ctx);
  if (!t.ok) return t;
  return { ok: true, gh: new GitHubReader(t.token, ctx.deps.fetch, renewer(ctx, t.gen)), login: t.login };
}

/** After a TokenExpiredError: a 401 a refresh didn't fix means GitHub doesn't accept this pair, so it goes. */
export async function afterSignedOut(ctx: Ctx, err: TokenExpiredError): Promise<void> {
  if (err.reason === "github_401") await ctx.state.wipeGitHubToken("github_401");
}

/** The fixed text for each reason the server can't act as the owner, ending with what to do. */
export function signInText(ctx: Ctx, reason: SignedOutReason, then = "try again"): string {
  const link = `${ctx.cfg.origin}/signin`;
  if (reason === "rejected") {
    return (
      `GitHub rejected the server's refresh token, so the server deleted its GitHub sign-in. ` +
      `The refresh token may have been used elsewhere: if the owner didn't sign in on another device, revoke the globalhost-owner App's authorization at ${AUTHORIZATIONS_URL}. ` +
      `Then ask the owner to open ${link} and sign in with their GitHub account again, then ${then}.`
    );
  }
  if (reason === "unavailable") {
    return `The server couldn't renew its GitHub sign-in just now (GitHub's token endpoint didn't answer). Wait a minute, then ${then}. If it keeps failing, ask the owner to open ${link} and sign in again.`;
  }
  const lead =
    reason === "expired"
      ? "The server's GitHub sign-in has expired (it renews itself while its refresh token lasts, about 6 months)."
      : reason === "github_401"
        ? "GitHub no longer accepts the server's sign-in."
        : "The server isn't signed in to GitHub.";
  return `${lead} Ask the owner to open ${link} and sign in with their GitHub account, then ${then}.`;
}

/**
 * Revokes a sealed record (already deleted from the Durable Object) at GitHub. With a live user token, possibly got by
 * one last refresh, it deletes the owner's whole authorization of the App, which is the only way to end a refresh
 * token. Otherwise it revokes the user token, which counts as done only if no refresh token can still be alive.
 */
export async function revokeAtGitHub(ctx: Ctx, sealed: EncryptedToken): Promise<"revoked" | "revoke_failed"> {
  const { githubClientId: id, githubClientSecret: secret, tokenKey: key } = ctx.cfg;
  const now = sec(ctx);
  let token = await open(key, "access", sealed);
  let live = token !== undefined && sealed.exp > now + 60;
  let refreshAlive = sealed.refresh !== undefined && sealed.refresh.exp > now;
  if (!live && refreshAlive) {
    const rt = await open(key, "refresh", sealed.refresh!);
    const r = rt ? await refreshUserToken(ctx.deps.fetch, { clientId: id, clientSecret: secret, refreshToken: rt }) : undefined;
    if (r?.ok) {
      token = r.tokens.token;
      live = true;
    } else if (r?.kind === "rejected") refreshAlive = false;
  }
  if (!token) return "revoke_failed";
  if (live && (await revokeGrant(ctx.deps.fetch, id, secret, token))) return "revoked";
  const gone = await revokeToken(ctx.deps.fetch, id, secret, token);
  return gone && !refreshAlive ? "revoked" : "revoke_failed";
}
