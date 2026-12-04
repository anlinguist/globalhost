// Push notifications in the app (ADR-0031 §6, ADR-0030 §7): the app's Worker relays the owner's push subscription to the
// MCP Worker with the app's own grant. Only the owner's authenticated app session (Access JWT, the app's own origin, a
// live grant) can register a device, and a malformed subscription is refused before anything is relayed. Plus the
// service worker's push handlers, run from the built sw.js.
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { APP, MCP, SAME_ORIGIN, connect, jsonResp, makeHarness, ownerClaims, tokenBody, type Harness } from "./helpers.js";

let h: Harness;
beforeEach(async () => {
  h = await makeHarness();
});

const SUB = {
  endpoint: "https://fcm.googleapis.com/fcm/send/abc123_-DEF",
  keys: { p256dh: `B${"A".repeat(86)}`, auth: "C".repeat(22) },
};
const subscribe = (body: unknown, init: { headers?: Record<string, string>; jwt?: string | null } = {}) =>
  h.fetch("/api/push/subscribe", { method: "POST", headers: init.headers ?? SAME_ORIGIN, body: JSON.stringify(body), ...(init.jwt !== undefined ? { jwt: init.jwt } : {}) });

/** A fake MCP server that answers /push/* with `answer` (and records the calls in h.mcpCalls). */
function mcpAnswers(answer: unknown, status = 200) {
  h.setMcp((path) => (path.startsWith("/push/") ? jsonResp(answer, status) : new Response(null, { status: 500 })));
}

describe("only the owner's app session registers a device", () => {
  it("refuses every push route without the owner's Access JWT, and relays nothing", async () => {
    await connect(h);
    mcpAnswers({ ok: true, code: "subscribed" });
    const guest = await h.team.sign({ ...ownerClaims(), email: "guest@example.com" });
    const forged = await h.team.sign(ownerClaims(), { key: h.team.otherKey });
    for (const jwt of [null, guest, forged, await h.team.sign({ ...ownerClaims(), aud: ["b".repeat(64)] })]) {
      expect((await subscribe({ subscription: SUB }, { jwt })).status).toBe(403);
      expect((await h.fetch("/api/push/key", { jwt })).status).toBe(403);
      expect((await h.fetch("/api/push/unsubscribe", { method: "POST", headers: SAME_ORIGIN, body: JSON.stringify({ endpoint: SUB.endpoint }), jwt })).status).toBe(403);
    }
    expect(h.mcpCalls).toEqual([]);
  });

  it("refuses a cross-site or other-origin POST (CSRF), and relays nothing", async () => {
    await connect(h);
    mcpAnswers({ ok: true, code: "subscribed" });
    for (const headers of [
      { ...SAME_ORIGIN, origin: "https://evil.example" },
      { ...SAME_ORIGIN, origin: MCP },
      { ...SAME_ORIGIN, "sec-fetch-site": "cross-site" },
      { "content-type": "application/json" },
    ]) {
      expect((await subscribe({ subscription: SUB }, { headers })).status, JSON.stringify(headers)).toBe(403);
    }
    expect(h.mcpCalls).toEqual([]);
  });

  it("without a live grant, says to connect and relays nothing", async () => {
    const r = await subscribe({ subscription: SUB });
    expect(r.status).toBe(401);
    expect(await r.json()).toEqual({ ok: false, error: "not_connected", reason: "none" });
    expect((await h.fetch("/api/push/key")).status).toBe(401);
    expect(h.mcpCalls).toEqual([]);
  });

  it("relays the subscription to the MCP server's /push/subscribe with the grant's access token, and nothing else", async () => {
    await connect(h);
    mcpAnswers({ ok: true, code: "subscribed" });
    const r = await subscribe({ subscription: SUB });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true, code: "subscribed" });
    expect(h.mcpCalls).toHaveLength(1);
    const call = h.mcpCalls[0]!;
    expect(call.path).toBe("/push/subscribe");
    expect(call.headers.get("authorization")).toBe(`Bearer ${tokenBody(1).access_token as string}`);
    // Server to server: no browser Origin, no cookies, no Access JWT forwarded.
    expect(call.headers.get("origin")).toBeNull();
    expect(call.headers.get("cookie")).toBeNull();
    expect(call.headers.get("cf-access-jwt-assertion")).toBeNull();
    expect(JSON.parse(call.body)).toEqual({ subscription: SUB });
  });

  it("gets the VAPID key through the grant, and unsubscribes through it", async () => {
    await connect(h);
    const key = "K".repeat(87);
    mcpAnswers({ ok: true, enabled: true, vapidPublicKey: key });
    expect(await (await h.fetch("/api/push/key")).json()).toEqual({ ok: true, enabled: true, vapidPublicKey: key });
    mcpAnswers({ ok: true, enabled: false, vapidPublicKey: null });
    expect(await (await h.fetch("/api/push/key")).json()).toEqual({ ok: true, enabled: false, vapidPublicKey: null });
    mcpAnswers({ ok: true, code: "unsubscribed" });
    const u = await h.fetch("/api/push/unsubscribe", { method: "POST", headers: SAME_ORIGIN, body: JSON.stringify({ endpoint: SUB.endpoint }) });
    expect(await u.json()).toEqual({ ok: true, code: "unsubscribed" });
    expect(h.mcpCalls.map((c) => c.path)).toEqual(["/push/key", "/push/key", "/push/unsubscribe"]);
    expect(JSON.parse(h.mcpCalls[2]!.body)).toEqual({ endpoint: SUB.endpoint });
  });

  it("a 401 from the MCP server drops the grant: the device isn't registered and the app asks to reconnect", async () => {
    await connect(h);
    mcpAnswers({ ok: false, code: "unauthorized" }, 401);
    const r = await subscribe({ subscription: SUB });
    expect(r.status).toBe(401);
    expect(await r.json()).toMatchObject({ ok: false, error: "not_connected", reason: "revoked" });
    expect(await (await h.fetch("/api/session")).json()).toEqual({ connected: false });
  });

  it.each([
    ["disabled", 503, { ok: false, error: "disabled" }],
    ["bad_subscription", 400, { ok: false, error: "bad_subscription" }],
    ["bad_key", 400, { ok: false, error: "bad_subscription" }],
    ["forbidden_client", 502, { ok: false, error: "upstream", status: 403 }],
  ])("maps the MCP server's %s to fixed codes", async (code, status, body) => {
    await connect(h);
    mcpAnswers({ ok: false, code }, code === "forbidden_client" ? 403 : 400);
    const r = await subscribe({ subscription: SUB });
    expect(r.status).toBe(status);
    expect(await r.json()).toEqual(body);
  });

  it("an answer that isn't the MCP server's shape is an upstream error, never passed through", async () => {
    await connect(h);
    for (const answer of [{ ok: true, code: "subscribed", message: "<b>hi</b>" }, { ok: true, code: "pwned" }, "text", { ok: "yes" }]) {
      mcpAnswers(answer);
      const r = await subscribe({ subscription: SUB });
      const body = (await r.json()) as Record<string, unknown>;
      expect(JSON.stringify(body)).not.toContain("<b>");
      if (r.status === 200) expect(body).toEqual({ ok: true, code: "subscribed" });
      else expect(body.error).toBe("upstream");
    }
  });
});

describe("malformed subscriptions are refused before anything is relayed", () => {
  beforeEach(async () => {
    await connect(h);
    mcpAnswers({ ok: true, code: "subscribed" });
  });

  it.each([
    ["no subscription", {}],
    ["a string", { subscription: "x" }],
    ["an extra top-level field", { subscription: SUB, owner: true }],
    ["an extra subscription field", { subscription: { ...SUB, expirationTime: null } }],
    ["no keys", { subscription: { endpoint: SUB.endpoint } }],
    ["plain http", { subscription: { ...SUB, endpoint: "http://fcm.googleapis.com/fcm/send/1" } }],
    ["a javascript: URL", { subscription: { ...SUB, endpoint: "javascript:alert(1)//fcm.googleapis.com/" } }],
    ["credentials in the URL", { subscription: { ...SUB, endpoint: "https://user:pw@fcm.googleapis.com/fcm/send/1" } }],
    ["a port", { subscription: { ...SUB, endpoint: "https://fcm.googleapis.com:8443/fcm/send/1" } }],
    ["whitespace in the URL", { subscription: { ...SUB, endpoint: "https://fcm.googleapis.com/fcm/send/a b" } }],
    ["an over-long endpoint", { subscription: { ...SUB, endpoint: `https://fcm.googleapis.com/${"a".repeat(1000)}` } }],
    ["a short key", { subscription: { ...SUB, keys: { ...SUB.keys, p256dh: "AAAA" } } }],
    ["a key that isn't base64url", { subscription: { ...SUB, keys: { ...SUB.keys, p256dh: `+${"A".repeat(86)}` } } }],
    ["a short auth secret", { subscription: { ...SUB, keys: { ...SUB.keys, auth: "AAAA" } } }],
    ["an extra key", { subscription: { ...SUB, keys: { ...SUB.keys, extra: "x" } } }],
  ])("refuses %s", async (_name, body) => {
    const r = await subscribe(body);
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ ok: false, error: "bad_subscription" });
    expect(h.mcpCalls).toEqual([]);
  });

  it("refuses a body that isn't JSON, isn't labelled JSON, or is too large", async () => {
    expect((await h.fetch("/api/push/subscribe", { method: "POST", headers: SAME_ORIGIN, body: "{nope" })).status).toBe(400);
    expect((await h.fetch("/api/push/subscribe", { method: "POST", headers: { ...SAME_ORIGIN, "content-type": "text/plain" }, body: JSON.stringify({ subscription: SUB }) })).status).toBe(415);
    expect((await subscribe({ subscription: SUB, pad: "x".repeat(5000) })).status).toBe(413);
    expect((await h.fetch("/api/push/unsubscribe", { method: "POST", headers: SAME_ORIGIN, body: JSON.stringify({ endpoint: "ftp://x/" }) })).status).toBe(400);
    expect(h.mcpCalls).toEqual([]);
  });

  it("answers only the right methods", async () => {
    expect((await h.fetch("/api/push/subscribe")).status).toBe(405);
    expect((await h.fetch("/api/push/key", { method: "POST", headers: SAME_ORIGIN, body: "{}" })).status).toBe(405);
    expect((await h.fetch("/api/push/other")).status).toBe(404);
  });
});

describe("the service worker's push handlers", () => {
  /** Runs the built sw.js against a fake ServiceWorkerGlobalScope. */
  function loadSw() {
    const shown: Array<{ title: string; opts: Record<string, unknown> }> = [];
    const opened: string[] = [];
    const posted: unknown[] = [];
    const handlers: Record<string, (e: unknown) => void> = {};
    const self = {
      addEventListener: (type: string, fn: (e: unknown) => void) => (handlers[type] = fn),
      registration: { showNotification: (title: string, opts: Record<string, unknown>) => (shown.push({ title, opts }), Promise.resolve()) },
      skipWaiting: () => Promise.resolve(),
      clients: {
        claim: () => Promise.resolve(),
        openWindow: (u: string) => (opened.push(u), Promise.resolve(null)),
        matchAll: () => Promise.resolve([{ postMessage: (m: unknown) => posted.push(m) }]),
      },
      location: { origin: APP },
    };
    const code = readFileSync(new URL("../dist/public/sw.js", import.meta.url), "utf8");
    new Function("self", "caches", code)(self, {});
    const push = (d: unknown) => handlers.push!({ data: { json: () => d }, waitUntil: () => undefined });
    const click = (data: unknown) => handlers.notificationclick!({ notification: { close: () => undefined, data }, waitUntil: () => undefined });
    return { shown, opened, posted, push, click, handlers };
  }

  it("shows what the MCP Worker sent, and re-alerts when a notification replaces one with the same tag", () => {
    const sw = loadSw();
    sw.push({ v: 1, title: "Review posted", body: "b", tag: "o/r#12:review_posted:escalate", url: "https://github.com/o/r/pull/12" });
    sw.push({ v: 1, title: "No tag", body: "b" });
    expect(sw.shown[0]).toEqual({ title: "Review posted", opts: expect.objectContaining({ body: "b", tag: "o/r#12:review_posted:escalate", renotify: true, data: { url: "https://github.com/o/r/pull/12" } }) });
    expect(sw.shown[1]!.opts.tag).toBeUndefined();
    expect(sw.shown[1]!.opts.renotify).toBeUndefined();
  });

  it("always shows something, even for an empty or unreadable push, and caps the text", () => {
    const sw = loadSw();
    sw.handlers.push!({ data: null, waitUntil: () => undefined });
    sw.handlers.push!({ data: { json: () => { throw new Error("bad"); } }, waitUntil: () => undefined });
    sw.push(["not", "an", "object"]);
    sw.push({ title: "T".repeat(500), body: "B".repeat(1000) });
    expect(sw.shown.map((s) => s.title).slice(0, 3)).toEqual(["Ghost", "Ghost", "Ghost"]);
    expect(sw.shown[3]!.title).toHaveLength(120);
    expect(sw.shown[3]!.opts.body).toHaveLength(300);
  });

  it("tells an open app that a push came, and nothing of what it said", async () => {
    const sw = loadSw();
    sw.push({ title: "Review posted", body: "secret-ish body", url: "https://github.com/o/r/pull/12" });
    await new Promise((r) => setTimeout(r, 0));
    expect(sw.posted).toEqual([{ type: "ghost-push" }]);
  });

  it("opens only a github.com link, or the app's inbox", () => {
    const sw = loadSw();
    for (const url of [
      "https://github.com/o/r/issues/7",
      "https://evil.example/o/r",
      "https://github.com.evil.example/x",
      "javascript:alert(1)",
      "https://github.com/o/r/pull/1?x=<script>",
      "//github.com/o/r",
      undefined,
    ]) {
      sw.push({ title: "t", body: "b", url });
    }
    for (const s of sw.shown) sw.click(s.opts.data);
    expect(sw.opened).toEqual(["https://github.com/o/r/issues/7", "/#/inbox", "/#/inbox", "/#/inbox", "/#/inbox", "/#/inbox", "/#/inbox"]);
    sw.click(undefined);
    expect(sw.opened.at(-1)).toBe("/#/inbox");
  });
});
