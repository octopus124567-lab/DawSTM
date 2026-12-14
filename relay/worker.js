// Prochain Arrêt relay: a Cloudflare Worker that fetches the STM live feeds with ONE key
// (stored as the secret STM_KEY, never sent to phones) and hands the same bytes to every user.
//
//   GET /vehicles  -> GTFS-realtime vehicle positions   (shared copy kept until STM publishes the next one,
//                     ~every 20 s; fetched again right after, so phones timed to it get positions while fresh)
//                     header X-Next-Feed: seconds until STM's next copy is due, so a phone just opened checks on time
//                     ?after=<feed timestamp>&wait=<s, max 16>: if the copy here is no newer than `after`, hold the
//                     request until STM publishes the next one (checking STM every 2 s for everyone waiting), so the
//                     app gets each copy within ~2 s of it coming out, with one request per copy
//   GET /recent    -> each bus's last few reports (JSON), so the app's motion model has a history from the start
//   GET /trips     -> GTFS-realtime trip updates         (shared copy kept 60 s)
//   GET /alerts    -> STM service-status messages (i3)   (shared copy kept 120 s)
//   GET /geocode?q=…&lang=fr|en -> address search (Photon, OpenStreetMap data), answers kept 1 day.
//                  The geocoder sees only the text typed, never the user's internet address.
//
// However many people use the app, STM sees at most a few requests a minute from each
// Cloudflare location. If STM is briefly down, the last good copy (up to 10 min old) is served.

const FEEDS = {
  "/vehicles": { url: "https://api.stm.info/pub/od/gtfs-rt/ic/v2/vehiclePositions", ttl: 15, type: "application/x-protobuf", sync: true },
  "/trips": { url: "https://api.stm.info/pub/od/gtfs-rt/ic/v2/tripUpdates", ttl: 60, type: "application/x-protobuf" },
  "/alerts": { url: "https://api.stm.info/pub/od/i3/v2/messages/etatservice", ttl: 120, type: "application/json" },
};
const STALE_OK = 600;   // seconds an old copy may stand in while STM is failing

// shared copies live in this Worker instance's memory; `pending` makes simultaneous
// requests wait for one STM fetch instead of each starting their own
const copies = new Map();    // path -> { body, status, at }
const pending = new Map();   // path -> Promise

// per-address limit: the app makes ~4 requests a minute; 120 a minute per IP address (phones on one
// mobile network or Wi-Fi can share an address) is far above
// normal use but stops one client from eating the daily quota. (Kept per Worker instance, in memory:
// a best-effort guard, nothing is stored.)
const LIMIT = 120, WINDOW_MS = 60000;
const hits = new Map();      // ip -> { n, start }
function limited(ip) {
  const t = Date.now();
  if (hits.size > 5000) for (const [k, v] of hits) if (t - v.start > WINDOW_MS) hits.delete(k);
  let h = hits.get(ip);
  if (!h || t - h.start > WINDOW_MS) { h = { n: 0, start: t }; hits.set(ip, h); }
  return ++h.n > LIMIT;
}
const SAFE = { "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
  "Cross-Origin-Resource-Policy": "cross-origin" };

// address search: forwarded to the public Photon geocoder, limited to the Montréal region.
// Nothing about the person is logged or stored; identical searches are answered from memory.
const GEO_URL = "https://photon.komoot.io/api/";
const geoCache = new Map();   // key -> { body, at }
const GEO_TTL = 86400000;
async function geocode(url) {
  const q = (url.searchParams.get("q") || "").replace(/\s+/g, " ").trim().slice(0, 120);
  const lang = url.searchParams.get("lang") === "fr" ? "fr" : "en";
  if (q.length < 2) return { status: 400, body: '{"features":[]}' };
  const key = lang + "|" + q.toLowerCase();
  const hit = geoCache.get(key);
  if (hit && Date.now() - hit.at < GEO_TTL) return { status: 200, body: hit.body };
  const u = `${GEO_URL}?q=${encodeURIComponent(q)}&lang=${lang}&limit=10&lat=45.51&lon=-73.6&bbox=-74.4,45.2,-73.2,45.9`;
  const ask = () => fetch(u, { headers: { "User-Agent": "ProchainArret-relay/1.0 (+https://github.com/octopus124567-lab/DawSTM)" } });
  let r = await ask().catch(() => null);
  if (!r || !r.ok) {   // the public geocoder often fails one request in a few: try once more before giving up
    await new Promise((res) => setTimeout(res, 350));
    r = await ask().catch(() => null);
  }
  if (!r || !r.ok) return { status: 502, body: '{"features":[]}' };
  const j = await r.json();
  // keep only what the app shows (name, address parts, coordinates)
  const keep = ["name", "housenumber", "street", "postcode", "city", "district", "locality", "state", "type"];
  const body = JSON.stringify({ features: (j.features || []).map((f) => ({ geometry: f.geometry,
    properties: Object.fromEntries(keep.filter((k) => f.properties && f.properties[k] != null).map((k) => [k, f.properties[k]])) })) });
  if (geoCache.size > 3000) geoCache.clear();
  geoCache.set(key, { body, at: Date.now() });
  return { status: 200, body };
}

function allowedOrigin(req, env) {
  const origin = req.headers.get("Origin") || "";
  const list = (env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  return list.includes(origin) ? origin : null;
}

// When STM publishes: the GTFS-realtime header's timestamp (s), or 0 if it can't be read.
function feedTime(body) {
  const b = new Uint8Array(body);
  let p = 0;
  const varint = () => { let r = 0, m = 1, c; do { c = b[p++]; r += (c & 127) * m; m *= 128; } while (c & 128 && p < b.length); return r; };
  try {
    while (p < b.length) {
      const tag = varint(), f = Math.floor(tag / 8), wt = tag & 7;
      if (wt !== 2) return 0;
      const n = varint(), end = p + n;
      if (f !== 1) { p = end; continue; }                // FeedMessage.header
      while (p < end) {
        const t2 = varint();
        if ((t2 & 7) === 0) { const v = varint(); if (t2 >> 3 === 3) return v; }   // FeedHeader.timestamp
        else if ((t2 & 7) === 2) { const n2 = varint(); p += n2; }
        else return 0;
      }
      return 0;
    }
  } catch (e) { /* unreadable: fall back to the fixed ttl */ }
  return 0;
}
// STM's rhythm, learned from when each new copy was first fetched. Measured: a new copy every ~22 s, each a
// little later after its own timestamp (from ~2 s up to ~11-12 s), then one comes ~11 s after the last and the
// delay starts over (every 5-6 copies). So the next copy is expected 22 s after the last, or, when the delay is
// near its top, as early as "timestamp + 20 s + the smallest delay seen".
const rhythm = { ts: 0, seen: 0, gaps: [], lags: [], steps: [] };
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
function learn(ts) {
  if (!ts || ts <= rhythm.ts) return;
  const t = Date.now() / 1000;
  if (rhythm.ts && ts - rhythm.ts <= 30) { rhythm.gaps.push(t - rhythm.seen); rhythm.steps.push(ts - rhythm.ts); }
  rhythm.lags.push(t - ts);
  for (const a of [rhythm.gaps, rhythm.steps, rhythm.lags]) if (a.length > 15) a.shift();
  rhythm.ts = ts; rhythm.seen = t;
}
function period() { return Math.min(40, Math.max(10, rhythm.gaps.length ? median(rhythm.gaps) : 20)); }
// when (s) the next copy is due, or 0 while the rhythm isn't known yet
function due() {
  if (rhythm.gaps.length < 2) return 0;
  const p = period(), regular = rhythm.seen + p, L = rhythm.lags;
  if (L.length < 6) return regular;
  const lo = Math.min(...L), hi = Math.max(...L), step = median(rhythm.steps) || 20;
  return L[L.length - 1] >= hi - 3 ? Math.min(regular, rhythm.ts + step + lo) : regular;
}
// seconds until the next copy is due, or null while the rhythm isn't known yet
function nextIn() {
  const d0 = due();
  if (!d0) return null;
  let d = d0 - Date.now() / 1000;
  while (d < -3) d += period();
  return Math.round(Math.max(0, d) * 10) / 10;
}
// each bus's last 6 reports, from the copies this Worker has fetched: vehicle id -> [[ts, lat, lon, speed, trip], ...]
const recent = new Map();
function remember(body) {
  const b = new Uint8Array(body), dv = new DataView(body), td = new TextDecoder();
  const varint = (p) => { let r = 0, m = 1, c; do { c = b[p++]; r += (c & 127) * m; m *= 128; } while (c & 128); return [r, p]; };
  const each = (p, end, cb) => {
    while (p < end) {
      let tag; [tag, p] = varint(p);
      const f = Math.floor(tag / 8), wt = tag & 7;
      if (wt === 0) { let v; [v, p] = varint(p); cb(f, v); }
      else if (wt === 2) { let n; [n, p] = varint(p); cb(f, p, p + n); p += n; }
      else if (wt === 5) { cb(f, p); p += 4; }
      else if (wt === 1) { cb(f, p); p += 8; }
      else return;
    }
  };
  const now = Date.now() / 1000;
  try {
    each(0, b.length, (f, a, z) => {
      if (f !== 2) return;                                     // FeedMessage.entity
      let eid = "", id = "", trip = "", lat = 0, lon = 0, spd = 0, ts = 0, ok = false;
      each(a, z, (f2, a2, z2) => {
        if (f2 === 1) eid = td.decode(b.subarray(a2, z2));
        if (f2 !== 4) return;                                  // FeedEntity.vehicle
        ok = true;
        each(a2, z2, (f3, a3, z3) => {
          if (f3 === 1) each(a3, z3, (f4, a4, z4) => { if (f4 === 1) trip = td.decode(b.subarray(a4, z4)); });
          else if (f3 === 2) each(a3, z3, (f4, a4) => {
            if (f4 === 1) lat = dv.getFloat32(a4, true); else if (f4 === 2) lon = dv.getFloat32(a4, true); else if (f4 === 5) spd = dv.getFloat32(a4, true);
          });
          else if (f3 === 5) ts = a3;
          else if (f3 === 8) each(a3, z3, (f4, a4, z4) => { if (f4 === 1) id = td.decode(b.subarray(a4, z4)); });
        });
      });
      id = id || eid;
      if (!ok || !id || !trip || !ts) return;
      const h = recent.get(id) || [];
      if (h.length && h[h.length - 1][0] >= ts) return;
      h.push([ts, Math.round(lat * 1e5) / 1e5, Math.round(lon * 1e5) / 1e5, Math.round(spd * 10) / 10, trip]);
      if (h.length > 6) h.shift();   // the motion network uses up to 6 earlier reports
      recent.set(id, h);
    });
  } catch (e) { return; }
  for (const [id, h] of recent) if (now - h[h.length - 1][0] > 600) recent.delete(id);
}
// is this copy still the newest STM can give?
function current(have, feed) {
  const age = (Date.now() - have.at) / 1000;
  if (!have.ok) return age < 10;
  if (!feed.sync || !have.ts) return age < feed.ttl;
  if (age < 2) return true;     // just fetched: never ask STM more than once every 2 s
  if (age > 30) return false;
  if (have.ts < rhythm.ts) return false;
  return Date.now() / 1000 < (due() || rhythm.seen + period()) - 3;   // from a few seconds before the next is due, look again (a
  // check that is never early would not notice the copies drifting earlier)
}

async function refresh(path, feed, env) {
  const r = await fetch(feed.url, { headers: { apiKey: env.STM_KEY }, cf: { cacheTtl: 0 } });
  const body = await r.arrayBuffer();
  const copy = { body, status: r.status, at: Date.now(), ts: r.ok && feed.sync ? feedTime(body) : 0 };
  if (copy.ts && copy.ts > rhythm.ts) { learn(copy.ts); remember(body); }
  // keep the last GOOD copy for outages; remember errors only briefly
  if (r.ok || !copies.get(path)?.ok) copies.set(path, { ...copy, ok: r.ok });
  return { ...copy, ok: r.ok };
}

async function getFeed(path, feed, env, eager = false) {
  const have = copies.get(path);
  const age = have ? (Date.now() - have.at) / 1000 : Infinity;
  if (have && (eager ? age < 2 : current(have, feed))) return { ...have, age };
  if (!pending.has(path)) {
    pending.set(path, refresh(path, feed, env).finally(() => pending.delete(path)));
  }
  try {
    const fresh = await pending.get(path);
    if (fresh.ok || !have?.ok || age > STALE_OK) return { ...fresh, age: 0 };
    return { ...have, age, stale: true };        // STM error: fall back to the last good copy
  } catch (e) {
    if (have?.ok && age < STALE_OK) return { ...have, age, stale: true };
    throw e;
  }
}

export default {
  async fetch(req, env) {
    const origin = allowedOrigin(req, env);
    const cors = { ...SAFE, ...(origin ? { "Access-Control-Allow-Origin": origin, "Vary": "Origin",
      "Access-Control-Expose-Headers": "X-Feed-Age, X-Next-Feed" } : {}) };
    if (req.method === "OPTIONS") {
      return new Response(null, { status: origin ? 204 : 403, headers: { ...cors,
        "Access-Control-Allow-Methods": "GET", "Access-Control-Max-Age": "86400" } });
    }
    const path = new URL(req.url).pathname;
    if (path === "/" || path === "/health") {
      return new Response("Prochain Arrêt relay is running.\n", { headers: { "content-type": "text/plain; charset=utf-8", ...cors } });
    }
    if (path === "/geocode") {
      if (req.method !== "GET") return new Response("Method not allowed\n", { status: 405, headers: cors });
      if (!origin) return new Response("Forbidden\n", { status: 403, headers: SAFE });
      if (limited(req.headers.get("CF-Connecting-IP") || "?")) {
        return new Response("Too many requests\n", { status: 429, headers: { ...cors, "Retry-After": "30" } });
      }
      try {
        const g = await geocode(new URL(req.url));
        return new Response(g.body, { status: g.status, headers: { ...cors, "content-type": "application/json; charset=utf-8",
          "cache-control": "private, max-age=3600" } });
      } catch (e) {
        return new Response('{"features":[]}', { status: 502, headers: { ...cors, "content-type": "application/json" } });
      }
    }
    if (path === "/recent") {
      if (!origin) return new Response("Forbidden\n", { status: 403, headers: SAFE });
      if (limited(req.headers.get("CF-Connecting-IP") || "?")) {
        return new Response("Too many requests\n", { status: 429, headers: { ...cors, "Retry-After": "30" } });
      }
      return new Response(JSON.stringify({ t: Math.round(Date.now() / 1000), v: Object.fromEntries(recent) }),
        { headers: { ...cors, "content-type": "application/json", "cache-control": "no-store" } });
    }
    const feed = FEEDS[path];
    if (!feed) return new Response("Not found\n", { status: 404, headers: cors });
    if (req.method !== "GET") return new Response("Method not allowed\n", { status: 405, headers: cors });
    // only the app's own pages may use the relay (stops other sites borrowing it)
    if (!origin) return new Response("Forbidden\n", { status: 403, headers: SAFE });
    if (limited(req.headers.get("CF-Connecting-IP") || "?")) {
      return new Response("Too many requests\n", { status: 429, headers: { ...cors, "Retry-After": "30" } });
    }
    if (!env.STM_KEY) return new Response("Relay has no STM key configured\n", { status: 503, headers: cors });
    try {
      let f = await getFeed(path, feed, env);
      const q = new URL(req.url).searchParams, after = Number(q.get("after")) || 0, wait = Math.min(16, Number(q.get("wait")) || 0);
      if (feed.sync && after && wait) {
        const end = Date.now() + wait * 1000;
        while ((f.ts || 0) <= after && Date.now() < end) {
          const age = Date.now() - (copies.get(path)?.at || 0);
          await new Promise((r) => setTimeout(r, Math.max(50, Math.min(2000 - age, end - Date.now()))));
          if (Date.now() >= end) break;
          f = await getFeed(path, feed, env, true);
        }
      }
      return new Response(f.body, { status: f.status, headers: { ...cors,
        "content-type": feed.type, "cache-control": "no-store", "X-Feed-Age": String(Math.round(f.age)),
        ...(feed.sync && nextIn() != null ? { "X-Next-Feed": String(nextIn()) } : {}) } });
    } catch (e) {
      return new Response("STM feed unreachable\n", { status: 502, headers: cors });
    }
  },
};
