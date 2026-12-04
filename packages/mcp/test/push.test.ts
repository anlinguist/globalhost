// The owner's push devices (ADR-0031 §6): the MCP Worker stores them and sends to them, but only the G.Host app's
// Worker registers them, with its own grant (ADR-0030). Subscription storage and the switches that turn push off.
import { beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/config.js";
import { handle } from "../src/index.js";
import { TEST_NOTIFICATION } from "../src/push.js";
import { MAX_PUSH_SUBSCRIPTIONS, StateLogic, type PushSubscriptionRecord } from "../src/state.js";
import { ADMIN_SECRET, makeEnv, makeWorld, MemoryStorage, ORIGIN, type World } from "./helpers.js";
import { addPushService, CLIENTS, newSubscription, newVapidJwk, openPush, type PushService } from "./push-helpers.js";

let env: Env;
let storage: MemoryStorage;
let world: World;
let svc: PushService;
let appToken: string;

async function setup(over: Partial<Env> = {}) {
  ({ env, storage } = makeEnv({ MCP_CLIENTS: CLIENTS, PUSH_NOTIFY: "on", VAPID_PRIVATE_KEY: JSON.stringify(await newVapidJwk()), ...over }));
  world = makeWorld();
  svc = addPushService(world);
  appToken = (await new StateLogic(storage).issueGrant("ghost-app", 28800)).accessToken;
}

const subs = () => [...storage.map.entries()].filter(([k]) => k.startsWith("pushsub:")).map(([, v]) => v as PushSubscriptionRecord);

/** A call from the app's Worker over its service binding: a Bearer, JSON, no Origin. */
function device(path: "/push/key" | "/push/subscribe" | "/push/unsubscribe", body: unknown = {}, o: { token?: string | null; headers?: Record<string, string> } = {}) {
  const token = o.token === undefined ? appToken : o.token;
  return handle(
    new Request(`${ORIGIN}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(token !== null ? { authorization: `Bearer ${token}` } : {}), ...o.headers },
      body: JSON.stringify(body),
    }),
    env,
    world.deps,
  );
}

beforeEach(async () => {
  await setup();
});

describe("the VAPID key", () => {
  it("gives the app the public key while push is on", async () => {
    const r = await device("/push/key");
    expect(r.status).toBe(200);
    const body = (await r.json()) as { ok: boolean; enabled: boolean; vapidPublicKey: string };
    expect(body.ok).toBe(true);
    expect(body.enabled).toBe(true);
    expect(body.vapidPublicKey).toMatch(/^[A-Za-z0-9_-]{87}$/);
  });

  it("says push is off when the kill switch is off, and leaves the key out", async () => {
    await setup({ PUSH_NOTIFY: "off" });
    expect(await (await device("/push/key")).json()).toEqual({ ok: true, enabled: false, vapidPublicKey: null });
  });

  it("a VAPID key whose public point isn't its own leaves push off", async () => {
    const a = await newVapidJwk();
    const b = await newVapidJwk();
    await setup({ VAPID_PRIVATE_KEY: JSON.stringify({ ...a, x: b.x, y: b.y }) });
    expect(await (await device("/push/key")).json()).toMatchObject({ enabled: false, vapidPublicKey: null });
  });

  it("a malformed VAPID key turns push off instead of breaking the server", async () => {
    await setup({ VAPID_PRIVATE_KEY: "{not json" });
    const r = await handle(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`), env, world.deps);
    expect(r.status).toBe(200);
    expect(await (await device("/push/key")).json()).toMatchObject({ enabled: false });
  });
});

describe("registering a device", () => {
  it("stores the subscription the app relays and sends a fixed test notification it can decrypt", async () => {
    const { ua, json } = await newSubscription();
    const r = await device("/push/subscribe", { subscription: json });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true, code: "subscribed" });
    expect(subs()).toEqual([expect.objectContaining({ endpoint: json.endpoint, p256dh: json.keys.p256dh, auth: json.keys.auth })]);
    expect(svc.received).toHaveLength(1);
    expect(svc.received[0]!.endpoint).toBe(json.endpoint);
    expect(await openPush(ua, svc.received[0]!.body)).toEqual({ v: 1, ...TEST_NOTIFICATION });
  });

  it("says so when the test notification couldn't be sent, and keeps the device", async () => {
    svc.status = 500;
    const { json } = await newSubscription();
    expect(await (await device("/push/subscribe", { subscription: json })).json()).toEqual({ ok: true, code: "test_failed" });
    expect(subs()).toHaveLength(1);
  });

  it("registering the same device again replaces its record", async () => {
    const { json } = await newSubscription();
    await device("/push/subscribe", { subscription: json });
    await device("/push/subscribe", { subscription: json });
    expect(subs()).toHaveLength(1);
  });

  it("refuses Claude's connector: only a client marked push_devices manages devices", async () => {
    const claude = (await new StateLogic(storage).issueGrant("claude-ai")).accessToken;
    const { json } = await newSubscription();
    for (const path of ["/push/key", "/push/subscribe", "/push/unsubscribe"] as const) {
      const r = await device(path, path === "/push/unsubscribe" ? { endpoint: json.endpoint } : { subscription: json }, { token: claude });
      expect(r.status, path).toBe(403);
      expect(await r.json()).toEqual({ ok: false, code: "forbidden_client" });
    }
    expect(subs()).toHaveLength(0);
    expect(svc.received).toHaveLength(0);
  });

  it("refuses a missing, unknown or revoked token", async () => {
    const { json } = await newSubscription();
    expect((await device("/push/subscribe", { subscription: json }, { token: null })).status).toBe(401);
    expect((await device("/push/subscribe", { subscription: json }, { token: "x".repeat(43) })).status).toBe(401);
    // A newer grant for the app (another device connecting) revokes this one.
    await new StateLogic(storage).issueGrant("ghost-app", 28800);
    expect((await device("/push/subscribe", { subscription: json })).status).toBe(401);
    expect(subs()).toHaveLength(0);
  });

  it("refuses any request a browser makes, whatever its origin", async () => {
    const { json } = await newSubscription();
    for (const origin of ["https://evil.example", "https://app.globalhost.ai", ORIGIN]) {
      const r = await device("/push/subscribe", { subscription: json }, { headers: { origin } });
      expect(r.status, origin).toBe(403);
      expect(await r.json()).toEqual({ ok: false, code: "browser" });
    }
    expect(subs()).toHaveLength(0);
  });

  it.each([
    ["an unknown push service", { endpoint: "https://evil.example/push/1" }],
    ["plain http", { endpoint: "http://fcm.googleapis.com/fcm/send/1" }],
    ["a push service with a port", { endpoint: "https://fcm.googleapis.com:8443/fcm/send/1" }],
    ["a short key", { keys: { p256dh: "AAAA", auth: "A".repeat(22) } }],
    ["a short auth secret", { keys: { p256dh: "B".padEnd(87, "A"), auth: "AAAA" } }],
    ["an extra field", { expirationTime: null }],
  ])("refuses %s", async (_name, over) => {
    const { json } = await newSubscription();
    const r = await device("/push/subscribe", { subscription: { ...json, ...over } });
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ ok: false, code: "bad_subscription" });
    expect(subs()).toHaveLength(0);
  });

  it("refuses a body that isn't a subscription at all", async () => {
    for (const body of [{}, { subscription: "x" }, { subscription: {}, extra: 1 }, []]) {
      expect((await device("/push/subscribe", body)).status).toBe(400);
    }
  });

  it("refuses a key that isn't a point on P-256", async () => {
    const { json } = await newSubscription();
    const r = await device("/push/subscribe", { subscription: { endpoint: json.endpoint, keys: { p256dh: `B${"A".repeat(86)}`, auth: json.keys.auth } } });
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ ok: false, code: "bad_key" });
    expect(subs()).toHaveLength(0);
  });

  it("refuses to register with the kill switch off or no VAPID key", async () => {
    for (const over of [{ PUSH_NOTIFY: "off" }, { PUSH_NOTIFY: "" }, { VAPID_PRIVATE_KEY: "" }, { VAPID_PRIVATE_KEY: "{not json" }]) {
      await setup(over);
      const { json } = await newSubscription();
      const r = await device("/push/subscribe", { subscription: json });
      expect(r.status).toBe(503);
      expect(await r.json()).toEqual({ ok: false, code: "disabled" });
      expect(svc.received).toHaveLength(0);
    }
  });

  it("answers only POST", async () => {
    const r = await handle(new Request(`${ORIGIN}/push/subscribe`, { headers: { authorization: `Bearer ${appToken}` } }), env, world.deps);
    expect(r.status).toBe(405);
  });

  it("no longer serves the old /app/ page or its registration endpoints", async () => {
    for (const path of ["/app/", "/app/sw.js", "/app/manifest.webmanifest", "/app/push/options", "/app/push/register"]) {
      expect((await handle(new Request(`${ORIGIN}${path}`), env, world.deps)).status, path).toBe(404);
    }
  });
});

describe("subscription storage", () => {
  it(`keeps at most ${MAX_PUSH_SUBSCRIPTIONS} devices, dropping the oldest`, async () => {
    const s = new StateLogic(new MemoryStorage());
    for (let i = 0; i < MAX_PUSH_SUBSCRIPTIONS + 2; i++) {
      await s.putPushSubscription({ id: `id${i}`, endpoint: `https://fcm.googleapis.com/fcm/send/${i}`, p256dh: "k", auth: "a", createdAt: 1000 + i });
    }
    const left = (await s.listPushSubscriptions()).map((x) => x.id).sort();
    expect(left).toHaveLength(MAX_PUSH_SUBSCRIPTIONS);
    expect(left).not.toContain("id0");
    expect(left).not.toContain("id1");
    expect(left).toContain(`id${MAX_PUSH_SUBSCRIPTIONS + 1}`);
  });

  it("a notification token's jti is single use", async () => {
    const s = new StateLogic(new MemoryStorage());
    const exp = Math.floor(Date.now() / 1000) + 300;
    expect(await s.useNotifyToken("h1", exp)).toBe(true);
    expect(await s.useNotifyToken("h1", exp)).toBe(false);
    expect(await s.useNotifyToken("h2", exp)).toBe(true);
  });

  it("unsubscribe forgets a device and answers the same for an unknown one", async () => {
    const { json } = await newSubscription();
    await device("/push/subscribe", { subscription: json });
    const a = await device("/push/unsubscribe", { endpoint: json.endpoint });
    const unknown = await device("/push/unsubscribe", { endpoint: "https://fcm.googleapis.com/fcm/send/nope" });
    expect(await a.json()).toEqual(await unknown.json());
    expect(subs()).toHaveLength(0);
  });

  it("the admin clear forgets every device, and only with the admin secret", async () => {
    await device("/push/subscribe", { subscription: (await newSubscription()).json });
    await device("/push/subscribe", { subscription: (await newSubscription()).json });
    const post = (secret: string) => handle(new Request(`${ORIGIN}/admin/push-clear`, { method: "POST", headers: { authorization: `Bearer ${secret}`, "cf-connecting-ip": "203.0.113.9" } }), env, world.deps);
    expect((await post("wrong-secret-".padEnd(40, "q"))).status).toBe(401);
    expect(subs()).toHaveLength(2);
    const ok = await post(ADMIN_SECRET);
    expect(await ok.json()).toEqual({ subscriptionsRemoved: 2 });
    expect(subs()).toHaveLength(0);
  });
});

describe("rate-limit buckets (ADR-0031 §8)", () => {
  it("the app's service-binding calls (no cf-connecting-ip) share one bucket of their own, sized for one owner", async () => {
    // An edge client's failures never use up the app's bucket...
    for (let i = 0; i < 20; i++) await device("/push/key", {}, { token: null, headers: { "cf-connecting-ip": "198.51.100.7" } });
    expect((await device("/push/key", {}, { headers: { "cf-connecting-ip": "198.51.100.7" } })).status).toBe(429);
    expect((await device("/push/key")).status).toBe(200);
    // ...and the app's own calls are counted together, separately from any edge IP: 20 per 10 minutes in all.
    for (let i = 0; i < 19; i++) expect((await device("/push/key")).status).toBe(200);
    expect((await device("/push/key")).status).toBe(429);
    expect([...storage.map.keys()].some((k) => k.startsWith("rl:push:ip:service-binding:"))).toBe(true);
    expect((await device("/push/key", {}, { headers: { "cf-connecting-ip": "203.0.113.20" } })).status).toBe(200);
  });
});
