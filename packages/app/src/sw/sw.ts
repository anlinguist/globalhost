// The Ghost service worker (ADR-0030 §6): an offline copy of the shell, and the owner's push notifications (ADR-0031).
// It never caches /api or /oauth responses, so no owner data or factory text is stored on the device, and every factory
// read is live.
// BUILD_ID and SHELL are filled in by scripts/build-assets.mjs; a new build gets a new cache and drops the old one.

const sw = self as unknown as ServiceWorkerGlobalScope;

const BUILD_ID = "__GHOST_BUILD_ID__";
const SHELL: string[] = ["__GHOST_SHELL__"];
const CACHE = `ghost-shell-${BUILD_ID}`;

/** Paths that are never cached or answered from the cache. */
const isLive = (path: string) => path.startsWith("/api/") || path.startsWith("/oauth/") || path === "/sw.js";

sw.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      // credentials: the Access cookie must go with each request, or Access answers with its login redirect.
      await cache.addAll(SHELL.map((p) => new Request(p, { credentials: "same-origin", cache: "no-store" })));
      await sw.skipWaiting();
    })(),
  );
});

sw.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) if (key.startsWith("ghost-shell-") && key !== CACHE) await caches.delete(key);
      await sw.clients.claim();
    })(),
  );
});

sw.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== sw.location.origin || isLive(url.pathname)) return;
  if (req.mode === "navigate") {
    // Network first, so a new build and the Access check apply; the cached shell when offline.
    event.respondWith(
      (async () => {
        try {
          // Whatever the network says (including Access's login redirect) wins while online.
          return await fetch(req);
        } catch {
          return (await caches.match("/", { cacheName: CACHE })) ?? Response.error();
        }
      })(),
    );
    return;
  }
  if (!SHELL.includes(url.pathname)) return;
  // The shell's own files: from this build's cache, else the network.
  event.respondWith((async () => (await caches.match(url.pathname, { cacheName: CACHE })) ?? fetch(req))());
});

// ---- push notifications (ADR-0031) -------------------------------------------------------------------------------------
// The MCP Worker sends them (encrypted to this subscription, fixed templates filled with a repo name and a number); the
// app's Worker registered the subscription with it. Shown as sent, and a click opens only a github.com link or the app.
// Every push shows a notification: iOS revokes a subscription whose pushes stay silent.

/** A notification's link: a github.com URL as the MCP Worker builds them, else the app's inbox. */
const safeUrl = (u: unknown): string => (typeof u === "string" && /^https:\/\/github\.com\/[A-Za-z0-9._/-]{1,200}$/.test(u) ? u : "/#/inbox");
const str = (s: unknown, n: number, d: string): string => (typeof s === "string" && s.length > 0 ? s.slice(0, n) : d);

sw.addEventListener("push", (event) => {
  let d: Record<string, unknown> = {};
  try {
    const parsed: unknown = event.data ? event.data.json() : {};
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) d = parsed as Record<string, unknown>;
  } catch {
    d = {};
  }
  const opts: NotificationOptions & { renotify?: boolean } = { body: str(d.body, 300, ""), data: { url: safeUrl(d.url) }, icon: "/icon.svg" };
  const tag = str(d.tag, 200, "");
  // A newer notification of the same kind replaces the older one on the device, and still alerts.
  if (tag) {
    opts.tag = tag;
    opts.renotify = true;
  }
  event.waitUntil(
    Promise.all([
      sw.registration.showNotification(str(d.title, 120, "Ghost"), opts),
      // An open app refreshes its inbox count (app.ts); nothing from the push itself is passed on.
      sw.clients.matchAll({ type: "window" }).then((cs) => cs.forEach((c) => c.postMessage({ type: "ghost-push" }))),
    ]).then(() => undefined),
  );
});

sw.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data: unknown = event.notification.data;
  const url = safeUrl(typeof data === "object" && data !== null ? (data as { url?: unknown }).url : undefined);
  event.waitUntil(sw.clients.openWindow(url).then(() => undefined));
});
