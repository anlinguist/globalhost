// The authorization server (ADR-0021 §2-3): OAuth 2.1 with PKCE for pre-registered MCP clients only, the
// owner's GitHub sign-in through the globalhost-owner App, and a passkey on the server's own consent page.
//
// Flow: /authorize (client and redirect URI checked first; anything unknown is refused before sign-in)
//   -> GitHub sign-in -> /github/callback (owner's user id only; token sealed and stored)
//   -> consent page -> passkey -> /consent -> code -> client -> /token.
import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse } from "@simplewebauthn/server";
import { z } from "zod";
import type { ClientConfig, Config, SharesKv } from "./config.js";
import { redirectAllowed } from "./config.js";
import { isTrustedClient } from "./config.js";
import { ownerToken, revokeAtGitHub, revokeGrantUnlessNewer } from "./ghsession.js";
import { authorizeUrl, exchangeCode, GitHubReader, postComment, revokeGrant, revokeToken } from "./github.js";
import { consentPage, errorPage, registerPage, setupFormPage, signedInPage } from "./pages.js";
import type { ChallengeKind, EncryptedToken, OAuthState, StateApi } from "./state.js";
import { openToken, sealTokens } from "./tokenbox.js";
import { b64url, clientIp, constantTimeEqual, fromB64url, getCookie, json, randomToken, readBody, sha256b64url, type Deps } from "./util.js";

export interface Ctx {
  cfg: Config;
  state: StateApi;
  deps: Deps;
  /** The `SHARES` KV binding (ADR-0026), when bound. */
  shares?: SharesKv;
}

const FLOW_COOKIE = "__Host-mcp_flow";
const SCOPE = "factory:read";
const MAX_FORM = 8 * 1024;
const MAX_JSON = 32 * 1024;

const flowCookie = (value: string) => `${FLOW_COOKIE}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600`;

/**
 * Rate limits are per client IP only, never global: a global ceiling would let a stranger with a few IPs lock
 * the owner out. Browser endpoints count every request from an IP. The secret-checked endpoints (setup, admin)
 * and /token count only failures, so a correct request from an unlocked IP always works. In-DO counters.
 */
const LIMITS = {
  authorize: { limit: 20, windowS: 600 },
  callback: { limit: 20, windowS: 600 },
  consent: { limit: 20, windowS: 600 },
  signin: { limit: 20, windowS: 600 },
  // The ship page's confirm POST (P25-04, ADR-0025 §4): every request, per IP.
  ship: { limit: 20, windowS: 600 },
  // The share page's confirm POST (ADR-0026 §3): every request, per IP.
  share: { limit: 20, windowS: 600 },
  // The push registration POSTs (ADR-0031): every request, per IP.
  push: { limit: 20, windowS: 600 },
  // Failures only.
  token: { limit: 60, windowS: 600 },
  setup: { limit: 5, windowS: 3600 },
  admin: { limit: 5, windowS: 3600 },
} as const;
export type LimitName = keyof typeof LIMITS;

/** Counts a request from this IP; true when the IP is over its limit. */
export async function rateLimited(ctx: Ctx, req: Request, name: LimitName): Promise<boolean> {
  const l = LIMITS[name];
  const ok = await ctx.state.rateLimit(`${name}:ip:${clientIp(req)}`, l.limit, l.windowS);
  if (!ok) ctx.deps.log({ event: "oauth", step: name, outcome: "rate_limited" });
  return !ok;
}

/** True when this IP has used up its failures (doesn't count anything itself). */
export async function failuresExhausted(ctx: Ctx, req: Request, name: LimitName): Promise<boolean> {
  const l = LIMITS[name];
  const ok = await ctx.state.underLimit(`${name}:fail:${clientIp(req)}`, l.limit, l.windowS);
  if (!ok) ctx.deps.log({ event: "oauth", step: name, outcome: "rate_limited" });
  return !ok;
}

export async function countFailure(ctx: Ctx, req: Request, name: LimitName): Promise<void> {
  const l = LIMITS[name];
  await ctx.state.rateLimit(`${name}:fail:${clientIp(req)}`, l.limit, l.windowS);
}

export const tooMany = (): Response => new Response("Too many requests", { status: 429, headers: { "retry-after": "600", "cache-control": "no-store" } });

/** A same-origin POST from our own page; anything else (CSRF, a cross-site form) is refused. */
export function sameOrigin(ctx: Ctx, req: Request): boolean {
  return req.headers.get("origin") === ctx.cfg.origin;
}

// ---- metadata ----------------------------------------------------------------------------------------------

export function protectedResourceMetadata(ctx: Ctx): Response {
  return json(
    {
      resource: `${ctx.cfg.origin}/mcp`,
      authorization_servers: [ctx.cfg.origin],
      scopes_supported: [SCOPE],
      bearer_methods_supported: ["header"],
      resource_name: "globalhost",
    },
    200,
    { "cache-control": "public, max-age=300" },
  );
}

export function authorizationServerMetadata(ctx: Ctx): Response {
  const o = ctx.cfg.origin;
  // No registration_endpoint and no client_id_metadata_document_supported: clients are pre-registered only.
  return json(
    {
      issuer: o,
      authorization_endpoint: `${o}/authorize`,
      token_endpoint: `${o}/token`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint: `${o}/revoke`,
      revocation_endpoint_auth_methods_supported: ["none"],
      scopes_supported: [SCOPE],
      authorization_response_iss_parameter_supported: true,
    },
    200,
    { "cache-control": "public, max-age=300" },
  );
}

/**
 * The resource indicator (RFC 8707), canonicalized: null when absent, `<origin>/mcp` when it names this server,
 * undefined when it names anything else. The code is bound to the canonical value.
 */
function canonicalResource(ctx: Ctx, resource: string | null): string | null | undefined {
  if (resource === null) return null;
  return resource === `${ctx.cfg.origin}/mcp` || resource === ctx.cfg.origin || resource === `${ctx.cfg.origin}/` ? `${ctx.cfg.origin}/mcp` : undefined;
}

// ---- /authorize --------------------------------------------------------------------------------------------

export async function authorize(ctx: Ctx, req: Request): Promise<Response> {
  if (await rateLimited(ctx, req, "authorize")) return tooMany();
  const q = new URL(req.url).searchParams;
  const clientId = q.get("client_id") ?? "";
  const redirectUri = q.get("redirect_uri") ?? "";
  const client = ctx.cfg.clients.get(clientId);
  // Checked before anything else and never redirected: an unknown client or redirect URI gets a page, not a
  // redirect, so the server can't be used to bounce the owner to an attacker's URL.
  if (!client) {
    ctx.deps.log({ event: "oauth", step: "authorize", outcome: "refused", reason: "unknown_client" });
    return errorPage("Unknown client", "This server only accepts clients the owner has registered.");
  }
  if (!redirectAllowed(client, redirectUri)) {
    ctx.deps.log({ event: "oauth", step: "authorize", outcome: "refused", reason: "unknown_redirect_uri" });
    return errorPage("Unknown redirect URI", "That redirect URI isn't registered for this client.");
  }
  const codeChallenge = q.get("code_challenge") ?? "";
  if (q.get("response_type") !== "code") return refuse(ctx, "unsupported_response_type", "Only the authorization code flow is supported.");
  if (q.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(codeChallenge)) {
    return refuse(ctx, "pkce_required", "PKCE with S256 is required.");
  }
  const resource = canonicalResource(ctx, q.get("resource"));
  if (resource === undefined) return refuse(ctx, "invalid_target", "The resource parameter doesn't name this server.");
  const state = q.get("state");
  if (state !== null && state.length > 1000) return refuse(ctx, "invalid_request", "state is too long.");
  const scope = q.get("scope");

  const browser = randomToken(24);
  const flowId = await ctx.state.createPending({ clientId, redirectUri, codeChallenge, state, resource, scope: scope ? SCOPE : null, browser });
  return startGitHubSignIn(ctx, "authorize", flowId, browser);
}

function refuse(ctx: Ctx, reason: string, detail: string): Response {
  ctx.deps.log({ event: "oauth", step: "authorize", outcome: "refused", reason });
  return errorPage("Request refused", detail);
}

async function startGitHubSignIn(ctx: Ctx, purpose: OAuthState["purpose"], flowId: string | null, browser: string): Promise<Response> {
  const verifier = randomToken(32);
  const stateId = await ctx.state.createOAuthState({ purpose, flowId, browser, verifier });
  const url = authorizeUrl(ctx.cfg.githubClientId, `${ctx.cfg.origin}/github/callback`, stateId, await sha256b64url(verifier));
  return new Response(null, { status: 302, headers: { location: url, "set-cookie": flowCookie(browser), "cache-control": "no-store" } });
}

// ---- /signin: renew the GitHub token only ------------------------------------------------------------------

export async function signin(ctx: Ctx, req: Request): Promise<Response> {
  if (await rateLimited(ctx, req, "signin")) return tooMany();
  return startGitHubSignIn(ctx, "signin", null, randomToken(24));
}

// ---- /github/callback --------------------------------------------------------------------------------------

export async function githubCallback(ctx: Ctx, req: Request): Promise<Response> {
  if (await rateLimited(ctx, req, "callback")) return tooMany();
  const q = new URL(req.url).searchParams;
  const st = await ctx.state.takeOAuthState(q.get("state") ?? "");
  const browser = getCookie(req, FLOW_COOKIE);
  if (!st || !browser || !(await constantTimeEqual(browser, st.browser))) {
    ctx.deps.log({ event: "oauth", step: "callback", outcome: "refused", reason: "bad_state" });
    return errorPage("Sign-in expired", "This sign-in link was already used, expired, or was opened in another browser. Start again.");
  }
  const code = q.get("code");
  if (!code || code.length > 200) return errorPage("Sign-in failed", "GitHub didn't return a code.");
  const exchanged = await exchangeCode(ctx.deps.fetch, {
    clientId: ctx.cfg.githubClientId,
    clientSecret: ctx.cfg.githubClientSecret,
    code,
    redirectUri: `${ctx.cfg.origin}/github/callback`,
    verifier: st.verifier,
  });
  if (!exchanged) {
    ctx.deps.log({ event: "oauth", step: "callback", outcome: "error", reason: "exchange_failed" });
    return errorPage("Sign-in failed", "GitHub didn't accept the sign-in.", 502);
  }
  let user;
  try {
    user = await new GitHubReader(exchanged.token, ctx.deps.fetch).user();
  } catch {
    return errorPage("Sign-in failed", "Couldn't read the GitHub account.", 502);
  }
  if (user.id !== ctx.cfg.ownerId || user.type !== "User") {
    // Not the owner: delete their whole authorization of the App (and so this token), store nothing, stop.
    const gone =
      (await revokeGrant(ctx.deps.fetch, ctx.cfg.githubClientId, ctx.cfg.githubClientSecret, exchanged.token)) ||
      (await revokeToken(ctx.deps.fetch, ctx.cfg.githubClientId, ctx.cfg.githubClientSecret, exchanged.token));
    ctx.deps.log({ event: "oauth", step: "callback", outcome: "refused", reason: gone ? "not_owner" : "not_owner_revoke_failed" });
    return errorPage("Not allowed", "This server only accepts its owner's GitHub account.", 403);
  }
  const now = Math.floor(ctx.deps.now() / 1000);
  const exp = now + exchanged.expiresIn;
  // The user token being replaced is revoked at GitHub first, so only one owner user token is ever alive. The new
  // pair replaces both stored tokens (a replaced refresh token can't be revoked on its own at GitHub; it's dropped).
  const replaced = await revokeStoredToken(ctx, exchanged.token);
  if (replaced === "revoke_failed") ctx.deps.log({ event: "oauth", step: "callback", outcome: "error", reason: "old_token_revoke_failed" });
  const refresh = exchanged.refresh ? { token: exchanged.refresh.token, exp: now + exchanged.refresh.expiresIn } : undefined;
  await ctx.state.putGitHubToken(await sealTokens(ctx.cfg.tokenKey, { token: exchanged.token, exp, login: user.login, refresh }));
  ctx.deps.log({ event: "oauth", step: "callback", outcome: "ok" });

  if (st.purpose === "signin") return signedInPage(new Date(exp * 1000));
  if (st.purpose === "setup") return showRegistration(ctx, st.flowId ?? "", browser, user.login);
  return showConsent(ctx, st.flowId ?? "", browser);
}

async function showConsent(ctx: Ctx, flowId: string, browser: string): Promise<Response> {
  const pending = await ctx.state.getPending(flowId);
  if (!pending || pending.browser !== browser) return errorPage("Authorization expired", "Start again from your client.");
  const client = ctx.cfg.clients.get(pending.clientId);
  if (!client) return errorPage("Unknown client", "This client is no longer registered.");
  const passkeys = await ctx.state.listPasskeys();
  if (passkeys.length === 0) {
    return errorPage("No passkey yet", "Register the owner's passkey at /setup first, then connect again.", 409);
  }
  await ctx.state.markPendingVerified(flowId);
  const options = await generateAuthenticationOptions({
    rpID: ctx.cfg.rpId,
    userVerification: "required",
    timeout: 120_000,
    allowCredentials: passkeys.map((p) => ({ id: p.id, transports: p.transports as never })),
  });
  await ctx.state.putChallenge(options.challenge, "consent", flowId);
  const redirect = new URL(pending.redirectUri);
  return consentPage({
    flow: flowId,
    clientName: client.name,
    redirectHost: redirect.host,
    loopback: redirect.protocol === "http:",
    options: { challenge: options.challenge, rpId: options.rpId, timeout: options.timeout, allowCredentials: options.allowCredentials ?? [] },
  });
}

// ---- /consent ----------------------------------------------------------------------------------------------

export const AssertionSchema = z.object({
  id: z.string().max(1500),
  rawId: z.string().max(1500),
  type: z.literal("public-key"),
  clientExtensionResults: z.object({}).loose(),
  authenticatorAttachment: z.enum(["platform", "cross-platform"]).optional(),
  response: z.object({
    clientDataJSON: z.string().max(5000),
    authenticatorData: z.string().max(5000),
    signature: z.string().max(1000),
    userHandle: z.string().max(200).optional(),
  }),
});

const ConsentBody = z.union([
  z.strictObject({ flow: z.string().max(100), deny: z.literal(true) }),
  z.strictObject({ flow: z.string().max(100), response: AssertionSchema }),
]);

/** The challenge a WebAuthn response claims to answer, read from its clientDataJSON. */
export function challengeOf(clientDataJSON: string): string | undefined {
  try {
    const parsed = z.object({ challenge: z.string().max(200) }).safeParse(JSON.parse(new TextDecoder().decode(fromB64url(clientDataJSON))));
    return parsed.success ? parsed.data.challenge : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Verifies an assertion from the server's own passkey (RP ID and origin this server's; user verification required)
 * against a challenge already taken, and stores the new counter.
 */
export async function verifyOwnerPasskey(ctx: Ctx, resp: z.infer<typeof AssertionSchema>, challenge: string): Promise<"ok" | "unknown_passkey" | "passkey_failed"> {
  const passkey = (await ctx.state.listPasskeys()).find((p) => p.id === resp.id);
  if (!passkey) return "unknown_passkey";
  let verified: boolean;
  let newCounter = passkey.counter;
  try {
    const v = await verifyAuthenticationResponse({
      response: resp,
      expectedChallenge: challenge,
      expectedOrigin: ctx.cfg.origin,
      expectedRPID: ctx.cfg.rpId,
      requireUserVerification: true,
      credential: { id: passkey.id, publicKey: fromB64url(passkey.publicKey) as never, counter: passkey.counter },
    });
    verified = v.verified;
    newCounter = v.authenticationInfo.newCounter;
  } catch {
    verified = false;
  }
  if (!verified) return "passkey_failed";
  await ctx.state.updatePasskeyCounter(passkey.id, newCounter);
  return "ok";
}

export async function takeChallengeFor(ctx: Ctx, clientDataJSON: string, kind: ChallengeKind, binding: string): Promise<string | undefined> {
  const challenge = challengeOf(clientDataJSON);
  if (!challenge) return undefined;
  return (await ctx.state.takeChallenge(challenge, kind, binding)) ? challenge : undefined;
}

export async function consent(ctx: Ctx, req: Request): Promise<Response> {
  if (await rateLimited(ctx, req, "consent")) return tooMany();
  const refused = (reason: string, message: string, status = 400) => {
    ctx.deps.log({ event: "oauth", step: "consent", outcome: "refused", reason });
    return json({ message }, status);
  };
  if (!sameOrigin(ctx, req)) return refused("cross_origin", "Refused.", 403);
  const text = await readBody(req, MAX_JSON);
  let raw: unknown;
  try {
    raw = JSON.parse(text ?? "");
  } catch {
    return refused("bad_body", "Refused.");
  }
  const body = ConsentBody.safeParse(raw);
  if (!body.success) return refused("bad_body", "A passkey response is required.");
  const flowId = body.data.flow;
  const browser = getCookie(req, FLOW_COOKIE);
  const pending = await ctx.state.getPending(flowId);
  if (!pending || !browser || !(await constantTimeEqual(browser, pending.browser))) return refused("bad_flow", "This authorization expired. Start again from your client.");
  if (!pending.githubVerified) return refused("not_signed_in", "Sign in with GitHub first.");
  const client = ctx.cfg.clients.get(pending.clientId);
  if (!client || !redirectAllowed(client, pending.redirectUri)) return refused("client_gone", "This client is no longer registered.");

  if ("deny" in body.data) {
    await ctx.state.takePending(flowId);
    return json({ redirect: redirectWith(ctx, pending.redirectUri, { error: "access_denied", state: pending.state }) });
  }

  const resp = body.data.response;
  const challenge = await takeChallengeFor(ctx, resp.response.clientDataJSON, "consent", flowId);
  if (!challenge) return refused("bad_challenge", "This passkey request expired or was already used. Reload the page.");
  const checked = await verifyOwnerPasskey(ctx, resp, challenge);
  if (checked === "unknown_passkey") return refused("unknown_passkey", "That passkey isn't registered here.", 403);
  if (checked === "passkey_failed") return refused("passkey_failed", "The passkey check failed.", 403);

  // The pending authorization is consumed here, so the same consent can't mint two codes.
  const taken = await ctx.state.takePending(flowId);
  if (!taken) return refused("bad_flow", "This authorization expired. Start again from your client.");
  const code = await ctx.state.createCode({
    clientId: taken.clientId,
    redirectUri: taken.redirectUri,
    codeChallenge: taken.codeChallenge,
    resource: taken.resource,
    scope: taken.scope,
  });
  ctx.deps.log({ event: "oauth", step: "consent", outcome: "ok" });
  return json({ redirect: redirectWith(ctx, taken.redirectUri, { code, state: taken.state, iss: ctx.cfg.origin }) });
}

function redirectWith(_ctx: Ctx, uri: string, params: Record<string, string | null>): string {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v !== null) u.searchParams.set(k, v);
  return u.toString();
}

// ---- /token ------------------------------------------------------------------------------------------------

const tokenError = (error: string, description: string, status = 400) =>
  json({ error, error_description: description }, status, { pragma: "no-cache" });

const TOKEN_SHAPE = /^gh[ar]_mcp_[A-Za-z0-9_-]{43}$/;
const CODE_SHAPE = /^[A-Za-z0-9_-]{43}$/;

export async function token(ctx: Ctx, req: Request): Promise<Response> {
  if (!(req.headers.get("content-type") ?? "").startsWith("application/x-www-form-urlencoded")) {
    return tokenError("invalid_request", "Use application/x-www-form-urlencoded.");
  }
  // Public clients only: client credentials in a Basic header aren't supported.
  if (req.headers.get("authorization")) return tokenError("invalid_client", "Only public clients (token_endpoint_auth_method none) are supported.", 401);
  const text = await readBody(req, MAX_FORM);
  if (text === undefined) return tokenError("invalid_request", "Body too large.");
  const f = new URLSearchParams(text);
  const clientId = f.get("client_id") ?? "";
  const client = ctx.cfg.clients.get(clientId);
  // Checked from config alone: an unknown client never touches the Durable Object or any counter.
  if (!client) return tokenError("invalid_client", "Unknown client.", 401);
  const grantType = f.get("grant_type");
  if (grantType !== "authorization_code" && grantType !== "refresh_token") return tokenError("unsupported_grant_type", "Use authorization_code or refresh_token.");

  // Only failures count, per IP. Known client backends (Claude's egress range) are never locked out: everyone's
  // Claude shares those IPs, so a stranger could otherwise drive failures from there and block the owner.
  const trusted = isTrustedClient(ctx.cfg, clientIp(req));
  if (!trusted && (await failuresExhausted(ctx, req, "token"))) return tokenError("slow_down", "Too many failed requests.", 429);
  const refused = async (reason: string, description: string, error = "invalid_grant") => {
    ctx.deps.log({ event: "oauth", step: "token", outcome: "refused", reason });
    if (!trusted) await countFailure(ctx, req, "token");
    return tokenError(error, description);
  };

  if (grantType === "authorization_code") {
    const code = f.get("code") ?? "";
    if (!CODE_SHAPE.test(code)) return refused("bad_code", "The code is invalid, expired or already used.");
    const resource = canonicalResource(ctx, f.get("resource"));
    if (resource === undefined) return refused("invalid_target", "The resource doesn't name this server.", "invalid_target");
    const r = await ctx.state.redeemCode(code, { clientId, redirectUri: f.get("redirect_uri") ?? "", codeVerifier: f.get("code_verifier") ?? "", resource, maxGrantS: client.max_grant_s ?? null });
    if (!r.ok) {
      revokeDropped(ctx, r.droppedGitHub);
      return refused(`code_${r.reason}`, "The code is invalid, expired, already used, or doesn't match this request.");
    }
    ctx.deps.log({ event: "oauth", step: "token", outcome: "ok", reason: r.tokens.replaced ? "grant_replaced" : "grant_new" });
    notifyNewGrant(ctx, client);
    return tokenResponse(r.tokens, r.scope);
  }
  const rt = f.get("refresh_token") ?? "";
  if (!TOKEN_SHAPE.test(rt)) return refused("refresh_malformed", "The refresh token is invalid, expired or revoked.");
  const r = await ctx.state.refresh(clientId, rt);
  if (!r.ok) {
    revokeDropped(ctx, r.droppedGitHub);
    return refused(`refresh_${r.reason}`, "The refresh token is invalid, expired or revoked.");
  }
  ctx.deps.log({ event: "oauth", step: "token", outcome: "ok", reason: "refreshed" });
  return tokenResponse(r.tokens, SCOPE);
}

/**
 * RFC 7009 token revocation, for pre-registered public clients (the G.Host app's Disconnect). The client names itself
 * with `client_id` in the form; holding a token of that client's grant is the proof, so any one of its tokens ends the
 * whole grant (both tokens, every rotated-out one). An unknown or already-ended token answers 200 like a revoked one
 * (RFC 7009 §2.2), so a retry after a lost answer is harmless. Another client's token is refused and left alone. Like
 * /token, only failures count against the IP.
 */
export async function revoke(ctx: Ctx, req: Request): Promise<Response> {
  if (!(req.headers.get("content-type") ?? "").startsWith("application/x-www-form-urlencoded")) {
    return tokenError("invalid_request", "Use application/x-www-form-urlencoded.");
  }
  if (req.headers.get("authorization")) return tokenError("invalid_client", "Only public clients (token_endpoint_auth_method none) are supported.", 401);
  // A browser page never revokes here: the app's Worker and other server-side clients do, with no Origin.
  if (req.headers.get("origin") !== null) return tokenError("invalid_request", "Revocation is server to server.", 403);
  const text = await readBody(req, MAX_FORM);
  if (text === undefined) return tokenError("invalid_request", "Body too large.");
  const f = new URLSearchParams(text);
  const clientId = f.get("client_id") ?? "";
  if (!ctx.cfg.clients.get(clientId)) return tokenError("invalid_client", "Unknown client.", 401);
  const hint = f.get("token_type_hint");
  if (hint !== null && hint !== "access_token" && hint !== "refresh_token") return tokenError("unsupported_token_type", "Use access_token or refresh_token.");
  if (await failuresExhausted(ctx, req, "token")) return tokenError("slow_down", "Too many failed requests.", 429);
  const tok = f.get("token") ?? "";
  if (!TOKEN_SHAPE.test(tok)) {
    await countFailure(ctx, req, "token");
    ctx.deps.log({ event: "oauth", step: "revoke", outcome: "refused", reason: "malformed" });
    return tokenError("invalid_request", "The token is malformed.");
  }
  const r = await ctx.state.revokeByToken(clientId, tok);
  if (r.status === "client_mismatch") {
    await countFailure(ctx, req, "token");
    ctx.deps.log({ event: "oauth", step: "revoke", outcome: "refused", reason: "client_mismatch" });
    return tokenError("invalid_client", "The token wasn't issued to this client.", 401);
  }
  if (r.status === "unknown") await countFailure(ctx, req, "token");
  revokeDropped(ctx, r.droppedGitHub);
  ctx.deps.log({ event: "oauth", step: "revoke", outcome: "ok", reason: r.status });
  return new Response(null, { status: 200, headers: { "cache-control": "no-store", pragma: "no-cache" } });
}

/**
 * A grant that ended by theft (a replayed refresh token or code) or by expiry with no other live grant took the GitHub
 * tokens with it (ADR-0021 §3, 2026-12-03): revoke them at GitHub too, in the background.
 */
function revokeDropped(ctx: Ctx, dropped: EncryptedToken | undefined): void {
  if (!dropped) return;
  // Skipped if a fresh sign-in already replaced the dropped tokens: deleting the authorization would kill it.
  const work = revokeGrantUnlessNewer(ctx, dropped, "grant_end").catch(() => ctx.deps.log({ event: "oauth", step: "grant_end_github", outcome: "error" }));
  if (ctx.deps.waitUntil) ctx.deps.waitUntil(work);
}

function tokenResponse(t: { accessToken: string; refreshToken: string; expiresIn: number }, scope: string | null): Response {
  return json(
    { access_token: t.accessToken, token_type: "Bearer", expires_in: t.expiresIn, refresh_token: t.refreshToken, scope: scope ?? SCOPE },
    200,
    { pragma: "no-cache" },
  );
}

/** Posts fixed text on the configured ops issue with the owner's token, so GitHub notifies the owner. */
async function postNotice(ctx: Ctx, step: string, body: string): Promise<boolean> {
  const target = ctx.cfg.notifyIssue;
  if (!target) return false;
  try {
    const owner = await ownerToken(ctx);
    const tok = owner.ok ? owner.token : undefined;
    const ok = tok ? await postComment(ctx.deps.fetch, tok, target.repo, target.number, body) : false;
    ctx.deps.log({ event: "oauth", step, outcome: ok ? "ok" : "error", reason: tok ? undefined : "no_github_token" });
    return ok;
  } catch {
    ctx.deps.log({ event: "oauth", step, outcome: "error" });
    return false;
  }
}

/** Each new grant comments on the configured ops issue (ADR-0021 §2). Fixed text. */
function notifyNewGrant(ctx: Ctx, client: ClientConfig): void {
  if (!ctx.cfg.notifyIssue) return;
  const when = new Date(ctx.deps.now()).toISOString();
  const body = `globalhost MCP: a new grant was issued to the client **${client.name}** (\`${client.id}\`) at ${when}. If you didn't just connect it, revoke all grants (packages/mcp README, "Revoke everything").`;
  const work = postNotice(ctx, "grant_notice", body);
  if (ctx.deps.waitUntil) ctx.deps.waitUntil(work);
}

/**
 * Revokes the stored GitHub token at GitHub (unless it's `keep`, the token about to replace it).
 * "none": nothing stored; "revoked": GitHub confirmed; "revoke_failed": GitHub didn't confirm.
 */
async function revokeStoredToken(ctx: Ctx, keep?: string): Promise<"none" | "revoked" | "revoke_failed"> {
  const sealed = await ctx.state.getGitHubToken();
  if (!sealed) return "none";
  const tok = await openToken(ctx.cfg.tokenKey, sealed);
  if (!tok) return "revoke_failed";
  if (tok === keep) return "none";
  // An expired token is already dead at GitHub; asking anyway is harmless and settles it.
  return (await revokeToken(ctx.deps.fetch, ctx.cfg.githubClientId, ctx.cfg.githubClientSecret, tok)) ? "revoked" : "revoke_failed";
}

// ---- passkey setup -----------------------------------------------------------------------------------------

export async function setupForm(ctx: Ctx): Promise<Response> {
  if (!(await ctx.state.registrationOpen())) return errorPage("Registration closed", "A passkey is already registered.", 403);
  return setupFormPage();
}

export async function setupStart(ctx: Ctx, req: Request): Promise<Response> {
  if (!sameOrigin(ctx, req)) return errorPage("Refused", "Cross-origin request.", 403);
  if (await failuresExhausted(ctx, req, "setup")) return tooMany();
  if (!(await ctx.state.registrationOpen())) {
    ctx.deps.log({ event: "setup", step: "start", outcome: "refused", reason: "closed" });
    return errorPage("Registration closed", "A passkey is already registered.", 403);
  }
  const text = await readBody(req, MAX_FORM);
  const secret = new URLSearchParams(text ?? "").get("secret") ?? "";
  if (!(await constantTimeEqual(secret, ctx.cfg.setupSecret))) {
    await countFailure(ctx, req, "setup");
    ctx.deps.log({ event: "setup", step: "start", outcome: "refused", reason: "bad_secret" });
    return errorPage("Refused", "Wrong setup secret.", 403);
  }
  const secretHash = await sha256b64url(secret);
  // One-time: the value that registered a passkey never opens registration again; set a new SETUP_SECRET.
  if (await ctx.state.setupSecretUsed(secretHash)) {
    ctx.deps.log({ event: "setup", step: "start", outcome: "refused", reason: "secret_used" });
    return errorPage("Refused", "This setup secret was already used. Set a new SETUP_SECRET to register again.", 403);
  }
  const browser = randomToken(24);
  const flowId = await ctx.state.createSetup(browser, secretHash);
  return startGitHubSignIn(ctx, "setup", flowId, browser);
}

async function showRegistration(ctx: Ctx, flowId: string, browser: string, login: string): Promise<Response> {
  const setup = await ctx.state.getSetup(flowId);
  if (!setup || setup.browser !== browser) return errorPage("Setup expired", "Start again at /setup.");
  if (!(await ctx.state.registrationOpen())) return errorPage("Registration closed", "A passkey is already registered.", 403);
  await ctx.state.markSetupVerified(flowId);
  const options = await generateRegistrationOptions({
    rpName: "globalhost",
    rpID: ctx.cfg.rpId,
    userName: login,
    userID: new TextEncoder().encode(`gh:${ctx.cfg.ownerId}`) as never,
    attestationType: "none",
    timeout: 120_000,
    authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
  });
  await ctx.state.putChallenge(options.challenge, "register", flowId);
  return registerPage({ flow: flowId, login, options });
}

const AttestationSchema = z.object({
  id: z.string().max(1500),
  rawId: z.string().max(1500),
  type: z.literal("public-key"),
  clientExtensionResults: z.object({}).loose(),
  response: z.object({
    clientDataJSON: z.string().max(5000),
    attestationObject: z.string().max(20000),
    transports: z.array(z.string().max(20)).max(10).optional(),
  }),
});

export async function setupFinish(ctx: Ctx, req: Request): Promise<Response> {
  if (await rateLimited(ctx, req, "consent")) return tooMany();
  const refused = (reason: string, message: string, status = 400) => {
    ctx.deps.log({ event: "setup", step: "finish", outcome: "refused", reason });
    return json({ message }, status);
  };
  if (!sameOrigin(ctx, req)) return refused("cross_origin", "Refused.", 403);
  let raw: unknown;
  try {
    raw = JSON.parse((await readBody(req, MAX_JSON)) ?? "");
  } catch {
    return refused("bad_body", "Refused.");
  }
  const body = z.strictObject({ flow: z.string().max(100), response: AttestationSchema }).safeParse(raw);
  if (!body.success) return refused("bad_body", "A passkey response is required.");
  const browser = getCookie(req, FLOW_COOKIE);
  const setup = await ctx.state.getSetup(body.data.flow);
  if (!setup || !browser || !(await constantTimeEqual(browser, setup.browser)) || !setup.githubVerified) {
    return refused("bad_flow", "Setup expired. Start again at /setup.");
  }
  if (!(await ctx.state.registrationOpen())) return refused("closed", "Registration is closed.", 403);
  const resp = body.data.response;
  const challenge = await takeChallengeFor(ctx, resp.response.clientDataJSON, "register", body.data.flow);
  if (!challenge) return refused("bad_challenge", "This passkey request expired or was already used. Start again.");
  let info;
  try {
    const v = await verifyRegistrationResponse({
      response: resp as never,
      expectedChallenge: challenge,
      expectedOrigin: ctx.cfg.origin,
      expectedRPID: ctx.cfg.rpId,
      requireUserVerification: true,
    });
    if (v.verified) info = v.registrationInfo;
  } catch {
    info = undefined;
  }
  if (!info) return refused("passkey_failed", "The passkey couldn't be verified.", 403);
  const added = await ctx.state.addFirstPasskey({
    id: info.credential.id,
    publicKey: b64url(info.credential.publicKey),
    counter: info.credential.counter,
    transports: (resp.response.transports ?? []).filter((t) => /^[a-z-]{1,20}$/.test(t)),
    createdAt: Math.floor(ctx.deps.now() / 1000),
  }, setup.secretHash);
  if (!added) return refused("closed", "Registration is closed.", 403);
  await ctx.state.takeSetup(body.data.flow);
  ctx.deps.log({ event: "setup", step: "finish", outcome: "ok" });
  return json({ message: "Passkey registered. Registration is now closed." });
}

// ---- admin -------------------------------------------------------------------------------------------------

export async function admin(ctx: Ctx, req: Request, action: "revoke-all" | "reopen-registration"): Promise<Response> {
  // Only failed attempts count, per IP, and the count is checked only to refuse more guesses from that IP:
  // nobody else's failures can stop the owner's correct secret.
  if (await failuresExhausted(ctx, req, "admin")) return tooMany();
  const auth = req.headers.get("authorization") ?? "";
  const given = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!(await constantTimeEqual(given, ctx.cfg.adminSecret))) {
    await countFailure(ctx, req, "admin");
    ctx.deps.log({ event: "admin", step: action, outcome: "refused" });
    return json({ error: "unauthorized" }, 401);
  }
  let noticePosted: boolean | null = null;
  if (action === "reopen-registration") {
    // Reopening registration is the one admin action that could hand the server to someone else, so it always
    // tells the owner through GitHub (before the token is revoked below).
    const when = new Date(ctx.deps.now()).toISOString();
    noticePosted = ctx.cfg.notifyIssue
      ? await postNotice(ctx, "reopen_notice", `globalhost MCP: passkey registration was reopened with the admin secret at ${when}. Every grant was revoked and the passkey deleted. If this wasn't you, rotate ADMIN_SECRET and SETUP_SECRET now.`)
      : false;
  }
  // The tokens leave the Durable Object first (no tool call can use or refresh them after this), then GitHub revokes
  // them: the owner's whole authorization of the App when a live token can be had, which ends the refresh token too.
  // A refresh in flight can't store its result after this. When it lands, it deletes the authorization with its new
  // token (ghsession), since its refresh token is alive at GitHub; the response says one was in flight.
  const refreshInFlight = await ctx.state.gitHubRefreshInFlight();
  const sealed = await ctx.state.wipeGitHubToken();
  const revoked = await ctx.state.revokeAll();
  const githubToken = sealed ? await revokeAtGitHub(ctx, sealed) : "none";
  let passkeysRemoved = 0;
  if (action === "reopen-registration") passkeysRemoved = await ctx.state.deletePasskeys();
  ctx.deps.log({ event: "admin", step: action, outcome: githubToken === "revoke_failed" ? "error" : "ok", reason: `github_token_${githubToken}` });
  return json({ grantsRevoked: revoked, githubToken, refreshInFlight, passkeysRemoved, ...(noticePosted === null ? {} : { noticePosted }) });
}
