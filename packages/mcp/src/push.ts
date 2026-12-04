// Push notifications to the owner's devices (ADR-0031): this Worker is the sender. It keeps the VAPID key and the
// devices' subscriptions, and fans each notification out to them. The devices are registered from the one G.Host app
// at app.globalhost.ai (ADR-0030): the app's Worker relays the owner's subscription here with its own MCP grant.
//
//   POST /push/key          Bearer: whether push is on, and the VAPID public key the browser subscribes with
//   POST /push/subscribe    Bearer: store this subscription, then send it a fixed test notification
//   POST /push/unsubscribe  Bearer: forget one subscription by endpoint
//   POST /admin/push-clear  Bearer ADMIN_SECRET: forget every subscription
//
// The Bearer is an access token of a grant whose client is marked `push_devices` in MCP_CLIENTS (only `ghost-app`):
// one minted by the owner's GitHub sign-in and consent passkey, held server-side by the app's Durable Object, and
// usable only behind the app's Cloudflare Access check. Claude's connector's grant is refused. A request carrying an
// Origin header (any browser) is refused too: the app's Worker calls over its service binding, never a page.
import { z } from "zod";
import type { Notification } from "@globalhost/core";
import { countFailure, failuresExhausted, rateLimited, tooMany, type Ctx } from "./oauth.js";
import type { PushSubscriptionRecord } from "./state.js";
import { constantTimeEqual, fromB64url, json, readBody, sha256b64url } from "./util.js";
import { isAllowedPushEndpoint, isUncompressedP256, loadVapidKey, sendPush } from "./webpush.js";

const MAX_JSON = 32 * 1024;
/** How long a push service keeps an undelivered notification. */
export const PUSH_TTL_S = 24 * 3600;

/** The fixed test notification a newly registered device gets. */
export const TEST_NOTIFICATION = {
  title: "Notifications are on",
  body: "G.Host will tell you here when a plan, a PR, a review or a failure needs you.",
  tag: "globalhost-test",
} as const;

/**
 * What the device endpoints answer: a code, never text, so the app shows its own fixed sentences.
 *   key:          { ok: true, enabled, vapidPublicKey }
 *   subscribe:    { ok: true, code: "subscribed" | "test_failed" } or { ok: false, code: "disabled" | "bad_subscription" | "bad_key" }
 *   unsubscribe:  { ok: true, code: "unsubscribed" }
 *   refusals:     { ok: false, code: "unauthorized" | "forbidden_client" | "browser" }
 */
export type PushDeviceCode =
  | "subscribed"
  | "test_failed"
  | "unsubscribed"
  | "disabled"
  | "bad_subscription"
  | "bad_key"
  | "unauthorized"
  | "forbidden_client"
  | "browser";

// ---- the subscription ------------------------------------------------------------------------------------------

const b64 = (len: number) => z.string().regex(new RegExp(`^[A-Za-z0-9_-]{${len}}=*$`)).transform((s) => s.replace(/=+$/, ""));

/** The browser's PushSubscription.toJSON(), narrowed: a known push service, a 65-byte P-256 key, a 16-byte secret. */
export const SubscriptionSchema = z.strictObject({
  endpoint: z.string().max(1000).refine(isAllowedPushEndpoint, "not a known push service"),
  keys: z.strictObject({ p256dh: b64(87), auth: b64(22) }),
});

async function validPoint(p256dh: string): Promise<boolean> {
  try {
    const raw = fromB64url(p256dh);
    if (!isUncompressedP256(raw)) return false;
    await crypto.subtle.importKey("raw", raw as Uint8Array<ArrayBuffer>, { name: "ECDH", namedCurve: "P-256" }, false, []);
    return true;
  } catch {
    return false;
  }
}

async function readJson(req: Request): Promise<unknown> {
  try {
    return JSON.parse((await readBody(req, MAX_JSON)) ?? "");
  } catch {
    return undefined;
  }
}

// ---- who may manage devices -----------------------------------------------------------------------------------

const answer = (ok: boolean, code: PushDeviceCode, status: number, extra: Record<string, unknown> = {}) => json({ ok, code, ...extra }, status);

/**
 * The gate for every device endpoint: not rate-limited, no browser Origin, and a live access token of a grant whose
 * client may manage push devices. Failed tokens count against the IP like other failures.
 */
async function deviceGate(ctx: Ctx, req: Request, step: string): Promise<Response | undefined> {
  if (await rateLimited(ctx, req, "push")) return tooMany();
  const refuse = (reason: string, code: PushDeviceCode, status: number) => {
    ctx.deps.log({ event: "push", step, outcome: "refused", reason });
    return answer(false, code, status);
  };
  // Only the app's Worker calls these, server to server. A page (any origin, this one's included) never does.
  if (req.headers.get("origin") !== null) return refuse("browser", "browser", 403);
  if (await failuresExhausted(ctx, req, "token")) return tooMany();
  const m = /^Bearer ([A-Za-z0-9_-]{20,200})$/.exec(req.headers.get("authorization") ?? "");
  const access = m ? await ctx.state.checkAccess(m[1]!) : undefined;
  if (!access) {
    await countFailure(ctx, req, "token");
    return refuse("unauthorized", "unauthorized", 401);
  }
  if (ctx.cfg.clients.get(access.clientId)?.push_devices !== true) return refuse("forbidden_client", "forbidden_client", 403);
  return undefined;
}

// ---- the device endpoints ---------------------------------------------------------------------------------------

/** Whether push is on, and the VAPID public key a browser subscribes with (null while off). */
export async function pushKey(ctx: Ctx, req: Request): Promise<Response> {
  const stop = await deviceGate(ctx, req, "key");
  if (stop) return stop;
  let vapidPublicKey: string | null = null;
  if (ctx.cfg.pushEnabled && ctx.cfg.vapid) vapidPublicKey = (await loadVapidKey(ctx.cfg.vapid).catch(() => null))?.publicKey ?? null;
  return json({ ok: true, enabled: vapidPublicKey !== null, vapidPublicKey });
}

export async function pushSubscribe(ctx: Ctx, req: Request): Promise<Response> {
  const stop = await deviceGate(ctx, req, "subscribe");
  if (stop) return stop;
  const refused = (reason: string, code: PushDeviceCode, status = 400) => {
    ctx.deps.log({ event: "push", step: "subscribe", outcome: "refused", reason });
    return answer(false, code, status);
  };
  if (!ctx.cfg.pushEnabled) return refused("disabled", "disabled", 503);
  const body = z.strictObject({ subscription: SubscriptionSchema }).safeParse(await readJson(req));
  if (!body.success) return refused("bad_body", "bad_subscription");
  const sub = body.data.subscription;
  if (!(await validPoint(sub.keys.p256dh))) return refused("bad_key", "bad_key");

  const record: PushSubscriptionRecord = {
    id: await sha256b64url(sub.endpoint),
    endpoint: sub.endpoint,
    p256dh: sub.keys.p256dh,
    auth: sub.keys.auth,
    createdAt: Math.floor(ctx.deps.now() / 1000),
  };
  await ctx.state.putPushSubscription(record);
  const test = await sendTo(ctx, [record], { ...TEST_NOTIFICATION, urgency: "normal" });
  ctx.deps.log({ event: "push", step: "subscribe", outcome: "ok", reason: test.sent === 1 ? "test_sent" : "test_failed" });
  return answer(true, test.sent === 1 ? "subscribed" : "test_failed", 200);
}

export async function pushUnsubscribe(ctx: Ctx, req: Request): Promise<Response> {
  const stop = await deviceGate(ctx, req, "unsubscribe");
  if (stop) return stop;
  const body = z.strictObject({ endpoint: z.string().max(1000) }).safeParse(await readJson(req));
  // The same answer whether or not it was registered: this endpoint is no oracle.
  if (body.success) await ctx.state.deletePushSubscription(await sha256b64url(body.data.endpoint));
  ctx.deps.log({ event: "push", step: "unsubscribe", outcome: "ok" });
  return answer(true, "unsubscribed", 200);
}

/** Bearer ADMIN_SECRET: forget every device (ADR-0031's switch for a lost phone). Failed secrets count per IP. */
export async function pushClear(ctx: Ctx, req: Request): Promise<Response> {
  if (await failuresExhausted(ctx, req, "admin")) return tooMany();
  const auth = req.headers.get("authorization") ?? "";
  if (!(await constantTimeEqual(auth.startsWith("Bearer ") ? auth.slice(7) : "", ctx.cfg.adminSecret))) {
    await countFailure(ctx, req, "admin");
    ctx.deps.log({ event: "admin", step: "push-clear", outcome: "refused" });
    return json({ error: "unauthorized" }, 401);
  }
  const removed = await ctx.state.deleteAllPushSubscriptions();
  ctx.deps.log({ event: "admin", step: "push-clear", outcome: "ok" });
  return json({ subscriptionsRemoved: removed });
}

// ---- sending ---------------------------------------------------------------------------------------------------

export interface FanOut {
  sent: number;
  failed: number;
  removed: number;
}

type Message = Pick<Notification, "title" | "body" | "tag" | "urgency"> & { url?: string };

/** Sends one message to the given devices; a device the push service says is gone (404/410) is deleted. */
async function sendTo(ctx: Ctx, subs: PushSubscriptionRecord[], m: Message): Promise<FanOut> {
  const out: FanOut = { sent: 0, failed: 0, removed: 0 };
  const vapid = ctx.cfg.vapid ? await loadVapidKey(ctx.cfg.vapid).catch(() => null) : null;
  if (!vapid || subs.length === 0) {
    if (!vapid) ctx.deps.log({ event: "push", step: "send", outcome: "error", reason: "vapid_key" });
    return { ...out, failed: subs.length };
  }
  const payload = { v: 1, title: m.title, body: m.body, tag: m.tag, ...(m.url ? { url: m.url } : {}) };
  // A queued message with the same Topic replaces this one at the push service while the device is offline. Only
  // routine (normal-urgency) messages get one, and the tag is per kind: a message waiting on the owner is never
  // collapsed, by a routine message or by another urgent one.
  const topic = m.urgency === "normal" ? (await sha256b64url(m.tag)).slice(0, 32) : undefined;
  const nowS = Math.floor(ctx.deps.now() / 1000);
  const results = await Promise.all(
    subs.map((s) =>
      sendPush(ctx.deps.fetch, s, payload, { vapid, subject: ctx.cfg.origin, nowS, ttlS: PUSH_TTL_S, urgency: m.urgency, ...(topic ? { topic } : {}) }).catch(() => ({ ok: false as const, gone: false })),
    ),
  );
  for (const [i, r] of results.entries()) {
    if (r.ok) out.sent++;
    else {
      out.failed++;
      if (r.gone) {
        await ctx.state.deletePushSubscription(subs[i]!.id);
        out.removed++;
      }
    }
  }
  return out;
}

/** Sends a notification to every registered device. */
export async function notifyAll(ctx: Ctx, n: Notification): Promise<FanOut> {
  return sendTo(ctx, await ctx.state.listPushSubscriptions(), n);
}
