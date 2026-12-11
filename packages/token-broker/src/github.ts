/**
 * Mint a GitHub App installation token for one repository, with exactly one job's permissions.
 *
 * The request names the repository by ID (`repository_ids`), and the response is checked before anything is
 * returned: it must cover that one repository and grant no permission beyond the job's. A token that fails the check
 * is revoked, not handed out.
 */
import { createSign } from "node:crypto";
import { z } from "zod";
import type { Permissions, Repository } from "./config.js";

export const GITHUB_API = "https://api.github.com";
const TIMEOUT_MS = 10_000;

export class MintError extends Error {
  constructor(readonly reason: string) {
    super(`mint failed: ${reason}`);
  }
}

const b64url = (data: string | Buffer) => Buffer.from(data).toString("base64url");

/** A 9-minute App JWT (GitHub allows at most 10), backdated 60 s for clock skew. */
export function appJwt(appId: string, privateKeyPem: string, nowMs = Date.now()): string {
  const iat = Math.floor(nowMs / 1000) - 60;
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ iat, exp: iat + 540, iss: appId }));
  const signature = createSign("RSA-SHA256").update(`${header}.${payload}`).sign(privateKeyPem);
  return `${header}.${payload}.${b64url(signature)}`;
}

const Installation = z.object({ id: z.number().int().positive() });
const Minted = z.object({
  token: z.string().min(1),
  expires_at: z.string().min(1),
  permissions: z.record(z.string(), z.string()),
  repositories: z.array(z.object({ id: z.number().int() })),
});

export interface MintedToken {
  token: string;
  expiresAt: string;
  permissions: Record<string, string>;
}

/** Whether every granted permission is one the job asked for, at no higher level. */
export function withinPermissions(granted: Record<string, string>, wanted: Permissions): boolean {
  return Object.entries(granted).every(([k, v]) => {
    const w = wanted[k];
    if (w === undefined) return k === "metadata" && v === "read"; // GitHub always includes metadata: read
    return v === w || (w === "write" && v === "read");
  });
}

export interface MintOptions {
  appId: string;
  privateKey: string;
  /** The repository the token is for: the caller's own, or its job's read-only `target`. */
  repository: Pick<Repository, "id" | "name">;
  permissions: Permissions;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
}

export async function mintInstallationToken(opts: MintOptions): Promise<MintedToken> {
  const fetchImpl = opts.fetch ?? globalThis.fetch;
  const jwt = appJwt(opts.appId, opts.privateKey, (opts.now ?? Date.now)());
  const call = async (method: string, path: string, auth: string, body?: unknown) => {
    const res = await fetchImpl(`${GITHUB_API}${path}`, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${auth}`,
        "x-github-api-version": "2022-11-28",
        "user-agent": "globalhost-token-broker",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return res;
  };

  const repoId = Number(opts.repository.id);
  const inst = await call("GET", `/repos/${opts.repository.name}/installation`, jwt);
  if (!inst.ok) throw new MintError(`installation_${inst.status}`);
  const installation = Installation.safeParse(await inst.json());
  if (!installation.success) throw new MintError("installation_response");

  const res = await call("POST", `/app/installations/${installation.data.id}/access_tokens`, jwt, {
    repository_ids: [repoId],
    permissions: opts.permissions,
  });
  if (!res.ok) throw new MintError(`access_tokens_${res.status}`);
  const minted = Minted.safeParse(await res.json());
  if (!minted.success) throw new MintError("access_tokens_response");

  const { token, expires_at, permissions, repositories } = minted.data;
  const oneRepo = repositories.length === 1 && repositories[0]!.id === repoId;
  if (!oneRepo || !withinPermissions(permissions, opts.permissions)) {
    // Never hand out a token wider than asked for. Best effort: it expires within the hour anyway.
    await call("DELETE", "/installation/token", token).catch(() => undefined);
    throw new MintError(oneRepo ? "permissions_wider_than_requested" : "repository_scope_mismatch");
  }
  return { token, expiresAt: expires_at, permissions };
}
