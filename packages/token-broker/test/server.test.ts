import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MintError, type MintOptions } from "../src/github.js";
import type { LogFields, Severity } from "../src/log.js";
import http from "node:http";
import { createBroker, MAX_BODY_BYTES, MAX_IN_FLIGHT } from "../src/server.js";
import { CONFIG, NOW, NUMU, PUBLISH, RELATED, REVIEW, claims, close, listen, makeKey, reviewClaims, sign, signHs256WithPublicKey, staticKeys } from "./helpers.js";

const key = makeKey("gh-1");
const APP_KEY = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ format: "pem", type: "pkcs8" }).toString();
const MINTED = "ghs_minted_token_value";

interface Setup {
  url: string;
  mints: MintOptions[];
  logs: { severity: Severity; message: string; fields: LogFields }[];
}

let servers: { close: () => Promise<void> }[] = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => s.close()));
  servers = [];
});

async function setup(mintImpl?: (o: MintOptions) => Promise<{ token: string; expiresAt: string; permissions: Record<string, string> }>): Promise<Setup> {
  const s: Setup = { url: "", mints: [], logs: [] };
  const broker = createBroker({
    config: CONFIG,
    keys: staticKeys(key),
    appPrivateKey: APP_KEY,
    now: () => NOW,
    bodyDeadlineMs: 300,
    log: (severity, message, fields = {}) => s.logs.push({ severity, message, fields }),
    mint:
      mintImpl ??
      (async (o) => {
        s.mints.push(o);
        return { token: MINTED, expiresAt: "2027-01-15T08:00:00Z", permissions: { ...o.permissions } };
      }),
  });
  const port = await listen(broker.server);
  servers.push({ close: () => close(broker.server) });
  s.url = `http://127.0.0.1:${port}`;
  return s;
}

async function post(s: Setup, token: string | undefined, body: unknown = { job: "dispatch" }, path = "/token", method = "POST") {
  const res = await fetch(`${s.url}${path}`, {
    method,
    headers: { "content-type": "application/json", ...(token === undefined ? {} : { authorization: `Bearer ${token}` }) },
    ...(method === "GET" ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown>, cache: res.headers.get("cache-control") };
}

describe("token broker", () => {
  it("mints the dispatcher's token: its own repository by id, exactly PUBLISH permissions", async () => {
    const s = await setup();
    const r = await post(s, sign(key));
    expect(r.status).toBe(200);
    expect(r.cache).toBe("no-store");
    expect(r.body).toEqual({ token: MINTED, expires_at: "2027-01-15T08:00:00Z", permissions: PUBLISH, repository_id: NUMU.id, job: "dispatch" });
    expect(s.mints).toHaveLength(1);
    expect(s.mints[0]!.repository.id).toBe(NUMU.id);
    expect(s.mints[0]!.permissions).toEqual(PUBLISH);
    expect(s.mints[0]!.appId).toBe("123456");
  });

  it("mints the reviewer's token with REVIEW permissions only (no contents)", async () => {
    const s = await setup();
    const r = await post(s, sign(key, reviewClaims()), { job: "review" });
    expect(r.status).toBe(200);
    expect(s.mints[0]!.permissions).toEqual(REVIEW);
    expect(s.mints[0]!.permissions).not.toHaveProperty("contents");
  });

  it("logs every mint with the run's identity, never the token or the JWT", async () => {
    const s = await setup();
    const jwt = sign(key);
    await post(s, jwt);
    const minted = s.logs.find((l) => l.message === "minted");
    expect(minted?.fields).toMatchObject({ job: "dispatch", repository_id: NUMU.id, run_id: "1234567890", event_name: "issue_comment" });
    expect(minted?.fields.permissions).toBe("contents:write,issues:write,metadata:read,pull_requests:write");
    const all = JSON.stringify(s.logs);
    expect(all).not.toContain(MINTED);
    expect(all).not.toContain(jwt.split(".")[2]);
    expect(all).not.toContain(jwt.split(".")[1]);
  });

  it("AC: a numu-know workflow can't get a token for related", async () => {
    const s = await setup();
    // A validly signed token claiming related's repository_id from numu-know's workflow.
    expect((await post(s, sign(key, claims({ repository_id: RELATED.id })))).status).toBe(403);
    // There is no way to name a repository in the request: extra fields are ignored and the mint is numu-know's.
    const r = await post(s, sign(key), { job: "dispatch", repository: RELATED.name, repository_id: RELATED.id });
    expect(r.status).toBe(200);
    expect(s.mints.map((m) => m.repository.id)).toEqual([NUMU.id]);
  });

  it.each([
    ["HS256 alg confusion", () => signHs256WithPublicKey(key)],
    ["alg none", () => `${Buffer.from('{"alg":"none","kid":"gh-1"}').toString("base64url")}.${Buffer.from(JSON.stringify(claims())).toString("base64url")}.c2ln`],
    ["wrong audience", () => sign(key, claims({ aud: "sts.amazonaws.com" }))],
    ["wrong issuer", () => sign(key, claims({ iss: "https://evil.example" }))],
    ["expired", () => sign(key, claims({ iat: NOW - 1000, nbf: NOW - 1000, exp: NOW - 100 }))],
    ["not yet valid", () => sign(key, claims({ nbf: NOW + 600, exp: NOW + 900 }))],
    ["unknown kid", () => sign(makeKey("rotated-away"))],
    ["oversized", () => "a".repeat(9000)],
    ["garbage", () => "not-a-jwt"],
  ])("401s an invalid token: %s, and mints nothing", async (_name, token) => {
    const s = await setup();
    const r = await post(s, token());
    expect(r.status).toBe(401);
    expect(r.body).toEqual({ error: "invalid_token" });
    expect(s.mints).toEqual([]);
  });

  it.each([
    ["another repo's id with a valid signature", claims({ repository_id: "1" }), "dispatch"],
    ["a PR ref", claims({ ref: "refs/pull/5/merge" }), "dispatch"],
    ["a reusable-workflow caller", claims({ workflow_ref: `${NUMU.name}/.github/workflows/caller.yml@refs/heads/main` }), "dispatch"],
    ["a mismatched job_workflow_ref", claims({ job_workflow_ref: "x/y/.github/workflows/z.yml@refs/heads/main" }), "dispatch"],
    ["a self-hosted runner", claims({ runner_environment: "self-hosted" }), "dispatch"],
    ["pull_request_target on the dispatcher", claims({ event_name: "pull_request_target" }), "dispatch"],
    ["the review job asking for dispatch permissions", reviewClaims(), "dispatch"],
    ["an unlisted job", claims(), "publish"],
  ])("403s %s", async (_name, c, job) => {
    const s = await setup();
    const r = await post(s, sign(key, c), { job });
    expect(r.status).toBe(403);
    expect(r.body).toEqual({ error: "not_allowed" });
    expect(s.mints).toEqual([]);
    expect(s.logs.find((l) => l.message === "refused")?.fields.status).toBe(403);
  });

  it("logs only the reason for an unverified token, nothing from its claims", async () => {
    const s = await setup();
    await post(s, sign(makeKey("unknown"), claims({ repository: "evil/injected" })));
    expect(JSON.stringify(s.logs)).not.toContain("evil/injected");
    expect(s.logs[0]!.fields).toEqual({ reason: "unknown_kid", job: "dispatch", status: 401 });
  });

  it("400s a missing, malformed or oversized body before looking at the token", async () => {
    const s = await setup();
    expect((await post(s, sign(key), "not json")).status).toBe(400);
    expect((await post(s, sign(key), {})).status).toBe(400);
    expect((await post(s, sign(key), { job: "Dispatch!" })).status).toBe(400);
    expect((await post(s, sign(key), [])).status).toBe(400);
    expect((await post(s, sign(key), { job: "dispatch", pad: "x".repeat(MAX_BODY_BYTES) })).status).toBe(400);
    expect(s.mints).toEqual([]);
  });

  it("401s a missing or non-Bearer authorization header", async () => {
    const s = await setup();
    expect((await post(s, undefined)).status).toBe(401);
    const res = await fetch(`${s.url}/token`, { method: "POST", headers: { authorization: `Basic ${sign(key)}` }, body: '{"job":"dispatch"}' });
    expect(res.status).toBe(401);
  });

  it("serves only POST /token", async () => {
    const s = await setup();
    expect((await post(s, sign(key), undefined, "/token", "GET")).status).toBe(405);
    expect((await post(s, sign(key), { job: "dispatch" }, "/token?x=1")).status).toBe(404);
    expect((await post(s, sign(key), { job: "dispatch" }, "/")).status).toBe(404);
  });

  it("502s when the mint fails, without leaking why to the caller", async () => {
    const s = await setup(async () => {
      throw new MintError("installation_404");
    });
    const r = await post(s, sign(key));
    expect(r.status).toBe(502);
    expect(r.body).toEqual({ error: "mint_failed" });
    expect(s.logs.find((l) => l.message === "mint failed")?.fields.reason).toBe("installation_404");
  });
});

/** A raw request that sends its headers and `partial` of a declared 100-byte body, then stalls or aborts. */
function partialRequest(s: Setup, partial: string, opts: { abortAfterMs?: number; token?: string } = {}) {
  return new Promise<{ status: number | undefined; aborted: boolean }>((resolve) => {
    const req = http.request(`${s.url}/token`, {
      method: "POST",
      headers: { authorization: `Bearer ${opts.token ?? sign(key)}`, "content-type": "application/json", "content-length": "100" },
    });
    req.on("response", (res) => {
      res.resume();
      resolve({ status: res.statusCode, aborted: false });
    });
    req.on("error", () => resolve({ status: undefined, aborted: true }));
    req.write(partial);
    if (opts.abortAfterMs !== undefined) setTimeout(() => req.destroy(), opts.abortAfterMs);
  });
}

describe("token broker under abuse", () => {
  it("401s a non-JWT-shaped bearer before reading the body", async () => {
    const s = await setup();
    // A body that never finishes: refused at once anyway, because the header is checked first.
    const r = await partialRequest(s, '{"job":', { token: "not-a-jwt" });
    expect(r.status).toBe(401);
    expect(s.logs.filter((l) => l.message === "refused").map((l) => l.fields.reason)).toEqual(["no_bearer"]);
  });

  it("400s a body that stalls past its own deadline, well before requestTimeout", async () => {
    const s = await setup();
    const started = Date.now();
    const r = await partialRequest(s, '{"job":');
    expect(r.status).toBe(400);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(s.logs.find((l) => l.message === "refused")?.fields.reason).toBe("body_timeout");
    expect(s.mints).toEqual([]);
  });

  it("releases the slot when a client aborts mid-body, so aborted requests can't use up MAX_IN_FLIGHT", async () => {
    // Asserts the property itself (every slot is free again) rather than counting abort logs: on a slow runner some
    // aborts land before the server has the request at all, and those never take a slot or log anything.
    let gate: Promise<void> = Promise.resolve();
    let entered = 0;
    const s = await setup(async (o) => {
      entered++;
      await gate;
      return { token: MINTED, expiresAt: "x", permissions: { ...o.permissions } };
    });
    for (let i = 0; i < MAX_IN_FLIGHT + 4; i++) await partialRequest(s, '{"jo', { abortAfterMs: 10 });
    // Fill every slot with a held mint. A leaked slot shows up as a 503 among them; slots free asynchronously after an
    // abort, so retry the whole fill until it fits or the wait times out.
    await vi.waitFor(
      async () => {
        let release: () => void = () => undefined;
        gate = new Promise<void>((r) => (release = r));
        entered = 0;
        let busy = 0;
        const held = Array.from({ length: MAX_IN_FLIGHT }, () =>
          post(s, sign(key)).then((r) => {
            if (r.status === 503) busy++;
            return r;
          }),
        );
        // Every request either reaches the (held) mint or is turned away as busy.
        await vi.waitFor(() => expect(entered + busy).toBe(MAX_IN_FLIGHT), { timeout: 3000, interval: 10 });
        release();
        await Promise.all(held);
        expect(busy).toBe(0);
      },
      { timeout: 10_000, interval: 50 },
    );
  }, 20_000);

  it("503s past MAX_IN_FLIGHT concurrent mints, then serves again", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    let entered = 0;
    const s = await setup(async (o) => {
      entered++;
      await gate;
      return { token: MINTED, expiresAt: "x", permissions: { ...o.permissions } };
    });
    const held = Array.from({ length: MAX_IN_FLIGHT }, () => post(s, sign(key)));
    await vi.waitFor(() => expect(entered).toBe(MAX_IN_FLIGHT), { timeout: 3000, interval: 20 });
    const busy = await post(s, sign(key));
    expect(busy.status).toBe(503);
    expect(busy.body).toEqual({ error: "busy" });
    release();
    expect((await Promise.all(held)).map((r) => r.status)).toEqual(Array(MAX_IN_FLIGHT).fill(200));
    expect((await post(s, sign(key))).status).toBe(200);
  });

  it("logs unauthenticated refusals at DEBUG, with a count by reason at most once a minute", async () => {
    let t = 1_000_000;
    const logs: { severity: Severity; message: string; fields: LogFields }[] = [];
    const broker = createBroker({
      config: CONFIG,
      keys: staticKeys(key),
      appPrivateKey: APP_KEY,
      now: () => NOW,
      nowMs: () => t,
      log: (severity, message, fields = {}) => logs.push({ severity, message, fields }),
      mint: async () => ({ token: MINTED, expiresAt: "x", permissions: {} }),
    });
    const port = await listen(broker.server);
    servers.push({ close: () => close(broker.server) });
    const s: Setup = { url: `http://127.0.0.1:${port}`, mints: [], logs: [] };
    await post(s, "garbage");
    await post(s, sign(makeKey("unknown")));
    await post(s, sign(makeKey("unknown")));
    t += 60_000;
    await post(s, signHs256WithPublicKey(key));
    expect(logs.filter((l) => l.message === "refused").every((l) => l.severity === "DEBUG")).toBe(true);
    const summaries = logs.filter((l) => l.message === "refusals");
    expect(summaries.map((l) => [l.severity, l.fields])).toEqual([
      ["WARNING", { "401:no_bearer": 1 }],
      ["WARNING", { "401:unknown_kid": 2, "401:unsupported_alg": 1 }],
    ]);
    // A 403 needs a GitHub-signed token for our audience: still its own WARNING line.
    await post(s, sign(key, claims({ ref: "refs/pull/1/merge" })));
    expect(logs.at(-1)).toMatchObject({ severity: "WARNING", message: "refused", fields: { reason: "bad_ref", status: 403 } });
  });
});
