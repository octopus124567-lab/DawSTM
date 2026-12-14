/* Prochain Arrêt engine — everything the Python server did, running on the phone.
 *
 * Data (built by build_static.py):
 *   data/static.json    stops, lines, shapes, calendar
 *   data/timetable.bin  all current trips (pattern + timing profile encoding)
 *   data/model.json     delay model weights
 * Live data: STM GTFS-realtime vehiclePositions + tripUpdates (skipped stops, cancelled trips),
 * fetched from the Prochain Arrêt relay (or straight from api.stm.info with a personal key).
 */
const Engine = (() => {
  const TZ = "America/Montreal";
  const FEED = "https://api.stm.info/pub/od/gtfs-rt/ic/v2/vehiclePositions";
  const POLL_MS = 20000;
  let S, A, M;            // static json, typed arrays, model
  let SEG = null;         // typical stop-to-stop travel times (segtimes.bin)
  let stops, stopById, childrenOf, stopPats, stopRoutes, routeById, routeIdx, tripById, metroPats;

  /* ------------------------------------------------------------ time */
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit",
    minute: "2-digit", second: "2-digit", hourCycle: "h23", weekday: "short" });
  const DOW = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  function parts(sec) {
    const o = {};
    for (const p of fmt.formatToParts(new Date(sec * 1000))) o[p.type] = p.value;
    return { y: +o.year, m: +o.month, d: +o.day, h: +o.hour % 24, mi: +o.minute, s: +o.second,
      dow: DOW.indexOf(o.weekday) };
  }
  function midnight(y, m, d) {
    const g = Date.UTC(y, m - 1, d) / 1000;
    const p = parts(g + 43200);
    const off = Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) / 1000 - (g + 43200);
    return g - off;
  }
  function addDays(y, m, d, n) {
    const t = new Date(Date.UTC(y, m - 1, d + n));
    return [t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate()];
  }
  const ymd = (y, m, d) => `${y}${String(m).padStart(2, "0")}${String(d).padStart(2, "0")}`;
  const now = () => Date.now() / 1000;

  const svcCache = new Map();
  function services(y, m, d) {
    const key = ymd(y, m, d);
    if (svcCache.has(key)) return svcCache.get(key);
    const dow = (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7;
    const f = new Uint8Array(S.calendar.services.length);
    S.calendar.services.forEach(([s, e, bits], i) => { if (s <= key && key <= e && bits[dow] === "1") f[i] = 1; });
    for (const [i, t] of S.calendar.exceptions[key] || []) f[i] = t === 1 ? 1 : 0;
    svcCache.set(key, f);
    return f;
  }

  /* ------------------------------------------------------------ loading */
  const TYPES = { uint8: Uint8Array, uint16: Uint16Array, uint32: Uint32Array, int32: Int32Array };
  async function load() {
    const [s, buf, m, sg] = await Promise.all([
      fetch("data/static.json").then((r) => r.json()),
      fetch("data/timetable.bin").then((r) => r.arrayBuffer()),
      fetch("data/model.json").then((r) => r.json()),
      fetch("data/segtimes.bin").then((r) => (r.ok ? r.arrayBuffer() : null)).catch(() => null),
    ]);
    if (sg && new TextDecoder().decode(new Uint8Array(sg, 0, 4)) === "DSEG") {
      const dv = new DataView(sg), nPos = dv.getUint32(4, true), nPairs = dv.getUint32(8, true);
      SEG = { pid: new Uint32Array(sg, 12, nPos), tab: new Uint16Array(sg, 12 + 4 * nPos, nPairs * 10) };
    }
    S = s;
    const dv = new DataView(buf);
    if (new TextDecoder().decode(new Uint8Array(buf, 0, 4)) !== "DSTM") throw new Error("bad timetable");
    const hl = dv.getUint32(4, true);
    const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 8, hl)));
    A = {};
    for (const [name, [type, off, len]] of Object.entries(header))
      A[name] = new TYPES[type](buf, 8 + hl + off, len);

    stops = S.stops.map(([id, code, name, lat, lon, parent, type, wc], i) =>
      ({ i, id, code, name, lat, lon, parent, type, wc, norm: norm(name + " " + code) }));
    stopById = new Map(stops.map((s) => [s.id, s]));
    childrenOf = new Map();
    for (const s of stops) if (s.parent && s.type === 0) {
      if (!childrenOf.has(s.parent)) childrenOf.set(s.parent, []);
      childrenOf.get(s.parent).push(s);
    }
    routeById = new Map(S.routes.map((r) => [r.id, r]));
    routeIdx = S.routes;

    const nPat = A.patOff.length - 1;
    stopPats = Array.from({ length: stops.length }, () => []);
    stopRoutes = Array.from({ length: stops.length }, () => new Set());
    metroPats = [];
    for (let p = 0; p < nPat; p++) {
      const t0 = A.patTripOff[p], t1 = A.patTripOff[p + 1];
      const rs = new Set();
      for (let t = t0; t < t1; t++) rs.add(A.tripRoute[t]);
      for (let k = A.patOff[p]; k < A.patOff[p + 1]; k++) {
        const si = A.patStops[k];
        stopPats[si].push([p, k - A.patOff[p]]);
        for (const r of rs) stopRoutes[si].add(r);
      }
      if (t1 > t0 && kindOf(routeIdx[A.tripRoute[t0]]) !== "bus") metroPats.push(p);
    }
    for (const s of stops) s.rail = [...stopRoutes[s.i]].some((r) => kindOf(routeIdx[r]) !== "bus");
    tripById = new Map();
    for (let t = 0; t < A.tripId.length; t++) tripById.set(A.tripId[t], t);

    M = m;
    const nR = Object.keys(m.route_index).length;
    M.v2 = m.version === 2 && !!SEG;
    const raw = m.version === 2 ? m.nets : [{ base: "cur", mean: m.mean, std: m.std, weights: m.weights }];
    M.nets = raw.map((n) => {
      const w = {};
      for (const [k, v] of Object.entries(n.weights)) {
        const bin = atob(v.b64);
        const u8 = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
        w[k] = new Float32Array(u8.buffer);
      }
      return { w, mean: n.mean, std: n.std, base: n.base || "cur", emb: w["emb.weight"].length / (nR + 1) };
    });
    startPolling();
  }

  function norm(s) { return String(s).toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, ""); }

  /* ------------------------------------------------------------ model */
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  // v1: 11 features (model.py make_features)
  function features(cur, h, ahead, prog, speed, hour, dow) {
    const c = clamp;
    const hh = c(h, 0, 120), ah = 2 * Math.PI * hour / 24, ad = 2 * Math.PI * dow / 7;
    return [c(cur, -20, 40), hh, Math.log1p(hh), c(ahead, 0, 80), c(prog, 0, 1), c(speed, 0, 30),
      Math.sin(ah), Math.cos(ah), Math.sin(ad), Math.cos(ad), dow >= 5 ? 1 : 0];
  }
  // v2: 20 features, identical to research/experiments_lib.py feats_v2
  function featuresV2(o) {
    const c = clamp, h = c(o.h, 0, 120), ah = 2 * Math.PI * o.hour / 24, ad = 2 * Math.PI * o.dow / 7;
    const cur = c(o.cur, -20, 40), has = o.trend != null;
    return [cur, h, Math.log1p(h), c(o.ahead, 0, 80), o.prog, c(o.speed, 0, 30), Math.sin(ah), Math.cos(ah),
      Math.sin(ad), Math.cos(ad), o.dow >= 5 ? 1 : 0, c(o.hist, 0, 150), c(o.hist - h, -30, 30),
      c(o.hist / Math.max(h, 0.5), 0, 4), c(o.dist, 0, 40), o.cov, has ? c(o.trend, -10, 10) : 0,
      has ? 1 : 0, o.speed < 0.5 ? 1 : 0, cur * Math.log1p(h)];
  }
  // same 10 buckets as build_dataset.bucket_of: 5 day-parts x weekday/weekend
  const bucketOf = (hour, dow) => (hour < 6 ? 0 : hour < 9 ? 1 : hour < 15 ? 2 : hour < 18 ? 3 : 4) + (dow >= 5 ? 5 : 0);
  // typical time (min), distance (km) and history coverage from progress po to stop k
  function remaining(t, ts, po, k, b) {
    const s0 = A.patOff[A.profPat[A.tripProf[t]]];
    const i = Math.min(Math.floor(po), ts.dep.length - 2), f = po - i;
    const kx = Math.cos(ts.lat[0] * Math.PI / 180) * 111320, ky = 110540;
    let hr = 0, dist = 0, cov = 0;
    for (let j = i; j < k; j++) {
      const id = SEG.pid[s0 + j];
      const v = id !== 0xFFFFFFFF ? SEG.tab[id * 10 + b] : 0;
      const L = Math.hypot((ts.lon[j + 1] - ts.lon[j]) * kx, (ts.lat[j + 1] - ts.lat[j]) * ky);
      const w = j === i ? 1 - f : 1;
      hr += w * (v || ts.dep[j + 1] - ts.dep[j]);
      dist += w * L;
      if (v) cov++;
    }
    return { hist: hr / 60, dist: dist / 1000, cov: cov / Math.max(1, k - i) };
  }
  function dense(x, W, b, relu) {
    const n = b.length, k = x.length, y = new Float32Array(n);
    for (let o = 0; o < n; o++) {
      let s = b[o];
      const off = o * k;
      for (let i = 0; i < k; i++) s += W[off + i] * x[i];
      y[o] = relu && s < 0 ? 0 : s;
    }
    return y;
  }
  const softplus = (z) => (z > 20 ? z : Math.log1p(Math.exp(z)));
  // -> [low, mid, high] delay in minutes; bases = {cur, hist}; ensembles are averaged
  function predict(f, routeId, bases) {
    const r = M.route_index[routeId] || 0, out = [0, 0, 0];
    for (const net of M.nets) {
      const w = net.w, E = net.emb, x = new Float32Array(f.length + E);
      for (let i = 0; i < f.length; i++) x[i] = (f[i] - net.mean[i]) / net.std[i];
      x.set(w["emb.weight"].subarray(r * E, r * E + E), f.length);
      let h = dense(x, w["net.0.weight"], w["net.0.bias"], true);
      h = dense(h, w["net.2.weight"], w["net.2.bias"], true);
      h = dense(h, w["net.4.weight"], w["net.4.bias"], true);
      const o = dense(h, w["net.6.weight"], w["net.6.bias"], false), b = bases[net.base];
      out[0] += b + o[1] - softplus(o[0]); out[1] += b + o[1]; out[2] += b + o[1] + softplus(o[2]);
    }
    return out.map((x) => x / M.nets.length);
  }

  /* ------------------------------------------------------------ trips & geometry */
  const tripCache = new Map();
  function tripStops(t) {
    if (tripCache.has(t)) return tripCache.get(t);
    const pr = A.tripProf[t], p = A.profPat[pr];
    const s0 = A.patOff[p], n = A.patOff[p + 1] - s0, p0 = A.profOff[pr];
    const ts = { stops: [], dep: new Float64Array(n), lat: new Float64Array(n), lon: new Float64Array(n) };
    for (let k = 0; k < n; k++) {
      const s = stops[A.patStops[s0 + k]];
      ts.stops.push(s);
      ts.dep[k] = A.tripStart[t] + A.profTimes[p0 + k];
      ts.lat[k] = s.lat; ts.lon[k] = s.lon;
    }
    if (tripCache.size > 4000) tripCache.clear();
    tripCache.set(t, ts);
    return ts;
  }
  function project(lat, lon, slat, slon, lo = 0, hi = slat.length - 2) {
    lo = Math.max(0, lo); hi = Math.min(slat.length - 2, hi);
    if (hi < lo) { lo = 0; hi = slat.length - 2; }
    const k = Math.cos(slat[0] * Math.PI / 180) * 111320, ky = 110540;
    const px = lon * k, py = lat * ky;
    let best = Infinity, bp = 0;
    for (let j = lo; j <= hi; j++) {
      const ax = slon[j] * k, ay = slat[j] * ky, dx = slon[j + 1] * k - ax, dy = slat[j + 1] * ky - ay;
      const l2 = Math.max(dx * dx + dy * dy, 1e-6);
      const t = Math.min(1, Math.max(0, ((px - ax) * dx + (py - ay) * dy) / l2));
      const ex = px - ax - t * dx, ey = py - ay - t * dy, d2 = ex * ex + ey * ey;
      if (d2 < best) { best = d2; bp = j + t; }
    }
    return [bp, Math.sqrt(best)];
  }
  function schedAt(prog, times) {
    const i = Math.min(Math.max(Math.floor(prog), 0), times.length - 2);
    return times[i] + (prog - i) * (times[i + 1] - times[i]);
  }
  function haversine(a, b, c, d) {
    const r = Math.PI / 180, x = Math.sin((c - a) * r / 2) ** 2 +
      Math.cos(a * r) * Math.cos(c * r) * Math.sin((d - b) * r / 2) ** 2;
    return 12742000 * Math.asin(Math.sqrt(x));
  }

  /* ------------------------------------------------------------ realtime */
  const OCC = ["empty", "many_seats", "few_seats", "standing", "crushed", "full", "not_accepting"];
  const RT = { vehicles: new Map(), updated: 0, error: null };
  let pollTimer = null;

  function apiKey() { return localStorage.getItem("stmKey") || window.DAWSTM_KEY || ""; }
  /* Live data comes from the Prochain Arrêt relay (a Cloudflare Worker holding one STM key), so
   * nobody needs their own key. A personal key, if one is saved, still goes straight to STM. */
  const RELAY_URL = "https://prochain-arret.prochainarret.workers.dev";   // the Cloudflare Worker in relay/
  const relayURL = () => (localStorage.getItem("paRelay") || window.PA_RELAY || RELAY_URL).replace(/\/$/, "");
  const liveSource = () => (apiKey() ? "key" : relayURL() ? "relay" : null);
  // every live request gives up after a while: a request cut off by the phone sleeping or switching from Wi-Fi to
  // mobile data can otherwise hang for good, and nothing would update again until the app was reopened
  function liveFetch(path, stmUrl, ms = 30000) {
    const key = apiKey(), ac = new AbortController();
    setTimeout(() => ac.abort(), ms);   // (covers reading the body too; aborting a finished request does nothing)
    if (key) return fetch(stmUrl, { headers: { apiKey: key }, cache: "no-store", signal: ac.signal });
    return fetch(relayURL() + path, { cache: "no-store", signal: ac.signal });
  }
  function setKey(k) { localStorage.setItem("stmKey", k.trim()); RT.error = null; DIS.i3 = true; poll(); pollDisruptions(true); }

  /* ------------------------------------------------------------ disruptions: skipped stops, cancelled trips, alerts
   * tripUpdates marks each stop a trip will not serve (SKIPPED: detour, moved or closed stop) and each
   * cancelled trip. The STM service-status messages (i3) add the reason text when the key is subscribed to them. */
  const TU_FEED = "https://api.stm.info/pub/od/gtfs-rt/ic/v2/tripUpdates";
  const I3_FEED = "https://api.stm.info/pub/od/i3/v2/messages/etatservice";
  const DIS_MS = 4 * 60000;   // the trip feed is ~1.3 MB, so not every 20 s
  const DIS = { skips: new Map(), canceled: new Set(), alerts: [], updated: 0, busy: false, i3: true };
  async function pollDisruptions(force = false) {
    if (!liveSource() || DIS.busy || (!force && now() - DIS.updated < DIS_MS / 1000)) return;
    DIS.busy = true;
    try {
      const r = await liveFetch("/trips", TU_FEED, 60000);
      if (r.ok) {
        const { skips, canceled } = decodeTripUpdates(new Uint8Array(await r.arrayBuffer()));
        DIS.skips = skips; DIS.canceled = canceled; DIS.updated = now();
      }
      if (DIS.i3) {
        const a = await liveFetch("/alerts", I3_FEED).catch(() => null);
        if (!a || a.status === 400 || a.status === 401 || a.status === 403) DIS.i3 = false;   // key not subscribed
        else if (a.ok) DIS.alerts = parseAlerts(await a.json());
      }
    } catch (e) { console.warn("disruptions", e); }
    DIS.busy = false;
  }
  // protobuf: FeedEntity.trip_update -> trip (route, cancelled?) + stop_time_update (stop_id, SKIPPED?)
  function decodeTripUpdates(buf) {
    const td = new TextDecoder();
    const varint = (p) => { let r = 0, m = 1, b; do { b = buf[p++]; r += (b & 127) * m; m *= 128; } while (b & 128); return [r, p]; };
    function each(p, end, cb) {
      while (p < end) {
        let tag; [tag, p] = varint(p);
        const f = Math.floor(tag / 8), wt = tag & 7;
        if (wt === 0) { let v; [v, p] = varint(p); cb(f, v); }
        else if (wt === 1) p += 8;
        else if (wt === 2) { let n; [n, p] = varint(p); cb(f, p, p + n); p += n; }
        else if (wt === 5) p += 4;
        else throw new Error("protobuf wire type " + wt);
      }
    }
    const str = (a, b) => td.decode(buf.subarray(a, b));
    const skips = new Map(), canceled = new Set();
    each(0, buf.length, (f, a, b) => {
      if (f !== 2) return;
      each(a, b, (f2, a2, b2) => {
        if (f2 !== 3) return;
        let trip = "", route = "", rel = 0;
        const skipped = [];
        each(a2, b2, (f3, a3, b3) => {
          if (f3 === 1) each(a3, b3, (f4, a4, b4) => {
            if (f4 === 1) trip = str(a4, b4); else if (f4 === 5) route = str(a4, b4); else if (f4 === 4) rel = a4;
          });
          else if (f3 === 2) {
            let sid = "", sr = 0;
            each(a3, b3, (f4, a4, b4) => { if (f4 === 4) sid = str(a4, b4); else if (f4 === 5) sr = a4; });
            if (sr === 1 && sid) skipped.push(sid);
          }
        });
        if (rel === 3) { canceled.add(trip); return; }
        if (rel !== 0) return;
        for (const sid of skipped) {
          if (!skips.has(sid)) skips.set(sid, new Map());
          const m = skips.get(sid);
          if (!m.has(route)) m.set(route, new Set());
          m.get(route).add(trip);
        }
      });
    });
    return { skips, canceled };
  }
  // STM i3 messages -> [{routes:Set(short names), stops:Set(stop codes), kind, text}]
  function parseAlerts(j) {
    const pick = (arr) => { arr = arr || []; return ((arr.find((x) => x.language === "en") || arr.find((x) => x.language === "fr") || arr[0] || {}).text || "").trim(); };
    const out = [];
    for (const a of j.alerts || []) {
      const routes = new Set(), codes = new Set();
      for (const e of a.informed_entities || []) {
        if (e.route_short_name) routes.add(String(e.route_short_name));
        if (e.stop_code) codes.add(String(e.stop_code));
      }
      if (!codes.size) continue;
      const head = pick(a.header_texts), desc = pick(a.description_texts), all = norm(head + " " + desc);
      const kind = /deplac|relocat|moved|temporaire|temporary/.test(all) ? "moved"
        : /annul|cancel|ferm|clos|non desservi|not served|supprim/.test(all) ? "cancelled" : "notice";
      out.push({ routes, codes, kind, text: desc || head });
    }
    return out;
  }
  const skipTrips = (s, r) => (DIS.skips.get(s.id) || new Map()).get(r.id);
  // what's wrong at stop s for route r (or any route): skipped trips, alert text, the closest stop still served
  function stopIssues(s, onlyRoute = null) {
    const out = [];
    const routes = onlyRoute ? [onlyRoute] : [...stopRoutes[s.i]].map((x) => routeIdx[x]);
    for (const r of routes) {
      const sk = skipTrips(s, r);
      const al = DIS.alerts.find((a) => s.code && a.codes.has(String(s.code)) && (!a.routes.size || a.routes.has(r.short)));
      if (!(sk && sk.size) && !al) continue;
      out.push({ route: brief(r), skipped: sk ? sk.size : 0, kind: al ? al.kind : "skipped", text: al ? al.text : null,
        alt: closestServed(s, r) });
    }
    return out;
  }
  // directions of route ri that stop at si
  function dirsAt(si, ri) {
    const ds = new Set();
    for (const [p] of stopPats[si]) {
      const t0 = A.patTripOff[p];
      if (t0 < A.patTripOff[p + 1] && A.tripRoute[t0] === ri) ds.add(A.tripDir[t0]);
    }
    return ds;
  }
  // nearest stop of the same line and direction that buses are not skipping
  function closestServed(s, r) {
    const ri = routeIdx.indexOf(r), want = dirsAt(s.i, ri);
    let best = null;
    for (const c of stops) {
      if (c.type !== 0 || c.i === s.i || Math.abs(c.lat - s.lat) > 0.02 || Math.abs(c.lon - s.lon) > 0.03) continue;
      if (!stopRoutes[c.i].has(ri)) continue;
      const sk = skipTrips(c, r);
      if (sk && sk.size) continue;
      if (want.size && ![...dirsAt(c.i, ri)].some((d) => want.has(d))) continue;
      const dist = haversine(s.lat, s.lon, c.lat, c.lon);
      if (dist < 2000 && (!best || dist < best.distance)) best = { ...stopBrief(c), distance: Math.round(dist) };
    }
    return best;
  }

  /* STM publishes a new vehicle feed about every 20 s. A fixed 20 s timer picks each copy up 0-20 s late (10 s on
   * average, more through the relay's cache). Instead the app looks a second before the next copy is due and again
   * every 2 s until it is out: on the live feed it was 4-5 s behind STM on average, for about 1.4 requests per copy.
   * (In a replay of 721 held-out trips, being ~8 s fresher puts the drawn bus a median ~5 m closer to the real one.)
   * The rhythm is learned from when each new copy first arrived: how long after its own timestamp a copy appears
   * drifts between 3 and 11 s, so the timestamp only tells new from old. */
  let nextPollAt = 0, pollEvery = POLL_MS;   // when the next live update is due (the status ring counts down to it)
  const feedRhythm = { ts: 0, seen: 0, gaps: [], early: 0, due: 0 };   // due: when the relay says the next copy comes
  function feedSeen(ts) {   // true if this copy is newer than the last one
    const R = feedRhythm, t = Date.now() / 1000;
    if (!ts || ts <= R.ts) return false;
    if (R.ts && ts - R.ts <= 30) R.gaps.push(t - R.seen);
    if (R.gaps.length > 9) R.gaps.shift();
    R.ts = ts; R.seen = t; R.early = 0;
    return true;
  }
  function pollDelay(isNew) {
    const R = feedRhythm;
    if (!R.ts) return POLL_MS;
    // the relay holds the request until the next copy: ask 9 s after one arrives (STM's copies come 11-22 s apart),
    // or 2 s later if it came back with nothing new
    if (liveSource() === "relay") return isNew ? 9000 : 2000;
    if (!isNew && R.early < 6) { R.early++; return 2000; }   // the new copy isn't out yet: look again shortly
    const s = [...R.gaps].sort((a, b) => a - b), period = Math.min(40, Math.max(10, s.length ? s[s.length >> 1] : 20));
    // the relay follows STM for everyone, so its word beats what this phone has learned (it is all a phone just
    // opened has: in 45 s sessions that took the median distance from the real bus from 25 m to 20 m)
    let ms = R.due > Date.now() - 3000 ? R.due - 1000 - Date.now() : (R.seen + period - 1) * 1000 - Date.now();   // a little early: a check that is never early
    // would not notice the copies drifting earlier and could stay ~10 s behind
    while (ms < 1500) ms += period * 1000;
    return Math.min(ms, 45000);
  }
  // each bus's last few reports, from the relay (vehicle id -> [[ts, lat, lon, speed, trip], ...]), fetched on
  // opening so the motion model doesn't start blind
  let recent = new Map(), recentAt = 0;
  async function loadRecent() {
    if (liveSource() !== "relay" || Date.now() - recentAt < 120000) return;
    recentAt = Date.now();
    try {
      const ac = new AbortController(); setTimeout(() => ac.abort(), 15000);
      const r = await fetch(relayURL() + "/recent", { cache: "no-store", signal: ac.signal });
      if (r.ok) recent = new Map(Object.entries((await r.json()).v || {}));
    } catch (e) { /* no history: the model manages without */ }
  }
  function startPolling() {
    let gen = 0;
    const tick = (full = true) => {
      clearTimeout(pollTimer);
      if (document.visibilityState !== "visible") return;
      const g = ++gen, before = feedRhythm.ts;   // a newer tick (the page shown again) takes over the timer
      if (full) pollDisruptions();
      Promise.all([poll(), full ? loadRecent() : null]).finally(() => {
        if (g !== gen) return;
        const isNew = feedRhythm.ts > before, ms = RT.error ? POLL_MS : pollDelay(isNew);
        // a retry keeps the ring counting toward the copy it is waiting for
        if (ms > 5000) {   // the ring counts to when the next copy should arrive (the relay says when, if it knows)
          const due = feedRhythm.due > Date.now() + ms ? feedRhythm.due : Date.now() + ms;
          pollEvery = due - Date.now(); nextPollAt = due;
        }
        // the page redraws vehicles once per feed update ("pa-tick"), so nothing else needs its own timer
        if (isNew || !feedRhythm.ts || RT.error) dispatchEvent(new Event("pa-tick"));
        pollTimer = setTimeout(() => tick(ms > 5000), ms);
      });
    };
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") tick(); });
    addEventListener("online", () => tick());   // back in signal: don't wait out the retry
    addEventListener("pageshow", (e) => { if (e.persisted) tick(); });   // restored from the back/forward cache
    tick();
  }
  async function poll() {
    const src = liveSource();
    if (!src) { RT.error = "no-key"; return; }
    try {
      // through the relay, ask it to hold the request until the copy after the one we have comes out
      const r = await liveFetch(src === "relay" && feedRhythm.ts ? `/vehicles?after=${feedRhythm.ts}&wait=16` : "/vehicles", FEED);
      if (r.status === 401 || r.status === 403) throw new Error(src === "key" ? "STM rejected the API key" : "Live relay refused the request");
      if (!r.ok) throw new Error(`STM feed HTTP ${r.status}`);
      const nf = parseFloat(r.headers.get("X-Next-Feed"));
      feedRhythm.due = isFinite(nf) ? Date.now() + nf * 1000 : 0;
      const veh = decodeVehicles(new Uint8Array(await r.arrayBuffer()));
      if (veh.feedTs && !feedSeen(veh.feedTs) && RT.vehicles) { RT.error = null; return; }   // same copy as before
      for (const v of veh) estimate(v);
      RT.vehicles = new Map(veh.map((v) => [v.trip_id, v]));
      RT.updated = now();
      RT.error = null;
    } catch (e) {
      RT.error = e.message || String(e);
    }
  }

  // minimal protobuf reader for GTFS-realtime VehiclePosition
  function decodeVehicles(buf) {
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const td = new TextDecoder();
    const varint = (p) => { let r = 0, m = 1, b; do { b = buf[p++]; r += (b & 127) * m; m *= 128; } while (b & 128); return [r, p]; };
    function each(p, end, cb) {
      while (p < end) {
        let tag; [tag, p] = varint(p);
        const f = Math.floor(tag / 8), wt = tag & 7;
        if (wt === 0) { let v; [v, p] = varint(p); cb(f, v); }
        else if (wt === 1) { cb(f, p, p + 8); p += 8; }
        else if (wt === 2) { let n; [n, p] = varint(p); cb(f, p, p + n); p += n; }
        else if (wt === 5) { cb(f, p, p + 4); p += 4; }
        else throw new Error("protobuf wire type " + wt);
      }
    }
    const str = (a, b) => td.decode(buf.subarray(a, b));
    const out = [];
    each(0, buf.length, (f, a, b) => {
      if (f === 1) { each(a, b, (f2, a2) => { if (f2 === 3) out.feedTs = a2; }); return; }   // FeedHeader.timestamp
      if (f !== 2) return;                                     // FeedMessage.entity
      let v = null, eid = "";
      each(a, b, (f2, a2, b2) => {
        if (f2 === 1) eid = str(a2, b2);
        if (f2 !== 4) return;                                  // FeedEntity.vehicle
        v = { id: "", trip_id: "", route_id: "", direction_id: 0, start_date: "", lat: 0, lon: 0,
          bearing: null, speed: 0, ts: 0, stop_seq: null, status: null, occupancy: null };
        each(a2, b2, (f3, a3, b3) => {
          if (f3 === 1) each(a3, b3, (f4, a4, b4) => {         // TripDescriptor
            if (f4 === 1) v.trip_id = str(a4, b4);
            else if (f4 === 3) v.start_date = str(a4, b4);
            else if (f4 === 5) v.route_id = str(a4, b4);
            else if (f4 === 6) v.direction_id = a4;
          });
          else if (f3 === 2) each(a3, b3, (f4, a4) => {        // Position
            if (f4 === 1) v.lat = dv.getFloat32(a4, true);
            else if (f4 === 2) v.lon = dv.getFloat32(a4, true);
            else if (f4 === 3) v.bearing = dv.getFloat32(a4, true);
            else if (f4 === 5) v.speed = dv.getFloat32(a4, true);
          });
          else if (f3 === 3) v.stop_seq = a3;
          else if (f3 === 4) v.status = a3;
          else if (f3 === 5) v.ts = a3;
          else if (f3 === 8) each(a3, b3, (f4, a4, b4) => { if (f4 === 1) v.id = str(a4, b4); });
          else if (f3 === 9) v.occupancy = OCC[a3] || null;
        });
      });
      if (v && v.trip_id) { v.id = v.id || eid; out.push(v); }
    });
    return out;
  }

  function estimate(v) {
    v.delay = null;
    v.t = tripById.get(Number(v.trip_id));
    if (v.t === undefined) return;
    const ts = tripStops(v.t);
    if (ts.dep.length < 2) return;
    let lo, hi;
    if (v.stop_seq != null) { const k = v.stop_seq - 1; lo = k - 3; hi = k; }
    let [prog, dist] = project(v.lat, v.lon, ts.lat, ts.lon, lo, hi);
    if (dist > 400) [prog, dist] = project(v.lat, v.lon, ts.lat, ts.lon);
    const sp = schedAt(prog, ts.dep);
    // Service day: STM's start_date is the calendar date, but trips after midnight
    // belong to the previous GTFS service day (times like 25:10). Try neighbouring
    // days and keep the one that makes the bus's delay smallest.
    let y, m, d;
    if (/^\d{8}$/.test(v.start_date)) [y, m, d] = [+v.start_date.slice(0, 4), +v.start_date.slice(4, 6), +v.start_date.slice(6)];
    else { const p = parts(v.ts); [y, m, d] = [p.y, p.m, p.d]; }
    let mid = null, best = Infinity;
    for (const off of [0, -1, 1]) {
      const md = midnight(...addDays(y, m, d, off));
      const err = Math.abs(v.ts - (md + sp));
      if (err < best) { best = err; mid = md; }
    }
    Object.assign(v, { progress: prog, sched_point: sp, mid, n_stops: ts.dep.length, off_route: dist });
    if (dist > 300 || now() - v.ts > 600) { v.delay = null; return; }   // detour/deadhead or stale GPS: don't guess
    if (prog < 0.05 && v.ts < mid + ts.dep[0]) v.delay = 0;           // waiting at the first stop
    else v.delay = (v.ts - (mid + sp)) / 60;
    // remember recent delays to measure whether the bus is gaining or losing time
    const hist = (delayHist.get(v.id) || []).filter((h) => v.ts - h[0] < 900 && h[2] === v.trip_id);
    if (!hist.length || hist[hist.length - 1][0] !== v.ts) hist.push([v.ts, v.delay, v.trip_id]);
    delayHist.set(v.id, hist);
    const old = hist.filter((h) => v.ts - h[0] >= 150 && v.ts - h[0] <= 420);
    v.trend = old.length ? v.delay - old.reduce((b, h) => (Math.abs(v.ts - h[0] - 240) < Math.abs(v.ts - b[0] - 240) ? h : b))[1] : null;
  }
  const delayHist = new Map();

  /* ------------------------------------------------------------ schedule queries */
  function lowerBound(arr, lo, hi, x) {
    while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m] < x) lo = m + 1; else hi = m; }
    return lo;
  }
  // back = 45 min so a bus running far behind schedule is still found; enrich()
  // then drops trips that have passed or have no live bus and are overdue.
  function departures(stopIdx, horizon = 5400, back = 2700) {
    const n = now(), p = parts(n), secs = p.h * 3600 + p.mi * 60 + p.s;
    const out = [];
    for (const off of [0, -1]) {
      const [y, m, d] = addDays(p.y, p.m, p.d, off);
      const svc = services(y, m, d), mid = midnight(y, m, d), base = secs - off * 86400;
      for (const si of stopIdx) for (const [pat, pos] of stopPats[si]) {
        const plen = A.patOff[pat + 1] - A.patOff[pat];
        if (pos === plen - 1) continue;                        // terminus: arrivals only
        const t1 = A.patTripOff[pat + 1];
        for (let t = lowerBound(A.tripStart, A.patTripOff[pat], t1, base - back - 7300);
          t < t1 && A.tripStart[t] <= base + horizon; t++) {
          if (!svc[A.tripSvc[t]]) continue;
          const dep = A.tripStart[t] + A.profTimes[A.profOff[A.tripProf[t]] + pos];
          if (dep < base - back || dep > base + horizon) continue;
          out.push({ t, si, pos, dep, mid, sched: mid + dep });
        }
      }
    }
    return out.sort((a, b) => a.sched - b.sched);
  }

  function enrich(deps, includePassed = false) {
    const n = now();
    for (const d of deps) {
      const r = routeIdx[A.tripRoute[d.t]];
      const tid = String(A.tripId[d.t]), sk = skipTrips(stops[d.si], r);
      Object.assign(d, { eta: d.sched, eta_low: null, eta_high: null, source: "schedule",
        delay_min: null, vehicle: null, canceled: DIS.canceled.has(tid), skip: !!(sk && sk.has(tid)) });
      const typ = (S.route_hour[r.id] || {})[String(Math.floor(d.dep / 3600) % 24)];
      d.typical_delay = typ ? typ[0] : null;
      const v = RT.vehicles.get(String(A.tripId[d.t]));
      if (!v || v.delay == null || Math.abs(v.delay) >= 60) continue;
      const ts = tripStops(d.t);
      d.vehicle = { id: v.id, occupancy: v.occupancy, lat: v.lat, lon: v.lon,
        stops_away: Math.max(0, Math.ceil(d.pos - v.progress)) };
      if (d.pos < v.progress - 0.25) { d.passed = true; continue; }
      const h = Math.max(0, (ts.dep[d.pos] - v.sched_point) / 60);
      const lp = parts(v.ts), hour = lp.h + lp.mi / 60, prog = v.progress / (v.n_stops - 1);
      let f, bases = { cur: v.delay };
      if (M.v2) {
        const rem = remaining(d.t, ts, v.progress, d.pos, bucketOf(hour, lp.dow));
        f = featuresV2({ cur: v.delay, h, ahead: d.pos - v.progress, prog, speed: v.speed, hour,
          dow: lp.dow, trend: v.trend, ...rem });
        bases.hist = v.delay + rem.hist - h;
      } else {
        f = features(v.delay, h, d.pos - v.progress, prog, v.speed, hour, lp.dow);
      }
      const [lo, mid, hi] = predict(f, r.id, bases);
      Object.assign(d, { source: "model", delay_min: Math.round(mid * 10) / 10,
        eta: Math.max(n, d.sched + 60 * mid), eta_low: Math.max(n, d.sched + 60 * lo),
        eta_high: Math.max(n, d.sched + 60 * hi) });
    }
    if (includePassed) return deps;
    // keep: live buses that haven't passed; timetable-only trips not yet overdue
    return deps.filter((d) => !d.passed && (d.source === "model" ? d.eta >= n - 45 : d.sched >= n - 90));
  }

  /* ------------------------------------------------------------ JSON shapes (same as the old server) */
  // GTFS route_type -> kind; rail kinds have no live feed and are placed from the timetable
  const KIND = { 0: "rem", 1: "metro", 2: "train", 3: "bus" };
  const RANK = { metro: 0, rem: 1, train: 2, bus: 3 };
  const kindOf = (r) => KIND[r.type] || "bus";
  const networkOf = (r) => (r.id.startsWith("exo:") ? "exo" : r.id.startsWith("rem:") ? "REM" : "STM");
  const brief = (r) => ({ route_id: r.id, short_name: r.short, long_name: r.long, color: r.color,
    text_color: r.text, type: kindOf(r), network: networkOf(r), night: r.night });
  const stopBrief = (s) => ({ stop_id: s.id, code: s.code, name: s.name, lat: s.lat, lon: s.lon,
    parent: s.parent || null, wheelchair: s.wc === 1 });
  function dirLabel(r, dir, head) {
    if (kindOf(r) !== "bus") return head;
    const d = r.dirs.find((x) => x.dir === dir);
    return (d && d.label) || head;
  }
  function depJson(d) {
    const r = routeIdx[A.tripRoute[d.t]], dir = A.tripDir[d.t], head = S.headsigns[A.tripHead[d.t]];
    return { trip_id: String(A.tripId[d.t]), stop_id: stops[d.si].id, route: brief(r), direction_id: dir,
      headsign: dirLabel(r, dir, head), sched: d.sched, eta: Math.round(d.eta),
      eta_low: d.eta_low ? Math.round(d.eta_low) : null, eta_high: d.eta_high ? Math.round(d.eta_high) : null,
      source: d.source, delay_min: d.delay_min, stm_eta: null, typical_delay: d.typical_delay,
      vehicle: d.vehicle, wheelchair: A.tripWc[d.t] === 1, canceled: !!d.canceled, skips_stop: !!d.skip };
  }
  const serving = (d) => !d.canceled && !d.skip;

  /* Metro: STM's open-data terms say its metro schedules are only indicative (for working out trip
   * lengths) and may not be used to build a metro-schedule app. So the metro shows how often trains
   * run ("every 3-5 min") instead of timetable countdowns, and no timetable-placed trains on the map.
   * Set METRO_TIMES to true only with written permission from the STM. */
  const METRO_TIMES = false;
  const isMetroDep = (d) => !METRO_TIMES && kindOf(routeIdx[A.tripRoute[d.t]]) === "metro";
  // one entry standing for all of a metro line's departures (one direction, one platform)
  function freqJson(ds) {
    const t = ds.map((d) => d.sched).sort((a, b) => a - b), gaps = [];
    for (let i = 1; i < Math.min(t.length, 8); i++) gaps.push((t[i] - t[i - 1]) / 60);
    const lo = gaps.length ? Math.max(1, Math.round(Math.min(...gaps))) : null;
    const hi = gaps.length ? Math.max(lo, Math.round(Math.max(...gaps))) : null;
    return { ...depJson(ds[0]), trip_id: null, sched: null, eta: Math.round(now()), eta_low: null, eta_high: null,
      source: "frequency", freq: lo ? [lo, hi] : null, delay_min: null, typical_delay: null, vehicle: null };
  }
  // a departure list with each metro line+direction+platform folded into one frequency entry
  function depsOut(deps) {
    const out = [], runs = new Map();
    for (const d of deps) {
      if (!isMetroDep(d)) { out.push(d); continue; }
      const k = A.tripRoute[d.t] + ":" + A.tripDir[d.t] + ":" + d.si;
      if (!runs.has(k)) { const run = []; runs.set(k, run); out.push(run); }
      runs.get(k).push(d);
    }
    return out.map((x) => (Array.isArray(x) ? freqJson(x) : depJson(x)));
  }
  function vehJson(v) {
    return { id: v.id, trip_id: v.trip_id, route_id: v.route_id, lat: v.lat, lon: v.lon, bearing: v.bearing,
      delay: v.delay == null ? null : Math.round(v.delay * 10) / 10, occupancy: v.occupancy,
      age: Math.round(now() - v.ts), direction_id: v.direction_id, kind: "bus",
      // for moving the bus between reports: its speed when it reported, and how fast buses usually go here now
      spd: v.status === 1 && v.speed < 1 ? 0 : Math.min(20, Math.max(0, v.speed || 0)), typ: typSpeed(v) };
  }
  // hour (with minutes) and day of week (Mon = 0) at a time, for the motion network; worked out once a minute
  let clockMin = -1, clockV = null;
  function clock(t) {
    const mi = Math.floor(t / 60);
    if (mi !== clockMin) { const p = parts(mi * 60); clockV = { h: p.h + p.mi / 60, dow: p.dow }; clockMin = mi; }
    return clockV;
  }
  let bucketAt = 0, bucketV = 0;   // the time-of-day bucket, worked out once a minute (formatting dates is slow)
  function nowBucket() {
    const t = now();
    if (t - bucketAt > 60) { const p = parts(t); bucketV = bucketOf(p.h, p.dow); bucketAt = t; }
    return bucketV;
  }
  // typical speed (m/s) over the next two stretches between stops at this time of day, stops included
  function typSpeed(v) {
    if (v.t == null || v.progress == null) return null;
    const ts = tripStops(v.t), n = ts.dep.length;
    const s0 = A.patOff[A.profPat[A.tripProf[v.t]]], b = nowBucket();
    const kx = Math.cos(ts.lat[0] * Math.PI / 180) * 111320, ky = 110540;
    let L = 0, T = 0;
    for (let j = Math.max(0, Math.floor(v.progress)); j < Math.min(n - 1, Math.floor(v.progress) + 2); j++) {
      const id = SEG ? SEG.pid[s0 + j] : 0xFFFFFFFF, seg = id !== 0xFFFFFFFF ? SEG.tab[id * 10 + b] : 0;
      L += Math.hypot((ts.lon[j + 1] - ts.lon[j]) * kx, (ts.lat[j + 1] - ts.lat[j]) * ky);
      T += seg || ts.dep[j + 1] - ts.dep[j];
    }
    return T > 0 ? Math.min(16, Math.max(1.5, L / T)) : null;
  }

  function nearby(lat, lon, radius = 650) {
    const near = [];
    for (const s of stops) {
      if (s.type !== 0 || Math.abs(s.lat - lat) > 0.03 || Math.abs(s.lon - lon) > 0.04) continue;
      const d = haversine(lat, lon, s.lat, s.lon);
      if (d <= (s.rail ? Math.max(radius, 1600) : radius)) near.push([s, d]);
    }
    near.sort((a, b) => a[1] - b[1]);
    const top = [...near.filter(([s]) => !s.rail).slice(0, 60), ...near.filter(([s]) => s.rail).slice(0, 30)];
    if (!top.length) return { groups: [], stops: [] };
    const dist = new Map(top.map(([s, d]) => [s.i, d]));
    const all = enrich(departures(top.map(([s]) => s.i)));
    // the closest stop of each line+direction, even if buses are skipping it right now
    const closest = new Map();
    for (const d of all) {
      const key = A.tripRoute[d.t] + ":" + A.tripDir[d.t], c = closest.get(key), dd = dist.get(d.si);
      if (!c || dd < c.dist) closest.set(key, { si: d.si, dist: dd });
    }
    const deps = all.filter(serving);   // cancelled trips and buses skipping the stop won't come
    const groups = new Map();
    for (const d of deps) {
      const key = A.tripRoute[d.t] + ":" + A.tripDir[d.t];
      let g = groups.get(key);
      const dd = dist.get(d.si);
      if (!g || dd < g.dist - 1) groups.set(key, (g = { dist: dd, si: d.si, deps: [] }));
      if (g.si === d.si) g.deps.push(d);
    }
    const out = [];
    for (const [key, g] of groups) {
      const ds = g.deps.sort((a, b) => a.eta - b.eta).slice(0, 3);
      if (!ds.length) continue;
      const j = depJson(ds[0]), r = routeIdx[A.tripRoute[ds[0].t]];
      // warn when your closest stop for this line isn't being served; the list already shows the next one that is
      const c = closest.get(key), cs = stops[c.si];
      let issue = stopIssues(cs, r)[0] || null;
      if (issue) {
        issue.stop = stopBrief(cs);
        if (c.si !== g.si) issue.alt = { ...stopBrief(stops[g.si]), distance: Math.round(haversine(cs.lat, cs.lon, stops[g.si].lat, stops[g.si].lon)) };
        else { issue.alt = null; issue.partial = true; }   // some buses still stop here: the times shown are those
      }
      out.push({ route: j.route, direction_id: j.direction_id, headsign: j.headsign,
        stop: stopBrief(stops[g.si]), distance: Math.round(g.dist),
        departures: isMetroDep(ds[0]) ? [freqJson(g.deps)] : ds.map(depJson), issue });
    }
    out.sort((a, b) => RANK[a.route.type] - RANK[b.route.type] ||
      Math.floor(a.distance / 150) - Math.floor(b.distance / 150) || a.departures[0].eta - b.departures[0].eta);
    return { groups: out.slice(0, 40),
      stops: top.slice(0, 40).map(([s, d]) => ({ ...stopBrief(s), distance: Math.round(d) })) };
  }

  function stop(id) {
    let s = stopById.get(id);
    if (!s) throw new Error("404 stop");
    let ids = [s];
    if (s.type === 1 || s.parent) {
      ids = childrenOf.get(s.type === 1 ? s.id : s.parent) || [s];
      s = ids[0];
    }
    const deps = enrich(departures(ids.map((x) => x.i), 7200)).sort((a, b) => a.eta - b.eta);
    const rs = new Set();
    for (const x of ids) for (const r of stopRoutes[x.i]) rs.add(r);
    const routes = [...rs].map((r) => routeIdx[r]).sort((a, b) => a.short.length - b.short.length || (a.short < b.short ? -1 : 1));
    const issues = [];
    for (const x of ids) for (const it of stopIssues(x)) if (!issues.some((o) => o.route.route_id === it.route.route_id)) issues.push(it);
    return { stop: stopBrief(s), routes: routes.map(brief), departures: depsOut(deps).slice(0, 40), issues };
  }

  function route(id) {
    const r = routeById.get(id);
    if (!r) throw new Error("404 route");
    return { route: brief(r), directions: r.dirs.map((d) => ({
      direction_id: d.dir, label: dirLabel(r, d.dir, d.headsign), headsign: d.headsign, shape: d.shape,
      stops: d.stops.map((i) => ({ stop_id: stops[i].id, name: stops[i].name, lat: stops[i].lat, lon: stops[i].lon })) })) };
  }

  function routeTimes(id, dir) {
    const r = routeById.get(id), d = r && r.dirs.find((x) => x.dir === dir);
    if (!d) throw new Error("404 route dir");
    const ri = routeIdx.indexOf(r);
    const deps = enrich(departures(d.stops, 4500).filter((x) => A.tripRoute[x.t] === ri && A.tripDir[x.t] === dir));
    const first = {};
    const ok = deps.filter(serving).sort((a, b) => a.eta - b.eta);
    if (ok.length && isMetroDep(ok[0])) {
      const by = new Map();
      for (const x of ok) { if (!by.has(x.si)) by.set(x.si, []); by.get(x.si).push(x); }
      for (const [si, ds] of by) first[stops[si].id] = freqJson(ds);
    } else for (const x of ok) first[stops[x.si].id] ??= depJson(x);
    // stops on this line that buses are skipping right now
    first._skipped = {};
    for (const i of d.stops) { const sk = skipTrips(stops[i], r); if (sk && sk.size) first._skipped[stops[i].id] = sk.size; }
    return first;
  }

  /* next buses of one line + direction at one stop (the line page's main list) */
  function upcoming(id, dir, stopId, n = 10) {
    const r = routeById.get(id), s = stopById.get(stopId);
    if (!r || !s) throw new Error("404 upcoming");
    const ri = routeIdx.indexOf(r);
    const deps = enrich(departures([s.i], 4 * 3600)
      .filter((x) => A.tripRoute[x.t] === ri && A.tripDir[x.t] === dir))
      .sort((a, b) => a.eta - b.eta);
    return { stop: stopBrief(s), departures: depsOut(deps).slice(0, n), issue: stopIssues(s, r)[0] || null };
  }

  function trip(id) {
    const t = tripById.get(Number(id));
    if (t === undefined) throw new Error("404 trip");
    const ts = tripStops(t), v = RT.vehicles.get(String(id));
    let mid = v && v.mid;
    if (!mid) {
      const n = now(), p = parts(n);
      let best = null;
      for (const off of [0, -1, 1]) {
        const [y, m, d] = addDays(p.y, p.m, p.d, off);
        if (!services(y, m, d)[A.tripSvc[t]]) continue;
        const md = midnight(y, m, d), gap = Math.abs(md + (ts.dep[0] + ts.dep[ts.dep.length - 1]) / 2 - n);
        if (!best || gap < best[0]) best = [gap, md];
      }
      mid = best ? best[1] : midnight(p.y, p.m, p.d);
    }
    const deps = ts.stops.map((s, k) => ({ t, si: s.i, pos: k, dep: ts.dep[k], mid, sched: mid + ts.dep[k] }));
    enrich(deps, true);
    const r = routeIdx[A.tripRoute[t]], dir = A.tripDir[t];
    const rd = r.dirs.find((x) => x.dir === dir);
    return { route: brief(r), headsign: dirLabel(r, dir, S.headsigns[A.tripHead[t]]),
      vehicle: v ? vehJson(v) : null, shape: rd ? rd.shape : [], canceled: DIS.canceled.has(String(id)),
      stops: deps.map((d) => ({ stop_id: stops[d.si].id, name: stops[d.si].name, lat: stops[d.si].lat,
        lon: stops[d.si].lon, sched: d.sched, eta: Math.round(d.eta), source: d.source,
        eta_low: d.eta_low ? Math.round(d.eta_low) : null, eta_high: d.eta_high ? Math.round(d.eta_high) : null,
        passed: !!d.passed, skipped: !!d.skip })) };
  }

  let metroCache = { at: 0, data: [] };
  function metroPositions() {
    const n = now();
    if (n - metroCache.at < 5) return metroCache.data;
    const p = parts(n), secs = p.h * 3600 + p.mi * 60 + p.s, out = [];
    for (const off of [0, -1]) {
      const [y, m, d] = addDays(p.y, p.m, p.d, off);
      const svc = services(y, m, d), s = secs - off * 86400;
      for (const pat of metroPats) {
        const t1 = A.patTripOff[pat];
        for (let t = lowerBound(A.tripStart, A.patTripOff[pat], A.patTripOff[pat + 1], s - 7300);
          t < A.patTripOff[pat + 1] && A.tripStart[t] <= s; t++) {
          if (!svc[A.tripSvc[t]]) continue;
          const ts = tripStops(t), last = ts.dep.length - 1;
          if (s > ts.dep[last]) continue;
          let i = 0;
          while (i < last - 1 && ts.dep[i + 1] <= s) i++;
          const f = Math.min(1, Math.max(0, (s - ts.dep[i]) / Math.max(1, ts.dep[i + 1] - ts.dep[i])));
          const r = routeIdx[A.tripRoute[t]];
          // the stations around it with their departure times (unix s), so the map can run the train
          // between them like a train: waiting at the platform, speeding up, slowing into the next one
          const legs = [];
          for (let k = Math.max(0, i - 1); k <= Math.min(last, i + 3); k++) legs.push([ts.lat[k], ts.lon[k], n - s + ts.dep[k]]);
          out.push({ id: "M" + A.tripId[t], trip_id: String(A.tripId[t]), route_id: r.id, kind: kindOf(r),
            direction_id: A.tripDir[t],
            lat: ts.lat[i] + f * (ts.lat[i + 1] - ts.lat[i]), lon: ts.lon[i] + f * (ts.lon[i + 1] - ts.lon[i]),
            headsign: S.headsigns[A.tripHead[t]], legs });
        }
      }
    }
    metroCache = { at: n, data: out };
    return out;
  }

  function vehicles(rid) {
    const buses = [...RT.vehicles.values()].filter((v) => !rid || v.route_id === rid).map(vehJson);
    // REM and exo trains are placed from their timetables; STM metro trains only with METRO_TIMES
    const metro = metroPositions().filter((m) => (!rid || m.route_id === rid) &&
      (METRO_TIMES || kindOf(routeById.get(m.route_id) || {}) !== "metro"));
    const routes = {};
    for (const v of [...buses, ...metro]) { const r = routeById.get(v.route_id); if (r) routes[v.route_id] = brief(r); }
    return { buses, metro, routes };
  }

  function search(q) {
    const toks = norm(q).split(/\s+/).filter(Boolean);
    if (!toks.length) return { stops: [], routes: [] };
    const routes = S.routes.filter((r) => norm(r.short) === toks[0] || toks.every((t) => norm(r.long).includes(t)))
      .slice(0, 8).map(brief);
    const seen = new Set(), found = [];
    for (const s of stops) {
      if (s.type !== 0 || !toks.every((t) => s.norm.includes(t))) continue;
      const k = s.name + "|" + s.code;
      if (seen.has(k)) continue;
      seen.add(k); found.push(s);
    }
    found.sort((a, b) => (!a.name.startsWith("Station")) - (!b.name.startsWith("Station")) || a.name.length - b.name.length);
    return { routes, stops: found.slice(0, 15).map((s) => ({ ...stopBrief(s),
      routes: [...stopRoutes[s.i]].map((r) => routeIdx[r].short).sort((a, b) => a.length - b.length || (a < b ? -1 : 1)) })) };
  }

  function allRoutes() {
    return S.routes.map(brief).sort((a, b) => RANK[a.type] - RANK[b.type] ||
      a.night - b.night || (parseInt(a.short_name) || 9999) - (parseInt(b.short_name) || 9999));
  }

  function status() {
    return { realtime_age: RT.updated ? Math.round(now() - RT.updated) : null,
      realtime_error: RT.error, vehicles: RT.vehicles.size, trip_updates: 0, has_key: !!liveSource(), live_source: liveSource(),
      model_loaded: true, model_metrics: M.metrics, model_version: M.v2 ? 2 : 1, model_method: M.method,
      model_days: M.days, model_test_pairs: M.test_pairs, data_built: S.built, feed_end: S.feed_end,
      feed_ends: S.feed_ends || {}, disruptions_age: DIS.updated ? Math.round(now() - DIS.updated) : null,
      skipped_stops: DIS.skips.size, canceled_trips: DIS.canceled.size, service_alerts: DIS.i3 ? DIS.alerts.length : null };
  }

  /* every line drawn once, faint, for the map background (one direction per line) */
  function network() {
    return S.routes.filter((r) => r.dirs.length).map((r) => ({ route_id: r.id, color: r.color, type: kindOf(r),
      night: r.night, shape: r.dirs[0].shape }));
  }

  /* ------------------------------------------------------------ trip planner
   * RAPTOR (round-based public transit routing) over the whole timetable, on the phone.
   * Walking is a first-class option: up to ~1.6 km to the first stop and from the last one,
   * ~750 m between stops, and a walk-only route is always compared. Walking time uses straight-line
   * distance x 1.25 (streets aren't straight) at 1.25 m/s (4.5 km/h).
   * STM metro: its timetable may only be used for trip lengths, so a metro leg costs the expected
   * wait (half the gap between trains) plus the ride time, and no departure time is shown. */
  const WALK_MS = 1.25, DETOUR = 1.25, MAX_ACCESS = 1600, MAX_XFER = 750, XFER_PAD = 60, SAME_STOP_XFER = 90, ROUNDS = 6;
  /* Changing metro lines inside a station: Lionel-Groulx and Snowdon are built for it (the main connections are
   * across the platform); Berri-UQAM and Jean-Talon mean stairs and long corridors. */
  const METRO_XFER = { STATION_M132: 45, STATION_M236: 45, STATION_M146: 180, STATION_M272: 150 };
  const xferSecs = (si, fromMetro, toMetro) => (fromMetro && toMetro ? METRO_XFER[stops[si].parent] ?? SAME_STOP_XFER : SAME_STOP_XFER);
  /* Very close to a stop, the street network can send you around a block (you snapped to the wrong side of a
   * building, or the way through a building or campus isn't mapped): within this distance a walk never counts
   * as longer than the straight line with the usual detour. */
  const NEAR_M = 250;
  const walkSecs = (m) => Math.round((m * DETOUR) / WALK_MS);
  let GRID = null, FP = null;
  const GLAT = 0.008, GLON = 0.0115;   // ~890 m x ~900 m cells at Montréal's latitude
  const cellKey = (a, b) => a * 100000 + b;
  function buildGrid() {
    GRID = new Map();
    for (const s of stops) {
      if (s.type !== 0 || !stopPats[s.i].length) continue;
      const k = cellKey(Math.floor(s.lat / GLAT), Math.floor(s.lon / GLON));
      if (!GRID.has(k)) GRID.set(k, []);
      GRID.get(k).push(s.i);
    }
    FP = Array.from({ length: stops.length }, () => null);
  }
  function stopsNear(lat, lon, maxM) {
    const out = [], r = Math.ceil(maxM / 850), a0 = Math.floor(lat / GLAT), b0 = Math.floor(lon / GLON);
    for (let a = a0 - r; a <= a0 + r; a++) for (let b = b0 - r; b <= b0 + r; b++) {
      for (const i of GRID.get(cellKey(a, b)) || []) {
        const d = haversine(lat, lon, stops[i].lat, stops[i].lon);
        if (d <= maxM) out.push([i, d]);
      }
    }
    return out;
  }
  // stops you can walk to from stop i to change vehicles (computed when first needed)
  function footpaths(i) {
    if (!FP[i]) {
      const T = WG && WG.st;
      if (T && T.e[i] !== 0xFFFFFFFF) {   // precomputed street walks to the stops around
        FP[i] = [];
        for (let k = T.fpOff[i]; k < T.fpOff[i + 1]; k++) FP[i].push([T.fpTo[k], Math.round(T.fpM[k] / WALK_MS) + XFER_PAD]);
        return FP[i];
      }
      const near = stopsNear(stops[i].lat, stops[i].lon, MAX_XFER).filter(([j]) => j !== i);
      const sn = WG && stopSnap(i);
      if (sn) {   // along streets (a stop across a highway or the tracks can be a long way round)
        const tree = wdijkstra(sn, MAX_XFER * 1.4, 2);
        FP[i] = near.map(([j, d]) => {
          const m = stopSnap(j) ? wcost(tree, stopSnap(j)) : d * DETOUR;
          return m <= MAX_XFER * 1.4 ? [j, Math.round(m / WALK_MS) + XFER_PAD] : null;
        }).filter(Boolean);
      } else FP[i] = near.map(([j, d]) => [j, walkSecs(d) + XFER_PAD]);
    }
    return FP[i];
  }
  /* ------------------------------------------------------------ walking along streets
   * data/walk.bin.gz: OpenStreetMap streets and paths near stops (tools/build_walk.py), downloaded once and
   * kept on the phone. Walks to and from stops (and between them, for the drawn route) follow real streets,
   * so a river or a highway is no longer crossed in a straight line. Without it, straight-line x 1.25. */
  const WALK_FILE = "data/walk.bin.gz?v=1";   // bump v when the network is rebuilt
  const KX = 111320 * Math.cos(45.5 * Math.PI / 180), KY = 111132;
  const WCLAT = 0.0025, WCLON = 0.0035;
  let WG = null, wgLoading = null, planQueue = Promise.resolve();
  // give the screen a turn (taps, typing) without the ~4 ms minimum, or the 1 s minimum in the background, of setTimeout
  const yieldCh = new MessageChannel(), yieldQ = [];
  yieldCh.port1.onmessage = () => yieldQ.shift()();
  const yieldNow = () => (globalThis.scheduler && scheduler.yield ? scheduler.yield() : new Promise((res) => { yieldQ.push(res); yieldCh.port2.postMessage(0); }));
  function loadWalk() {
    if (wgLoading) return wgLoading;
    wgLoading = (async () => {
      try {
        const r = await fetch(WALK_FILE);
        if (!r.ok) return null;
        let buf = await r.arrayBuffer();
        const b0 = new Uint8Array(buf, 0, 2);
        if (b0[0] === 0x1f && b0[1] === 0x8b) {
          if (typeof DecompressionStream === "undefined") return null;
          buf = await new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
        }
        if (new TextDecoder().decode(new Uint8Array(buf, 0, 4)) !== "DWLK") return null;
        const hl = new DataView(buf).getUint32(4, true);
        const h = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 8, hl)));
        const g = {};
        for (const k of ["vlat", "vlon", "eu", "ev", "elen", "goff", "glat", "glon", "ssE", "ssA", "ssO", "fpOff", "fpTo", "fpM"])
          if (h[k]) { const [t, off, len] = h[k]; g[k] = new TYPES[t](buf, 8 + hl + off, len); }
        // stop tables (where each stop meets the streets, walks between nearby stops) were built for one stop list
        const stopsOk = g.ssE && h.nstops === stops.length && stops[0].id === h.stop0 && stops[stops.length - 1].id === h.stopN;
        /* Building the network takes a moment on a phone, so it's done in small slices that hand the screen
         * back between them: typing and tapping never wait for it. */
        let sliceEnd = performance.now() + 8;
        const slice = async () => {
          if (performance.now() < sliceEnd) return;
          await yieldNow();
          sliceEnd = performance.now() + 8;
        };
        const loop = async (n, fn) => { for (let i = 0; i < n; ) { const stop = Math.min(n, i + 1024); for (; i < stop; i++) fn(i); await slice(); } };
        const [blat, blon] = h.base, sc = h.scale, V = g.vlat.length, E = g.eu.length;
        const lat = new Float64Array(V), lon = new Float64Array(V);
        await loop(V, (i) => { lat[i] = blat + g.vlat[i] * sc; lon[i] = blon + g.vlon[i] * sc; });
        const plat = new Float64Array(g.glat.length), plon = new Float64Array(g.glat.length);
        await loop(plat.length, (i) => { plat[i] = blat + g.glat[i] * sc; plon[i] = blon + g.glon[i] * sc; });
        // adjacency (each edge listed at both ends)
        const deg = new Uint32Array(V + 1);
        await loop(E, (e) => { deg[g.eu[e] + 1]++; deg[g.ev[e] + 1]++; });
        for (let i = 0; i < V; i++) deg[i + 1] += deg[i];
        const adj = new Uint32Array(2 * E), fill = deg.slice(0, V);
        await loop(E, (e) => { adj[fill[g.eu[e]]++] = e; adj[fill[g.ev[e]]++] = e; });
        const W = { V, E, lat, lon, plat, plon, eu: g.eu, ev: g.ev, elen: g.elen, goff: g.goff, adjOff: deg, adj, grid: new Map(),
          st: stopsOk ? { e: g.ssE, a: g.ssA, o: g.ssO, fpOff: g.fpOff, fpTo: g.fpTo, fpM: g.fpM } : null,
          bufs: [0, 1, 2].map(() => ({ dist: new Float64Array(V).fill(Infinity), par: new Int32Array(V), touched: [] })) };
        // segment grid for snapping a point to the nearest street (no temporary arrays: this runs over every edge)
        const cell = (a1, o1, a2, o2, e) => {
          for (let a = Math.floor(Math.min(a1, a2) / WCLAT), a9 = Math.floor(Math.max(a1, a2) / WCLAT); a <= a9; a++)
            for (let b = Math.floor(Math.min(o1, o2) / WCLON), b9 = Math.floor(Math.max(o1, o2) / WCLON); b <= b9; b++) {
              const key = a * 100000 + b;
              let c = W.grid.get(key);
              if (!c) W.grid.set(key, (c = []));
              if (c[c.length - 1] !== e) c.push(e);
            }
        };
        await loop(E, (e) => {
          let pa = lat[g.eu[e]], po = lon[g.eu[e]];
          for (let k = g.goff[e]; k < g.goff[e + 1]; k++) { cell(pa, po, plat[k], plon[k], e); pa = plat[k]; po = plon[k]; }
          cell(pa, po, lat[g.ev[e]], lon[g.ev[e]], e);
        });
        WG = W;   // only now: the planner never sees a half-built network
        return WG;
      } catch (e) { console.warn("walk graph unavailable", e); WG = null; return null; }
    })();
    return wgLoading;
  }
  // an edge's points from its u end to its v end, as [lat, lon]
  function edgePts(e) {
    const W = WG, out = [[W.lat[W.eu[e]], W.lon[W.eu[e]]]];
    for (let k = W.goff[e]; k < W.goff[e + 1]; k++) out.push([W.plat[k], W.plon[k]]);
    out.push([W.lat[W.ev[e]], W.lon[W.ev[e]]]);
    return out;
  }
  const segM = (p, q) => Math.hypot((q[1] - p[1]) * KX, (q[0] - p[0]) * KY);
  // nearest point on a street: edge, distance along it from its u end (in edge-length metres), distance away
  function wsnap(lat, lon, maxM = 250) {
    if (!WG) return null;
    const a0 = Math.floor(lat / WCLAT), b0 = Math.floor(lon / WCLON), seen = new Set();
    let best = null;
    for (let a = a0 - 1; a <= a0 + 1; a++) for (let b = b0 - 1; b <= b0 + 1; b++) {
      for (const e of WG.grid.get(a * 100000 + b) || []) {
        if (seen.has(e)) continue;
        seen.add(e);
        const pts = edgePts(e);
        let acc = 0, geo = 0;
        for (let k = 0; k + 1 < pts.length; k++) geo += segM(pts[k], pts[k + 1]);
        const f = geo > 0 ? WG.elen[e] / geo : 1;
        for (let k = 0; k + 1 < pts.length; k++) {
          const x1 = (pts[k][1] - lon) * KX, y1 = (pts[k][0] - lat) * KY, x2 = (pts[k + 1][1] - lon) * KX, y2 = (pts[k + 1][0] - lat) * KY;
          const dx = x2 - x1, dy = y2 - y1, L2 = dx * dx + dy * dy, sl = Math.sqrt(L2);
          const t = L2 > 0 ? Math.max(0, Math.min(1, -(x1 * dx + y1 * dy) / L2)) : 0;
          const d = Math.hypot(x1 + t * dx, y1 + t * dy);
          if (d <= maxM && (!best || d < best.off)) best = { e, off: d, a: (acc + t * sl) * f, L: WG.elen[e], lat, lon };
          acc += sl;
        }
      }
    }
    return best;
  }
  const stopSnaps = new Map();
  function stopSnap(i) {
    const T = WG && WG.st;
    if (T) { const e = T.e[i]; return e === 0xFFFFFFFF ? null : { e, a: T.a[i], off: T.o[i], L: WG.elen[e], lat: stops[i].lat, lon: stops[i].lon }; }
    if (!stopSnaps.has(i)) stopSnaps.set(i, wsnap(stops[i].lat, stops[i].lon, 300));
    return stopSnaps.get(i);
  }
  // shortest street distances from a snapped point, up to maxM (stops early once target is settled)
  function wdijkstra(src, maxM, slot, target = null) {
    const W = WG, buf = W.bufs[slot], { dist, par } = buf;
    for (const x of buf.touched) dist[x] = Infinity;   // reset only what the last search reached
    const touched = (buf.touched = []);
    const hc = [], hv = [];
    const push = (c, v) => {
      let i = hc.length; hc.push(c); hv.push(v);
      while (i > 0) { const p = (i - 1) >> 1; if (hc[p] <= c) break; hc[i] = hc[p]; hv[i] = hv[p]; i = p; }
      hc[i] = c; hv[i] = v;
    };
    const pop = () => {
      const c = hc[0], v = hv[0], lc = hc.pop(), lv = hv.pop();
      if (hc.length) {
        let i = 0;
        for (;;) {
          let m = 2 * i + 1;
          if (m >= hc.length) break;
          if (m + 1 < hc.length && hc[m + 1] < hc[m]) m++;
          if (hc[m] >= lc) break;
          hc[i] = hc[m]; hv[i] = hv[m]; i = m;
        }
        hc[i] = lc; hv[i] = lv;
      }
      return [c, v];
    };
    const u0 = W.eu[src.e], v0 = W.ev[src.e];
    dist[u0] = src.off + src.a; par[u0] = -1; push(dist[u0], u0); touched.push(u0);
    const dv = src.off + src.L - src.a;
    if (dv < dist[v0]) { dist[v0] = dv; par[v0] = -1; push(dv, v0); touched.push(v0); }
    let tBest = target ? direct(src, target) : Infinity;
    while (hc.length) {
      const [c, x] = pop();
      if (c > dist[x]) continue;
      if (c > maxM || c > tBest) break;
      if (target) {
        if (x === W.eu[target.e]) tBest = Math.min(tBest, c + target.a + target.off);
        if (x === W.ev[target.e]) tBest = Math.min(tBest, c + target.L - target.a + target.off);
      }
      for (let k = W.adjOff[x]; k < W.adjOff[x + 1]; k++) {
        const e = W.adj[k], y = W.eu[e] === x ? W.ev[e] : W.eu[e], nc = c + W.elen[e];
        if (nc < dist[y]) { if (dist[y] === Infinity) touched.push(y); dist[y] = nc; par[y] = e; push(nc, y); }
      }
    }
    return { src, dist, par };
  }
  // both points on the same street piece: walk straight along it
  const direct = (s, t) => (s.e === t.e ? Math.abs(s.a - t.a) + s.off + t.off : Infinity);
  function wcost(tree, t) {
    if (!t) return Infinity;
    const W = WG;
    return Math.min(direct(tree.src, t), tree.dist[W.eu[t.e]] + t.a + t.off, tree.dist[W.ev[t.e]] + t.L - t.a + t.off);
  }
  // part of an edge between two positions (edge-length metres from u), as points
  function edgeSlice(e, a1, a2) {
    const pts = edgePts(e);
    let geo = 0;
    const cum = [0];
    for (let k = 0; k + 1 < pts.length; k++) { geo += segM(pts[k], pts[k + 1]); cum.push(geo); }
    const f = WG.elen[e] > 0 ? geo / WG.elen[e] : 1, g1 = a1 * f, g2 = a2 * f;
    const at = (g) => {
      for (let k = 0; k + 1 < pts.length; k++) if (g <= cum[k + 1] || k === pts.length - 2) {
        const t = cum[k + 1] > cum[k] ? Math.max(0, Math.min(1, (g - cum[k]) / (cum[k + 1] - cum[k]))) : 0;
        return [pts[k][0] + t * (pts[k + 1][0] - pts[k][0]), pts[k][1] + t * (pts[k + 1][1] - pts[k][1])];
      }
      return pts[pts.length - 1];
    };
    const out = [at(g1)];
    if (g1 < g2) { for (let k = 1; k < pts.length - 1; k++) if (cum[k] > g1 && cum[k] < g2) out.push(pts[k]); }
    else { for (let k = pts.length - 2; k >= 1; k--) if (cum[k] < g1 && cum[k] > g2) out.push(pts[k]); }
    out.push(at(g2));
    return out;
  }
  // the street path from the tree's start to point t, as [lat, lon] points (start and end points included)
  function wpath(tree, t) {
    const W = WG, s = tree.src;
    const start = [s.lat, s.lon], end = [t.lat, t.lon];
    const viaU = tree.dist[W.eu[t.e]] + t.a, viaV = tree.dist[W.ev[t.e]] + t.L - t.a;
    if (direct(s, t) <= Math.min(viaU, viaV)) return [start, ...edgeSlice(s.e, s.a, t.a), end];
    let x = viaU <= viaV ? W.eu[t.e] : W.ev[t.e];
    const tail = edgeSlice(t.e, x === W.eu[t.e] ? 0 : t.L, t.a);
    const chain = [];   // vertices back to the start edge
    let guard = 0;
    while (tree.par[x] !== -1 && guard++ < 100000) {
      const e = tree.par[x], y = W.eu[e] === x ? W.ev[e] : W.eu[e];
      const pts = edgePts(e);
      chain.push(W.eu[e] === y ? pts : pts.reverse());   // from y to x
      x = y;
    }
    const head = edgeSlice(s.e, s.a, x === W.eu[s.e] ? 0 : s.L);
    const out = [start, ...head];
    for (let k = chain.length - 1; k >= 0; k--) out.push(...chain[k].slice(1));
    out.push(...tail.slice(1), end);
    return out;
  }
  // meters and path for a walk between two points not covered by a precomputed tree
  function wroute(a, b, maxM) {
    if (!a || !b) return null;
    const tree = wdijkstra(a, maxM, 2, b), m = wcost(tree, b);
    return m < Infinity ? { m, path: wpath(tree, b) } : null;
  }
  const isMetroPat = (p) => !METRO_TIMES && kindOf(routeIdx[A.tripRoute[A.patTripOff[p]]]) === "metro";
  const tTime = (t, k) => A.tripStart[t] + A.profTimes[A.profOff[A.tripProf[t]] + k];
  // the first trip of pattern p leaving position k at or after tau (seconds from the plan day's midnight)
  function earliestTrip(p, k, tau, svcs, cancel) {
    let best = null;
    const t1 = A.patTripOff[p + 1];
    for (const [shift, svc] of svcs) {
      const x = tau - shift;
      for (let t = lowerBound(A.tripStart, A.patTripOff[p], t1, x - 7300); t < t1; t++) {
        const st = A.tripStart[t];
        if (st > x + 5 * 3600 || (best && st + shift > best.dep)) break;
        if (!svc[A.tripSvc[t]] || cancel.has(A.tripId[t])) continue;
        const dep = tTime(t, k);
        if (dep < x) continue;
        if (!best || dep + shift < best.dep) best = { t, shift, dep: dep + shift };
      }
    }
    return best;
  }
  /* A metro line's trips are filed under several patterns (short turns, depot runs...), so the time between
   * trains has to count every pattern of the same line and direction at that platform, not just one. */
  const sibCache = new Map();
  function metroSiblings(p, k) {
    const key = p * 512 + k;
    let s = sibCache.get(key);
    if (!s) {
      const t0 = A.patTripOff[p], si = A.patStops[A.patOff[p] + k];
      s = stopPats[si].filter(([q, pos]) => A.patTripOff[q + 1] > A.patTripOff[q] && pos < A.patOff[q + 1] - A.patOff[q] - 1 &&
        A.tripRoute[A.patTripOff[q]] === A.tripRoute[t0] && A.tripDir[A.patTripOff[q]] === A.tripDir[t0]);
      sibCache.set(key, s);
    }
    return s;
  }
  // next departure of the line (any of its patterns) from that platform at or after tau
  function nextMetroDep(p, k, tau, svcs, cancel) {
    let best = Infinity;
    for (const [q, pos] of metroSiblings(p, k)) { const e = earliestTrip(q, pos, tau, svcs, cancel); if (e && e.dep < best) best = e.dep; }
    return best;
  }
  // metro: expected boarding time = arrival + half the gap between trains (only while trains run)
  function metroBoard(p, k, tau, svcs, cancel) {
    const a = earliestTrip(p, k, tau, svcs, cancel), first = nextMetroDep(p, k, tau, svcs, cancel);
    if (!a || first - tau > 1800) return null;
    const second = nextMetroDep(p, k, first + 1, svcs, cancel);
    const gap = Math.min(1200, Math.max(120, second < Infinity ? second - first : 600));
    return { ...a, board: tau + Math.round(gap / 2), gap };
  }

  const isTrainPat = (p) => kindOf(routeIdx[A.tripRoute[A.patTripOff[p]]]) === "train";
  /* needTrain: only routes that ride an exo train count. Every stop then has two states (index i: no
   * train yet, i + n: a train was taken); riding a train moves you to the second, and you can only
   * finish from it. */
  // planning runs in slices of ~10 ms with the screen getting a turn in between, so taps never wait for it
  let planSliceEnd = 0;
  const planYield = async () => { if (performance.now() >= planSliceEnd) { await yieldNow(); planSliceEnd = performance.now() + 10; } };
  async function raptor(access, egress, tau0, svcs, cancel, needTrain = false) {
    const n = stops.length, F = needTrain ? 2 : 1, N = n * F, best = new Float64Array(N).fill(Infinity);
    const arr = [new Float64Array(N).fill(Infinity)], par = [new Map()];
    let marked = new Set();
    for (const [i, w] of access) if (tau0 + w < arr[0][i]) { arr[0][i] = best[i] = tau0 + w; par[0].set(i, { kind: "access", w }); marked.add(i); }
    let target = Infinity;
    const results = [];
    for (let r = 1; r <= ROUNDS && marked.size; r++) {
      const prev = arr[r - 1], cur = new Float64Array(prev), P = new Map();
      arr.push(cur); par.push(P);
      // patterns through the stops improved last round, from their earliest such position
      const Q = new Map();
      for (const c of marked) {
        const f = (c / n) | 0;
        for (const [p, pos] of stopPats[c - f * n]) { const key = p * F + f, q = Q.get(key); if (q === undefined || pos < q) Q.set(key, pos); }
      }
      const newly = new Set();
      let nq = 0;
      for (const [key, pos0] of Q) {
        if ((++nq & 31) === 0) await planYield();
        const p = Math.floor(key / F), f = key - p * F, bOff = f * n, aOff = (needTrain && isTrainPat(p) ? 1 : f) * n;
        const o = A.patOff[p], len = A.patOff[p + 1] - o, metro = isMetroPat(p);
        let trip = null, bPos = -1, base = 0;   // base: virtual departure offset for the metro
        for (let k = pos0; k < len; k++) {
          const si = A.patStops[o + k], ia = si + aOff, i = si + bOff;
          if (trip) {
            const at = metro ? base + tTime(trip.t, k) : tTime(trip.t, k) + trip.shift;
            if (at < Math.min(best[ia], target)) {
              cur[ia] = best[ia] = at;
              P.set(ia, { kind: "ride", p, t: trip.t, shift: trip.shift, from: A.patStops[o + bPos] + bOff, bPos, aPos: k,
                metro, gap: trip.gap, board: trip.board });
              newly.add(ia);
            }
          }
          if (k === len - 1 || prev[i] === Infinity) continue;
          let pr = r - 1;
          while (pr > 0 && !par[pr].has(i)) pr--;
          const pp = par[pr].get(i);
          const ready = prev[i] + (pp && pp.kind === "ride" ? xferSecs(si, pp.metro, metro) : 0);
          if (metro) {
            const m = metroBoard(p, k, ready, svcs, cancel);
            // board here if it puts you on a train sooner than staying on the one you're on would have you here
            // (compare times at this station: each train's own timetable offset means nothing across trains)
            if (m && (!trip || m.board < base + tTime(trip.t, k))) { trip = m; bPos = k; base = m.board - tTime(m.t, k); }
          } else if (!trip || ready < tTime(trip.t, k) + trip.shift) {
            const e = earliestTrip(p, k, ready, svcs, cancel);
            if (e && (!trip || e.dep < tTime(trip.t, k) + trip.shift)) { trip = e; bPos = k; }
          }
        }
      }
      // walk to nearby stops to change vehicles
      for (const c of [...newly]) {
        const off = ((c / n) | 0) * n;
        for (const [j0, w] of footpaths(c - off)) {
          const j = j0 + off, at = cur[c] + w;
          if (at < Math.min(best[j], target)) { cur[j] = best[j] = at; P.set(j, { kind: "walk", from: c, w: w - XFER_PAD }); newly.add(j); }
        }
      }
      // best way to finish this round (walk from the last stop)
      let bestEnd = null;
      const eOff = (F - 1) * n;
      for (const [i0, w] of egress) { const i = i0 + eOff; if (cur[i] + w < (bestEnd ? bestEnd.at : Infinity)) bestEnd = { at: cur[i] + w, i, w }; }
      if (bestEnd && bestEnd.at < target) { target = bestEnd.at; results.push({ r, ...bestEnd }); }
      marked = newly;
    }
    return { results, par, arr };
  }

  function legsOf(res, par, mid0) {
    const legs = [], n = stops.length;   // stop states can be offset by n (train search): % n gives the stop
    let r = res.r, i = res.i;
    legs.push({ mode: "walk", toDest: true, from: i % n, secs: res.w });
    while (true) {
      // a stop's best time can carry over from an earlier round: its parent is stored in that round
      while (r > 0 && !par[r].has(i)) r--;
      const pa = par[r].get(i);
      if (!pa) break;
      if (pa.kind === "access") { legs.push({ mode: "walk", fromOrigin: true, to: i % n, secs: pa.w }); break; }
      if (pa.kind === "walk") { legs.push({ mode: "walk", from: pa.from % n, to: i % n, secs: pa.w }); i = pa.from; continue; }
      legs.push({ mode: "ride", ...pa, from: pa.from % n, to: i % n });
      i = pa.from; r--;
    }
    legs.reverse();
    return legs;
  }

  /* The forward search catches the first vehicle it can, which can mean waiting at a station for the
   * connection. Walk the route backwards and take, for every leg but the last, the latest trip that
   * still makes the next one: same arrival, less waiting, later departure. */
  // latest trip of any line (not the timetable-less metro) going from stop bs to stop as and arriving by deadline;
  // the same tracks can carry differently named lines (e.g. REM "A1" and "A4-A1")
  function latestTrip(p0, bs, as, deadline, svcs, cancel) {
    let best = null;
    for (const [p, bPos] of stopPats[bs]) {
      const t0 = A.patTripOff[p], t1 = A.patTripOff[p + 1];
      if (t1 <= t0 || isMetroPat(p)) continue;
      let aPos = -1;
      for (let k = bPos + 1; k < A.patOff[p + 1] - A.patOff[p]; k++) if (A.patStops[A.patOff[p] + k] === as) { aPos = k; break; }
      if (aPos < 0) continue;
      for (const [shift, svc] of svcs) {
        const x = deadline - shift;
        for (let t = lowerBound(A.tripStart, t0, t1, x + 1) - 1; t >= t0; t--) {
          if (A.tripStart[t] < x - 6 * 3600) break;
          if (!svc[A.tripSvc[t]] || cancel.has(A.tripId[t]) || tTime(t, aPos) > x) continue;
          const dep = tTime(t, bPos) + shift;
          if (!best || dep > best.dep) best = { t, shift, dep, p, bPos, aPos };
        }
      }
    }
    return best;
  }
  function tighten(legs, svcs, cancel) {
    let deadline = null;   // when we must be at the start of the following leg
    for (let n = legs.length - 1; n >= 0; n--) {
      const l = legs[n];
      if (l.mode === "walk") { if (deadline != null) deadline -= l.secs + (l.fromOrigin || l.toDest ? 0 : XFER_PAD); continue; }
      if (deadline != null) {
        const ride = tTime(l.t, l.aPos) - tTime(l.t, l.bPos);
        if (l.metro) l.board = Math.max(l.board, deadline - ride);
        else {
          const o = A.patOff[l.p];
          const lt = latestTrip(l.p, A.patStops[o + l.bPos], A.patStops[o + l.aPos], deadline, svcs, cancel);
          if (lt && lt.dep > tTime(l.t, l.bPos) + l.shift) Object.assign(l, { t: lt.t, shift: lt.shift, p: lt.p, bPos: lt.bPos, aPos: lt.aPos });
        }
      }
      const boardAt = l.metro ? l.board - Math.round(l.gap / 2) : tTime(l.t, l.bPos) + l.shift;
      const pv = legs[n - 1];
      deadline = boardAt - (pv && pv.mode === "ride" ? xferSecs(A.patStops[A.patOff[l.p] + l.bPos], pv.metro, l.metro) : 0);
    }
  }

  async function plan(fromLat, fromLon, toLat, toLon, at) {
    planSliceEnd = performance.now() + 10;
    if (!GRID) buildGrid();
    const t0 = at || now(), p = parts(t0), mid0 = midnight(p.y, p.m, p.d), tau0 = t0 - mid0;
    const svcs = [[0, services(p.y, p.m, p.d)], [-86400, services(...addDays(p.y, p.m, p.d, -1))], [86400, services(...addDays(p.y, p.m, p.d, 1))]];
    const cancel = new Set([...DIS.canceled].map(Number));
    const direct = haversine(fromLat, fromLon, toLat, toLon);
    // walking to the first stop and from the last one: along streets when the walking network covers both ends
    const MAX_STREET = 2000;
    const os = wsnap(fromLat, fromLon), ds = wsnap(toLat, toLon);
    const treeO = os ? wdijkstra(os, MAX_STREET + 300, 0) : null;
    await planYield();
    const treeD = ds ? wdijkstra(ds, MAX_STREET + 300, 1) : null;
    await planYield();
    const ends = (lat, lon, tree) => stopsNear(lat, lon, MAX_ACCESS).map(([i, d]) => {
      const sn = tree && stopSnap(i);
      if (!sn) return [i, walkSecs(d)];
      const m = d < NEAR_M ? Math.min(wcost(tree, sn), d * DETOUR) : wcost(tree, sn);
      return m <= MAX_STREET ? [i, Math.round(m / WALK_MS)] : null;   // farther on foot than it looks (river, highway...)
    }).filter(Boolean);
    const access = ends(fromLat, fromLon, treeO), egress = ends(toLat, toLon, treeD);
    await planYield();
    const opts = [];
    const seen = new Map();   // route signature -> option (the same trips found twice count once)
    const add = (res, par) => {
      const legs = legsOf(res, par, mid0);
      if (!legs[0] || !legs[0].fromOrigin) return { o: null, dup: true };   // safety: must start where you are
      if (!legs.some((l) => l.mode === "ride")) return { o: null, dup: true };   // walking past a stop isn't transit (walk-only is added below)
      tighten(legs, svcs, cancel);
      const sig = legs.filter((l) => l.mode === "ride").map((l) => l.p + ":" + l.bPos + ":" + l.aPos + ":" + (l.metro ? "" : l.t)).join("|");
      if (seen.has(sig)) return { o: seen.get(sig), dup: true };
      const o = journeyJson(legs, res.at, mid0, tau0, { fromLat, fromLon, toLat, toLon, svcs, cancel, street: !!(treeO || treeD) });
      seen.set(sig, o); opts.push(o);
      return { o, dup: false };
    };
    if (access.length && egress.length) {
      /* Search every departure in the next 75 minutes (range search): run the planner from now, then from
       * just after the earliest-arriving route leaves, and so on. The first run gives the EARLIEST ARRIVAL;
       * a later departure on a faster vehicle can give the SHORTEST TRIP (less time on the way). Each run
       * also returns routes with fewer changes. */
      const WINDOW = 75 * 60, MAX_RUNS = 12;
      let start = tau0;
      for (let run = 0; run < MAX_RUNS && start <= tau0 + WINDOW; run++) {
        const { results, par } = await raptor(access, egress, start, svcs, cancel);
        if (!results.length) break;
        let fastest = null;
        for (const res of results.slice().reverse()) { const a = add(res, par); if (!fastest) fastest = a; }
        if (!fastest.o) { start += 300; continue; }
        // next search starts just after this run's earliest route leaves (5 min later if nothing new turned up,
        // e.g. metro routes, which can be boarded any time)
        start = fastest.dup || fastest.o.legs.every((l) => l.mode === "walk") ? start + 300 : Math.max(start, fastest.o.leave - mid0) + 60;
      }
    }
    // walking the whole way is always on the table
    await planYield();
    if (direct < 8000) {
      const st = os && ds ? wroute(os, ds, Math.max(1500, direct * 2.5)) : null;
      const meters = Math.round(st ? st.m : direct * DETOUR), w = st ? Math.round(st.m / WALK_MS) : walkSecs(direct);
      opts.push({ walkOnly: true, leave: Math.round(t0), arrive: Math.round(t0 + w), duration: w, transfers: 0, walk_m: meters,
        legs: [{ mode: "walk", from: { lat: fromLat, lon: fromLon }, to: { lat: toLat, lon: toLon }, meters, secs: w,
          start: Math.round(t0), end: Math.round(t0 + w), toDest: true, fromOrigin: true, ...(st ? { path: st.path } : {}) }] });
    }
    // drop a route when another leaves no earlier, arrives no later, with no more changes and about as much walking
    opts.sort((a, b) => a.arrive - b.arrive || b.leave - a.leave || a.transfers - b.transfers || a.walk_m - b.walk_m);
    const keep = opts.filter((o, i) => (o.walkOnly && o.duration <= 45 * 60) || !opts.some((k, j) => j !== i &&
      k.arrive <= o.arrive && k.leave >= o.leave && k.transfers <= o.transfers && k.walk_m <= o.walk_m + 300 &&
      (j < i || k.arrive < o.arrive || k.leave > o.leave)));
    if (!keep.length) return { options: [], at: Math.round(t0), direct_m: Math.round(direct) };
    // the two "best" routes always come first and are labelled:
    //   earliest arrival (you get there first) and shortest trip (least time between leaving and arriving).
    //   When one route is both, it is simply the fastest.
    // picking the best: each bus counts 2 minutes extra (buses run late or bunch; a metro, REM or exo train
    // keeps time), so a train that is about as fast wins over a bus
    const busRides = (o) => o.legs.filter((l) => l.mode === "bus").length * 120;
    const eArr = (o) => o.arrive + busRides(o), eDur = (o) => o.duration + busRides(o);
    const earliest = keep.reduce((b, o) => (eArr(o) < eArr(b) || (eArr(o) === eArr(b) && o.duration < b.duration) ? o : b));
    const shortest = keep.reduce((b, o) => (eDur(o) < eDur(b) || (eDur(o) === eDur(b) && o.arrive < b.arrive) ? o : b));
    // a shortest trip that saves under a minute over the earliest arrival isn't worth a separate pick
    const sameish = shortest === earliest || eDur(earliest) - eDur(shortest) < 60;
    earliest.best = sameish ? "fastest" : "earliest";
    if (!sameish) shortest.best = "shortest";
    // other choices: skip ones that take far longer than the shortest trip (e.g. a much later, slower train)
    const rest = keep.filter((o) => o !== earliest && (sameish || o !== shortest) && o.duration <= shortest.duration * 1.5 + 20 * 60);
    // a metro-only route can be taken any time, so a "later departure" of it is no extra choice
    const lineSig = (o) => o.legs.filter((l) => l.mode !== "walk").map((l) => l.route.route_id + ":" + l.from.stop_id + ":" + l.to.stop_id).join("|");
    const shown = [earliest, ...(sameish ? [] : [shortest])], sigs = new Set(shown.map(lineSig));
    for (const o of rest) {
      const rides = o.legs.filter((l) => l.mode !== "walk"), sig = lineSig(o);
      if (rides.length && rides.every((l) => l.mode === "metro") && sigs.has(sig)) continue;
      sigs.add(sig); shown.push(o);
    }
    /* Rail (metro, REM, exo train) always gets a place when a route uses it: a competitive one (arrives within
     * 10 min of the best and takes at most 1.5 x the shortest + 10 min) stays in its normal place among the
     * first 6; a slower or much later one goes to the bottom of the list, labelled. */
    const isRail = (l) => l.mode === "metro" || l.mode === "rem" || l.mode === "train";
    const usesRail = (o) => o.legs.some(isRail);
    const competitive = (o) => o.arrive <= earliest.arrive + 600 && o.duration <= shortest.duration * 1.5 + 600;
    let options = shown.slice(0, 6);
    const railBest = keep.filter(usesRail).sort((a, b) => eArr(a) - eArr(b))[0];
    if (railBest && !options.some(usesRail)) {
      if (competitive(railBest)) {   // in arrival order after the labelled picks, in place of the last other choice
        const nb = sameish ? 1 : 2;
        const drop = options.length >= 6 ? options.findLastIndex((o, i) => i >= nb && !o.walkOnly) : -1;
        if (drop >= 0) options.splice(drop, 1);
        const at = options.findIndex((o, i) => i >= nb && o.arrive > railBest.arrive);
        options.splice(at < 0 ? options.length : at, 0, railBest);
      } else if (railBest.duration <= shortest.duration * 2 + 20 * 60) {
        railBest.train = railBest.legs.find(isRail).mode; options.push(railBest);
      }
    }
    /* exo trains: when none of the routes above takes one, look at the next two trains you could catch and pick
     * the quickest train route (each change counts 4 min, so a direct train beats a detour with two buses).
     * Competitive (see above) → in its normal place; otherwise at the bottom, labelled, if it takes at most
     * 1.5 x the shortest trip + 15 min. */
    const usesTrain = (o) => o.legs.some((l) => l.mode === "train");
    if (access.length && egress.length && !options.some(usesTrain) && !options.some((o) => o.train)) {
      const cands = keep.filter(usesTrain);
      let start = tau0;
      for (let run = 0; run < 2 && start <= tau0 + 3600; run++) {
        const { results, par } = await raptor(access, egress, start, svcs, cancel, true);
        let next = Infinity;
        for (const res of results) {
          const a = add(res, par);
          if (a.o && usesTrain(a.o)) {
            cands.push(a.o);
            next = Math.min(next, a.o.leave - mid0 + 60);   // next search: leaving just after this one
          }
        }
        if (next === Infinity) break;
        start = Math.max(start + 300, next);
      }
      const score = (o) => eDur(o) + 240 * o.transfers;
      const tb = cands.filter((o) => o.duration <= shortest.duration * 1.5 + 15 * 60).sort((x, y) => score(x) - score(y))[0];
      if (tb && !options.includes(tb)) {
        if (competitive(tb)) {
          const nb = sameish ? 1 : 2;
          const drop = options.length >= 6 ? options.findLastIndex((o, i) => i >= nb && !o.walkOnly && !usesRail(o)) : -1;
          if (drop >= 0) options.splice(drop, 1);
          const at = options.findIndex((o, i) => i >= nb && o.arrive > tb.arrive);
          options.splice(at < 0 ? options.length : at, 0, tb);
        } else { tb.train = "train"; options.push(tb); }
      }
    }
    // the walks of the routes shown: follow the streets on the map, with their real length
    if (WG) for (const o of options) {
      await planYield();
      for (const l of o.legs) {
        if (l.mode !== "walk" || l.path || !l.si) continue;
        const [fi, ti] = l.si;
        let r = null;
        if (fi < 0 && treeO && stopSnap(ti)) r = { m: wcost(treeO, stopSnap(ti)), path: wpath(treeO, stopSnap(ti)) };
        else if (ti < 0 && treeD && stopSnap(fi)) r = { m: wcost(treeD, stopSnap(fi)), path: wpath(treeD, stopSnap(fi)).reverse() };
        else if (fi >= 0 && ti >= 0) r = wroute(stopSnap(fi), stopSnap(ti), 1500);
        if (r && r.m < Infinity && (fi >= 0 && ti >= 0 || r.m <= l.secs * WALK_MS + 30)) {   // (else: a short cut through a building, drawn straight)
          l.path = r.path.map(([a, b]) => [+a.toFixed(6), +b.toFixed(6)]); l.meters = Math.round(r.m);
        }
      }
      o.walk_m = o.legs.filter((x) => x.mode === "walk").reduce((t, x) => t + x.meters, 0);
    }
    for (const o of options) for (const l of o.legs) delete l.si;
    return { options, at: Math.round(t0), direct_m: Math.round(direct) };
  }

  function journeyJson(legs, arriveTau, mid0, tau0, ends) {
    // walk legs: fill in coordinates and times; ride legs: stops, line, times
    const out = [];
    let clock = tau0;
    const pt = (i) => ({ name: stops[i].name, lat: stops[i].lat, lon: stops[i].lon, stop_id: stops[i].id, code: stops[i].code });
    // time the first vehicle leaves, so the first walk starts just in time
    const firstRide = legs.find((l) => l.mode === "ride");
    for (let n = 0; n < legs.length; n++) {
      const l = legs[n];
      if (l.mode === "walk") {
        const a = l.fromOrigin ? { lat: ends.fromLat, lon: ends.fromLon } : pt(l.from), b = l.toDest ? { lat: ends.toLat, lon: ends.toLon } : pt(l.to);
        const meters = Math.round(ends.street && (l.fromOrigin || l.toDest) ? l.secs * WALK_MS : haversine(a.lat, a.lon, b.lat, b.lon) * DETOUR);
        let start = clock;
        if (l.fromOrigin && firstRide) {
          const nx = legs[n + 1];
          start = Math.max(tau0, (nx.metro ? nx.board - nx.gap / 2 : tTime(nx.t, nx.bPos) + nx.shift) - l.secs);
        }
        out.push({ mode: "walk", from: a, to: b, meters, secs: l.secs, start: Math.round(mid0 + start), end: Math.round(mid0 + start + l.secs),
          si: [l.fromOrigin ? -1 : l.from, l.toDest ? -1 : l.to] });
        clock = start + l.secs;
        continue;
      }
      const r = routeIdx[A.tripRoute[l.t]], dir = A.tripDir[l.t], o = A.patOff[l.p];
      const path = [];
      for (let k = l.bPos; k <= l.aPos; k++) { const s = stops[A.patStops[o + k]]; path.push([s.lat, s.lon]); }
      const ride = tTime(l.t, l.aPos) - tTime(l.t, l.bPos);
      let dep, arrv, leg;
      if (l.metro) {
        dep = Math.max(clock, l.board - Math.round(l.gap / 2));
        arrv = l.board + ride;
        leg = { freq: [Math.round(l.gap / 60), Math.round(l.gap / 60)], wait: Math.round(l.gap / 2) };
        const g = freqAt(l.p, l.bPos, l.board, ends.svcs, ends.cancel);
        if (g) leg.freq = g;
      } else {
        dep = tTime(l.t, l.bPos) + l.shift;
        arrv = tTime(l.t, l.aPos) + l.shift;
        // live prediction for the boarding stop, when the bus is on the road
        const d = { t: l.t, si: A.patStops[o + l.bPos], pos: l.bPos, dep: tTime(l.t, l.bPos), mid: mid0 + l.shift, sched: mid0 + dep };
        enrich([d], true);
        leg = { trip_id: String(A.tripId[l.t]), live: d.source === "model" ? { eta: Math.round(d.eta), delay: d.delay_min } : null,
          typical_delay: d.typical_delay };
      }
      out.push({ mode: kindOf(r), route: brief(r), headsign: dirLabel(r, dir, S.headsigns[A.tripHead[l.t]]), direction_id: dir,
        from: pt(A.patStops[o + l.bPos]), to: pt(A.patStops[o + l.aPos]), stops: l.aPos - l.bPos, path,
        dep: Math.round(mid0 + dep), arr: Math.round(mid0 + arrv), ride_secs: ride, ...leg });
      clock = arrv;
    }
    for (let n = out.length - 1; n > 0; n--) {
      const a = out[n - 1], b = out[n];
      if (a.mode === "walk" || b.mode === "walk" || a.route.route_id !== b.route.route_id || a.direction_id !== b.direction_id || a.to.stop_id !== b.from.stop_id) continue;
      out.splice(n - 1, 2, { ...a, to: b.to, arr: b.arr, stops: a.stops + b.stops, path: [...a.path, ...b.path.slice(1)],
        ride_secs: b.arr - a.dep - (a.wait || 0) });
    }
    const rides = out.filter((x) => x.mode !== "walk");
    const leave = out[0].start ?? out[0].dep, arrive = Math.round(mid0 + arriveTau);
    return { leave, arrive, duration: arrive - leave, transfers: Math.max(0, rides.length - 1),
      walk_m: out.filter((x) => x.mode === "walk").reduce((s, x) => s + x.meters, 0), legs: out };
  }
  // metro: gap between trains around a time, as a [min, max] range in minutes
  function freqAt(p, k, tau, svcs, cancel) {
    const gaps = [];
    let e = nextMetroDep(p, k, tau - 900, svcs, cancel);
    for (let n = 0; e < Infinity && n < 6; n++) {
      const nx = nextMetroDep(p, k, e + 1, svcs, cancel);
      if (nx < Infinity && nx - e <= 1800) gaps.push((nx - e) / 60);   // not the overnight break
      e = nx;
    }
    if (!gaps.length) return null;
    const lo = Math.max(1, Math.round(Math.min(...gaps))), hi = Math.max(lo, Math.round(Math.max(...gaps)));
    return [lo, hi];
  }

  /* address search: goes through the Prochain Arrêt relay (which asks the Photon geocoder, built on
   * OpenStreetMap), so the geocoder never sees your internet address. Nothing is stored. */
  async function geocode(q, lang) {
    const base = relayURL();
    if (!base) throw new Error("no relay");
    const r = await fetch(`${base}/geocode?q=${encodeURIComponent(q)}&lang=${lang === "fr" ? "fr" : "en"}`, { cache: "default" });
    if (!r.ok) throw new Error("geocode " + r.status);
    const j = await r.json();
    return (j.features || []).map((f) => {
      const p = f.properties || {}, [lon, lat] = f.geometry.coordinates;
      const street = [p.housenumber, p.street].filter(Boolean).join(" ");
      const name = p.name || street || p.city || "";
      const sub = [p.name && street ? street : null, p.district || p.locality, p.city].filter((x) => x && x !== name).join(", ");
      return { name, sub, lat, lon, addr: !p.name };
    }).sort((a, b) => (/^\d/.test(q) ? b.addr - a.addr : 0))   // typed a street number: the plain address first
      .filter((x, i, all) => x.name && x.lat > 45.0 && x.lat < 46.2 && x.lon > -74.6 && x.lon < -72.9 &&
      // the same place listed twice (or several shops at one address): keep the first;
      // a chain's other branches (same name, elsewhere) stay
      !all.slice(0, i).some((y) => haversine(x.lat, x.lon, y.lat, y.lon) < (y.name === x.name ? 300 : 25)));
  }

  /* drop-in replacement for the old fetch("/api/...") */
  async function api(path) {
    const u = new URL(path, location.href), q = u.searchParams, seg = u.pathname.split("/").filter(Boolean).slice(1)
      .map(decodeURIComponent);
    switch (seg[0]) {
      case "status": return status();
      case "routes": return allRoutes();
      case "network": return network();
      case "search": return search(q.get("q") || "");
      case "nearby": return nearby(+q.get("lat"), +q.get("lon"), +(q.get("radius") || 650));
      case "stop": return stop(seg[1]);
      case "route":
        if (seg[2] === "times") return routeTimes(seg[1], +(q.get("dir") || 0));
        if (seg[2] === "upcoming") return upcoming(seg[1], +(q.get("dir") || 0), q.get("stop"));
        return route(seg[1]);
      case "trip": return trip(seg[1]);
      case "vehicles": return vehicles(q.get("route"));
      case "plan": {   // one at a time: plans share the walking network's work buffers
        await loadWalk();
        const run = planQueue.then(() => plan(+q.get("flat"), +q.get("flon"), +q.get("tlat"), +q.get("tlon"), +(q.get("at") || 0) || null));
        planQueue = run.catch(() => {});
        return run;
      }
    }
    throw new Error("404 " + path);
  }

  return { load, api, geocode, prepareWalk: () => loadWalk(), setKey, apiKey, liveSource, poll, pollDisruptions, dirShape: (rid, dir) => { const r = routeById.get(rid), d = r && r.dirs.find((x) => x.dir === dir); return d ? d.shape : null; },
    bucket: () => nowBucket(), clock,
    nextPoll: () => ({ at: nextPollAt, every: pollEvery }), recent: (id) => recent.get(id), _predict: predict, _features: features };
})();
