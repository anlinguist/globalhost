// Registering a device for push notifications (ADR-0031 §2): the installable page, the passkey-gated registration,
// subscription storage, and the switches that turn it off.
import { beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/config.js";
import { handle } from "../src/index.js";
import { MANIFEST, SERVICE_WORKER } from "../src/push.js";
import { MAX_PUSH_SUBSCRIPTIONS, StateLogic, type PushSubscriptionRecord } from "../src/state.js";
import { ADMIN_SECRET, Browser, githubState, makeEnv, makeWorld, MemoryStorage, ORIGIN, pageData, registerOwnerPasskey, SETUP_SECRET, SoftPasskey, type World } from "./helpers.js";
import { addPushService, newSubscription, newVapidJwk, openPush, type PushService } from "./push-helpers.js";

let env: Env;
let storage: MemoryStorage;
let world: World;
let key: SoftPasskey;
let svc: PushService;

async function setup(over: Partial<Env> = {}) {
  ({ env, storage } = makeEnv({ PUSH_NOTIFY: "on", VAPID_PRIVATE_KEY: JSON.stringify(await newVapidJwk()), ...over }));
  world = makeWorld();
  svc = addPushService(world);
  key = await registerOwnerPasskey(env, world);
}

const subs = () => [...storage.map.entries()].filter(([k]) => k.startsWith("pushsub:")).map(([, v]) => v as PushSubscriptionRecord);

/** The page's two steps: options for this subscription, then the passkey assertion. */
async function register(browser: Browser, sub: { endpoint: string; keys: { p256dh: string; auth: string } }, signer = key, mutate?: (s: typeof sub) => typeof sub) {
  const o = await browser.postJson("/app/push/options", { subscription: sub });
  if (o.status !== 200) return o;
  const { options } = (await o.json()) as { options: { challenge: string } };
  return browser.postJson("/app/push/register", { subscription: mutate ? mutate(sub) : sub, response: await signer.assert(options.challenge) });
}

beforeEach(async () => {
  await setup();
});

describe("the installable page", () => {
  it("serves the page with its manifest, the VAPID public key, and a CSP that allows only its own worker", async () => {
    const r = await new Browser(env, world).request("/app/");
    expect(r.status).toBe(200);
    const csp = r.headers.get("content-security-policy")!;
    expect(csp).toContain("worker-src 'self'");
    expect(csp).toContain("manifest-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain("unsafe-inline");
    const html = await r.clone().text();
    expect(html).toContain('<link rel="manifest" href="/app/manifest.webmanifest">');
    const data = await pageData<{ enabled: boolean; vapidPublicKey: string }>(r);
    expect(data.enabled).toBe(true);
    expect(data.vapidPublicKey).toMatch(/^[A-Za-z0-9_-]{87}$/);
  });

  it("the service worker re-alerts when a notification replaces one with the same tag", async () => {
    const shown: Array<{ title: string; opts: Record<string, unknown> }> = [];
    const handlers: Record<string, (e: unknown) => void> = {};
    const self = {
      addEventListener: (type: string, fn: (e: unknown) => void) => (handlers[type] = fn),
      registration: { showNotification: (title: string, opts: Record<string, unknown>) => (shown.push({ title, opts }), Promise.resolve()) },
      skipWaiting: () => undefined,
      clients: { claim: () => Promise.resolve(), openWindow: () => Promise.resolve() },
    };
    new Function("self", SERVICE_WORKER)(self);
    const push = (d: unknown) => handlers.push!({ data: { json: () => d }, waitUntil: () => undefined });
    push({ v: 1, title: "Review posted", body: "b", tag: "o/r#12:review_posted:escalate", url: "https://github.com/o/r/pull/12" });
    push({ v: 1, title: "No tag", body: "b" });
    expect(shown[0]!.opts).toMatchObject({ tag: "o/r#12:review_posted:escalate", renotify: true });
    expect(shown[1]!.opts.tag).toBeUndefined();
    expect(shown[1]!.opts.renotify).toBeUndefined();
  });

  it("scopes the manifest and the service worker to /app/ only", async () => {
    const b = new Browser(env, world);
    const m = await b.request("/app/manifest.webmanifest");
    expect(m.headers.get("content-type")).toBe("application/manifest+json");
    expect(await m.json()).toEqual(MANIFEST);
    expect(MANIFEST.scope).toBe("/app/");
    const sw = await b.request("/app/sw.js");
    expect(sw.headers.get("content-type")).toMatch(/^text\/javascript/);
    // Without this header a worker can't claim a scope wider than its own directory.
    expect(sw.headers.get("service-worker-allowed")).toBeNull();
    const code = await sw.text();
    expect(code).not.toContain('addEventListener("fetch"');
    expect(code).toContain("https:\\/\\/github\\.com\\/");
    expect((await b.request("/app")).headers.get("location")).toBe("/app/");
  });

  it("says push is off when the kill switch is off, and leaves the key out", async () => {
    await setup({ PUSH_NOTIFY: "off" });
    const data = await pageData<{ enabled: boolean; vapidPublicKey: string | null }>(await new Browser(env, world).request("/app/"));
    expect(data).toEqual({ enabled: false, vapidPublicKey: null });
  });
});

describe("registering a device", () => {
  it("stores the subscription after the owner's passkey and sends a fixed test notification it can decrypt", async () => {
    const { ua, json } = await newSubscription();
    const r = await register(new Browser(env, world), json);
    expect(r.status).toBe(200);
    expect(subs()).toEqual([expect.objectContaining({ endpoint: json.endpoint, p256dh: json.keys.p256dh, auth: json.keys.auth })]);
    expect(svc.received).toHaveLength(1);
    expect(svc.received[0]!.endpoint).toBe(json.endpoint);
    expect(await openPush(ua, svc.received[0]!.body)).toEqual({
      v: 1,
      title: "Notifications are on",
      body: "G.Host will tell you here when a plan, a PR, a review or a failure needs you.",
      tag: "globalhost-test",
    });
  });

  it("the options need no sign-in, so they name no credential: the owner's credential IDs stay private", async () => {
    const { json } = await newSubscription();
    const o = await new Browser(env, world).postJson("/app/push/options", { subscription: json });
    expect(o.status).toBe(200);
    const text = await o.text();
    const { options } = JSON.parse(text) as { options: Record<string, unknown> };
    expect(Object.keys(options).sort()).toEqual(["challenge", "rpId", "timeout"]);
    expect(text).not.toContain(key.id);
    // The owner's discoverable passkey still completes the registration.
    expect((await register(new Browser(env, world), json)).status).toBe(200);
  });

  it("setup registers the owner's passkey as a discoverable credential (the push page names none)", async () => {
    // Registration is closed once a passkey exists; use a fresh server.
    ({ env, storage } = makeEnv({ PUSH_NOTIFY: "on", VAPID_PRIVATE_KEY: JSON.stringify(await newVapidJwk()) }));
    const fresh = new Browser(env, world);
    const start = await fresh.request("/setup", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN }, body: `secret=${encodeURIComponent(SETUP_SECRET)}` });
    const cb = await fresh.request(`/github/callback?code=ok&state=${githubState(start)}`);
    const data = await pageData<{ options: { authenticatorSelection: Record<string, unknown> } }>(cb);
    expect(data.options.authenticatorSelection).toMatchObject({ residentKey: "required", requireResidentKey: true });
  });

  it("registering the same device again replaces its record", async () => {
    const { json } = await newSubscription();
    await register(new Browser(env, world), json);
    await register(new Browser(env, world), json);
    expect(subs()).toHaveLength(1);
  });

  it("refuses an assertion for a challenge bound to another subscription", async () => {
    const a = await newSubscription();
    const b = await newSubscription();
    const r = await register(new Browser(env, world), a.json, key, () => b.json);
    expect(r.status).toBe(400);
    expect(subs()).toHaveLength(0);
    expect(world.logs).toContainEqual(expect.objectContaining({ event: "push", step: "register", reason: "bad_challenge" }));
  });

  it("refuses a swapped key or auth secret under the same endpoint", async () => {
    const a = await newSubscription();
    const other = await newSubscription();
    const swapped = await register(new Browser(env, world), a.json, key, (s) => ({ endpoint: s.endpoint, keys: { p256dh: other.json.keys.p256dh, auth: s.keys.auth } }));
    expect(swapped.status).toBe(400);
    const swappedAuth = await register(new Browser(env, world), a.json, key, (s) => ({ endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: other.json.keys.auth } }));
    expect(swappedAuth.status).toBe(400);
    expect(subs()).toHaveLength(0);
  });

  it("refuses a passkey that isn't the owner's, and one without user verification", async () => {
    const stranger = await new SoftPasskey().init();
    const { json } = await newSubscription();
    expect((await register(new Browser(env, world), json, stranger)).status).toBe(403);
    const b = new Browser(env, world);
    const o = (await (await b.postJson("/app/push/options", { subscription: json })).json()) as { options: { challenge: string } };
    const noUv = await b.postJson("/app/push/register", { subscription: json, response: await key.assert(o.options.challenge, { uv: false }) });
    expect(noUv.status).toBe(403);
    expect(subs()).toHaveLength(0);
  });

  it("refuses an assertion made for another origin (a phishing page) or the ship page's RP", async () => {
    const { json } = await newSubscription();
    const b = new Browser(env, world);
    const o = (await (await b.postJson("/app/push/options", { subscription: json })).json()) as { options: { challenge: string } };
    const r = await b.postJson("/app/push/register", { subscription: json, response: await key.assert(o.options.challenge, { origin: "https://evil.example" }) });
    expect(r.status).toBe(403);
    const shipKey = await new SoftPasskey("ship.globalhost.ai", "https://ship.globalhost.ai").init();
    expect((await register(new Browser(env, world), json, shipKey)).status).toBe(403);
    expect(subs()).toHaveLength(0);
  });

  it("a challenge works once", async () => {
    const { json } = await newSubscription();
    const b = new Browser(env, world);
    const o = (await (await b.postJson("/app/push/options", { subscription: json })).json()) as { options: { challenge: string } };
    const assertion = await key.assert(o.options.challenge);
    expect((await b.postJson("/app/push/register", { subscription: json, response: assertion })).status).toBe(200);
    expect((await b.postJson("/app/push/register", { subscription: json, response: assertion })).status).toBe(400);
  });

  it("refuses a consent challenge used for a push registration", async () => {
    // A consent-page challenge is bound to its purpose; it never registers a device.
    const { json } = await newSubscription();
    const s = new StateLogic(storage);
    await s.putChallenge("consentchallenge000000000000000000000000000", "consent", "flow");
    const r = await new Browser(env, world).postJson("/app/push/register", { subscription: json, response: await key.assert("consentchallenge000000000000000000000000000") });
    expect(r.status).toBe(400);
  });

  it.each([
    ["an unknown push service", { endpoint: "https://evil.example/push/1" }],
    ["plain http", { endpoint: "http://fcm.googleapis.com/fcm/send/1" }],
    ["a short key", { keys: { p256dh: "AAAA", auth: "A".repeat(22) } }],
    ["a short auth secret", { keys: { p256dh: "B".padEnd(87, "A"), auth: "AAAA" } }],
    ["an extra field", { expirationTime: null }],
  ])("refuses %s", async (_name, over) => {
    const { json } = await newSubscription();
    const r = await new Browser(env, world).postJson("/app/push/options", { subscription: { ...json, ...over } });
    expect(r.status).toBe(400);
  });

  it("refuses a key that isn't a point on P-256, even with a valid passkey", async () => {
    const { json } = await newSubscription();
    const bad = { endpoint: json.endpoint, keys: { p256dh: `B${"A".repeat(86)}`, auth: json.keys.auth } };
    const r = await register(new Browser(env, world), bad);
    expect(r.status).toBe(400);
    expect(subs()).toHaveLength(0);
  });

  it("refuses cross-origin POSTs", async () => {
    const { json } = await newSubscription();
    const b = new Browser(env, world);
    expect((await b.postJson("/app/push/options", { subscription: json }, "https://evil.example")).status).toBe(403);
    expect((await b.postJson("/app/push/register", { subscription: json, response: {} }, "https://ship.globalhost.ai")).status).toBe(403);
    expect((await b.postJson("/app/push/unregister", { endpoint: json.endpoint }, "https://evil.example")).status).toBe(403);
  });

  it("refuses everything with the kill switch off or no VAPID key", async () => {
    for (const over of [{ PUSH_NOTIFY: "off" }, { PUSH_NOTIFY: "" }, { VAPID_PRIVATE_KEY: "" }, { VAPID_PRIVATE_KEY: "{not json" }]) {
      await setup(over);
      const { json } = await newSubscription();
      expect((await new Browser(env, world).postJson("/app/push/options", { subscription: json })).status).toBe(503);
      expect(svc.received).toHaveLength(0);
    }
  });

  it("a VAPID key whose public point isn't its own leaves the page off and sends nothing", async () => {
    const a = await newVapidJwk();
    const b = await newVapidJwk();
    await setup({ VAPID_PRIVATE_KEY: JSON.stringify({ ...a, x: b.x, y: b.y }) });
    const data = await pageData<{ enabled: boolean }>(await new Browser(env, world).request("/app/"));
    expect(data.enabled).toBe(false);
  });

  it("a malformed VAPID key turns push off instead of breaking the server", async () => {
    await setup({ VAPID_PRIVATE_KEY: "{not json" });
    const r = await handle(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`), env, world.deps);
    expect(r.status).toBe(200);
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

  it("unregister forgets a device and answers the same for an unknown one", async () => {
    const { json } = await newSubscription();
    await register(new Browser(env, world), json);
    const b = new Browser(env, world);
    const a = await b.postJson("/app/push/unregister", { endpoint: json.endpoint });
    const unknown = await b.postJson("/app/push/unregister", { endpoint: "https://fcm.googleapis.com/fcm/send/nope" });
    expect(await a.json()).toEqual(await unknown.json());
    expect(subs()).toHaveLength(0);
  });

  it("the admin clear forgets every device, and only with the admin secret", async () => {
    await register(new Browser(env, world), (await newSubscription()).json);
    await register(new Browser(env, world), (await newSubscription()).json);
    const post = (secret: string) => handle(new Request(`${ORIGIN}/admin/push-clear`, { method: "POST", headers: { authorization: `Bearer ${secret}`, "cf-connecting-ip": "203.0.113.9" } }), env, world.deps);
    expect((await post("wrong-secret-".padEnd(40, "q"))).status).toBe(401);
    expect(subs()).toHaveLength(2);
    const ok = await post(ADMIN_SECRET);
    expect(await ok.json()).toEqual({ subscriptionsRemoved: 2 });
    expect(subs()).toHaveLength(0);
  });
});
