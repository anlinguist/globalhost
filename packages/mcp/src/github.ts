// GitHub for the MCP server: the globalhost-owner App's user-to-server OAuth, and REST reads with the owner's
// user token. Every response is parsed with zod; nothing is trusted for its shape.
import { z } from "zod";
import type { FetchLike } from "./util.js";

const API = "https://api.github.com";
const WEB = "https://github.com";
/** GitHub's user-to-server tokens last 8 hours; never keep one longer, whatever the response says. */
export const MAX_USER_TOKEN_S = 8 * 3600;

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

const TokenResponse = z.union([
  z.object({ access_token: z.string().min(1).max(500), token_type: z.string(), expires_in: z.number().int().positive().optional() }),
  z.object({ error: z.string() }),
]);

/**
 * Exchanges the callback code for a user token. The refresh token GitHub returns is dropped here and never
 * leaves this function (ADR-0021 §3), so a stolen Worker state is good for 8 hours at most.
 */
export async function exchangeCode(
  fetchImpl: FetchLike,
  opts: { clientId: string; clientSecret: string; code: string; redirectUri: string; verifier: string },
): Promise<{ token: string; expiresIn: number } | undefined> {
  const resp = await fetchImpl(`${WEB}/login/oauth/access_token`, {
    method: "POST",
    redirect: "manual",
    headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded", "user-agent": "globalhost-mcp" },
    body: new URLSearchParams({
      client_id: opts.clientId,
      client_secret: opts.clientSecret,
      code: opts.code,
      redirect_uri: opts.redirectUri,
      code_verifier: opts.verifier,
    }).toString(),
  });
  if (!resp.ok) return undefined;
  const parsed = TokenResponse.safeParse(await resp.json().catch(() => null));
  if (!parsed.success || "error" in parsed.data) return undefined;
  const expiresIn = Math.min(parsed.data.expires_in ?? MAX_USER_TOKEN_S, MAX_USER_TOKEN_S);
  return { token: parsed.data.access_token, expiresIn };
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
  title: z.string(),
  state: z.string(),
  draft: z.boolean().optional(),
  merged: z.boolean().optional(),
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
    }),
  ),
});

export const CombinedStatusSchema = z.object({ statuses: z.array(z.object({ context: z.string(), state: z.string() })) });

export const RepoSchema = z.object({ full_name: z.string(), private: z.boolean(), html_url: z.string(), archived: z.boolean().optional() });
export type Repo = z.infer<typeof RepoSchema>;

/** Thrown when GitHub says the user token is no longer good. */
export class TokenExpiredError extends Error {
  override name = "TokenExpiredError";
}

export class GitHubReader {
  /** Subrequest budget per tool call: Workers' free plan allows 50 per request. */
  private remaining = 40;

  constructor(
    private readonly token: string,
    private readonly fetchImpl: FetchLike,
  ) {}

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
    const resp = await this.fetchImpl(`${API}${path}`, {
      method: "GET",
      redirect: "manual",
      headers: {
        accept,
        authorization: `Bearer ${this.token}`,
        "x-github-api-version": "2022-11-28",
        "user-agent": "globalhost-mcp",
      },
    });
    if (resp.status === 401) throw new TokenExpiredError();
    if (!resp.ok) throw new GitHubError(path.split("?")[0]!, resp.status);
    return resp;
  }

  /** A write (POST/PATCH/DELETE) with the owner's token, inside the same subrequest budget. */
  async send<T>(method: "POST" | "PATCH" | "DELETE", path: string, body: unknown, schema: z.ZodType<T>): Promise<T> {
    if (this.remaining-- <= 0) throw new Error("GitHub request budget for this call is used up");
    const resp = await this.fetchImpl(`${API}${path}`, {
      method,
      redirect: "manual",
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${this.token}`,
        "content-type": "application/json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "globalhost-mcp",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (resp.status === 401) throw new TokenExpiredError();
    if (!resp.ok) throw new GitHubError(path.split("?")[0]!, resp.status);
    return schema.parse(resp.status === 204 ? {} : await resp.json());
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
