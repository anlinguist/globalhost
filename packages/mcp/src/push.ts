// Push notifications to the owner's phone (ADR-0027): the installable page at /app/ where the owner registers a device
// with their passkey, its manifest and service worker, and the fan-out that sends one notification to every device.
//
//   GET  /app/                      the page (installable: manifest + service worker, scope /app/ only)
//   GET  /app/manifest.webmanifest, /app/sw.js, /app/icon.svg
//   POST /app/push/options          a WebAuthn challenge bound to this browser's push subscription
//   POST /app/push/register         the passkey assertion + the subscription: stored, then a test notification
//   POST /app/push/unregister       forget one subscription by endpoint (no passkey: it only removes)
//   POST /admin/push-clear          Bearer ADMIN_SECRET: forget every subscription
//
// The page is on this server's origin, so the passkey is the server's own (RP ID mcp.globalhost.ai) and no related-
// origins file is needed. Its service worker is scoped to /app/, so it never sees /mcp, the OAuth pages or the ship
// and share endpoints. ship.globalhost.ai is untouched (ADR-0025 §4).
import { generateAuthenticationOptions } from "@simplewebauthn/server";
import { z } from "zod";
import type { Notification } from "@globalhost/core";
import {
  AssertionSchema,
  countFailure,
  failuresExhausted,
  rateLimited,
  sameOrigin,
  takeChallengeFor,
  tooMany,
  verifyOwnerPasskey,
  type Ctx,
} from "./oauth.js";
import { page } from "./pages.js";
import type { PushSubscriptionRecord } from "./state.js";
import { constantTimeEqual, fromB64url, json, readBody, sha256b64url } from "./util.js";
import { isAllowedPushEndpoint, isUncompressedP256, loadVapidKey, sendPush } from "./webpush.js";

const MAX_JSON = 32 * 1024;
/** How long a push service keeps an undelivered notification. */
export const PUSH_TTL_S = 24 * 3600;

// ---- the installable page ----------------------------------------------------------------------------------

const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" role="img" aria-label="G.Host"><rect width="100" height="100" rx="22" fill="#14161F"/><path fill="#F3F1EC" fill-rule="evenodd" transform="translate(50 52) scale(.72) translate(-50 -55)" d="M50 16 C61 16 70 25 70 36 C70 52 76 68 84 86 C78 83 74 93 66 92 C60 91 56 85 50 87 C44 85 40 91 34 92 C26 93 22 83 16 86 C24 68 30 52 30 36 C30 25 39 16 50 16 Z M39.4 38a3.6 5.2 0 1 0 7.2 0a3.6 5.2 0 1 0 -7.2 0Z M53.4 38a3.6 5.2 0 1 0 7.2 0a3.6 5.2 0 1 0 -7.2 0Z"/></svg>`;

export const MANIFEST = {
  name: "G.Host",
  short_name: "G.Host",
  id: "/app/",
  start_url: "/app/",
  scope: "/app/",
  display: "standalone",
  background_color: "#14161F",
  theme_color: "#14161F",
  icons: [{ src: "/app/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" }],
};

/**
 * The service worker. It shows exactly what the server sent (title, body: fixed templates filled with a repo name and
 * a number) and opens only a github.com link, or this page. Every push shows a notification (iOS revokes a
 * subscription whose pushes stay silent). It has no fetch handler: it never sees a request.
 */
export const SERVICE_WORKER = `"use strict";
const safeUrl=(u)=>typeof u==="string"&&/^https:\\/\\/github\\.com\\/[A-Za-z0-9._\\/-]{1,200}$/.test(u)?u:"/app/";
const str=(s,n,d)=>typeof s==="string"&&s.length>0?s.slice(0,n):d;
self.addEventListener("install",()=>self.skipWaiting());
self.addEventListener("activate",(e)=>e.waitUntil(self.clients.claim()));
self.addEventListener("push",(e)=>{
  let d={};
  try{d=e.data?e.data.json():{}}catch(_){d={}}
  const opts={body:str(d.body,300,""),data:{url:safeUrl(d.url)}};
  const tag=str(d.tag,200,"");
  if(tag){opts.tag=tag;opts.renotify=true}
  e.waitUntil(self.registration.showNotification(str(d.title,120,"G.Host"),opts));
});
self.addEventListener("notificationclick",(e)=>{
  e.notification.close();
  const d=e.notification.data||{};
  e.waitUntil(self.clients.openWindow(safeUrl(d.url)));
});
`;

const PAGE_SCRIPT = `
const $=(id)=>document.getElementById(id);
const data=JSON.parse($("data").textContent);
const msg=(t)=>{$("msg").textContent=t};
const show=(id,on)=>{$(id).hidden=!on};
const b2u=(b)=>{const a=new Uint8Array(b);let s="";for(const x of a)s+=String.fromCharCode(x);return btoa(s).replace(/\\+/g,"-").replace(/\\//g,"_").replace(/=+$/,"")};
const u2b=(s)=>{s=s.replace(/-/g,"+").replace(/_/g,"/");while(s.length%4)s+="=";const r=atob(s),a=new Uint8Array(r.length);for(let i=0;i<r.length;i++)a[i]=r.charCodeAt(i);return a.buffer};
const same=(a,b)=>{a=new Uint8Array(a);b=new Uint8Array(b);return a.length===b.length&&a.every((x,i)=>x===b[i])};
async function postJ(path,body){const r=await fetch(path,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body),credentials:"same-origin"});const j=await r.json().catch(()=>({}));return {ok:r.ok,j}}
const subJson=(s)=>{const j=s.toJSON();return {endpoint:j.endpoint,keys:{p256dh:j.keys.p256dh,auth:j.keys.auth}}};
let sub=null,pending=null;
async function init(){
  if(!data.enabled){msg("Push notifications aren't turned on on the server yet.");return}
  if(!("serviceWorker" in navigator)||!("PushManager" in window)||!("Notification" in window)){
    msg("This browser can't get notifications here. On iPhone: Share, then Add to Home Screen, then open G.Host from the home screen.");return}
  const reg=await navigator.serviceWorker.register("/app/sw.js",{scope:"/app/"});
  sub=await reg.pushManager.getSubscription();
  show("on",true);show("off",!!sub);
  msg(sub?"This device is subscribed. Turn on again to re-register it.":"");
}
$("on").addEventListener("click",async()=>{
  try{
    if(await Notification.requestPermission()!=="granted"){msg("Notifications are blocked for this app. Allow them in Settings, then try again.");return}
    const reg=await navigator.serviceWorker.ready;
    const key=u2b(data.vapidPublicKey);
    let s=await reg.pushManager.getSubscription();
    if(s&&s.options&&s.options.applicationServerKey&&!same(s.options.applicationServerKey,key)){await s.unsubscribe();s=null}
    sub=s||await reg.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:key});
    const o=await postJ("/app/push/options",{subscription:subJson(sub)});
    if(!o.ok){msg(o.j.message||"Refused.");return}
    pending=o.j.options;show("confirm",true);msg("Now confirm with your passkey.");
  }catch(e){msg("Couldn't turn on notifications: "+e.name)}
});
$("confirm").addEventListener("click",async()=>{
  if(!pending||!sub)return;
  msg("Waiting for your passkey…");
  try{
    const o=pending;pending=null;show("confirm",false);
    const cred=await navigator.credentials.get({publicKey:{challenge:u2b(o.challenge),rpId:o.rpId,timeout:o.timeout,userVerification:"required"}});
    const r=cred.response;
    const res=await postJ("/app/push/register",{subscription:subJson(sub),response:{id:cred.id,rawId:b2u(cred.rawId),type:cred.type,clientExtensionResults:{},
      authenticatorAttachment:cred.authenticatorAttachment||undefined,
      response:{clientDataJSON:b2u(r.clientDataJSON),authenticatorData:b2u(r.authenticatorData),signature:b2u(r.signature),userHandle:r.userHandle?b2u(r.userHandle):undefined}}});
    msg(res.j.message||(res.ok?"Done.":"Refused."));show("off",res.ok);
  }catch(e){msg("Passkey check didn't complete: "+e.name)}
});
$("off").addEventListener("click",async()=>{
  try{
    if(sub){await postJ("/app/push/unregister",{endpoint:sub.endpoint});await sub.unsubscribe();sub=null}
    show("off",false);msg("Notifications are off on this device.");
  }catch(e){msg("Couldn't turn notifications off: "+e.name)}
});
init().catch((e)=>msg("Couldn't start: "+e.name));
`;

export async function appPage(ctx: Ctx): Promise<Response> {
  let vapidPublicKey: string | null = null;
  if (ctx.cfg.pushEnabled && ctx.cfg.vapid) vapidPublicKey = (await loadVapidKey(ctx.cfg.vapid).catch(() => null))?.publicKey ?? null;
  return page({
    title: "G.Host notifications",
    head: `<link rel="manifest" href="/app/manifest.webmanifest"><link rel="icon" href="/app/icon.svg" type="image/svg+xml"><meta name="theme-color" content="#14161F"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="G.Host">`,
    cspExtra: "worker-src 'self'; manifest-src 'self'; img-src 'self'",
    data: { enabled: vapidPublicKey !== null, vapidPublicKey },
    script: PAGE_SCRIPT,
    body: `<h1>G.Host notifications</h1>
<p>Get a notification on this device when a plan is ready, a factory PR opens or gets a new preview, a review is posted, or a run fails.
Notifications carry only a product name, a number and a link to GitHub.</p>
<p class="muted">On iPhone, add this page to the home screen first (Share, then Add to Home Screen) and open it from there.</p>
<p><button id="on" hidden>Turn on notifications</button> <button id="confirm" hidden>Confirm with passkey</button>
<button id="off" class="secondary" hidden>Turn off on this device</button></p>
<p id="msg" role="status"></p>`,
  });
}

const staticHeaders = (type: string, extra: Record<string, string> = {}) => ({
  "content-type": type,
  "cache-control": "no-cache",
  "x-content-type-options": "nosniff",
  ...extra,
});

export function appManifest(): Response {
  return new Response(JSON.stringify(MANIFEST), { headers: staticHeaders("application/manifest+json") });
}

export function appServiceWorker(): Response {
  // No Service-Worker-Allowed header: the worker can never claim a scope wider than /app/.
  return new Response(SERVICE_WORKER, { headers: staticHeaders("text/javascript; charset=utf-8", { "content-security-policy": "default-src 'none'" }) });
}

export function appIcon(): Response {
  return new Response(ICON_SVG, { headers: staticHeaders("image/svg+xml", { "content-security-policy": "default-src 'none'" }) });
}

// ---- registering a device ----------------------------------------------------------------------------------

const b64 = (len: number) => z.string().regex(new RegExp(`^[A-Za-z0-9_-]{${len}}=*$`)).transform((s) => s.replace(/=+$/, ""));

/** The browser's PushSubscription.toJSON(), narrowed: a known push service, a 65-byte P-256 key, a 16-byte secret. */
export const SubscriptionSchema = z.strictObject({
  endpoint: z.string().max(1000).refine(isAllowedPushEndpoint, "not a known push service"),
  keys: z.strictObject({ p256dh: b64(87), auth: b64(22) }),
});
type Subscription = z.infer<typeof SubscriptionSchema>;

/** What a push challenge is bound to: exactly this subscription. */
const bindingFor = (s: Subscription) => sha256b64url(`globalhost-push:v1\n${s.endpoint}\n${s.keys.p256dh}\n${s.keys.auth}`);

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

/** The common gate for the registration POSTs: on, not rate-limited, same origin. */
async function gate(ctx: Ctx, req: Request, step: string): Promise<Response | undefined> {
  if (await rateLimited(ctx, req, "push")) return tooMany();
  if (!sameOrigin(ctx, req)) {
    ctx.deps.log({ event: "push", step, outcome: "refused", reason: "cross_origin" });
    return json({ message: "Refused." }, 403);
  }
  if (!ctx.cfg.pushEnabled) {
    ctx.deps.log({ event: "push", step, outcome: "refused", reason: "disabled" });
    return json({ message: "Push notifications aren't turned on on the server." }, 503);
  }
  return undefined;
}

export async function pushOptions(ctx: Ctx, req: Request): Promise<Response> {
  const stop = await gate(ctx, req, "options");
  if (stop) return stop;
  const body = z.strictObject({ subscription: SubscriptionSchema }).safeParse(await readJson(req));
  if (!body.success) {
    ctx.deps.log({ event: "push", step: "options", outcome: "refused", reason: "bad_body" });
    return json({ message: "That isn't a push subscription this server accepts." }, 400);
  }
  const passkeys = await ctx.state.listPasskeys();
  if (passkeys.length === 0) return json({ message: "Register the owner's passkey at /setup first." }, 409);
  const options = await generateAuthenticationOptions({
    rpID: ctx.cfg.rpId,
    userVerification: "required",
    timeout: 120_000,
    // No allowCredentials: this endpoint needs no sign-in, so it must not hand out the owner's credential IDs. The
    // browser offers the owner's discoverable passkey (setup registers it with residentKey "required").
  });
  await ctx.state.putChallenge(options.challenge, "push", await bindingFor(body.data.subscription));
  return json({ options: { challenge: options.challenge, rpId: options.rpId, timeout: options.timeout } });
}

export async function pushRegister(ctx: Ctx, req: Request): Promise<Response> {
  const stop = await gate(ctx, req, "register");
  if (stop) return stop;
  const refused = (reason: string, message: string, status = 400) => {
    ctx.deps.log({ event: "push", step: "register", outcome: "refused", reason });
    return json({ message }, status);
  };
  const body = z.strictObject({ subscription: SubscriptionSchema, response: AssertionSchema }).safeParse(await readJson(req));
  if (!body.success) return refused("bad_body", "A push subscription and a passkey response are required.");
  const sub = body.data.subscription;
  // The challenge is single use and bound to exactly this subscription: an assertion made for another device's
  // subscription (or a swapped endpoint or key) finds no challenge.
  const challenge = await takeChallengeFor(ctx, body.data.response.response.clientDataJSON, "push", await bindingFor(sub));
  if (!challenge) return refused("bad_challenge", "This passkey request expired or was already used. Turn on again.");
  const checked = await verifyOwnerPasskey(ctx, body.data.response, challenge);
  if (checked !== "ok") return refused(checked, "The passkey check failed.", 403);
  if (!(await validPoint(sub.keys.p256dh))) return refused("bad_key", "That push subscription's key isn't valid.");

  const record: PushSubscriptionRecord = {
    id: await sha256b64url(sub.endpoint),
    endpoint: sub.endpoint,
    p256dh: sub.keys.p256dh,
    auth: sub.keys.auth,
    createdAt: Math.floor(ctx.deps.now() / 1000),
  };
  await ctx.state.putPushSubscription(record);
  const test = await sendTo(ctx, [record], {
    title: "Notifications are on",
    body: "G.Host will tell you here when a plan, a PR, a review or a failure needs you.",
    tag: "globalhost-test",
    urgency: "normal",
  });
  ctx.deps.log({ event: "push", step: "register", outcome: "ok", reason: test.sent === 1 ? "test_sent" : "test_failed" });
  return json({
    message: test.sent === 1 ? "This device will get notifications. A test notification is on its way." : "Registered, but the test notification couldn't be sent. Try turning on again.",
  });
}

export async function pushUnregister(ctx: Ctx, req: Request): Promise<Response> {
  if (await rateLimited(ctx, req, "push")) return tooMany();
  if (!sameOrigin(ctx, req)) return json({ message: "Refused." }, 403);
  const body = z.strictObject({ endpoint: z.string().max(1000) }).safeParse(await readJson(req));
  // The same answer whether or not it was registered: this endpoint is no oracle.
  if (body.success) await ctx.state.deletePushSubscription(await sha256b64url(body.data.endpoint));
  ctx.deps.log({ event: "push", step: "unregister", outcome: "ok" });
  return json({ message: "Notifications are off on this device." });
}

/** Bearer ADMIN_SECRET: forget every device (ADR-0027's switch for a lost phone). Failed secrets count per IP. */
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
