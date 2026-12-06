// Prochain Arrêt relay: a Cloudflare Worker that fetches the STM live feeds with ONE key
// (stored as the secret STM_KEY, never sent to phones) and hands the same bytes to every user.
//
//   GET /vehicles  -> GTFS-realtime vehicle positions   (shared copy kept 15 s)
//   GET /trips     -> GTFS-realtime trip updates         (shared copy kept 60 s)
//   GET /alerts    -> STM service-status messages (i3)   (shared copy kept 120 s)
//   GET /geocode?q=…&lang=fr|en -> address search (Photon, OpenStreetMap data), answers kept 1 day.
//                  The geocoder sees only the text typed, never the user's internet address.
//
// However many people use the app, STM sees at most a few requests a minute from each
// Cloudflare location. If STM is briefly down, the last good copy (up to 10 min old) is served.

const FEEDS = {
  "/vehicles": { url: "https://api.stm.info/pub/od/gtfs-rt/ic/v2/vehiclePositions", ttl: 15, type: "application/x-protobuf" },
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
  const u = `${GEO_URL}?q=${encodeURIComponent(q)}&lang=${lang}&limit=7&lat=45.51&lon=-73.6&bbox=-74.4,45.2,-73.2,45.9`;
  const r = await fetch(u, { headers: { "User-Agent": "ProchainArret-relay/1.0 (+https://github.com/octopus124567-lab/DawSTM)" } });
  if (!r.ok) return { status: 502, body: '{"features":[]}' };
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

async function refresh(path, feed, env) {
  const r = await fetch(feed.url, { headers: { apiKey: env.STM_KEY }, cf: { cacheTtl: 0 } });
  const body = await r.arrayBuffer();
  const copy = { body, status: r.status, at: Date.now() };
  // keep the last GOOD copy for outages; remember errors only briefly
  if (r.ok || !copies.get(path)?.ok) copies.set(path, { ...copy, ok: r.ok });
  return { ...copy, ok: r.ok };
}

async function getFeed(path, feed, env) {
  const have = copies.get(path);
  const age = have ? (Date.now() - have.at) / 1000 : Infinity;
  if (have && age < (have.ok ? feed.ttl : 10)) return { ...have, age };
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
      "Access-Control-Expose-Headers": "X-Feed-Age" } : {}) };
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
      const f = await getFeed(path, feed, env);
      return new Response(f.body, { status: f.status, headers: { ...cors,
        "content-type": feed.type, "cache-control": "no-store", "X-Feed-Age": String(Math.round(f.age)) } });
    } catch (e) {
      return new Response("STM feed unreachable\n", { status: 502, headers: cors });
    }
  },
};
