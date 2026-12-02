/**
 * The broker's HTTP surface: `POST /token` and nothing else.
 *
 *   Authorization: Bearer <GitHub Actions OIDC token, audience globalhost-token-broker>
 *   {"job": "<name>"}
 *
 * 200 {token, expires_at, permissions, repository_id, job} | 400 bad_request | 401 invalid_token | 403 not_allowed |
 * 502 mint_failed | 503 busy. Refusal details go to the log only, as reason codes. Every mint is logged with the
 * run's identity; the token and the JWT never are.
 */
import http from "node:http";
import { GITHUB_OIDC_ISSUER, type BrokerConfig } from "./config.js";
import { MintError, mintInstallationToken, type MintedToken, type MintOptions } from "./github.js";
import type { KeySource } from "./jwks.js";
import { verifyGitHubOidc } from "./jwt.js";
import { silentLogger, type Logger } from "./log.js";
import { authorize, runIdentity } from "./policy.js";

export const MAX_BODY_BYTES = 1024;
export const MAX_IN_FLIGHT = 16;

export interface BrokerDeps {
  config: BrokerConfig;
  keys: KeySource;
  appPrivateKey: string;
  log?: Logger;
  /** Seconds since epoch, for JWT checks. */
  now?: () => number;
  /** Test seam; defaults to a real mint against api.github.com. */
  mint?: (opts: MintOptions) => Promise<MintedToken>;
  fetch?: typeof globalThis.fetch;
}

export interface Broker {
  server: http.Server;
  handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void>;
  shutdown(graceMs: number): Promise<void>;
}

class BodyError extends Error {}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (c: Buffer) => {
      total += c.length;
      // Past the cap, stop keeping anything; the 400 goes out and the rest is drained (requestTimeout bounds it).
      if (total > MAX_BODY_BYTES) reject(new BodyError("too_large"));
      else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", () => reject(new BodyError("read_error")));
  });
}

function send(res: http.ServerResponse, status: number, body: Record<string, unknown>): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-length": Buffer.byteLength(text),
  });
  res.end(text);
}

const BEARER = /^Bearer ([A-Za-z0-9._-]+)$/;
const JOB = /^[a-z][a-z0-9-]{0,31}$/;

export function createBroker(deps: BrokerDeps): Broker {
  const log = deps.log ?? silentLogger;
  const mint = deps.mint ?? mintInstallationToken;
  let inFlight = 0;

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = req.url ?? "";
    if (url !== "/token") return send(res, 404, { error: "not_found" });
    if (req.method !== "POST") {
      res.setHeader("allow", "POST");
      return send(res, 405, { error: "method_not_allowed" });
    }
    if (inFlight >= MAX_IN_FLIGHT) return send(res, 503, { error: "busy" });
    inFlight++;
    try {
      await mintFor(req, res);
    } finally {
      inFlight--;
    }
  }

  async function mintFor(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    let job: string;
    try {
      const body: unknown = JSON.parse(await readBody(req));
      const name = typeof body === "object" && body !== null && !Array.isArray(body) ? (body as { job?: unknown }).job : undefined;
      if (typeof name !== "string" || !JOB.test(name)) throw new BodyError("bad_job");
      job = name;
    } catch (err) {
      log("WARNING", "refused", { reason: err instanceof BodyError ? err.message : "bad_json", status: 400 });
      return send(res, 400, { error: "bad_request" });
    }

    const auth = req.headers.authorization;
    const bearer = typeof auth === "string" ? BEARER.exec(auth)?.[1] : undefined;
    const verified = await verifyGitHubOidc(bearer, {
      issuer: GITHUB_OIDC_ISSUER,
      audience: deps.config.audience,
      keys: deps.keys,
      ...(deps.now ? { now: deps.now } : {}),
    });
    if (!verified.ok) {
      // Nothing from an unverified token is logged: only why it failed.
      log("WARNING", "refused", { reason: verified.reason, job, status: 401 });
      return send(res, 401, { error: "invalid_token" });
    }

    const who = runIdentity(verified.claims);
    const decision = authorize(verified.claims, job, deps.config);
    if (!decision.ok) {
      log("WARNING", "refused", { reason: decision.reason, job, status: 403, ...who });
      return send(res, 403, { error: "not_allowed" });
    }

    let minted: MintedToken;
    try {
      minted = await mint({
        appId: deps.config.appId,
        privateKey: deps.appPrivateKey,
        repository: decision.repository,
        permissions: decision.job.permissions,
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
      });
    } catch (err) {
      const reason = err instanceof MintError ? err.reason : err instanceof Error ? err.name : "unknown";
      log("ERROR", "mint failed", { reason, job, status: 502, ...who });
      return send(res, 502, { error: "mint_failed" });
    }

    log("INFO", "minted", {
      job,
      ...who,
      permissions: Object.entries(minted.permissions)
        .map(([k, v]) => `${k}:${v}`)
        .sort()
        .join(","),
      expires_at: minted.expiresAt,
    });
    send(res, 200, {
      token: minted.token,
      expires_at: minted.expiresAt,
      permissions: minted.permissions,
      repository_id: decision.repository.id,
      job,
    });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => {
      log("ERROR", "unhandled", { reason: "internal" });
      if (!res.headersSent) send(res, 500, { error: "internal" });
      else res.destroy();
    });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;

  return {
    server,
    handle,
    shutdown: (graceMs) =>
      new Promise((resolve) => {
        const timer = setTimeout(() => {
          server.closeAllConnections();
          resolve();
        }, graceMs);
        timer.unref();
        server.close(() => {
          clearTimeout(timer);
          resolve();
        });
      }),
  };
}
