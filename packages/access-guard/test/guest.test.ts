/**
 * The guest path (ADR-0026 §6): a JWT for the guest Access application passes only with
 * the preview router's hop assertion for this exact revision host and this guest.
 */
import { generateKeyPairSync, sign as edSign, type KeyObject } from "node:crypto";
import http, { type IncomingMessage, type OutgoingHttpHeaders } from "node:http";
import net from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { GuardConfig } from "../src/config.js";
import { createGuard, type Guard } from "../src/guard.js";
import { JwksCache } from "../src/jwks.js";
import type { LogFields, Logger } from "../src/log.js";
import { checkGuestRequest, MAX_HOP_LIFETIME_SECONDS, parseShareHop, shareHopMessage } from "../src/share-hop.js";
import { AUD, ISSUER, NOW, OTHER_AUD, TEAM, claims, close, listen, makeKey, sign, startJwks, type JwksServer } from "./helpers.js";

const GUEST_AUD = OTHER_AUD;
const key = makeKey("k1");
const hopKeys = generateKeyPairSync("ed25519");
const otherHopKeys = generateKeyPairSync("ed25519");

const HOST = "pr-7---web-preview-abc123-uc.a.run.app";
const OTHER_PR_HOST = "pr-8---web-preview-abc123-uc.a.run.app";
const BASE_HOST = "web-preview-abc123-uc.a.run.app";
const GUEST = "guest@example.com";

const b64 = (s: string) => Buffer.from(s, "latin1").toString("base64url");

function hop(host = HOST, email = GUEST, exp = NOW + 60, privateKey: KeyObject = hopKeys.privateKey): string {
  const sig = edSign(null, Buffer.from(shareHopMessage(host, email, exp), "utf8"), privateKey).toString("base64url");
  return `v1.${b64(email)}.${exp}.${sig}`;
}

const guestJwt = (over: Record<string, unknown> = {}) => sign(key, claims({ aud: [GUEST_AUD], email: GUEST, ...over }));
const ownerJwt = (over: Record<string, unknown> = {}) => sign(key, claims(over));

interface Seen {
  headers: IncomingMessage["headers"];
  rawHeaders: string[];
}

let jwks: JwksServer;
let upstream: http.Server;
let upstreamPort: number;
let seen: Seen[];
let guard: Guard;
let guardPort: number;
let logs: { severity: string; message: string; fields?: LogFields }[];

beforeAll(async () => {
  jwks = await startJwks([key.jwk]);
  upstream = http.createServer((req, res) => {
    seen.push({ headers: req.headers, rawHeaders: req.rawHeaders });
    req.resume();
    req.on("end", () => res.end("app"));
  });
  upstreamPort = await listen(upstream);
});

afterAll(async () => {
  await close(upstream);
  await close(jwks.server);
});

function config(over: Partial<GuardConfig> = {}): GuardConfig {
  return {
    port: 0,
    upstreamPort,
    teamDomain: TEAM,
    issuer: ISSUER,
    audiences: [AUD],
    jwksUrl: jwks.url,
    healthPath: "/__guard/healthz",
    guest: { audience: GUEST_AUD, hopPublicKey: hopKeys.publicKey },
    ...over,
  };
}

async function startGuard(cfg: GuardConfig): Promise<void> {
  const log: Logger = (severity, message, fields) => logs.push({ severity, message, fields });
  guard = createGuard(cfg, { keys: new JwksCache({ url: cfg.jwksUrl }), log, now: () => NOW });
  guardPort = await listen(guard.server);
}

beforeEach(async () => {
  seen = [];
  logs = [];
  await startGuard(config());
});

afterEach(async () => {
  await guard.shutdown(0);
});

function request(headers: OutgoingHttpHeaders): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: guardPort, path: "/", headers: { host: HOST, ...headers }, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end();
  });
}

function raw(text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(guardPort, "127.0.0.1", () => sock.write(text));
    const chunks: Buffer[] = [];
    sock.on("data", (c: Buffer) => chunks.push(c));
    sock.on("end", () => resolve(Buffer.concat(chunks).toString()));
    sock.on("error", reject);
    sock.setTimeout(2000, () => sock.destroy(new Error("timeout")));
  });
}

const guestHeaders = (h = hop(), jwt = guestJwt()) => ({ "cf-access-jwt-assertion": jwt, "x-globalhost-share": h });

async function expectRejected(headers: OutgoingHttpHeaders, reason: string): Promise<void> {
  const res = await request(headers);
  expect(res.status).toBe(403);
  expect(res.body).toBe("Forbidden\n");
  expect(seen).toHaveLength(0);
  expect(logs.at(-1)).toMatchObject({ severity: "WARNING", message: "request rejected", fields: { reason } });
}

describe("guest path: passes", () => {
  it("a guest JWT with a valid hop for this host and email reaches the app, without the hop header", async () => {
    const res = await request(guestHeaders());
    expect(res.status).toBe(200);
    expect(seen).toHaveLength(1);
    const names = Object.keys(seen[0]!.headers);
    expect(names.filter((n) => n.startsWith("x-globalhost-") || n.startsWith("cf-access-"))).toEqual([]);
    expect(seen[0]!.rawHeaders.join("\n")).not.toContain(hop().split(".")[3]!.slice(0, 20));
  });

  it("emails that differ only in case match", async () => {
    expect((await request(guestHeaders(hop(HOST, GUEST), guestJwt({ email: "Guest@Example.COM" })))).status).toBe(200);
    expect((await request(guestHeaders(hop(HOST, "GUEST@example.com"), guestJwt()))).status).toBe(200);
  });

  it("a Host header in another case matches", async () => {
    expect((await request({ ...guestHeaders(), host: HOST.toUpperCase() })).status).toBe(200);
  });

  it("allows 60 s of skew after exp, and up to 5 minutes ahead", async () => {
    expect((await request(guestHeaders(hop(HOST, GUEST, NOW - 59)))).status).toBe(200);
    expect((await request(guestHeaders(hop(HOST, GUEST, NOW + MAX_HOP_LIFETIME_SECONDS)))).status).toBe(200);
  });
});

describe("guest path: rejected", () => {
  it("no hop header", () => expectRejected({ "cf-access-jwt-assertion": guestJwt() }, "guest_no_hop"));
  it("a hop for another PR's tag host", () => expectRejected(guestHeaders(hop(OTHER_PR_HOST)), "guest_bad_hop_signature"));
  it("a hop for the untagged base host", () => expectRejected(guestHeaders(hop(BASE_HOST)), "guest_bad_hop_signature"));
  it("this PR's hop sent to the untagged host", () => expectRejected({ ...guestHeaders(), host: BASE_HOST }, "guest_bad_hop_signature"));
  it("a hop for the guest (-share) public host", () => expectRejected(guestHeaders(hop("x-web-pr-7-share.globalhost.ai")), "guest_bad_hop_signature"));
  it("a hop with a different email", () => expectRejected(guestHeaders(hop(HOST, "someone@example.com")), "guest_email_mismatch"));
  it("a hop signed by another key", () => expectRejected(guestHeaders(hop(HOST, GUEST, NOW + 60, otherHopKeys.privateKey)), "guest_bad_hop_signature"));
  it("an expired hop", () => expectRejected(guestHeaders(hop(HOST, GUEST, NOW - 60)), "guest_hop_expired"));
  it("never passes underscore spellings of reserved headers to the app (CGI maps them to the same variable)", async () => {
    const res = await request({
      ...guestHeaders(hop(HOST, GUEST, NOW + 60)),
      x_globalhost_share: "forged",
      cf_access_authenticated_user_email: "owner@example.com",
      X_Forwarded_Host: "evil.example",
    });
    expect(res.status).toBe(200);
    expect(seen).toHaveLength(1);
    const names = Object.keys(seen[0]!.headers).map((k) => k.toLowerCase().replace(/_/g, "-"));
    expect(names.filter((n) => n.startsWith("x-globalhost-") || n.startsWith("cf-access-"))).toEqual([]);
    expect(seen[0]!.rawHeaders.join("\n")).not.toContain("evil.example");
    expect(seen[0]!.rawHeaders.join("\n")).not.toContain("forged");
  });

  it("a hop too far in the future", () => expectRejected(guestHeaders(hop(HOST, GUEST, NOW + MAX_HOP_LIFETIME_SECONDS + 1)), "guest_hop_too_far"));
  it("a Host with a port", () => expectRejected({ ...guestHeaders(), host: `${HOST}:443` }, "guest_bad_host"));
  it("a guest JWT without an email claim", () => expectRejected(guestHeaders(hop(), guestJwt({ email: undefined })), "guest_no_email"));
  it("a guest JWT with an empty email", () => expectRejected(guestHeaders(hop(), guestJwt({ email: "" })), "guest_no_email"));
  it("a guest JWT with a non-string email", () => expectRejected(guestHeaders(hop(), guestJwt({ email: ["guest@example.com"] })), "guest_no_email"));

  it("non-ASCII letters that lowercase to ASCII don't match (U+212A KELVIN SIGN)", async () => {
    await expectRejected(guestHeaders(hop(HOST, "kate@example.com"), guestJwt({ email: "Kate@example.com" })), "guest_email_mismatch");
  });

  it("a tampered exp or email breaks the signature", async () => {
    const [v, e, , s] = hop().split(".");
    await expectRejected(guestHeaders(`${v}.${e}.${NOW + 61}.${s}`), "guest_bad_hop_signature");
    const [v2, , x2, s2] = hop().split(".");
    await expectRejected(guestHeaders(`${v2}.${b64("other@example.com")}.${x2}.${s2}`), "guest_bad_hop_signature");
  });

  const good = hop();
  const [, goodEmail, goodExp, goodSig] = good.split(".") as [string, string, string, string];
  const malformed: [string, string][] = [
    ["empty", ""],
    ["v2", `v2.${goodEmail}.${goodExp}.${goodSig}`],
    ["V1", `V1.${goodEmail}.${goodExp}.${goodSig}`],
    ["extra trailing dot", `${good}.`],
    ["extra field", `${good}.x`],
    ["missing field", `v1.${goodEmail}.${goodExp}`],
    ["leading dot", `.${good}`],
    ["padded email", `v1.${goodEmail}==.${goodExp}.${goodSig}`],
    ["standard base64 signature", `v1.${goodEmail}.${goodExp}.${goodSig.replace(/-/g, "+").replace(/_/g, "/")}+`],
    ["non-canonical signature (stray bits)", `v1.${goodEmail}.${goodExp}.${goodSig.slice(0, -1)}${goodSig.endsWith("B") ? "C" : "B"}`],
    ["short signature", `v1.${goodEmail}.${goodExp}.${goodSig.slice(0, 43)}`],
    ["empty email", `v1..${goodExp}.${goodSig}`],
    ["email with a space", `v1.${b64("a b@example.com")}.${goodExp}.${goodSig}`],
    ["email with a newline", `v1.${b64("a@example.com\nx")}.${goodExp}.${goodSig}`],
    ["non-ASCII email", `v1.${Buffer.from("gü@example.com").toString("base64url")}.${goodExp}.${goodSig}`],
    ["exp with leading zero", `v1.${goodEmail}.0${goodExp}.${goodSig}`],
    ["exp with a sign", `v1.${goodEmail}.+${goodExp}.${goodSig}`],
    ["exp with a fraction", `v1.${goodEmail}.${goodExp}.5.${goodSig}`],
    ["exp in exponent form", `v1.${goodEmail}.1.8e9.${goodSig}`],
    ["exp in milliseconds-sized digits", `v1.${goodEmail}.${goodExp}000.${goodSig}`],
    ["exp hex", `v1.${goodEmail}.0x6b49d200.${goodSig}`],
    ["exp with whitespace", `v1.${goodEmail}. ${goodExp}.${goodSig}`],
  ];
  for (const [name, value] of malformed) {
    it(`malformed hop: ${name}`, () => expectRejected(guestHeaders(value), "guest_bad_hop"));
  }

  it("two hop headers", async () => {
    const h = hop();
    const res = await raw(`GET / HTTP/1.1\r\nHost: ${HOST}\r\nCf-Access-Jwt-Assertion: ${guestJwt()}\r\nX-Globalhost-Share: ${h}\r\nX-Globalhost-Share: ${h}\r\nConnection: close\r\n\r\n`);
    expect(res).toMatch(/^HTTP\/1\.1 403/);
    expect(seen).toHaveLength(0);
    expect(logs.at(-1)?.fields?.reason).toBe("guest_multiple_hops");
  });

  it("two Host headers", async () => {
    const res = await raw(
      `GET / HTTP/1.1\r\nHost: ${HOST}\r\nHost: ${HOST}\r\nCf-Access-Jwt-Assertion: ${guestJwt()}\r\nX-Globalhost-Share: ${hop()}\r\nConnection: close\r\n\r\n`,
    );
    // Node's parser passes both through (headersDistinct.host has two entries); the guard refuses.
    expect(res).toMatch(/^HTTP\/1\.1 403/);
    expect(seen).toHaveLength(0);
    expect(logs.at(-1)?.fields?.reason).toBe("guest_bad_host");
  });

  it("never logs the email, the JWT or the hop header", async () => {
    const jwt = guestJwt();
    const h = hop(OTHER_PR_HOST);
    await request(guestHeaders(h, jwt));
    await request(guestHeaders(hop(HOST, "someone@example.com"), jwt));
    const text = JSON.stringify(logs);
    expect(text).not.toContain("example.com");
    expect(text).not.toContain(jwt.slice(0, 20));
    expect(text).not.toContain(h.split(".")[3]!.slice(0, 20));
  });
});

describe("guest path closed (no guest config)", () => {
  beforeEach(async () => {
    await guard.shutdown(0);
    await startGuard(config({ guest: undefined }));
  });

  it("a guest JWT with a valid hop is refused: the guest AUD isn't accepted at all", () => expectRejected(guestHeaders(), "bad_audience"));

  it("owner JWTs pass as before", async () => {
    expect((await request({ "cf-access-jwt-assertion": ownerJwt() })).status).toBe(200);
  });
});

describe("owner path is unaffected by the guest path", () => {
  it("passes without a hop header", async () => {
    expect((await request({ "cf-access-jwt-assertion": ownerJwt() })).status).toBe(200);
  });

  it("passes with a hop header, valid or not, and the header never reaches the app", async () => {
    for (const h of [hop(), "garbage", hop(OTHER_PR_HOST, "x@example.com")]) {
      expect((await request({ "cf-access-jwt-assertion": ownerJwt(), "x-globalhost-share": h })).status).toBe(200);
    }
    expect(seen).toHaveLength(3);
    for (const s of seen) expect(Object.keys(s.headers).filter((n) => n.startsWith("x-globalhost-"))).toEqual([]);
  });

  it("passes on any Host, including one with a port (owner checks don't look at Host)", async () => {
    expect((await request({ "cf-access-jwt-assertion": ownerJwt(), host: `${BASE_HOST}:8080` })).status).toBe(200);
  });

  it("a token naming both the owner and guest audiences is an owner token", async () => {
    expect((await request({ "cf-access-jwt-assertion": ownerJwt({ aud: [GUEST_AUD, AUD] }) })).status).toBe(200);
  });

  it("an unknown audience is still bad_audience", () => expectRejected({ "cf-access-jwt-assertion": ownerJwt({ aud: ["c".repeat(64)] }) }, "bad_audience"));
});

describe("shareHopMessage", () => {
  it("is the four lines joined by \\n, no trailing newline (shared vector for the router's copy)", () => {
    expect(shareHopMessage("pr-7---web-preview-abc123-uc.a.run.app", "guest@example.com", 1800000060)).toBe(
      "globalhost-share-hop:v1\npr-7---web-preview-abc123-uc.a.run.app\nguest@example.com\n1800000060",
    );
  });
});

describe("parseShareHop", () => {
  it("parses the v1 form", () => {
    const parsed = parseShareHop(hop());
    expect(parsed).toMatchObject({ email: GUEST, exp: NOW + 60 });
    expect(parsed?.signature).toHaveLength(64);
  });

  it("rejects an over-long header", () => {
    expect(parseShareHop(`v1.${b64(`${"a".repeat(300)}@example.com`)}.${NOW}.${"A".repeat(86)}`)).toBeUndefined();
  });
});

describe("checkGuestRequest (Host handling Node won't let a client send)", () => {
  const base = { hops: [hop()], claims: { email: GUEST }, publicKey: hopKeys.publicKey, now: NOW };
  it("passes with exactly one bare Host", () => {
    expect(checkGuestRequest({ ...base, hosts: [HOST] })).toEqual({ ok: true });
  });
  for (const [name, hosts] of [
    ["no Host", undefined],
    ["empty list", []],
    ["two Hosts", [HOST, HOST]],
    ["empty Host", [""]],
    ["trailing dot", [`${HOST}.`]],
    ["with a port", [`${HOST}:443`]],
    ["with userinfo", [`a@${HOST}`]],
    ["IPv6 literal", ["[::1]"]],
  ] as const) {
    it(`refuses ${name}`, () => {
      expect(checkGuestRequest({ ...base, hosts: hosts as readonly string[] | undefined })).toEqual({ ok: false, reason: "guest_bad_host" });
    });
  }
});
