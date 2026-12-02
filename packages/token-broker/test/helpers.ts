import { createHmac, createSign, generateKeyPairSync, type JsonWebKey, type KeyObject } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { parseBrokerConfig, type BrokerConfig } from "../src/config.js";
import type { KeySource } from "../src/jwks.js";

export const ISSUER = "https://token.actions.githubusercontent.com";
export const AUD = "globalhost-token-broker";
export const NOW = 1_800_000_000;
export const OWNER_ID = "47403803";

export const NUMU = { id: "338675328", name: "anlinguist/numu-know" };
export const RELATED = { id: "900000001", name: "anlinguist/related" };

const wf = (repo: string, file: string) => `${repo}/.github/workflows/${file}@refs/heads/main`;

export const PUBLISH = { contents: "write", issues: "write", pull_requests: "write", metadata: "read" } as const;
export const REVIEW = { issues: "write", pull_requests: "write", metadata: "read" } as const;

function jobsFor(name: string) {
  return [
    {
      name: "dispatch",
      workflowRef: wf(name, "globalhost.yml"),
      jobWorkflowRef: wf(name, "globalhost.yml"),
      ref: "refs/heads/main",
      events: ["issues", "issue_comment"],
      environment: "globalhost",
      permissions: { ...PUBLISH },
    },
    {
      name: "review",
      workflowRef: wf(name, "globalhost-review.yml"),
      jobWorkflowRef: wf(name, "globalhost-review.yml"),
      ref: "refs/heads/main",
      events: ["workflow_run", "pull_request_target"],
      environment: "globalhost-review",
      permissions: { ...REVIEW },
    },
  ];
}

export const CONFIG: BrokerConfig = parseBrokerConfig({
  appId: "123456",
  repositories: [
    { id: NUMU.id, name: NUMU.name, ownerId: OWNER_ID, jobs: jobsFor(NUMU.name) },
    { id: RELATED.id, name: RELATED.name, ownerId: OWNER_ID, jobs: jobsFor(RELATED.name) },
  ],
});

export interface TestKey {
  kid: string;
  privateKey: KeyObject;
  publicKey: KeyObject;
  jwk: JsonWebKey;
}

export function makeKey(kid: string, bits = 2048): TestKey {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: bits });
  return { kid, privateKey, publicKey, jwk: { ...publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" } };
}

/** A fixed key set, no network. */
export function staticKeys(...keys: TestKey[]): KeySource {
  return {
    getKey: async (kid) => {
      const k = keys.find((x) => x.kid === kid);
      return k ? { ok: true, key: k.publicKey } : { ok: false, reason: "unknown_kid" };
    },
  };
}

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");

/** What GitHub puts in the dispatcher job's token (numu-know, issue_comment, environment globalhost). */
export function claims(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: ISSUER,
    aud: AUD,
    sub: `repo:${NUMU.name}:environment:globalhost`,
    repository: NUMU.name,
    repository_id: NUMU.id,
    repository_owner: "anlinguist",
    repository_owner_id: OWNER_ID,
    repository_visibility: "public",
    ref: "refs/heads/main",
    ref_type: "branch",
    sha: "a".repeat(40),
    workflow: "globalhost",
    workflow_ref: wf(NUMU.name, "globalhost.yml"),
    workflow_sha: "a".repeat(40),
    job_workflow_ref: wf(NUMU.name, "globalhost.yml"),
    job_workflow_sha: "a".repeat(40),
    event_name: "issue_comment",
    environment: "globalhost",
    runner_environment: "github-hosted",
    actor: "anlinguist",
    actor_id: OWNER_ID,
    run_id: "1234567890",
    run_number: "7",
    run_attempt: "1",
    iat: NOW - 10,
    nbf: NOW - 10,
    exp: NOW + 290,
    ...over,
  };
}

/** The reviewer job's token (numu-know, workflow_run, environment globalhost-review). */
export function reviewClaims(over: Record<string, unknown> = {}): Record<string, unknown> {
  return claims({
    sub: `repo:${NUMU.name}:environment:globalhost-review`,
    workflow: "globalhost-review",
    workflow_ref: wf(NUMU.name, "globalhost-review.yml"),
    job_workflow_ref: wf(NUMU.name, "globalhost-review.yml"),
    event_name: "workflow_run",
    environment: "globalhost-review",
    ...over,
  });
}

/** RS256-sign `payload` with `key`, with an overridable header. */
export function sign(key: TestKey, payload: Record<string, unknown> = claims(), header: Record<string, unknown> = {}): string {
  const input = `${b64({ alg: "RS256", kid: key.kid, typ: "JWT", ...header })}.${b64(payload)}`;
  const sig = createSign("RSA-SHA256").update(input).sign(key.privateKey).toString("base64url");
  return `${input}.${sig}`;
}

/** HS256 token keyed with the RSA public key's PEM: the classic alg-confusion forgery. */
export function signHs256WithPublicKey(key: TestKey, payload: Record<string, unknown> = claims()): string {
  const input = `${b64({ alg: "HS256", kid: key.kid, typ: "JWT" })}.${b64(payload)}`;
  const pem = key.publicKey.export({ format: "pem", type: "spki" });
  const sig = createHmac("sha256", pem).update(input).digest("base64url");
  return `${input}.${sig}`;
}

export function unsigned(key: TestKey, payload: Record<string, unknown> = claims(), alg = "none"): string {
  return `${b64({ alg, kid: key.kid, typ: "JWT" })}.${b64(payload)}.`;
}

export async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

export async function close(server: http.Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

/** Local JWKS endpoint; mutate `state` to rotate keys or make it fail. */
export interface JwksServer {
  url: string;
  hits: number;
  state: { keys: JsonWebKey[]; status: number; body?: string };
  server: http.Server;
}

export async function startJwks(keys: JsonWebKey[]): Promise<JwksServer> {
  const s: JwksServer = { url: "", hits: 0, state: { keys, status: 200 }, server: http.createServer() };
  s.server.on("request", (_req, res) => {
    s.hits++;
    res.writeHead(s.state.status, { "content-type": "application/json" });
    res.end(s.state.body ?? JSON.stringify({ keys: s.state.keys }));
  });
  const port = await listen(s.server);
  s.url = `http://127.0.0.1:${port}/.well-known/jwks`;
  return s;
}
