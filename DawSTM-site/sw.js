// Prochain Arrêt service worker: keeps the app + timetable on the phone so it opens
// instantly and works without signal (live positions need a connection).
// Bump VERSION whenever you upload new files.
const VERSION = "pa-2026-12-14d";
// The timetable (about 8 MB) lives in its own cache so app updates don't download it again.
// Bump DATA only when the files in data/ are rebuilt (new GTFS).
const DATA = "data-2026-12-06";
const DATA_FILES = ["data/static.json", "data/timetable.bin", "data/model.json", "data/segtimes.bin", "data/motion.bin", "data/motion-net3.bin", "data/motion-road.bin"];
const SHELL = ["./", "index.html", "legal.html", "boot.js", "styles.css", "engine.js", "places.js", "app.js", "net-worker.js", "manifest.webmanifest",
  "icons/pa-icon-192.png", "icons/pa-apple-touch-icon.png", "icons/logo.svg", "icons/favicon-64.png",
  "https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.css", "https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.js"];
const TILES = "tiles-v1";   // map tiles survive app updates
const WALK = "walk-v1";     // the walking network (a few MB) too: downloaded once, replaced only when it changes
const SPOTS = "spots-v3";
const PLACES = "places-v1";  // the place list for the search (a few MB): downloaded once, replaced when its ?v= changes   // the motion network's per-line spot tables (data/loc/), kept as each line is first needed

self.addEventListener("install", (e) => {
  // cache: "reload" skips the phone's HTTP cache (GitHub Pages keeps files 10 min), so a new
  // version never gets saved with the previous version's files
  const fresh = (u) => new Request(u, { cache: "reload" });
  e.waitUntil(Promise.all([
    caches.open(VERSION).then((c) => c.addAll(SHELL.map(fresh))),
    caches.open(DATA).then(async (c) => {   // only the timetable files this phone doesn't have yet
      const missing = [];
      for (const u of DATA_FILES) if (!(await c.match(u))) missing.push(u);
      if (missing.length) await c.addAll(missing.map(fresh));
    }),
  ]).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys()
    .then((ks) => Promise.all(ks.filter((k) => ![VERSION, DATA, TILES, WALK, SPOTS, PLACES].includes(k)).map((k) => caches.delete(k))))   // also clears old DawSTM caches
    .then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.hostname === "api.stm.info") return;   // live data: always network
  if (url.hostname.endsWith("tile.openstreetmap.org") || url.hostname === "tiles.openfreemap.org") {
    // map: answer from cache instantly (works offline), refresh it in the background
    e.respondWith(caches.open(TILES).then(async (c) => {
      const hit = await c.match(e.request);
      const tile = /\.(pbf|png|mvt)$/.test(url.pathname);   // tiles don't change; style/font files might
      if (hit && tile) return hit;
      const net = fetch(e.request).then((r) => { if (r.ok) c.put(e.request, r.clone()); return r; });
      if (hit) { net.catch(() => {}); return hit; }
      return net;
    }));
    return;
  }
  if (url.pathname.endsWith("/data/walk.bin.gz")) {
    e.respondWith(caches.open(WALK).then(async (c) => {
      const hit = await c.match(e.request, { ignoreSearch: false });
      if (hit) return hit;
      const r = await fetch(e.request);
      if (r.ok) { for (const k of await c.keys()) await c.delete(k); await c.put(e.request, r.clone()); }
      return r;
    }));
    return;
  }
  if (url.pathname.endsWith("/data/places.json.gz") || url.pathname.endsWith("/data/addresses.json.gz")) {
    e.respondWith(caches.open(PLACES).then(async (c) => {
      const hit = await c.match(e.request, { ignoreSearch: false });
      if (hit) return hit;
      const r = await fetch(e.request);
      if (r.ok) {   // a new version of this file: drop the old one
        for (const k of await c.keys()) if (new URL(k.url).pathname === url.pathname) await c.delete(k);
        await c.put(e.request, r.clone());
      }
      return r;
    }));
    return;
  }
  if (url.pathname.includes("/data/loc/")) {
    e.respondWith(caches.open(SPOTS).then(async (c) => {
      const hit = await c.match(e.request);
      if (hit) return hit;
      const r = await fetch(e.request);
      if (r.ok) await c.put(e.request, r.clone());
      return r;
    }));
    return;
  }
  // app files: cache first (fast + offline), refreshed when VERSION changes
  e.respondWith(caches.match(e.request, { ignoreSearch: true }).then((hit) => hit || fetch(e.request)));
});
