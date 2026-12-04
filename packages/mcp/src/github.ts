// GitHub for the MCP server: the globalhost-owner App's user-to-server OAuth, and REST reads with the owner's
// user token. Every response is parsed with zod; nothing is trusted for its shape.
import { z } from "zod";
import type { FetchLike } from "./util.js";

const API = "https://api.github.com";
const WEB = "https://github.com";
/** GitHub's user-to-server tokens last 8 hours; never keep one longer, whatever the response says. */
export const MAX_USER_TOKEN_S = 8 * 3600;
/** GitHub's refresh tokens last 6 months (15,897,600 s); never keep one longer, whatever the response says. */
export const MAX_REFRESH_TOKEN_S = 15_897_600;
/** How long a call to GitHub's token endpoint may take before it counts as a transient failure. */
const TOKEN_ENDPOINT_TIMEOUT_MS = 10_000;

export class GitHubError extends Error {
  override name = "GitHubError";
  constructor(
    readonly path: string,
    readonly status: number,
  ) {
    super(`GitHub ${path}: HTTP ${status}`);
  }
}

/** The authorize URL for the App's user sign-in (PKCE S256; GitHub supports it for Apps). */
export function authorizeUrl(clientId: string, redirectUri: string, state: string, codeChallenge: string): string {
  const u = new URL(`${WEB}/login/oauth/authorize`);
  u.searchParams.set("client_id", clientId);
  u.searchParams.set("redirect_uri", redirectUri);
  u.searchParams.set("state", state);
  u.searchParams.set("code_challenge", codeChallenge);
  u.searchParams.set("code_challenge_method", "S256");
  u.searchParams.set("allow_signup", "false");
  return u.toString();
}

const TOKEN = z.string().min(1).max(500);
const SECONDS = z.number().int().positive();

/**
 * A user-to-server token pair: what GitHub returns when the App's "Expire user authorization tokens" setting is on
 * (an 8-hour access token, plus a 6-month refresh token GitHub rotates on every use).
 */
const TokenPair = z.object({
  access_token: TOKEN,
  token_type: z.string(),
  expires_in: SECONDS,
  refresh_token: TOKEN,
  refresh_token_expires_in: SECONDS,
});
/** Without expiring tokens there's no refresh token; then the access token is still kept for 8 hours at most. */
const TokenResponse = z.union([
  TokenPair,
  z.object({ access_token: TOKEN, token_type: z.string(), expires_in: SECONDS.optional() }),
  z.object({ error: z.string().max(100) }),
]);

export interface UserTokens {
  token: string;
  expiresIn: number;
  refresh?: { token: string; expiresIn: number };
}

const capped = (p: z.infer<typeof TokenPair>): UserTokens => ({
  token: p.access_token,
  expiresIn: Math.min(p.expires_in, MAX_USER_TOKEN_S),
  refresh: { token: p.refresh_token, expiresIn: Math.min(p.refresh_token_expires_in, MAX_REFRESH_TOKEN_S) },
});

function tokenEndpoint(fetchImpl: FetchLike, form: Record<string, string>): Promise<Response> {
  return fetchImpl(`${WEB}/login/oauth/access_token`, {
    method: "POST",
    redirect: "manual",
    headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded", "user-agent": "globalhost-mcp" },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(TOKEN_ENDPOINT_TIMEOUT_MS),
  });
}

/**
 * Exchanges the callback code for the owner's tokens: the user token and, when GitHub issues one, its refresh token
 * (kept since ADR-0021's 2026-12-03 amendment, sealed like the user token).
 */
export async function exchangeCode(
  fetchImpl: FetchLike,
  opts: { clientId: string; clientSecret: string; code: string; redirectUri: string; verifier: string },
): Promise<UserTokens | undefined> {
  const resp = await tokenEndpoint(fetchImpl, {
    client_id: opts.clientId,
    client_secret: opts.clientSecret,
    code: opts.code,
    redirect_uri: opts.redirectUri,
    code_verifier: opts.verifier,
  });
  if (!resp.ok) return undefined;
  const parsed = TokenResponse.safeParse(await resp.json().catch(() => null));
  if (!parsed.success || "error" in parsed.data) return undefined;
  const pair = TokenPair.safeParse(parsed.data);
  if (pair.success) return capped(pair.data);
  return { token: parsed.data.access_token, expiresIn: Math.min(parsed.data.expires_in ?? MAX_USER_TOKEN_S, MAX_USER_TOKEN_S) };
}

/** GitHub's token-endpoint errors that mean the refresh token itself is no good (used, revoked or expired). */
const REJECTED = new Set(["bad_refresh_token", "invalid_grant"]);

export type RefreshResult =
  | { ok: true; tokens: UserTokens & { refresh: { token: string; expiresIn: number } } }
  /** GitHub's `error` says the refresh token is no good (used, revoked or expired). Never retried. */
  | { ok: false; kind: "rejected" }
  /** GitHub answered and didn't use the token (another `error`, a 4xx such as bad client credentials): it's still good. */
  | { ok: false; kind: "refused" }
  /** No answer, a 5xx, or an answer that doesn't parse: GitHub may have used (and so invalidated) the refresh token. */
  | { ok: false; kind: "uncertain" };

/**
 * Trades the refresh token for a new pair (grant_type=refresh_token). GitHub invalidates the old refresh token on
 * success, so the caller must store the new one before anything else uses the old. Only GitHub's `error` field can
 * say the token was rejected; a bare HTTP status can't (a 401 there means the client credentials, not the token).
 */
export async function refreshUserToken(fetchImpl: FetchLike, opts: { clientId: string; clientSecret: string; refreshToken: string }): Promise<RefreshResult> {
  let resp: Response;
  try {
    resp = await tokenEndpoint(fetchImpl, {
      client_id: opts.clientId,
      client_secret: opts.clientSecret,
      grant_type: "refresh_token",
      refresh_token: opts.refreshToken,
    });
  } catch {
    return { ok: false, kind: "uncertain" };
  }
  const body: unknown = await resp.json().catch(() => null);
  const err = z.object({ error: z.string().max(100) }).safeParse(body);
  if (err.success) return { ok: false, kind: REJECTED.has(err.data.error) ? "rejected" : "refused" };
  if (resp.status >= 400 && resp.status < 500) return { ok: false, kind: "refused" };
  if (!resp.ok) return { ok: false, kind: "uncertain" };
  const pair = TokenPair.safeParse(body);
  if (!pair.success) return { ok: false, kind: "uncertain" };
  return { ok: true, tokens: capped(pair.data) as UserTokens & { refresh: { token: string; expiresIn: number } } };
}

async function appDelete(fetchImpl: FetchLike, clientId: string, clientSecret: string, what: "token" | "grant", token: string): Promise<boolean> {
  const resp = await fetchImpl(`${API}/applications/${encodeURIComponent(clientId)}/${what}`, {
    method: "DELETE",
    redirect: "manual",
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Basic ${btoa(`${clientId}:${clientSecret}`)}`,
      "content-type": "application/json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "globalhost-mcp",
    },
    body: JSON.stringify({ access_token: token }),
  }).catch(() => undefined);
  // 204: revoked. 404: GitHub no longer knows the token (already expired or revoked), which is the goal too.
  return resp?.status === 204 || resp?.status === 404;
}

/** Revokes one user token at GitHub. True when GitHub confirms it's gone. */
export function revokeToken(fetchImpl: FetchLike, clientId: string, clientSecret: string, token: string): Promise<boolean> {
  return appDelete(fetchImpl, clientId, clientSecret, "token", token);
}

/** Deletes the user's whole authorization of the App (all its tokens), for a non-owner who signed in. */
export function revokeGrant(fetchImpl: FetchLike, clientId: string, clientSecret: string, token: string): Promise<boolean> {
  return appDelete(fetchImpl, clientId, clientSecret, "grant", token);
}

export const UserSchema = z.object({ id: z.number().int(), login: z.string(), type: z.string() });
export const LabelSchema = z.object({ name: z.string() });

export const IssueSchema = z.object({
  number: z.number().int(),
  title: z.string(),
  body: z.string().nullable().optional(),
  state: z.string(),
  html_url: z.string(),
  user: UserSchema.nullable(),
  labels: z.array(z.union([LabelSchema, z.string()])),
  pull_request: z.object({ url: z.string() }).nullable().optional(),
  updated_at: z.string(),
});
export type Issue = z.infer<typeof IssueSchema>;

export const PullSchema = z.object({
  number: z.number().int(),
  /** The GraphQL node ID (ship marks a draft factory PR ready with it). */
  node_id: z.string().optional(),
  title: z.string(),
  state: z.string(),
  draft: z.boolean().optional(),
  merged: z.boolean().optional(),
  /** On the list endpoint: when a closed PR was merged and closed. */
  merged_at: z.string().nullable().optional(),
  closed_at: z.string().nullable().optional(),
  mergeable: z.boolean().nullable().optional(),
  html_url: z.string(),
  user: UserSchema.nullable(),
  head: z.object({ ref: z.string(), sha: z.string(), repo: z.object({ full_name: z.string() }).nullable() }),
  base: z.object({ ref: z.string(), repo: z.object({ full_name: z.string() }).optional() }),
  /** Only on the single-PR endpoint. */
  mergeable_state: z.string().optional(),
  additions: z.number().int().nonnegative().optional(),
  deletions: z.number().int().nonnegative().optional(),
  changed_files: z.number().int().nonnegative().optional(),
});
export type Pull = z.infer<typeof PullSchema>;

export const CommentSchema = z.object({ id: z.number().int(), body: z.string().nullable(), user: UserSchema.nullable(), created_at: z.string() });
export type Comment = z.infer<typeof CommentSchema>;

export const ReviewSchema = z.object({
  id: z.number().int(),
  body: z.string().nullable(),
  user: UserSchema.nullable(),
  commit_id: z.string().nullable().optional(),
  submitted_at: z.string().nullable().optional(),
});
export type Review = z.infer<typeof ReviewSchema>;

export const CheckRunsSchema = z.object({
  total_count: z.number().int(),
  check_runs: z.array(
    z.object({
      id: z.number().int().optional(),
      name: z.string(),
      status: z.string(),
      conclusion: z.string().nullable(),
      app: z.object({ slug: z.string().optional(), id: z.number().int().optional() }).nullable().optional(),
      output: z.object({ title: z.string().nullable().optional(), summary: z.string().nullable().optional() }).nullable().optional(),
    }),
  ),
});

export const CombinedStatusSchema = z.object({ statuses: z.array(z.object({ context: z.string(), state: z.string() })) });

export const RepoSchema = z.object({ full_name: z.string(), private: z.boolean(), html_url: z.string(), archived: z.boolean().optional() });
export type Repo = z.infer<typeof RepoSchema>;

/**
 * Why the server has no usable GitHub sign-in. "github_401": GitHub refused the token and a refresh didn't fix it (or
 * wasn't possible). "rejected": GitHub refused the refresh token. "chain_broken": GitHub refused it after an earlier
 * refresh's answer was lost (so that refresh may have used it): not a theft signal. "unavailable": a refresh couldn't
 * finish just now.
 */
export type SignedOutReason = "missing" | "expired" | "rejected" | "chain_broken" | "unavailable" | "github_401";

/** Thrown when GitHub says the user token is no longer good, and renewing it didn't help. */
export class TokenExpiredError extends Error {
  override name = "TokenExpiredError";
  constructor(readonly reason: SignedOutReason = "github_401") {
    super(`GitHub sign-in: ${reason}`);
  }
}

/** Called once per reader on a 401: returns a renewed token, or throws TokenExpiredError with the reason it can't. */
export type Renew = (rejectedToken: string) => Promise<string>;

export class GitHubReader {
  /** Subrequest budget per tool call: Workers' free plan allows 50 per request. */
  private remaining = 40;
  private renewed = false;

  /** Requests this reader may still make in this tool call. */
  get remainingCalls(): number {
    return Math.max(0, this.remaining);
  }

  constructor(
    private token: string,
    private readonly fetchImpl: FetchLike,
    private readonly renew?: Renew,
  ) {}

  /**
   * One request with a 401 retry: the first 401 renews the token (a refresh, single-flight in the Durable Object) and
   * retries once; a second 401, or a reader without `renew`, throws TokenExpiredError. A 401 means GitHub didn't act
   * on the request, so retrying a write is safe.
   */
  private async authed(init: (token: string) => Promise<Response>): Promise<Response> {
    let resp = await init(this.token);
    if (resp.status !== 401) return resp;
    if (!this.renew || this.renewed) throw new TokenExpiredError();
    this.renewed = true;
    this.token = await this.renew(this.token);
    if (this.remaining-- <= 0) throw new Error("GitHub request budget for this call is used up");
    resp = await init(this.token);
    if (resp.status === 401) throw new TokenExpiredError();
    return resp;
  }

  async get<T>(path: string, schema: z.ZodType<T>, accept = "application/vnd.github+json"): Promise<T> {
    const resp = await this.raw(path, accept);
    return schema.parse(await resp.json());
  }

  /** GETs a path; 404 resolves to undefined. */
  async getOptional<T>(path: string, schema: z.ZodType<T>): Promise<T | undefined> {
    try {
      return await this.get(path, schema);
    } catch (err) {
      if (err instanceof GitHubError && err.status === 404) return undefined;
      throw err;
    }
  }

  /** A file's raw text (capped), or undefined when missing. */
  async getText(path: string, maxBytes: number): Promise<string | undefined> {
    try {
      const resp = await this.raw(path, "application/vnd.github.raw");
      const text = await resp.text();
      return text.length > maxBytes ? undefined : text;
    } catch (err) {
      if (err instanceof GitHubError && err.status === 404) return undefined;
      throw err;
    }
  }

  private async raw(path: string, accept: string): Promise<Response> {
    if (this.remaining-- <= 0) throw new Error("GitHub request budget for this call is used up");
    const resp = await this.authed((token) =>
      this.fetchImpl(`${API}${path}`, {
        method: "GET",
        redirect: "manual",
        headers: {
          accept,
          authorization: `Bearer ${token}`,
          "x-github-api-version": "2022-11-28",
          "user-agent": "globalhost-mcp",
        },
      }),
    );
    if (!resp.ok) throw new GitHubError(path.split("?")[0]!, resp.status);
    return resp;
  }

  /** A write (POST/PATCH/DELETE) with the owner's token, inside the same subrequest budget. */
  async send<T>(method: "POST" | "PATCH" | "DELETE", path: string, body: unknown, schema: z.ZodType<T>): Promise<T> {
    if (this.remaining-- <= 0) throw new Error("GitHub request budget for this call is used up");
    const resp = await this.authed((token) =>
      this.fetchImpl(`${API}${path}`, {
        method,
        redirect: "manual",
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "x-github-api-version": "2022-11-28",
          "user-agent": "globalhost-mcp",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
    if (!resp.ok) throw new GitHubError(path.split("?")[0]!, resp.status);
    return schema.parse(resp.status === 204 ? {} : await resp.json());
  }

  /**
   * A GraphQL mutation or query with the owner's token, inside the same subrequest budget. GraphQL answers errors with
   * HTTP 200 and an `errors` array: any error throws GitHubError (status 422), so a write that didn't happen never reads
   * as done.
   */
  async graphql<T>(query: string, variables: Record<string, unknown>, schema: z.ZodType<T>): Promise<T> {
    if (this.remaining-- <= 0) throw new Error("GitHub request budget for this call is used up");
    const resp = await this.authed((token) =>
      this.fetchImpl(`${API}/graphql`, {
        method: "POST",
        redirect: "manual",
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "user-agent": "globalhost-mcp",
        },
        body: JSON.stringify({ query, variables }),
      }),
    );
    if (!resp.ok) throw new GitHubError("/graphql", resp.status);
    const body = z.object({ data: z.unknown().optional(), errors: z.array(z.unknown()).optional() }).parse(await resp.json());
    if (body.errors && body.errors.length > 0) throw new GitHubError("/graphql", 422);
    return schema.parse(body.data);
  }

  user(): Promise<z.infer<typeof UserSchema>> {
    return this.get("/user", UserSchema);
  }
}

/** POSTs a comment with the owner's token (the new-grant notice). Fixed text only; never tool output. */
export async function postComment(fetchImpl: FetchLike, token: string, repo: string, number: number, body: string): Promise<boolean> {
  const resp = await fetchImpl(`${API}/repos/${repo}/issues/${number}/comments`, {
    method: "POST",
    redirect: "manual",
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "globalhost-mcp",
    },
    body: JSON.stringify({ body }),
  }).catch(() => undefined);
  return resp?.ok ?? false;
}
