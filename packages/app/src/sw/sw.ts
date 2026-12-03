// The G.Host service worker (ADR-0027 §6): an offline copy of the shell, nothing else. It never caches /api or
// /oauth responses, so no owner data or factory text is stored on the device, and every factory read is live.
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

// ---- notifications hook (ADR-0027 §7) ----------------------------------------------------------------------------------
// The notifications track adds its `push` and `notificationclick` listeners here, in this file, so they ship in the one
// service worker registered at scope "/". It serves its subscribe page from /notifications/ (public/notifications/,
// same CSP) and its endpoints under /api/push/ in the Worker. Nothing here handles push yet.
