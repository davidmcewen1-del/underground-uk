// Gig mode: when the Decks' "Save for offline" has kept a copy of something (the Decks page and
// its scripts, your crate, the covers), it's used whenever the internet is missing or too slow.
// Everything else on the site is left alone: this only steps in for what was saved.
const CACHE = "gig";
const WAIT_MS = 4000; // a slow venue Wi-Fi gets this long before the saved copy is used

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

function ours(req) {
  if (req.method !== "GET" || req.headers.has("range") || req.destination === "audio") return false;
  const u = new URL(req.url);
  if (u.origin === self.location.origin) return /\/(dj(\.html)?|set-data\.json|assets\/[^/]+)$/.test(u.pathname);
  return u.hostname.endsWith("bcbits.com") || /\/(set|lists|tracks)$/.test(u.pathname);
}

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (!ours(req)) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const same = new URL(req.url).origin === self.location.origin;
    const saved = await cache.match(req, { ignoreSearch: same, ignoreVary: true });
    if (!saved) return fetch(req);
    try {
      const fresh = await Promise.race([fetch(req),
        new Promise((_, fail) => setTimeout(() => fail(new Error("slow")), WAIT_MS))]);
      if (fresh.ok || fresh.type === "opaque") return fresh;
      return saved;
    } catch (err) {
      return saved;
    }
  })());
});
