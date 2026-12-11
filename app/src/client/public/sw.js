/*
 * Graphview service worker: the installable app shell, cached so a phone can open the app offline.
 * Live state stays on the server: /api/* (including the run SSE stream) is never cached.
 * Push and notification actions are handled by the push transport's later additions here.
 */
const CACHE = "gv-1";
const SHELL = [
  "/",
  "/index.html",
  "/manifest.webmanifest",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/apple-touch-icon.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await cache.addAll(SHELL);
    // The built index references hashed JS/CSS: cache them too, so an offline reload does not
    // depend on the browser HTTP cache (which may be disabled or evicted).
    try {
      const html = await (await fetch("/index.html")).text();
      const assets = [...new Set([...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]))];
      await Promise.allSettled(assets.map((asset) => cache.add(asset)));
    } catch { /* no built index (dev): the runtime cache handles assets */ }
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) if (key !== CACHE) await caches.delete(key);
    await self.clients.claim();
  })());
});

// A new worker waits until the page asks for it (a user tapping "New version - reload").
self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") void self.skipWaiting();
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // Never cache API responses or the run's event stream.
  if (url.pathname.startsWith("/api/") || (req.headers.get("accept") || "").includes("text/event-stream")) return;

  if (req.mode === "navigate") {
    // Network-first: a fresh shell when online, the cached one when offline.
    event.respondWith((async () => {
      try {
        const fresh = await fetch(req);
        if (fresh.ok) {
          const cache = await caches.open(CACHE);
          await cache.put("/index.html", fresh.clone());
        }
        return fresh;
      } catch {
        return (await caches.match("/index.html")) || Response.error();
      }
    })());
    return;
  }

  // Hashed assets: cache-first. The manifest revalidates so an install prompt sees a new version.
  event.respondWith((async () => {
    if (url.pathname === "/manifest.webmanifest") {
      try {
        const fresh = await fetch(req);
        if (fresh.ok) {
          const cache = await caches.open(CACHE);
          await cache.put(req, fresh.clone());
        }
        return fresh;
      } catch {
        return (await caches.match(req)) || Response.error();
      }
    }
    const hit = await caches.match(req);
    if (hit) return hit;
    const fresh = await fetch(req);
    if (fresh.ok) {
      const cache = await caches.open(CACHE);
      await cache.put(req, fresh.clone());
    }
    return fresh;
  })());
});
