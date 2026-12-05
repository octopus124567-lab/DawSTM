// DawSTM service worker: keeps the app + timetable on the phone so it opens
// instantly and works without signal (live positions need a connection).
// Bump VERSION whenever you upload new files.
const VERSION = "dawstm-2026-12-05b";
const SHELL = ["./", "index.html", "styles.css", "engine.js", "app.js", "manifest.webmanifest",
  "icons/icon-192.png", "icons/apple-touch-icon.png",
  "data/static.json", "data/timetable.bin", "data/model.json", "data/segtimes.bin",
  "https://unpkg.com/leaflet@1.9.4/dist/leaflet.css", "https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys()
    .then((ks) => Promise.all(ks.filter((k) => k.startsWith("dawstm-") && k !== VERSION).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.hostname === "api.stm.info") return;   // live data: always network
  if (url.hostname.endsWith("tile.openstreetmap.org")) {                     // map tiles: cache as you browse
    e.respondWith(caches.open("dawstm-tiles").then(async (c) => {
      const hit = await c.match(e.request);
      if (hit) return hit;
      const r = await fetch(e.request);
      if (r.ok) c.put(e.request, r.clone());
      return r;
    }));
    return;
  }
  // app files: cache first (fast + offline), refreshed when VERSION changes
  e.respondWith(caches.match(e.request, { ignoreSearch: true }).then((hit) => hit || fetch(e.request)));
});
