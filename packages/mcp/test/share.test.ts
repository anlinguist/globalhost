// `share_preview`, `/share/confirm` and `revoke_share` (ADR-0026 §3), adversarially: the tool only returns a link to the
// static share page; the page (ship-page/share/share-core.js, run here as-is) computes the challenge from what it shows;
// only a fresh assertion from that page's origin, by the ship passkey, matching a pending single-use link for an open
// factory PR, makes the server act, and then in order: the audit comment, the records (which core's verifier, the same
// check as the router's, accepts), the merged e1 index. Emails never reach logs, errors or GitHub.
import { createHmac, hkdfSync } from "node:crypto";
import { shareChallenge, shipChallenge, verifyShareRecord, type ShareLink } from "@globalhost/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig, type Env } from "../src/config.js";
import { handle } from "../src/index.js";
import { emailHmac } from "../src/share.js";
import { githubRoutes, HEAD_SHA, REPO } from "./fixtures/github.js";
import { callTool, connect, GH_USER_TOKEN, jsonResp, makeEnv, makeWorld, mcp, ORIGIN, registerOwnerPasskey, SoftPasskey, type MemoryStorage, type World } from "./helpers.js";
import { asCredential } from "./ship-page.js";
import { FakeKv, shareCore } from "./share-page.js";

const MIRROR = "https://storage.googleapis.com/globalhost-public/pause.json";
const SHIP_ORIGIN = "https://ship.globalhost.ai";
const CONFIRM_URL = `${ORIGIN}/share/confirm`;
const BOT = { login: "globalhost-ai[bot]", id: 900001, type: "Bot" };
const STRANGER = { login: "drive-by", id: 31337, type: "User" };
const GUEST = "guest.person+preview@example.co.uk";
const OTHER_GUEST = "second@example.org";
const WEB = "numu-know-web-pr-12-share.globalhost.ai";
const API = "numu-know-api-pr-12-share.globalhost.ai";
const PR13_WEB = "numu-know-web-pr-13-share.globalhost.ai";
const PREVIEWS = JSON.stringify({ "numu-know": { repo: REPO, parts: ["web", "api"] } });
const DAY = 86400;

let env: Env;
let storage: MemoryStorage;
let world: World;
let key: SoftPasskey;
let shipKey: SoftPasskey;
let access: string;
let kv: FakeKv;
let events: string[];
let mirror: () => Response;
let comments: string[];
let pullOver: Record<string, unknown>;

const pull = () => ({
  number: 12,
  title: "Add dark mode (factory)",
  state: "open",
  draft: true,
  merged: false,
  mergeable: true,
  html_url: `https://github.com/${REPO}/pull/12`,
  user: BOT,
  head: { ref: "factory/issue-7", sha: HEAD_SHA, repo: { full_name: REPO } },
  base: { ref: "main" },
  ...pullOver,
});

async function boot(over: Partial<Env> = {}) {
  ({ env, storage } = makeEnv({
    PAUSE_MIRROR_URL: MIRROR,
    SHIP_PASSKEYS: JSON.stringify([await shipKey.publicJwk()]),
    SHARES: kv,
    SHARE_EPOCH: "1",
    SHARE_PREVIEWS: PREVIEWS,
    ...over,
  }));
  key = await registerOwnerPasskey(env, world);
  access = (await connect(env, world, key)).access_token;
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-03T12:00:00Z"));
  world = makeWorld();
  events = [];
  kv = new FakeKv(events);
  mirror = () => jsonResp({ paused: false });
  comments = [];
  pullOver = {};
  world.routes.push(
    (url) => (url.toString() === MIRROR ? mirror() : undefined),
    (url, init) => {
      const method = init.method ?? "GET";
      if (url.origin !== "https://api.github.com" || method === "GET") return undefined;
      events.push(`gh:${method}:${url.pathname}`);
      if (url.pathname.endsWith("/comments")) {
        comments.push((JSON.parse(String(init.body)) as { body: string }).body);
        return jsonResp({ id: comments.length }, 201);
      }
      return jsonResp({ message: "no" }, 404);
    },
    (url, init) => {
      if (url.origin !== "https://api.github.com" || (init.method ?? "GET") !== "GET") return undefined;
      if (url.pathname === `/repos/${REPO}/pulls/12`) return jsonResp(pull());
      if (url.pathname === `/repos/${REPO}/pulls/13`) return jsonResp({ ...pull(), number: 13, state: "closed" });
      return undefined;
    },
    githubRoutes(GH_USER_TOKEN),
  );
  shipKey = await new SoftPasskey("ship.globalhost.ai", SHIP_ORIGIN).init();
  await boot();
});

afterEach(() => {
  vi.useRealTimers();
});

const askShare = (args: Record<string, unknown> = { repo: REPO, number: 12, email: GUEST }) => callTool(env, world, access, "share_preview", args);
const revoke = (args: Record<string, unknown> = { repo: REPO, number: 12 }) => callTool(env, world, access, "revoke_share", args);

const linkOf = (text: string): string => {
  const m = /https:\/\/ship\.globalhost\.ai\/share\/#[A-Za-z0-9_=&%.+-]+/.exec(text);
  if (!m) throw new Error(`no link in: ${text}`);
  return m[0];
};
const fieldsOf = (link: string): ShareLink => {
  const p = shareCore.parseShareLink(shareCore.fragmentOf(new URL(link).hash));
  if (!p.ok) throw new Error(p.error);
  return p.value;
};

function workerFetch(url: string, init: RequestInit, origin: string | null): Promise<Response> {
  const headers = new Headers(init.headers);
  if (origin !== null) headers.set("origin", origin);
  headers.set("cf-connecting-ip", "203.0.113.7");
  return handle(new Request(url, { method: init.method, headers, body: init.body }), env, world.deps);
}

interface PageOpts {
  passkey?: SoftPasskey;
  uv?: boolean;
  origin?: string;
  crossOrigin?: boolean;
  topOrigin?: string;
  requestOrigin?: string | null;
  tamper?: (l: ShareLink) => ShareLink;
  nowS?: number;
}

/** The owner opens the link on the share page and confirms: the page's own code computes the challenge and posts. */
async function pageConfirm(link: string, opts: PageOpts = {}) {
  const fields = (opts.tamper ?? ((l) => l))(fieldsOf(link));
  let asked: { challenge: Uint8Array; rpId: string; userVerification: string } | undefined;
  let posted: Record<string, unknown> | undefined;
  const r = await shareCore.confirmShare({
    link: fields,
    nowS: opts.nowS ?? Math.floor(Date.now() / 1000),
    credentials: {
      get: async (o) => {
        asked = o.publicKey;
        return asCredential(await (opts.passkey ?? shipKey).assert(shareCore.b64url(o.publicKey.challenge), opts));
      },
    },
    fetch: (url, init) => {
      posted = JSON.parse(String(init.body)) as Record<string, unknown>;
      return workerFetch(url, init, opts.requestOrigin === undefined ? SHIP_ORIGIN : opts.requestOrigin);
    },
  });
  return { ...r, asked, posted, fields };
}

const kvWrites = () => events.filter((e) => e.startsWith("kv:put") || e.startsWith("kv:delete"));
const ghWrites = () => events.filter((e) => e.startsWith("gh:"));
const repos = new Map([["numu-know", REPO]]);

/** Nothing that names a guest anywhere outside the owner's own tool results. */
function expectNoEmailLeak(...extra: string[]) {
  for (const text of [...world.rawLogs, ...comments, ...extra]) {
    for (const e of [GUEST, OTHER_GUEST, "guest.person", "second@"]) expect(text, text).not.toContain(e);
  }
}

describe("share_preview: the tool only returns a link to the share page", () => {
  it("checks the PR (a draft is fine) and returns the share page link, the guest URLs and the expiry, writing nothing", async () => {
    const r = await askShare();
    expect(r.isError).toBe(false);
    expect(r.text).toContain("nothing is shared yet");
    const f = fieldsOf(linkOf(r.text));
    const iat = Math.floor(Date.now() / 1000);
    expect(f).toEqual({ epoch: 1, repo: REPO, pr: 12, hosts: [API, WEB], email: GUEST, iat, exp: iat + 30 * DAY, nonce: f.nonce, credentialId: shipKey.id });
    expect(r.text).toContain(`https://${WEB}/`);
    expect(r.text).toContain(`https://${API}/`);
    expect(r.text).toContain("work only after that confirmation");
    expect(r.text).toContain("Face ID");
    expect(r.text).toContain("until PR #12 closes, at most 30 days");
    expect(ghWrites()).toEqual([]);
    expect(kvWrites()).toEqual([]);
    expectNoEmailLeak();
  });

  it("takes an explicit 1-30 day expiry", async () => {
    const f = fieldsOf(linkOf((await askShare({ repo: REPO, number: 12, email: GUEST, days: 2 })).text));
    expect(f.exp - f.iat).toBe(2 * DAY);
    expect((await askShare({ repo: REPO, number: 12, email: GUEST, days: 30 })).isError).toBe(false);
  });

  it("lowercases the email", async () => {
    expect(fieldsOf(linkOf((await askShare({ repo: REPO, number: 12, email: "Guest@Example.COM" })).text)).email).toBe("guest@example.com");
  });

  it.each([
    ["days 0", { days: 0 }],
    ["days 31", { days: 31 }],
    ["fractional days", { days: 1.5 }],
    ["an extra field", { note: "x" }],
    ["an over-long email", { email: `${"a".repeat(250)}@x.io` }],
  ])("refuses %s as invalid arguments", async (_n, over) => {
    const r = await askShare({ repo: REPO, number: 12, email: GUEST, ...over });
    expect(r).toEqual({ text: "Invalid arguments for share_preview.", isError: true });
  });

  it.each([
    ["a non-ASCII email", "güest@example.com"],
    ["a Kelvin-sign look-alike", "Kate@example.com"],
    ["a display name", "Guest Person <guest@example.com>"],
    ["angle brackets", "<guest@example.com>"],
    ["two addresses", "a@example.com,b@example.com"],
    ["no domain dot", "guest@localhost"],
    ["a quoted local part", '"guest"@example.com'],
  ])("refuses %s with fixed text, never echoing it", async (_n, email) => {
    const r = await askShare({ repo: REPO, number: 12, email });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("plain ASCII address");
    expect(r.text).not.toContain(email);
    expect(r.text).not.toContain("example.com");
    expect(kvWrites()).toEqual([]);
  });

  it.each([
    ["a repo with no shareable preview", { repo: "anlinguist/notes" }, "no shareable hosted preview"],
    ["a closed PR", { closed: true }, "isn't an open PR"],
    ["a merged PR", { merged: true }, "isn't an open PR"],
    ["a PR the factory didn't open", { stranger: true }, "isn't a factory PR"],
    ["a fork's factory branch", { fork: true }, "isn't a factory PR"],
  ])("refuses %s", async (_n, o, text) => {
    const over = o as { repo?: string; closed?: boolean; merged?: boolean; stranger?: boolean; fork?: boolean };
    if (over.closed) pullOver = { state: "closed" };
    if (over.merged) pullOver = { merged: true };
    if (over.stranger) pullOver = { user: STRANGER };
    if (over.fork) pullOver = { head: { ref: "factory/issue-7", sha: HEAD_SHA, repo: { full_name: "drive-by/numu-know" } } };
    const r = await askShare({ repo: over.repo ?? REPO, number: 12, email: GUEST });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(text);
    expect(r.text).not.toContain("ship.globalhost.ai/share/#");
  });

  it("refuses when a guest label would be over 63 characters", async () => {
    const long = "a".repeat(40);
    world.routes.unshift((url) => (url.pathname === `/repos/${REPO}/contents/factory.yaml` ? new Response(`version: 1\nproduct: ${long}\nowners:\n  - github: anlinguist\n    id: 47403803\nparts:\n  web:\n    profile: web-app\n`) : undefined));
    await boot({ SHARE_PREVIEWS: JSON.stringify({ [long]: { repo: REPO, parts: ["frontendapp12345"] } }) }); // 40 + 17 + 12 = 69 characters
    const r = await askShare();
    expect(r.isError).toBe(true);
    expect(r.text).toContain("longer than 63 characters");
  });

  it("refuses when factory.yaml names another product than SHARE_PREVIEWS", async () => {
    await boot({ SHARE_PREVIEWS: JSON.stringify({ other: { repo: REPO, parts: ["web"] } }) });
    expect((await askShare()).text).toContain("names another product");
  });

  it("refuses while sharing isn't set up, or paused", async () => {
    await boot({ SHARES: undefined });
    expect((await askShare()).text).toContain("Sharing isn't set up");
    await boot({ SHARE_EPOCH: "" });
    expect((await askShare()).text).toContain("Sharing isn't set up");
    await boot();
    mirror = () => jsonResp({ paused: true });
    expect((await askShare()).text).toContain("paused");
  });

  it("counts against the write budget", async () => {
    for (let i = 0; i < 30; i++) expect((await askShare()).isError, String(i)).toBe(false);
    const r = await askShare();
    expect(r.isError).toBe(true);
    expect(r.text).toContain("write limit");
  });
});

describe("/share/confirm", () => {
  it("in order: the audit comment, the records (which the router's check accepts), then the merged index", async () => {
    const link = linkOf((await askShare()).text);
    events.length = 0;
    const r = await pageConfirm(link);
    expect(r).toMatchObject({ status: 200, done: true });
    expect(r.asked?.rpId).toBe("ship.globalhost.ai");
    expect(r.asked?.userVerification).toBe("required");
    expect(shareCore.b64url(r.asked!.challenge)).toBe(await shareChallenge(r.fields));
    const writes = [...ghWrites(), ...kvWrites()].map((e) => events.indexOf(e)).sort((a, b) => a - b).map((i) => events[i]);
    expect(writes).toEqual([`gh:POST:/repos/${REPO}/issues/12/comments`, `kv:put:v1:${API}:${GUEST}`, `kv:put:v1:${WEB}:${GUEST}`, `kv:put:e1:${GUEST}`]);

    // The records: what the router verifies, expiring at exp.
    for (const h of [API, WEB]) {
      const entry = kv.data.get(`v1:${h}:${GUEST}`)!;
      expect(entry.expiration).toBe(r.fields.exp);
      const v = await verifyShareRecord(JSON.parse(entry.value), { passkeys: [await shipKey.publicJwk()], epoch: 1, now: Math.floor(Date.now() / 1000), repos, host: h, email: GUEST });
      expect(v.ok).toBe(true);
    }
    expect(JSON.parse(kv.data.get(`e1:${GUEST}`)!.value)).toEqual([API, WEB]);
    expect(kv.data.get(`e1:${GUEST}`)!.expiration).toBe(r.fields.exp);

    // The comment: fixed text and the marker, an HMAC and never the email, no mentions.
    expect(comments).toHaveLength(1);
    const m = /<!-- globalhost:share (\{.*\}) -->/.exec(comments[0]!);
    const marker = JSON.parse(m![1]!) as Record<string, unknown>;
    expect(marker).toEqual({ v: 1, op: "share", id: r.fields.nonce, hosts: [API, WEB], exp: r.fields.exp, emailHmac: await emailHmac(loadConfig(env).tokenKey, GUEST) });
    expect(comments[0]).not.toMatch(/@[A-Za-z0-9]/);
    expectNoEmailLeak(r.message);
  });

  it("derives the audit key with HKDF-SHA256 from TOKEN_ENC_KEY (info globalhost-share-audit:v1)", async () => {
    const ikm = Buffer.from(env.TOKEN_ENC_KEY!, "base64");
    const k = Buffer.from(hkdfSync("sha256", ikm, Buffer.alloc(32), "globalhost-share-audit:v1", 32));
    expect(await emailHmac(new Uint8Array(ikm), GUEST)).toBe(createHmac("sha256", k).update(GUEST).digest("base64url"));
    expect(await emailHmac(new Uint8Array(Buffer.alloc(32, 9)), GUEST)).not.toBe(await emailHmac(new Uint8Array(ikm), GUEST));
  });

  it("answers the CORS preflight only for the ship page's exact origin, POST and content-type", async () => {
    const preflight = (origin: string | null, method = "POST", headers = "content-type") =>
      handle(new Request(CONFIRM_URL, { method: "OPTIONS", headers: { ...(origin ? { origin } : {}), "access-control-request-method": method, "access-control-request-headers": headers } }), env, world.deps);
    const ok = await preflight(SHIP_ORIGIN);
    expect(ok.status).toBe(204);
    expect(ok.headers.get("access-control-allow-origin")).toBe(SHIP_ORIGIN);
    expect(ok.headers.get("access-control-allow-credentials")).toBeNull();
    for (const [origin, method, headers] of [
      ["https://evil.example", "POST", "content-type"],
      [ORIGIN, "POST", "content-type"],
      ["https://app.globalhost.ai", "POST", "content-type"],
      [`https://${WEB}`, "POST", "content-type"],
      ["https://ship.globalhost.ai.evil.example", "POST", "content-type"],
      ["null", "POST", "content-type"],
      [null, "POST", "content-type"],
      [SHIP_ORIGIN, "PUT", "content-type"],
      [SHIP_ORIGIN, "POST", "content-type, authorization"],
    ] as const) {
      const r = await preflight(origin, method, headers);
      expect(r.status, `${origin} ${method}`).toBe(403);
      expect(r.headers.get("access-control-allow-origin")).toBeNull();
    }
  });

  it("refuses a POST from any other origin, with no CORS headers, leaving the link usable", async () => {
    const link = linkOf((await askShare()).text);
    for (const requestOrigin of ["https://evil.example", ORIGIN, "https://app.globalhost.ai", `https://${WEB}`, "http://ship.globalhost.ai", "null", null]) {
      const r = await pageConfirm(link, { requestOrigin });
      expect(r.status, String(requestOrigin)).toBe(403);
      const direct = await workerFetch(CONFIRM_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(r.posted) }, requestOrigin);
      expect(direct.headers.get("access-control-allow-origin")).toBeNull();
    }
    expect(ghWrites()).toEqual([]);
    expect(kvWrites()).toEqual([]);
    expect((await pageConfirm(link)).status).toBe(200);
  });

  it("caps the body size", async () => {
    const r = await workerFetch(CONFIRM_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ x: "y".repeat(40_000) }) }, SHIP_ORIGIN);
    expect(r.status).toBe(400);
    expect(r.headers.get("access-control-allow-origin")).toBe(SHIP_ORIGIN);
  });

  it("refuses a ship assertion submitted as a share (the challenges differ by prefix)", async () => {
    const link = linkOf((await askShare()).text);
    const f = fieldsOf(link);
    const shipAssertion = await shipKey.assert(await shipChallenge({ repo: REPO, pr: 12, sha: HEAD_SHA, iat: f.iat, nonce: f.nonce }));
    const fields = { v: 1, epoch: f.epoch, repo: f.repo, pr: f.pr, hosts: f.hosts, email: f.email, iat: f.iat, exp: f.exp, nonce: f.nonce };
    const r = await workerFetch(CONFIRM_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...fields, response: shipAssertion }) }, SHIP_ORIGIN);
    expect(r.status).toBe(400);
    expect(((await r.json()) as { message: string }).message).toContain("doesn't answer this share's challenge");
    expect(kvWrites()).toEqual([]);
    expect(ghWrites()).toEqual([]);
  });

  it("never accepts the server's own consent passkey (RP ID mcp.globalhost.ai)", async () => {
    const onWorker = await pageConfirm(linkOf((await askShare()).text), { passkey: key, origin: ORIGIN });
    expect(onWorker.status).toBe(403);
    const claimed = await pageConfirm(linkOf((await askShare()).text), { passkey: key, origin: SHIP_ORIGIN });
    expect(claimed.status).toBe(403);
    expect(claimed.message).toContain("isn't the configured ship passkey");
    expect(kvWrites()).toEqual([]);
  });

  it("refuses an assertion for the MCP Worker's RP ID even by the configured key, another origin, a frame, or no UV", async () => {
    const wrongRp = await new SoftPasskey("mcp.globalhost.ai", SHIP_ORIGIN).init();
    await boot({ SHIP_PASSKEYS: JSON.stringify([await wrongRp.publicJwk()]) });
    expect((await pageConfirm(linkOf((await askShare()).text), { passkey: wrongRp })).message).toContain("passkey check failed");
    await boot();
    for (const opts of [{ origin: ORIGIN }, { origin: "https://evil.example" }, { crossOrigin: true }, { topOrigin: "https://evil.example" }, { uv: false }] satisfies PageOpts[]) {
      const r = await pageConfirm(linkOf((await askShare()).text), opts);
      expect(r.status, JSON.stringify(opts)).toBe(403);
    }
    expect(kvWrites()).toEqual([]);
    expect(ghWrites()).toEqual([]);
  });

  it("refuses a replay: the link is single-use", async () => {
    const first = await pageConfirm(linkOf((await askShare()).text));
    expect(first.status).toBe(200);
    const again = await workerFetch(CONFIRM_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(first.posted) }, SHIP_ORIGIN);
    expect(again.status).toBe(400);
    expect(((await again.json()) as { message: string }).message).toContain("already used");
    expect(comments).toHaveLength(1);
  });

  it("refuses fields that differ from the pending link (email, hosts, expiry, PR, epoch, time)", async () => {
    const link = linkOf((await askShare()).text);
    for (const tamper of [
      (l: ShareLink) => ({ ...l, email: OTHER_GUEST }),
      (l: ShareLink) => ({ ...l, hosts: [WEB] }),
      (l: ShareLink) => ({ ...l, exp: l.exp + DAY }),
      (l: ShareLink) => ({ ...l, pr: 13, hosts: [PR13_WEB] }),
      (l: ShareLink) => ({ ...l, epoch: 2 }),
      (l: ShareLink) => ({ ...l, iat: l.iat - 1 }),
    ]) {
      const r = await pageConfirm(link, { tamper });
      expect(r.status).toBe(400);
      expect(r.message).toContain("doesn't match the pending share");
      expectNoEmailLeak(r.message);
    }
    expect(kvWrites()).toEqual([]);
    expect((await pageConfirm(link)).status).toBe(200);
  });

  it("refuses an expired link: the page itself, and the server if the page is bypassed", async () => {
    const link = linkOf((await askShare()).text);
    vi.setSystemTime(Date.now() + 601_000);
    const onPage = await pageConfirm(link);
    expect(onPage).toMatchObject({ status: 0, done: false });
    expect(onPage.message).toContain("expired");
    const bypassed = await pageConfirm(link, { nowS: Math.floor(Date.now() / 1000) - 600 });
    expect(bypassed.status).toBe(400);
    expect(kvWrites()).toEqual([]);
  });

  it("re-checks at confirmation: a PR closed since the link refuses, writes nothing, and keeps the link", async () => {
    const link = linkOf((await askShare()).text);
    pullOver = { state: "closed" };
    const r = await pageConfirm(link);
    expect(r.status).toBe(409);
    expect(r.message).toContain("isn't an open PR");
    expect(ghWrites()).toEqual([]);
    expect(kvWrites()).toEqual([]);
    pullOver = {};
    expect((await pageConfirm(link)).status).toBe(200);
  });

  it("re-checks at confirmation: a PR no longer a factory PR refuses", async () => {
    const link = linkOf((await askShare()).text);
    pullOver = { user: STRANGER };
    expect((await pageConfirm(link)).status).toBe(409);
    expect(kvWrites()).toEqual([]);
  });

  it("refuses when the repo is no longer shareable (its product dropped from SHARE_PREVIEWS)", async () => {
    const link = linkOf((await askShare()).text);
    env.SHARE_PREVIEWS = JSON.stringify({ related: { repo: "anlinguist/related", parts: ["web"] } });
    const r = await pageConfirm(link);
    expect(r.status).toBe(400);
    expect(kvWrites()).toEqual([]);
    expect(ghWrites()).toEqual([]);
  });

  it("refuses a link from a stale epoch (the owner raised it since)", async () => {
    const link = linkOf((await askShare()).text);
    env.SHARE_EPOCH = "2";
    const r = await pageConfirm(link);
    expect(r.status).toBe(409);
    expect(r.message).toContain("another share epoch");
    expect(kvWrites()).toEqual([]);
  });

  it("refuses while paused", async () => {
    const link = linkOf((await askShare()).text);
    mirror = () => jsonResp({ paused: true });
    expect((await pageConfirm(link)).status).toBe(409);
    expect(kvWrites()).toEqual([]);
  });

  it("writes nothing to KV when the audit comment fails", async () => {
    const link = linkOf((await askShare()).text);
    world.routes.unshift((url, init) => (init.method === "POST" && url.pathname.endsWith("/comments") ? jsonResp({ message: "boom" }, 500) : undefined));
    const r = await pageConfirm(link);
    expect(r.status).toBe(502);
    expect(r.message).toContain("Nothing was changed");
    expect(kvWrites()).toEqual([]);
  });

  it("a record write failure: no e1 write, written records removed, a follow-up comment, a fixed partial-failure error", async () => {
    const link = linkOf((await askShare()).text);
    kv.failPut = (k) => k === `v1:${WEB}:${GUEST}`;
    const r = await pageConfirm(link);
    expect(r.status).toBe(502);
    expect(r.message).toContain("recorded on the PR, but it didn't go live");
    expect(r.message).not.toContain("Nothing was changed");
    expect(events.filter((e) => e.startsWith("kv:put:e1:"))).toEqual([]);
    expect(kv.data.size).toBe(0);
    expect(comments).toHaveLength(2);
    expect(comments[1]).toContain("didn't go live");
    expect(comments[1]).toContain(`"op":"failed"`);
    expectNoEmailLeak(r.message);
  });

  it("an index write failure also takes the records back out and says so", async () => {
    const link = linkOf((await askShare()).text);
    kv.failPut = (k) => k.startsWith("e1:");
    const r = await pageConfirm(link);
    expect(r.status).toBe(502);
    expect([...kv.data.keys()]).toEqual([]);
    expect(comments[1]).toContain("didn't go live");
  });

  it("merges into an existing e1 index: other hosts kept, sorted, the later expiry kept", async () => {
    const later = Math.floor(Date.now() / 1000) + 40 * DAY;
    await kv.put(`e1:${GUEST}`, JSON.stringify(["related-web-pr-4-share.globalhost.ai", WEB, "not a host", 7]), { expiration: later });
    const r = await pageConfirm(linkOf((await askShare({ repo: REPO, number: 12, email: GUEST, days: 2 })).text));
    expect(r.status).toBe(200);
    expect(JSON.parse(kv.data.get(`e1:${GUEST}`)!.value)).toEqual([API, WEB, "related-web-pr-4-share.globalhost.ai"]);
    expect(kv.data.get(`e1:${GUEST}`)!.expiration).toBe(later);
  });

  const many = (n: number) => Array.from({ length: n }, (_, i) => `p${String(i).padStart(2, "0")}-web-pr-1-share.globalhost.ai`);

  it("over the 64-host cap, drops index hosts whose record is gone first (review L4)", async () => {
    const live = many(62);
    for (const h of live) await kv.put(`v1:${h}:${GUEST}`, "{}", { expiration: Math.floor(Date.now() / 1000) + DAY });
    await kv.put(`e1:${GUEST}`, JSON.stringify([...many(70).slice(62), ...live])); // 8 dead hosts, listed first
    expect((await pageConfirm(linkOf((await askShare()).text))).status).toBe(200);
    const idx = JSON.parse(kv.data.get(`e1:${GUEST}`)!.value) as string[];
    expect(idx).toEqual([API, WEB, ...live].sort());
  });

  it("refuses the share, before any write, rather than drop a live host from a full index (review L4)", async () => {
    const live = many(63);
    for (const h of live) await kv.put(`v1:${h}:${GUEST}`, "{}", { expiration: Math.floor(Date.now() / 1000) + DAY });
    await kv.put(`e1:${GUEST}`, JSON.stringify(live));
    events.length = 0;
    const link = linkOf((await askShare()).text);
    const r = await pageConfirm(link);
    expect(r.status).toBe(409);
    expect(r.message).toContain("the most the router tracks");
    expect(ghWrites()).toEqual([]);
    expect(kvWrites()).toEqual([]);
    expect(JSON.parse(kv.data.get(`e1:${GUEST}`)!.value)).toEqual(live);
    expectNoEmailLeak(r.message);
  });

  it("a rollback restores an earlier valid share for the same guest and host instead of deleting it (review L5)", async () => {
    const earlierExp = Math.floor(Date.now() / 1000) + 10 * DAY;
    const earlier = JSON.stringify({ v: 1, exp: earlierExp, note: "earlier share" });
    await kv.put(`v1:${WEB}:${GUEST}`, earlier, { expiration: earlierExp });
    kv.failPut = (k) => k.startsWith("e1:");
    const r = await pageConfirm(linkOf((await askShare()).text));
    expect(r.status).toBe(502);
    expect(kv.data.get(`v1:${WEB}:${GUEST}`)).toEqual({ value: earlier, expiration: earlierExp });
    expect(kv.data.has(`v1:${API}:${GUEST}`)).toBe(false);
    expect(comments[1]).toContain("any earlier share for the same guest is unchanged");
    expect(comments[1]).not.toContain("Nobody was given access");
    expect(r.message).toContain("an earlier share of theirs, if any, is unchanged");
  });

  it("logs fixed fields only: no email, nonce or assertion", async () => {
    const r = await pageConfirm(linkOf((await askShare()).text));
    const logs = world.rawLogs.join("\n");
    expect(logs).not.toContain(r.fields.nonce);
    expect(logs).not.toContain(GH_USER_TOKEN);
    expect(world.logs.filter((l) => l.event === "share").map((l) => [l.step, l.outcome])).toEqual([["confirm", "ok"]]);
    expectNoEmailLeak();
  });
});

describe("revoke_share", () => {
  async function seed() {
    const exp = Math.floor(Date.now() / 1000) + 5 * DAY;
    for (const [h, e] of [[WEB, GUEST], [API, GUEST], [WEB, OTHER_GUEST], [PR13_WEB, GUEST]] as const) await kv.put(`v1:${h}:${e}`, "{}", { expiration: exp });
    await kv.put(`e1:${GUEST}`, JSON.stringify([API, WEB, PR13_WEB]), { expiration: exp });
    await kv.put(`e1:${OTHER_GUEST}`, JSON.stringify([WEB]), { expiration: exp });
    events.length = 0;
  }

  it("all guests: deletes only this PR's records, takes only its hosts out of each index, comments HMACs only", async () => {
    await seed();
    const r = await revoke();
    expect(r.isError).toBe(false);
    expect(r.text).toContain("Revoked 3 share record(s) for 2 guest(s)");
    expect([...kv.data.keys()].sort()).toEqual([`e1:${GUEST}`, `v1:${PR13_WEB}:${GUEST}`]);
    expect(JSON.parse(kv.data.get(`e1:${GUEST}`)!.value)).toEqual([PR13_WEB]);
    expect(kv.data.get(`e1:${GUEST}`)!.expiration).toBeGreaterThan(Date.now() / 1000);
    // Records first, the comment after (a GitHub outage can't stop a revoke).
    expect(events.findIndex((e) => e.startsWith("gh:"))).toBeGreaterThan(events.findLastIndex((e) => e.startsWith("kv:delete:v1:")));
    const marker = JSON.parse(/<!-- globalhost:share (\{.*\}) -->/.exec(comments[0]!)![1]!) as { op: string; hosts: string[]; records: number; emailHmacs: string[] };
    const tokenKey = loadConfig(env).tokenKey;
    expect(marker).toEqual({ v: 1, op: "revoke", hosts: [API, WEB], records: 3, emailHmacs: [await emailHmac(tokenKey, GUEST), await emailHmac(tokenKey, OTHER_GUEST)].sort() });
    expectNoEmailLeak();
  });

  it("one guest: deletes only that guest's records for this PR", async () => {
    await seed();
    const r = await revoke({ repo: REPO, number: 12, email: "Second@Example.org" });
    expect(r.text).toContain("Revoked 1 share record(s) for 1 guest(s)");
    expect(kv.data.has(`v1:${WEB}:${OTHER_GUEST}`)).toBe(false);
    expect(kv.data.has(`e1:${OTHER_GUEST}`)).toBe(false);
    expect(kv.data.has(`v1:${WEB}:${GUEST}`)).toBe(true);
    expect(JSON.parse(kv.data.get(`e1:${GUEST}`)!.value)).toEqual([API, WEB, PR13_WEB]);
  });

  it("works on a closed PR and while paused, and still deletes when the comment fails", async () => {
    await seed();
    mirror = () => jsonResp({ paused: true });
    world.routes.unshift((url, init) => (init.method === "POST" ? jsonResp({ message: "x" }, 500) : undefined));
    const r = await revoke({ repo: REPO, number: 13 });
    expect(r.isError).toBe(false);
    expect(r.text).toContain("couldn't be posted");
    expect(kv.data.has(`v1:${PR13_WEB}:${GUEST}`)).toBe(false);
    expect(JSON.parse(kv.data.get(`e1:${GUEST}`)!.value)).toEqual([API, WEB]);
  });

  it("needs no GitHub sign-in: deletes and prunes from SHARE_PREVIEWS alone, with no GitHub call (review M1)", async () => {
    await seed();
    storage.map.delete("ghtoken");
    const before = world.calls.length;
    const r = await revoke();
    expect(r.isError).toBe(false);
    expect(r.text).toContain("Revoked 3 share record(s)");
    expect(r.text).toContain("isn't recorded on the PR: the server isn't signed in to GitHub");
    expect([...kv.data.keys()].sort()).toEqual([`e1:${GUEST}`, `v1:${PR13_WEB}:${GUEST}`]);
    expect(world.calls.slice(before).filter((c) => c.url.startsWith("https://api.github.com"))).toEqual([]);
  });

  it("works while GitHub is down and the write budget is used up (review M1)", async () => {
    for (let i = 0; i < 30; i++) await askShare();
    expect((await askShare()).text).toContain("write limit");
    await seed();
    world.routes.unshift((url) => (url.origin === "https://api.github.com" && url.pathname !== "/user" ? jsonResp({ message: "down" }, 503) : undefined));
    const r = await revoke();
    expect(r.isError).toBe(false);
    expect(r.text).toContain("Revoked 3 share record(s)");
    expect(r.text).toContain("couldn't be posted");
    expect(kv.data.has(`v1:${WEB}:${GUEST}`)).toBe(false);
  });

  it("still needs the MCP grant itself", async () => {
    await seed();
    const r = await mcp(env, world, null, "tools/call", { name: "revoke_share", arguments: { repo: REPO, number: 12 } });
    expect(r.status).toBe(401);
    expect(kv.data.has(`v1:${WEB}:${GUEST}`)).toBe(true);
  });

  it("with nothing to revoke, writes nothing and spends nothing", async () => {
    const r = await revoke();
    expect(r.text).toContain("No active share records");
    expect(ghWrites()).toEqual([]);
    expect(kvWrites()).toEqual([]);
  });

  it("refuses a repo with no shareable preview and a malformed email, without echoing it", async () => {
    expect((await revoke({ repo: "anlinguist/notes", number: 12 })).text).toContain("no shareable hosted preview");
    const r = await revoke({ repo: REPO, number: 12, email: "Guest <guest@example.com>" });
    expect(r.isError).toBe(true);
    expect(r.text).not.toContain("guest@");
  });
});

describe("item shows a PR's shares to the owner only", () => {
  it("lists each guest, hosts, expiry and whether the router would accept the record", async () => {
    await pageConfirm(linkOf((await askShare({ repo: REPO, number: 12, email: GUEST, days: 3 })).text));
    await kv.put(`v1:${WEB}:${OTHER_GUEST}`, JSON.stringify({ v: 1 }), { expiration: Math.floor(Date.now() / 1000) + DAY });
    const r = await callTool(env, world, access, "item", { repo: REPO, number: 12 });
    expect(r.text).toContain("Shares (owner-only; never posted to GitHub): 1 guest(s)");
    expect(r.text).toContain(`- ${GUEST}: ${API}, ${WEB}; until 2026-12-06T12:00:00Z; live`);
    expect(r.text).toContain("1 malformed record(s)");
    // The owner sees the email in their own tool result; it still never went to GitHub or the logs.
    expectNoEmailLeak();
  });

  it("says none when there are no shares", async () => {
    expect((await callTool(env, world, access, "item", { repo: REPO, number: 12 })).text).toContain("Shares: none.");
  });
});

describe("share config", () => {
  it("reads SHARE_EPOCH and SHARE_PREVIEWS, and refuses malformed values", () => {
    const base = makeEnv().env;
    const cfg = loadConfig({ ...base, SHARE_EPOCH: "3", SHARE_PREVIEWS: PREVIEWS });
    expect(cfg.shareEpoch).toBe(3);
    expect(cfg.sharePreviews.get(REPO)).toEqual({ product: "numu-know", repo: REPO, parts: ["web", "api"] });
    expect(loadConfig(base).shareEpoch).toBeNull();
    expect(loadConfig(base).sharePreviews.size).toBe(0);
    for (const bad of ["-1", "1.5", "01", "x"]) expect(() => loadConfig({ ...base, SHARE_EPOCH: bad }), bad).toThrow("SHARE_EPOCH");
    for (const bad of [
      "{not json",
      JSON.stringify({ "numu-know": { repo: "Anlinguist/numu-know", parts: ["web"] } }),
      JSON.stringify({ "numu-know": { repo: REPO, parts: [] } }),
      JSON.stringify({ "numu-know": { repo: REPO, parts: ["web", "web"] } }),
      JSON.stringify({ "numu-know": { repo: REPO, parts: ["we-b"] } }),
      JSON.stringify({ "numu--know": { repo: REPO, parts: ["web"] } }),
      JSON.stringify({ a: { repo: REPO, parts: ["web"] }, b: { repo: REPO, parts: ["api"] } }),
      JSON.stringify({ "numu-know": { repo: REPO, parts: ["web"], extra: 1 } }),
    ]) {
      expect(() => loadConfig({ ...base, SHARE_PREVIEWS: bad }), bad).toThrow("SHARE_PREVIEWS");
    }
    // Records verify only for the ship page's fixed origin.
    expect(() => loadConfig({ ...base, SHARE_PREVIEWS: PREVIEWS, SHIP_ORIGIN: "https://ship2.example.com" })).toThrow("SHARE_PREVIEWS");
  });

  it("wrangler.jsonc binds SHARES and sets SHARE_EPOCH and SHARE_PREVIEWS", async () => {
    const { readFileSync } = await import("node:fs");
    const w = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
    expect(w).toContain(`"kv_namespaces": [{ "binding": "SHARES", "id": "daf29dc7ccbb40b2b0b1a363f12a0c13" }]`);
    expect(w).toContain(`"SHARE_EPOCH": "1"`);
    const previews = /"SHARE_PREVIEWS": "((?:[^"\\]|\\.)*)"/.exec(w)![1]!;
    expect(JSON.parse(JSON.parse(`"${previews}"`))).toEqual({ "numu-know": { repo: REPO, parts: ["web"] } });
  });
});
