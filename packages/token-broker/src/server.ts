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
import { ClaimError, RUN_KEY, type ClaimResult, type ClaimRun } from "./gcs-once.js";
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
  /** Records a run's one `target` token (gcs-once.ts); jobs with a target are refused (mint_failed) without it. */
  claimRun?: ClaimRun;
  /** The merge App's key; jobs with `app: merge` are refused (mint_failed) without it. */
  mergeAppPrivateKey?: string;
  log?: Logger;
  /** Seconds since epoch, for JWT checks. */
  now?: () => number;
  /** Milliseconds since epoch, for the refusal summary. */
  nowMs?: () => number;
  /** Test seam; defaults to BODY_DEADLINE_MS. */
  bodyDeadlineMs?: number;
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

/**
 * Reads at most MAX_BODY_BYTES within `deadlineMs` (a body is a few bytes; a slow one is refused long before
 * requestTimeout). Always settles: on end, on overflow, on the deadline, on error, or when the client goes away.
 */
function readBody(req: http.IncomingMessage, deadlineMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    const settle = (err?: BodyError) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(Buffer.concat(chunks).toString("utf8"));
    };
    const timer = setTimeout(() => settle(new BodyError("body_timeout")), deadlineMs);
    timer.unref();
    req.on("data", (c: Buffer) => {
      total += c.length;
      // Past the cap, stop keeping anything; the 400 goes out and the rest is drained (requestTimeout bounds it).
      if (total > MAX_BODY_BYTES) settle(new BodyError("too_large"));
      else if (!done) chunks.push(c);
    });
    req.on("end", () => settle());
    req.on("error", () => settle(new BodyError(req.readableAborted ? "aborted" : "read_error")));
    req.on("close", () => settle(new BodyError("aborted"))); // a no-op after `end`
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

/** `Bearer` and three base64url parts (the signature may be empty only so `alg: none` reaches the verifier's refusal). */
const BEARER = /^Bearer ([A-Za-z0-9_-]{1,8192}\.[A-Za-z0-9_-]{1,8192}\.[A-Za-z0-9_-]{0,8192})$/;
export const BODY_DEADLINE_MS = 2_000;
export const SUMMARY_INTERVAL_MS = 60_000;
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

  /**
   * Refusals of unauthenticated requests (400, 401) are what a flood of the public endpoint produces, so each one is
   * logged at DEBUG only (excluded from ingestion, infra/factory broker.ts) and a count by reason goes out at most
   * once a minute. A 403 needs a real GitHub-signed token for our audience and stays a WARNING line of its own.
   */
  const refusals = new Map<string, number>();
  let lastSummary = 0;
  function refusedCheaply(fields: { reason: string; status: number; job?: string }) {
    log("DEBUG", "refused", fields);
    const key = `${fields.status}:${fields.reason}`;
    refusals.set(key, (refusals.get(key) ?? 0) + 1);
    const nowMs = (deps.nowMs ?? Date.now)();
    if (nowMs - lastSummary >= SUMMARY_INTERVAL_MS) {
      lastSummary = nowMs;
      log("WARNING", "refusals", Object.fromEntries(refusals));
      refusals.clear();
    }
  }

  async function mintFor(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // The header is checked before the body is read, so a request without a JWT-shaped bearer costs nothing more.
    const auth = req.headers.authorization;
    const bearer = typeof auth === "string" ? BEARER.exec(auth)?.[1] : undefined;
    if (bearer === undefined) {
      refusedCheaply({ reason: "no_bearer", status: 401 });
      res.setHeader("connection", "close");
      return send(res, 401, { error: "invalid_token" });
    }

    let job: string;
    try {
      const body: unknown = JSON.parse(await readBody(req, deps.bodyDeadlineMs ?? BODY_DEADLINE_MS));
      const name = typeof body === "object" && body !== null && !Array.isArray(body) ? (body as { job?: unknown }).job : undefined;
      if (typeof name !== "string" || !JOB.test(name)) throw new BodyError("bad_job");
      job = name;
    } catch (err) {
      refusedCheaply({ reason: err instanceof BodyError ? err.message : "bad_json", status: 400 });
      if (!res.destroyed) send(res, 400, { error: "bad_request" });
      return;
    }

    const verified = await verifyGitHubOidc(bearer, {
      issuer: GITHUB_OIDC_ISSUER,
      audience: deps.config.audience,
      keys: deps.keys,
      ...(deps.now ? { now: deps.now } : {}),
    });
    if (!verified.ok) {
      // Nothing from an unverified token is logged: only why it failed.
      refusedCheaply({ reason: verified.reason, job, status: 401 });
      return send(res, 401, { error: "invalid_token" });
    }

    const who = runIdentity(verified.claims);
    const decision = authorize(verified.claims, job, deps.config);
    if (!decision.ok) {
      log("WARNING", "refused", { reason: decision.reason, job, status: 403, ...who });
      return send(res, 403, { error: "not_allowed" });
    }

    // Each job mints with its own App: the merge App's key is used only for jobs listed with `app: merge`.
    const merge = decision.job.app === "merge";
    const appId = merge ? deps.config.mergeAppId : deps.config.appId;
    const privateKey = merge ? deps.mergeAppPrivateKey : deps.appPrivateKey;
    if (appId === undefined || privateKey === undefined) {
      log("ERROR", "mint failed", { reason: "app_not_configured", job, status: 502, ...who });
      return send(res, 502, { error: "mint_failed" });
    }
    // The token is for the caller's own repository, unless its job has a read-only `target` (the security audit).
    const forRepo = decision.job.target ?? decision.repository;
    const targetField = decision.job.target ? { target_repository_id: decision.job.target.id } : {};
    if (decision.job.target) {
      // At most one target token per workflow run and attempt, whichever target it asks for. Claimed before the mint,
      // so a failed mint still uses it up: the owner re-runs. No store configured, or a store error: refuse.
      const key = `${String(verified.claims.run_id)}-${String(verified.claims.run_attempt)}`;
      if (!RUN_KEY.test(key)) {
        log("WARNING", "refused", { reason: "bad_run_claims", job, status: 403, ...who });
        return send(res, 403, { error: "not_allowed" });
      }
      let claim: ClaimResult;
      try {
        if (!deps.claimRun) throw new ClaimError("not_configured");
        claim = await deps.claimRun(key);
      } catch (err) {
        log("ERROR", "mint failed", { reason: err instanceof ClaimError ? err.reason : "claim_error", job, status: 502, ...who, ...targetField });
        return send(res, 502, { error: "mint_failed" });
      }
      if (claim !== "claimed") {
        log("WARNING", "refused", { reason: "run_already_minted", job, status: 403, ...who, ...targetField });
        return send(res, 403, { error: "not_allowed" });
      }
    }
    let minted: MintedToken;
    try {
      minted = await mint({
        appId,
        privateKey,
        repository: { id: forRepo.id, name: forRepo.name },
        permissions: decision.job.permissions,
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
      });
    } catch (err) {
      const reason = err instanceof MintError ? err.reason : err instanceof Error ? err.name : "unknown";
      log("ERROR", "mint failed", { reason, job, status: 502, ...who, ...targetField });
      return send(res, 502, { error: "mint_failed" });
    }

    log("INFO", "minted", {
      job,
      app: decision.job.app,
      ...who,
      ...targetField,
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
      repository_id: forRepo.id,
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
