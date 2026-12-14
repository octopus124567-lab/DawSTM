/* Prochain Arrêt — UI (all data comes from engine.js, on the device) */
const $ = (s) => document.querySelector(s);
const panel = $("#panel");
const DEFAULT_LOC = [45.5153, -73.561]; // Berri-UQAM, used only if location is unavailable
const TZ = "America/Montreal";
const api = async (p) => Engine.api(p);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
let bootAt = Date.now();

/* ---------------------------------------------------------------- language (Français / English)
 * Picked on the welcome screen (or in the status panel); until then it follows the browser. */
const LANG = (() => {
  const s = localStorage.getItem("paLang");
  return s === "fr" || s === "en" ? s : (navigator.language || "").toLowerCase().startsWith("fr") ? "fr" : "en";
})();
const tr = (en, fr) => (LANG === "fr" ? fr : en);
function setLang(l) { localStorage.setItem("paLang", l); if (l !== LANG) location.reload(); }
document.documentElement.lang = LANG;
// the page's own fixed text
$("#q").placeholder = tr("Where to? Address, line, stop", "Où allez-vous ? Adresse, ligne, arrêt");
$("#cancel").textContent = tr("Cancel", "Annuler");
for (const [sel, en, fr] of [["#back", "Back", "Retour"], ["#locate", "Use my location", "Utiliser ma position"]]) {
  $(sel).title = tr(en, fr); $(sel).setAttribute("aria-label", tr(en, fr));
}
$("#grab").title = tr("Drag to resize", "Glisser pour redimensionner");
$("#status").title = tr("Live feed and model status", "État du flux en direct et du modèle");
$("#status span").textContent = tr("Connecting…", "Connexion…");
const CLOSE_BTN = `<button class="icon-btn close press" aria-label="${tr("Close", "Fermer")}">✕</button>`;

const state = {
  gps: null, gpsState: "pending", lastNearby: null,
  view: null, stack: [], vehicles: { buses: [], metro: [], routes: {} },
  focusRoute: null, focusDir: null, focusTrip: null, routeCache: {}, drawnKey: null,
};

// make :active work on iOS so presses feel physical
document.addEventListener("touchstart", () => {}, { passive: true });

/* ---------------------------------------------------------------- map
 * One MapLibre map draws everything on the GPU: the base map, every line, the route you opened, stops,
 * vehicles and your position. Zooming and panning are native, so nothing lags behind or pops in and out.
 * Zoom levels in this file are written the usual web-map way (16 = street level); MapLibre counts one
 * level lower (512-pixel tiles), hence GLZ(). */
// data licences (CC BY 4.0) need the sources named; STM's terms also ask that unofficial apps say so
const DATA_CREDIT = tr('Data: STM, exo, REM · <a href="legal.html">Unofficial app · Legal</a>',
  'Données : STM, exo, REM · <a href="legal.html">Appli non officielle · Mentions légales</a>');

/* ---------------------------------------------------------------- light / dark from the sun
 * Dark once the sun is below the horizon where you are (sunset to sunrise), light while it's up.
 * ?theme=dark / ?theme=light in the address forces one (for testing). */
function sunElevation(date, lat, lon) {
  const rad = Math.PI / 180, d = date.getTime() / 86400000 - 10957.5;   // days since J2000
  const g = (357.529 + 0.98560028 * d) * rad, q = 280.459 + 0.98564736 * d;
  const Lm = (q + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * rad, e = (23.439 - 0.00000036 * d) * rad;
  const ra = Math.atan2(Math.cos(e) * Math.sin(Lm), Math.cos(Lm)), dec = Math.asin(Math.sin(e) * Math.sin(Lm));
  const gmst = ((18.697374558 + 24.06570982441908 * d) % 24 + 24) % 24;
  const ha = (gmst * 15 + lon) * rad - ra;
  return Math.asin(Math.sin(lat * rad) * Math.sin(dec) + Math.cos(lat * rad) * Math.cos(dec) * Math.cos(ha)) / rad;
}
const FORCE_THEME = new URLSearchParams(location.search).get("theme");
const Theme = {
  dark: null,
  get c() {
    return this.dark
      ? { ink: "#EFC88B", paper: "#050517", accent: "#CF5C36", passed: "rgba(239,200,139,.3)", net: "#EFC88B", netOp: 0.13 }
      : { ink: "#050517", paper: "#FFFFFF", accent: "#CF5C36", passed: "rgba(5,5,23,.3)", net: "#050517", netOp: 0.13 };
  },
};
const STYLE = { light: "https://tiles.openfreemap.org/styles/positron", dark: "https://tiles.openfreemap.org/styles/dark" };
// quieter map (no shops/POIs or house numbers), repainted in the palette only:
// land = cream (black at night), everything else = a blend of black into cream (or cream into black)
const PAL = { black: [5, 5, 23], cream: [239, 200, 139] };
const mixPal = (a, b, t) => `rgb(${a.map((x, i) => Math.round(x + (b[i] - x) * t)).join(",")})`;
function tuneMap(ml) {
  const dark = Theme.dark, base = dark ? PAL.black : PAL.cream, fg = dark ? PAL.cream : PAL.black;
  const c = (t) => mixPal(base, fg, t);
  const set = (id, k, v) => { try { ml.setPaintProperty(id, k, v); } catch {} };
  for (const l of ml.getStyle().layers) {
    const id = l.id;
    if (/poi|housenumber|aerialway/.test(id)) { try { ml.setLayoutProperty(id, "visibility", "none"); } catch {} continue; }
    if (!dark) continue;   // daytime: the plain light map, no tint
    if (l.type === "background") set(id, "background-color", c(0));
    else if (l.type === "fill") {
      set(id, "fill-color", c(/water/.test(id) ? (dark ? 0.1 : 0.17) : /building/.test(id) ? 0.08 : /park|wood|grass|landcover|landuse/.test(id) ? 0.045 : 0.03));
      set(id, "fill-outline-color", c(0.1));
    } else if (l.type === "line") {
      set(id, "line-color", c(/water|river/.test(id) ? 0.17 : /boundary|admin/.test(id) ? 0.2 : /rail/.test(id) ? 0.22
        : /motorway|trunk|primary|major/.test(id) ? 0.24 : 0.14));
    } else if (l.type === "symbol") { set(id, "text-color", c(0.62)); set(id, "text-halo-color", c(0)); }
    else if (l.type === "fill-extrusion") set(id, "fill-extrusion-color", c(0.08));
  }
}
function applyTheme(force = false) {
  const loc = state.gps || DEFAULT_LOC;
  const dark = FORCE_THEME ? FORCE_THEME === "dark" : sunElevation(new Date(), loc[0], loc[1]) < -0.833;
  if (dark === Theme.dark && !force) return;
  const first = Theme.dark === null, was = Theme.c;
  Theme.dark = dark;
  if (!first) {   // what's drawn keeps its meaning: old paper/ink/passed become the new ones
    const now = Theme.c, swap = (x) => (x === was.paper ? now.paper : x === was.ink ? now.ink : x === was.passed ? now.passed : x);
    for (const f of [...Sel.lines, ...Sel.pts]) for (const k of ["c", "f"]) if (k in f.properties) f.properties[k] = swap(f.properties[k]);
    MD.sel = FC(Sel.lines); MD.selPts = FC(Sel.pts);
  }
  document.documentElement.classList.toggle("dark", dark);
  document.querySelector('meta[name="theme-color"]').content = dark ? "#050517" : "#FFFFFF";
  if (map && !first) map.setStyle(dark ? STYLE.dark : STYLE.light, { diff: false });   // our layers come back on style.load
  if (!first && state.view) { state.drawnKey = null; render(); }
}

const GLZ = (z) => z - 1;
const PHONE = matchMedia("(max-width: 760px)");
const FC = (features) => ({ type: "FeatureCollection", features });
const lngLat = (p) => [p[1], p[0]];
let map = null;
(function createMap() {
  const loc = DEFAULT_LOC;
  Theme.dark = FORCE_THEME ? FORCE_THEME === "dark" : sunElevation(new Date(), loc[0], loc[1]) < -0.833;
  document.documentElement.classList.toggle("dark", Theme.dark);
  const gl = (() => { try { const c = document.createElement("canvas"); return !!(c.getContext("webgl2") || c.getContext("webgl")); } catch { return false; } })();
  if (!gl || !window.maplibregl) {
    document.body.classList.add("no-map");
    $("#map").innerHTML = `<div class="no-map-msg">${tr("The map needs WebGL, which this browser has turned off. Everything else works.",
      "La carte a besoin de WebGL, désactivé dans ce navigateur. Tout le reste fonctionne.")}</div>`;
    return;
  }
  map = new maplibregl.Map({ container: "map", style: Theme.dark ? STYLE.dark : STYLE.light,
    center: lngLat(loc), zoom: GLZ(13), minZoom: GLZ(8), maxZoom: GLZ(19.5), maxBounds: [[-75.5, 44.7], [-72.0, 46.6]],
    attributionControl: false, dragRotate: false, pitchWithRotate: false, touchPitch: false, renderWorldCopies: false,
    fadeDuration: 0, maxTileCacheSize: 200, cancelPendingTileRequestsWhileZooming: true });
  map.touchZoomRotate.disableRotation();
  map.keyboard.disableRotation();
  map.addControl(new maplibregl.AttributionControl({ compact: PHONE.matches, customAttribution: DATA_CREDIT }), "bottom-left");   // the map style adds its own OpenFreeMap / OpenStreetMap credits
  map.on("style.load", installLayers);
  // phone: the credits start folded into the (i) button, so they never cover the route you're looking at
  if (PHONE.matches) map.once("load", () => { const a = $(".maplibregl-ctrl-attrib"); if (a) a.classList.remove("maplibregl-compact-show"); });
  // the map area changes size on desktop when the window does; on the phone it never does
  if (window.ResizeObserver) {
    let rq = 0;
    new ResizeObserver(() => { cancelAnimationFrame(rq); rq = requestAnimationFrame(() => map.resize()); }).observe($("#map"));
  }
})();
const lz = () => (map ? map.getZoom() + 1 : 13);

// everything we draw lives in these GeoJSON sources (kept here so a theme change can put it back)
const MD = { net: FC([]), sel: FC([]), selPts: FC([]), stops: FC([]), veh: FC([]), me: FC([]) };
function setData(id, fc) {
  MD[id] = fc;
  const s = map && map.getSource(id);
  if (s) s.setData(fc);
}
// zoom curve in web-map zoom levels
const zcurve = (kind, ...stops) => ["interpolate", kind, ["zoom"], ...stops.map((x, i) => (i % 2 ? x : GLZ(x)))];
// buses ("bs" = 1) are half size zoomed out, so 1000+ dots don't bury the city; trains, the metro and the bus you
// opened keep their size; from street level up everything is full size
const BS = (k) => (k === 1 ? 1 : ["case", ["==", ["get", "bs"], 1], k, 1]);
const VEH_R = (m) => zcurve(["exponential", 1.5],
  9, ["*", 1.4, m, BS(0.5)], 11, ["*", 2.2, m, BS(0.5)], 12.5, ["*", 3.4, m, BS(0.5)], 13.5, ["*", 6, m, BS(0.72)],
  14.5, ["*", 10.5, m], 15.5, ["*", 12.5, m], 17, ["*", 13.5, m]);
let netFade = 1;
// every line in its own colour; zoomed out every line fades to 20% (the bus web even less) so the map underneath
// and the vehicles read clearly, and comes back as you zoom into a neighbourhood
const NET_FAR = 0.2;
function netPaint(bus) {
  const op = bus ? (Theme.dark ? 0.2 : 0.16) : Theme.dark ? 0.6 : 0.5;
  return {
    "line-width": bus ? zcurve(["linear"], 11.5, 0.8, 13.5, 1.2, 14.5, 1.6) : zcurve(["linear"], 11.5, 2.2, 13.5, 2.6, 14.5, 3),
    "line-opacity": bus ? zcurve(["linear"], 11.5, Math.min(NET_FAR, op * 0.6) * netFade, 13.5, op * 0.8 * netFade, 14.5, op * netFade)
      : zcurve(["linear"], 11.5, NET_FAR * netFade, 13.5, op * netFade),
  };
}
function setNetFade(on) {
  const f = on ? 0.35 : 1;
  if (f === netFade) return;
  netFade = f;
  if (!map || !map.getLayer("net-bus")) return;
  for (const [id, bus] of [["net-bus", true], ["net-rail", false]]) map.setPaintProperty(id, "line-opacity", netPaint(bus)["line-opacity"]);
}
function installLayers() {
  tuneMap(map);
  for (const id of Object.keys(MD)) if (!map.getSource(id)) map.addSource(id, { type: "geojson", data: MD[id], ...(id === "net" ? { tolerance: 0.5 } : {}) });
  for (const [name, col] of [["arrow-cream", "#EFC88B"], ["arrow-black", "#050517"]]) {   // heading arrows, drawn at 2x
    if (map.hasImage(name)) continue;
    const c = document.createElement("canvas"); c.width = c.height = 128;
    const g = c.getContext("2d"); g.fillStyle = col; g.beginPath();
    g.moveTo(64, 20); g.lineTo(74, 35); g.lineTo(54, 35); g.closePath(); g.fill();
    map.addImage(name, g.getImageData(0, 0, 128, 128), { pixelRatio: 2 });
  }
  const C = Theme.c, round = { "line-cap": "round", "line-join": "round" };
  const add = (l) => { if (!map.getLayer(l.id)) map.addLayer(l); };
  add({ id: "net-bus", type: "line", source: "net", filter: ["==", ["get", "bus"], 1], layout: round, paint: { "line-color": ["get", "c"], ...netPaint(true) } });
  add({ id: "net-rail", type: "line", source: "net", filter: ["==", ["get", "bus"], 0], layout: round, paint: { "line-color": ["get", "c"], ...netPaint(false) } });
  // the route / trip / directions you opened
  const selLine = (id, kind, extra = {}) => add({ id, type: "line", source: "sel", filter: ["==", ["get", "kind"], kind], layout: round,
    paint: { "line-color": ["get", "c"], "line-width": ["get", "w"], "line-opacity": ["get", "o"], ...extra } });
  selLine("sel-case", "case");
  selLine("sel-dash", "dash", { "line-dasharray": [1.3, 2.7] });
  selLine("sel-solid", "solid");
  selLine("sel-dot", "dot", { "line-dasharray": [0, 2] });
  // stops around you, once zoomed in close
  add({ id: "stop-dot", type: "circle", source: "stops", minzoom: GLZ(16.5),
    paint: { "circle-radius": 3.5, "circle-color": C.paper, "circle-stroke-color": C.ink, "circle-stroke-width": 1.5, "circle-stroke-opacity": 0.7 } });
  add({ id: "sel-pt", type: "circle", source: "selPts",
    paint: { "circle-radius": ["get", "r"], "circle-color": ["get", "f"], "circle-stroke-color": ["get", "c"], "circle-stroke-width": ["get", "sw"],
      "circle-opacity": ["get", "o"], "circle-stroke-opacity": ["get", "o"] } });
  // your position's accuracy
  add({ id: "me-acc", type: "circle", source: "me", paint: { "circle-radius": 0, "circle-color": C.accent, "circle-opacity": 0.08,
    "circle-stroke-color": C.accent, "circle-stroke-width": 1, "circle-stroke-opacity": 0.5, "circle-pitch-alignment": "map" } });
  // vehicles: sizes are smooth functions of the zoom (specks for the whole island, numbered badges up close)
  const M = ["get", "m"], SW = ["get", "sw"], TS = ["get", "ts"];
  add({ id: "veh-arrow", type: "symbol", source: "veh", filter: ["==", ["get", "arrow"], 1],
    layout: { "icon-image": ["get", "arrowImg"], "icon-rotate": ["get", "bearing"], "icon-rotation-alignment": "map",
      "icon-size": zcurve(["exponential", 1.5], 13.5, ["*", 0.53, M], 14.5, ["*", 0.93, M], 15.5, ["*", 1.1, M], 17, ["*", 1.18, M]),
      "icon-allow-overlap": true, "icon-ignore-placement": true, "symbol-sort-key": ["get", "z"] },
    paint: { "icon-opacity": zcurve(["linear"], 13.4, 0, 13.9, 1) } });
  add({ id: "veh-dot", type: "circle", source: "veh", layout: { "circle-sort-key": ["get", "z"] },
    paint: { "circle-radius": VEH_R(M), "circle-color": ["get", "color"], "circle-opacity": ["get", "op"], "circle-stroke-opacity": ["get", "op"],
      "circle-stroke-color": ["get", "ring"],
      "circle-stroke-width": zcurve(["linear"], 10, ["*", 0.5, SW, BS(0.5)], 12.5, ["*", 0.9, SW, BS(0.5)], 14, ["*", 2, SW, BS(0.8)], 15, ["*", 2.5, SW]) } });
  add({ id: "veh-label", type: "symbol", source: "veh", filter: ["==", ["get", "lbl"], 1],
    layout: { "text-field": ["get", "label"], "text-font": ["Noto Sans Bold"],
      "text-size": zcurve(["linear"], 13.8, ["*", 6.5, TS], 15, ["*", 10.5, TS], 16, ["*", 11.5, TS]),
      "text-allow-overlap": true, "text-ignore-placement": true, "text-letter-spacing": -0.04, "symbol-sort-key": ["get", "z"] },
    paint: { "text-color": ["get", "tc"], "text-opacity": zcurve(["linear"], 13.7, 0, 14.2, 1) } });
  setAccRadius();
}

// ---- the route you opened: lines and points, with what a tap on each point does
const Sel = { lines: [], pts: [], acts: [] };
let selAnim = 0;
function selClear() { cancelAnimationFrame(selAnim); Sel.lines = []; Sel.pts = []; Sel.acts = []; selFlush(); }
function selLine(coords, c, w, o = 1, kind = "solid") {
  const f = { type: "Feature", geometry: { type: "LineString", coordinates: coords.map(lngLat) }, properties: { c, w, o, kind } };
  Sel.lines.push(f);
  return f;
}
function selPt(ll, { r, c, sw, f, o = 1, name = "", act = null }) {
  const k = act ? Sel.acts.push(act) - 1 : -1;
  Sel.pts.push({ type: "Feature", geometry: { type: "Point", coordinates: lngLat(ll) }, properties: { r, c, sw, f, o, name, k } });
}
function selFlush() { setData("sel", FC(Sel.lines)); setData("selPts", FC(Sel.pts)); }
// draw a line in from its start (the route you just opened)
function selDrawIn(...feats) {
  const full = feats.map((f) => f.geometry.coordinates);
  const t0 = performance.now(), DUR = 650;
  const step = (now) => {
    const k = Math.min(1, (now - t0) / DUR), e = 1 - Math.pow(1 - k, 3);
    feats.forEach((f, i) => { f.geometry.coordinates = full[i].slice(0, Math.max(2, Math.ceil(full[i].length * e))); });
    setData("sel", FC(Sel.lines));
    if (k < 1) selAnim = requestAnimationFrame(step);
  };
  cancelAnimationFrame(selAnim);
  selAnim = requestAnimationFrame(step);
}
function setStops(list) {
  setData("stops", FC(list.map((s) => ({ type: "Feature", geometry: { type: "Point", coordinates: [s.lon, s.lat] }, properties: { name: s.name, id: s.stop_id } }))));
}

// ---- taps and hover: the nearest thing under the finger (generous radius), points before vehicles before stops
function featuresAt(pt, r) {
  if (!map) return [];
  const layers = ["sel-pt", "veh-dot", "stop-dot"].filter((l) => map.getLayer(l));
  const fs = map.queryRenderedFeatures([[pt.x - r, pt.y - r], [pt.x + r, pt.y + r]], { layers });
  const rank = { "sel-pt": 0, "veh-dot": 1, "stop-dot": 2 };
  return fs.map((f) => {
    const q = map.project(f.geometry.coordinates);
    return { f, d: (q.x - pt.x) ** 2 + (q.y - pt.y) ** 2 - (f.layer.id === "veh-dot" ? (f.properties.z || 0) * 50 : 0) + rank[f.layer.id] * 30 };
  }).sort((a, b) => a.d - b.d).map((x) => x.f);
}
const tipOf = (f) => (f.layer.id === "veh-dot" ? f.properties.tip : esc(f.properties.name || ""));
let tipPopup = null;
function showTip(f, sticky) {
  if (!map) return;
  tipPopup ??= new maplibregl.Popup({ closeButton: false, closeOnClick: false, className: "vt", offset: 12, maxWidth: "260px" });
  tipPopup.setLngLat(f.geometry.coordinates).setHTML(tipOf(f)).addTo(map);
  clearTimeout(showTip.t);
  if (sticky) showTip.t = setTimeout(() => tipPopup.remove(), 2500);
}
if (map) {
  map.on("click", (e) => {
    const f = featuresAt(e.point, 16)[0];
    if (!f) { if (tipPopup) tipPopup.remove(); return; }
    const p = f.properties;
    if (f.layer.id === "veh-dot") return go({ type: "trip", id: p.trip });
    if (f.layer.id === "stop-dot") return go({ type: "stop", id: p.id });
    if (p.k >= 0 && Sel.acts[p.k]) return Sel.acts[p.k]();
    if (p.name) showTip(f, true);   // a point you can't open: just say what it is
  });
  let hoverT = 0;
  map.on("mousemove", (e) => {
    if (PHONE.matches || performance.now() - hoverT < 60) return;
    hoverT = performance.now();
    const f = featuresAt(e.point, 7)[0];
    map.getCanvas().style.cursor = f ? "pointer" : "";
    if (f && tipOf(f)) showTip(f, false); else if (tipPopup) tipPopup.remove();
  });
  map.on("mouseout", () => tipPopup && tipPopup.remove());
}

// ---- where you are
let meMarker = null, meAcc = null;
function drawMe(ll, acc) {
  if (!map) return;
  if (!meMarker) {
    const el = document.createElement("div"); el.className = "me";
    meMarker = new maplibregl.Marker({ element: el }).setLngLat(lngLat(ll)).addTo(map);
  } else meMarker.setLngLat(lngLat(ll));
  meAcc = { ll, acc: Math.min(acc || 30, 400) };
  setData("me", FC([{ type: "Feature", geometry: { type: "Point", coordinates: lngLat(ll) }, properties: {} }]));
  setAccRadius();
}
// accuracy circle in metres: pixels = metres / (metres per pixel), which halves with every zoom level
function setAccRadius() {
  if (!meAcc || !map || !map.getLayer("me-acc")) return;
  const k = meAcc.acc / (78271.517 * Math.cos(meAcc.ll[0] * Math.PI / 180));
  map.setPaintProperty("me-acc", "circle-radius", ["interpolate", ["exponential", 2], ["zoom"], 0, k, 22, k * 2 ** 22]);
}

// every line, faint, under everything else
async function drawNetwork() {
  const lines = (await api("/api/network")).filter((l) => l.shape.length > 1 && !l.night);
  setData("net", FC(lines.map((l) => ({ type: "Feature", geometry: { type: "LineString", coordinates: l.shape.map(lngLat) },
    properties: { c: "#" + l.color, bus: l.type === "bus" ? 1 : 0 } }))));
}

// phone: the list covers the bottom of the map, so aim at the part you can actually see
function visPad() {
  if (!PHONE.matches || state.searching) return [0, 0];
  const mapH = state.sheet === "low" ? innerHeight - SHEET_PEEK : innerHeight * 0.46;
  return [64, innerHeight - mapH + 40];   // (+ the row with the credits and location buttons)
}
function flyVis(ll, z, opts = {}) {
  if (!map) return;
  const [t, b] = visPad();
  // offset, not padding: MapLibre keeps a camera's padding and adds it to the next one, which made the
  // "whole route" zoom fail silently (the route could never fit in what was left)
  map.setPadding({ top: 0, bottom: 0, left: 0, right: 0 });
  map.flyTo({ center: lngLat(ll), zoom: GLZ(z), offset: [0, (t - b) / 2], duration: (opts.duration ?? 0.8) * 1000, essential: true });
}
function flyBoundsVis(pts, { padding = [30, 30], duration = 0.8, maxZoom = 18 } = {}) {
  if (!map || !pts.length) return;
  let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
  for (const [la, lo] of pts) { if (lo < w) w = lo; if (lo > e) e = lo; if (la < s) s = la; if (la > n) n = la; }
  const [t, b] = visPad();
  map.setPadding({ top: 0, bottom: 0, left: 0, right: 0 });
  map.fitBounds([[w, s], [e, n]], { padding: { top: padding[1] + t, bottom: padding[1] + b, left: padding[0], right: padding[0] },
    maxZoom: GLZ(maxZoom), duration: duration * 1000, essential: true });
}

/* ---------------------------------------------------------------- helpers */
const isRail = (r) => r && r.type !== "bus";
const KIND_LABEL = { metro: tr("Metro", "Métro"), rem: "REM", train: tr("exo train", "Train exo"), bus: "Bus" };
function badge(r, sm = false) {
  if (!r) return "";
  return `<span class="badge ${isRail(r) ? r.type : ""} ${sm ? "sm" : ""}"
    style="background:#${r.color};color:#${r.text_color}">${esc(r.short_name)}</span>`;
}
// the list's line label: a big plain number for buses, a coloured mark for rail lines
function lineMark(r) {
  return isRail(r) ? `<span class="lm rail ${r.type}" style="--c:#${r.color};--tc:#${r.text_color}">${esc(r.short_name)}</span>`
    : `<span class="lm">${esc(r.short_name)}</span>`;
}
const minsTo = (epoch) => Math.round((epoch * 1000 - Date.now()) / 60000);
const clock = (epoch) => new Date(epoch * 1000).toLocaleTimeString("en-CA",
  { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: TZ });
const isRT = (d) => d.source === "model" || d.source === "stm";
const RT_ICON = `<svg class="rt-ico" viewBox="0 0 12 12"><path d="M2 10a8 8 0 0 1 8-8" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round"/><path d="M2 6.5A4.5 4.5 0 0 1 6.5 2" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round"/></svg>`;
function distM(a, b) {
  const r = Math.PI / 180, x = Math.sin((b[0] - a[0]) * r / 2) ** 2 +
    Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin((b[1] - a[1]) * r / 2) ** 2;
  return 12742000 * Math.asin(Math.sqrt(x));
}
const here = () => state.gps || DEFAULT_LOC;

function delayClass(d) { return d == null ? "" : d >= 5 ? "vlate" : d >= 1.5 ? "late" : ""; }
// metro: how often trains run (STM's terms don't allow metro timetable countdowns)
const freqText = (d) => (d.freq ? `${tr("every", "aux")} ${d.freq[0] === d.freq[1] ? d.freq[0] : `${d.freq[0]}–${d.freq[1]}`} min` : tr("few trains now", "peu de trains"));
function bigTime(d) {
  if (d.source === "frequency") {
    return d.freq ? `<div class="big freq"><small>${tr("every", "aux")}</small>${d.freq[0] === d.freq[1] ? d.freq[0] : `${d.freq[0]}–${d.freq[1]}`}<small>min</small></div>`
      : `<div class="big freq" style="font-size:16px">${tr("few trains", "peu de trains")}</div>`;
  }
  const m = minsTo(d.eta);
  const cls = isRT(d) ? `rt ${delayClass(d.delay_min)}` : "";
  const ico = isRT(d) ? RT_ICON : "";
  if (m <= 0) return `<div class="big ${cls}">${tr("Now", "Maint.")}${ico}</div>`;
  if (m >= 60) return `<div class="big ${cls}" style="font-size:20px">${clock(d.eta)}${ico}</div>`;
  return `<div class="big ${cls}">${m}<small>min</small>${ico}</div>`;
}
function delayTag(d) {
  if (!isRT(d)) {
    if (d.typical_delay != null && d.typical_delay >= 1)
      return `<span class="tag sched" title="${tr("Median delay for this line at this hour", "Retard médian de cette ligne à cette heure")}">${tr("usually", "souvent")} +${Math.round(d.typical_delay)} min</span>`;
    return "";
  }
  const x = d.delay_min ?? 0;
  if (x <= -1) return `<span class="tag early">${Math.round(-x)} ${tr("min early", "min d'avance")}</span>`;
  if (x < 1.5) return `<span class="tag ok">${tr("On time", "À l'heure")}</span>`;
  return `<span class="tag ${x >= 5 ? "vlate" : "late"}">${Math.round(x)} ${tr("min late", "min de retard")}</span>`;
}
function sourceChip(d) {
  if (d.source === "frequency") return `<span class="src sched" title="${tr("Approximate train frequency", "Fréquence approximative des trains")}">${tr("Frequency", "Fréquence")}</span>`;
  return isRT(d)
    ? `<span class="src live" title="${tr("Predicted from the bus's live GPS position", "Prédit à partir de la position GPS du bus")}">${RT_ICON}${tr("Live GPS", "GPS en direct")}</span>`
    : `<span class="src sched" title="${tr("No live position yet: timetable time", "Pas encore de position en direct : heure de l'horaire")}">${tr("Schedule", "Horaire")}</span>`;
}
function occ(o) {
  const lvl = { empty: 1, many_seats: 1, few_seats: 2, standing: 3, crushed: 3, full: 3 }[o];
  if (!lvl) return "";
  const label = { 1: tr("Many seats", "Beaucoup de places"), 2: tr("Few seats", "Peu de places"), 3: tr("Standing room", "Places debout") }[lvl];
  return `<span class="occ l${lvl}" title="${label}"><i></i><i></i><i></i></span>`;
}
function ringColor(delay) {
  // palette only: cream ring = on time / no data, black ring = running late
  if (delay == null || delay < 1.5) return "#EFC88B";
  return "#050517";
}
/* ---------------------------------------------------------------- stop moved / cancelled warnings */
const WARN_ICON = `<svg viewBox="0 0 24 24" width="18" height="18" class="warn-ico"><path d="M12 3.5L2.5 20h19L12 3.5z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><path d="M12 10v4.5" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/><circle cx="12" cy="17.2" r="1.25" fill="currentColor"/></svg>`;
const issueTitle = (it) => ({ moved: tr("Stop moved", "Arrêt déplacé"), cancelled: tr("Stop cancelled", "Arrêt annulé"),
  notice: tr("Service notice", "Avis de service") }[it.kind] || tr("Stop not served", "Arrêt non desservi"));
function issueText(it) {
  if (it.text) return esc(it.text);
  const n = it.skipped, rail = isRail(it.route), line = esc(it.route.short_name);
  if (LANG === "fr") return `${n > 1 ? `Les ${n} prochains ${rail ? "trains" : "bus"} de la ligne ${line} ne s'arrêtent pas` :
    `Le prochain ${rail ? "train" : "bus"} de la ligne ${line} ne s'arrête pas`} ici, souvent à cause d'un détour, d'un arrêt déplacé ou d'une fermeture.`;
  return `${n > 1 ? `The next ${n} ${rail ? "trains" : "buses"}` : `The next ${rail ? "train" : "bus"}`} on line ${line} ${n > 1 ? "are" : "is"} skipping this stop, usually because of a detour, a moved stop or a closure.`;
}
// a warning block; tapping the suggestion opens the closest stop that's still served
function issueBox(it, dir = null) {
  const a = it.alt;
  return `<div class="alert"><div class="alert-ico">${WARN_ICON}</div><div class="alert-body">
    <div class="alert-title">${issueTitle(it)} <span class="muted">· ${tr("line", "ligne")} ${esc(it.route.short_name)}</span></div>
    <div class="alert-text">${issueText(it)}</div>
    ${a ? `<button class="alert-alt press" data-alt="${esc(a.stop_id)}" data-alt-r="${esc(it.route.route_id)}" data-alt-d="${dir ?? ""}">
      <span>${tr("Closest stop still served:", "Arrêt desservi le plus proche :")} <b>${esc(a.name)}</b> · ${a.distance < 1000 ? a.distance + " m" : (a.distance / 1000).toFixed(1) + " km"}</span>
      <svg viewBox="0 0 24 24" width="14" height="14"><path d="M9 6l6 6-6 6" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg></button>` : ""}
  </div></div>`;
}
function wireAlerts(root = panel) {
  root.querySelectorAll("[data-alt]").forEach((el) => (el.onclick = (e) => {
    e.stopPropagation();
    const d = el.dataset.altD;
    go({ type: "route", id: el.dataset.altR, dir: d === "" ? null : +d, stop: el.dataset.alt });
  }));
}
// short tag for a departure that won't come
const offTag = (x) => (x.canceled ? `<span class="tag vlate">${tr("Cancelled", "Annulé")}</span>` : x.skips_stop ? `<span class="tag vlate">${tr("Skips this stop", "Ne s'arrête pas ici")}</span>` : "");
const isOff = (x) => x.canceled || x.skips_stop;

/* ---------------------------------------------------------------- pins (saved on this phone) */
const PIN_ICON = `<svg viewBox="0 0 24 24" width="20" height="20"><path d="M14.5 3.5l6 6-2.3.8-3.7 3.7.4 4.5-1.9 1.9-3.6-3.6L4.5 21.7l-1-1 5.4-5.4-3.6-3.6 1.9-1.9 4.5.4 3.7-3.7z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>`;
const STOP_ICON = `<svg viewBox="0 0 24 24" width="18" height="18"><path d="M12 22s7-6.2 7-12a7 7 0 1 0-14 0c0 5.8 7 12 7 12z" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="12" cy="10" r="2.6" fill="currentColor"/></svg>`;
const Pins = {
  all() { try { return JSON.parse(localStorage.getItem("pins") || "[]"); } catch { return []; } },
  key: (p) => (p.type === "route" ? `route|${p.id}|${p.dir}|${p.stop}` : `stop|${p.id}`),
  has(p) { const k = Pins.key(p); return Pins.all().some((x) => Pins.key(x) === k); },
  toggle(p) {
    const k = Pins.key(p), a = Pins.all(), on = !a.some((x) => Pins.key(x) === k);
    localStorage.setItem("pins", JSON.stringify(on ? [...a, p] : a.filter((x) => Pins.key(x) !== k)));
    state.pinnedHTML = null;
    return on;
  },
};
const pinButton = (p) => `<button class="pin-btn press ${Pins.has(p) ? "on" : ""}" aria-label="${tr("Pin", "Épingler")}" aria-pressed="${Pins.has(p)}">${PIN_ICON}</button>`;
function wirePin(p) {
  const b = panel.querySelector(".pin-btn");
  if (!b) return;
  b.onclick = (e) => {
    e.stopPropagation();
    const on = Pins.toggle(p);
    b.classList.toggle("on", on); b.setAttribute("aria-pressed", on);
    b.classList.remove("pop"); void b.offsetWidth; b.classList.add("pop");
  };
}
const enc = encodeURIComponent;
// pinned lines and stops, shown under the nearby list
async function renderPinned(box) {
  const pins = Pins.all();
  if (!pins.length) {
    box.innerHTML = `<div class="pin-tip">${tr("Open any line or stop and tap", "Ouvrez une ligne ou un arrêt et touchez")} ${PIN_ICON.replace('width="20" height="20"', 'width="15" height="15"')} ${tr("to keep it here.", "pour l'épingler ici.")}</div>`;
    return;
  }
  const rows = await Promise.all(pins.map(async (p, i) => {
    try {
      if (p.type === "route") {
        const [det, up] = await Promise.all([getRoute(p.id),
          api(`/api/route/${enc(p.id)}/upcoming?dir=${p.dir}&stop=${enc(p.stop)}`)]);
        const [f, ...rest] = up.departures.filter((x) => !isOff(x)).slice(0, 3);
        const warn = up.issue ? `<div class="nl-warn">${WARN_ICON}<span>${issueTitle(up.issue)}${up.issue.alt ? ` · ${tr("try", "essayez")} ${esc(up.issue.alt.name)}` : ""}</span></div>` : "";
        const then = rest.length ? `${tr("then", "puis")} ${rest.map((x) => minsLabel(x.eta)).join(", ")}${rest.every((x) => minsTo(x.eta) < 60) ? " min" : ""}` : "";
        return `<div class="nl-line" style="--c:#${det.route.color}"><div class="nl-id">${lineMark(det.route)}</div><div class="nl-dirs">
          <div class="nl-dir" data-pin="${i}"><div class="nl-to"><div class="nl-head">${esc(p.label || f?.headsign || "")}</div>
            <div class="nl-then">${[esc(up.stop.name), f ? then : tr("none in the next 4 h", "aucun d'ici 4 h")].filter(Boolean).join(" · ")}</div>${warn}</div>
          <div class="nl-min">${f ? bigTime(f) : `<div class="big" style="color:var(--ink-3)">–</div>`}</div></div></div></div>`;
      }
      const d = await api(`/api/stop/${enc(p.id)}`);
      const deps = d.departures.filter((x) => !isOff(x)).slice(0, 4);
      const warn = d.issues.length ? `<div class="nl-warn">${WARN_ICON}<span>${issueTitle(d.issues[0])} ${tr("for", "pour")} ${d.issues.map((x) => esc(x.route.short_name)).join(", ")}</span></div>` : "";
      return `<div class="nl-line"><div class="nl-id"><span class="lm stopmark">${STOP_ICON}</span></div><div class="nl-dirs">
        <div class="nl-dir" data-pin="${i}"><div class="nl-to"><div class="nl-head">${esc(d.stop.name)}</div>
          <div class="nl-then">${deps.slice(1).map((x) => (x.source === "frequency" ? `${esc(x.route.short_name)} ${freqText(x)}` : minsTo(x.eta) < 60 ? `${esc(x.route.short_name)} ${tr("in", "dans")} ${minsLabel(x.eta)} min` : `${esc(x.route.short_name)} ${tr("at", "à")} ${clock(x.eta)}`)).join(" · ") || tr("No departures soon", "Aucun départ bientôt")}</div>${warn}</div>
        <div class="nl-min">${deps[0] ? `<div class="pin-first">${esc(deps[0].route.short_name)}</div>${bigTime(deps[0])}` : ""}</div></div></div></div>`;
    } catch { return ""; }
  }));
  if (!box.isConnected) return;
  state.pinnedHTML = `<div class="list-title">${tr("Pinned", "Épinglés")}</div><div class="nl">${rows.join("")}</div>`;
  box.innerHTML = state.pinnedHTML;
  wirePinnedRows(box, pins);
}
function wirePinnedRows(box, pins) {
  box.querySelectorAll("[data-pin]").forEach((el) => (el.onclick = () => {
    const p = pins[+el.dataset.pin];
    go(p.type === "route" ? { type: "route", id: p.id, dir: p.dir, stop: p.stop } : { type: "stop", id: p.id });
  }));
}
const minsLabel = (eta) => (minsTo(eta) >= 60 ? clock(eta) : `${Math.max(0, minsTo(eta))}`);

/* ---------------------------------------------------------------- navigation + motion */
/* Back: the arrow in the search bar, and your phone's own back button or gesture (each screen you open is a
 * step in the browser history), both go to the previous screen; while searching they close the search. */
function go(view) {
  if (state.sheet === "low") setSheet("half");   // bring the list back up to show what you tapped
  if (state.view) state.stack.push(state.view);
  state.view = view;
  if (!state.searching) history.pushState({ pa: state.stack.length }, "");
  closeSearch(false);
  render({ first: true, dir: "fwd" });
}
function stepBack() {
  if (state.searching) return closeSearch();
  if (!state.stack.length) return;
  state.view = state.stack.pop();
  render({ first: true, dir: "back" });
}
addEventListener("popstate", stepBack);
function goHome() {
  state.stack = [];
  state.view = { type: "home" };
  render({ first: true, dir: "back" });
}
$("#back").onclick = () => (history.state && history.state.pa ? history.back() : stepBack());

/* ---------------------------------------------------------------- phone: slide the list down for more map
 * Drag the handle (or pull down on the list when it's scrolled to the top) to lower the list so only
 * a strip stays visible; tap the handle or drag it back up to raise it. */
const SHEET_PEEK = 150;   // px of list left showing when lowered
function setSheet(s) {
  state.sheet = s;
  document.body.classList.toggle("sheet-low", s === "low");
  $("#grab").setAttribute("aria-label", s === "low" ? tr("Show the list", "Afficher la liste") : tr("Show more map", "Agrandir la carte"));
}
(function sheetDrag() {
  const appEl = $("#app"), grab = $("#grab");
  const phone = matchMedia("(max-width: 760px)");
  const halfH = () => innerHeight * 0.46, lowH = () => innerHeight - SHEET_PEEK;
  const sheetTop = () => $("#sheet").getBoundingClientRect().top + 18;   // = the visible map height
  let d = null;
  const begin = (y, fromPanel) => {
    if (!phone.matches || state.searching) return;
    const now = performance.now();
    d = { y, h: sheetTop(), moved: false, fromPanel, lastY: y, lastT: now, v: 0 };
  };
  const move = (y, e) => {
    if (!d) return;
    const dy = y - d.y;
    if (!d.moved) {
      if (Math.abs(dy) < 8) return;
      // from the list itself only a pull-down at the top (or any drag while lowered) moves the sheet;
      // everything else is a normal scroll
      if (d.fromPanel && !(state.sheet === "low" || (panel.scrollTop <= 0 && dy > 0))) { d = null; return; }
      d.moved = true;
      appEl.classList.add("dragging");
    }
    if (e.cancelable) e.preventDefault();
    const now = performance.now();
    d.v = (y - d.lastY) / Math.max(1, now - d.lastT); d.lastY = y; d.lastT = now;
    const h = Math.max(halfH() - 40, Math.min(lowH() + 24, d.h + dy));
    appEl.style.setProperty("--map-h", h + "px");
  };
  const end = () => {
    if (!d) return;
    const s = d; d = null;
    if (!s.moved) { if (!s.fromPanel) setSheet(state.sheet === "low" ? "half" : "low"); return; }   // tap = toggle
    const h = sheetTop();
    const low = s.v > 0.35 ? true : s.v < -0.35 ? false : h > (halfH() + lowH()) / 2;
    appEl.classList.remove("dragging");
    appEl.style.removeProperty("--map-h");
    setSheet(low ? "low" : "half");
  };
  grab.addEventListener("pointerdown", (e) => { grab.setPointerCapture(e.pointerId); begin(e.clientY, false); });
  grab.addEventListener("pointermove", (e) => move(e.clientY, e));
  grab.addEventListener("pointerup", end);
  grab.addEventListener("pointercancel", end);
  panel.addEventListener("touchstart", (e) => begin(e.touches[0].clientY, true), { passive: true });
  panel.addEventListener("touchmove", (e) => move(e.touches[0].clientY, e), { passive: false });
  panel.addEventListener("touchend", end);
  panel.addEventListener("touchcancel", end);
  setSheet("half");
})();

let animTimer;
function animateIn(dir) {
  clearTimeout(animTimer);
  panel.classList.remove("enter", "enter-fwd", "enter-back", "enter-fade");
  let i = 0;
  for (const el of panel.querySelectorAll(":scope > *, .line > .ls, .up-list > *, .nl > *"))
    el.style.setProperty("--i", Math.min(i++, 14));
  void panel.offsetWidth;  // restart animation
  panel.classList.add("enter", dir === "back" ? "enter-back" : dir === "fwd" ? "enter-fwd" : "enter-fade");
  animTimer = setTimeout(() => panel.classList.remove("enter", "enter-fwd", "enter-back", "enter-fade"), 1100);
}

async function render({ first = false, dir = null } = {}) {
  const v = state.view;
  if (!v || state.searching) return;
  $("#back").hidden = state.stack.length === 0;
  $("#float").classList.toggle("has-back", state.stack.length > 0);
  setNetFade(v.type === "route" || v.type === "trip" || v.type === "ride");
  document.body.classList.toggle("view-home", v.type === "home");
  if (v.type === "home" && first) renderPlaceChips();
  try {
    if (v.type === "home") await viewHome(first);
    else if (v.type === "stop") await viewStop(v.id, first);
    else if (v.type === "route") await viewRoute(v, first);
    else if (v.type === "trip") await viewTrip(v, first);
    else if (v.type === "ride") await viewRide(v, first);
    else if (v.type === "plan") await viewPlan(v, first);
    if (state.view === v && !state.searching) rideBar(v);
    if (first) { if (dir) panel.scrollTop = 0; animateIn(dir); }
  } catch (e) {
    console.error(e);
    if (first) panel.innerHTML = `<div class="empty">${tr("Couldn't load this view.", "Impossible d'afficher cette page.")}<br><small>${esc(e.message)}</small></div>`;
  }
}

/* keep the open screen current (see the boot code for what calls this) */
let viewTimer = 0, viewBusy = false, viewAgain = false, viewAt = Date.now();
async function refreshView() {
  if (!refreshView.armed) return;
  clearTimeout(viewTimer);
  if (document.visibilityState !== "visible") return;
  if (viewBusy) { viewAgain = true; return; }
  viewBusy = true;
  try { await render(); } finally {
    viewBusy = false; viewAt = Date.now();
    if (viewAgain) { viewAgain = false; refreshView(); }
    else viewTimer = setTimeout(refreshView, 20000);
  }
}

/* ---------------------------------------------------------------- location (follows your GPS) */
/* Battery: network/Wi-Fi accuracy (tens of metres) is plenty for nearby stops, and it costs far less than GPS.
 * The watch stops while the app is in the background and starts again when you come back. */
let gpsWatch = null;
function startGPS() {
  if (!navigator.geolocation) { state.gpsState = "denied"; return; }
  if (gpsWatch != null) return;
  if (!startGPS.wired) {
    startGPS.wired = true;
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) { if (gpsWatch != null) { navigator.geolocation.clearWatch(gpsWatch); gpsWatch = null; } }
      else if (state.gpsState === "ok" || state.gpsState === "pending") startGPS();
    });
  }
  gpsWatch = navigator.geolocation.watchPosition((p) => {
    const ll = [p.coords.latitude, p.coords.longitude];
    if (!(ll[0] > 45.3 && ll[0] < 45.8 && ll[1] > -74.1 && ll[1] < -73.3)) {
      state.gpsState = "outside";
      if (state.view?.type === "home") render();
      return;
    }
    const first = !state.gps;
    if (first) localStorage.setItem("locOn", "1");
    state.gps = ll;
    state.gpsState = "ok";
    drawMe(ll, p.coords.accuracy);
    if (first) applyTheme();   // sunset where you actually are
    if (state.view?.type !== "home") return;
    if (first) { flyVis(ll, 16, { duration: 0.9 }); render({ first: true }); }
    else if (!state.lastNearby || distM(ll, state.lastNearby) > 75) render();
  }, (e) => {
    if (e.code === 1) { state.gpsState = "denied"; if (state.view?.type === "home") render({ first: true }); }
  }, { enableHighAccuracy: false, maximumAge: 30000, timeout: 20000 });
}
/* Location is off until you turn it on (privacy by default). Once allowed, it starts by itself next time. */
async function initLocation() {
  let on = localStorage.getItem("locOn") === "1";
  if (!on && navigator.permissions) {
    try { on = (await navigator.permissions.query({ name: "geolocation" })).state === "granted"; } catch {}
  }
  if (on) return startGPS();
  state.gpsState = "off";
  if (state.view?.type === "home") render({ first: true });
}
function enableLocation() {
  state.gpsState = "pending"; bootAt = Date.now();
  startGPS();
  if (state.view?.type === "home") render({ first: true });
}
/* The location button: centres the map on you; pressed again once you're in view, it zooms out to the whole
 * island. Its arrow turns into a Montréal island while that second press is what it will do. */
const CITY_PTS = [[45.405, -73.965], [45.70, -73.48]];   // the island, end to end
function atMe() {   // you are near the middle of the visible map, at street level
  if (!map || !state.gps) return false;
  const c = map.getContainer(), [t, b] = visPad(), p = map.project(lngLat(state.gps));
  return lz() >= 14.5 && Math.hypot(p.x - c.clientWidth / 2, p.y - (t + c.clientHeight - b) / 2) < 70;
}
function locateIcon(city = atMe()) {
  const b = $("#locate");
  if (b.classList.contains("city") === city) return;
  b.classList.toggle("city", city);
  const t = city ? tr("See the whole city", "Voir toute la ville") : tr("Use my location", "Utiliser ma position");
  b.title = t; b.setAttribute("aria-label", t);
}
$("#locate").onclick = () => {
  if (state.gpsState === "off") return enableLocation();
  if (state.gps && $("#locate").classList.contains("city")) {
    // phone: the list slides down first, then the island fills the map
    const low = PHONE.matches && state.sheet !== "low";
    if (low) setSheet("low");
    setTimeout(() => flyBoundsVis(CITY_PTS, { padding: [6, 6], duration: 1.1, maxZoom: 13 }), low ? 560 : 0);   // (after the map has finished resizing: a resize stops a flight)
    locateIcon(false);
    return;
  }
  if (state.gps) flyVis(state.gps, Math.max(lz(), 16), { duration: 0.7 });
  else if (state.gpsState === "denied") locationHelp();
  if (state.view?.type === "home") render();
};
function locationHelp() {
  $("#about").innerHTML = CLOSE_BTN + tr(`<h3>Turn on location</h3>
    <p>Prochain Arrêt uses your position only on this phone to show nearby lines.</p>
    <p>iPhone: <b>Settings › Privacy &amp; Security › Location Services › Safari Websites</b> → <b>While Using the App</b>.
    Then close and reopen Prochain Arrêt.</p>`, `<h3>Activer la localisation</h3>
    <p>Prochain Arrêt utilise votre position seulement sur ce téléphone, pour afficher les lignes à proximité.</p>
    <p>iPhone : <b>Réglages › Confidentialité et sécurité › Service de localisation › Sites web Safari</b> → <b>Lorsque l'app est active</b>.
    Fermez puis rouvrez Prochain Arrêt.</p>`);
  $("#about").showModal();
}

/* ---------------------------------------------------------------- home: nearby lines (one card per line) */
async function viewHome(first) {
  state.focusRoute = state.focusDir = state.focusTrip = null;
  if (first) { selClear(); state.drawnKey = null; renderVehicles(); }
  if (state.gpsState === "pending" && Date.now() - bootAt < 6000) {
    panel.innerHTML = `<div class="finding"><div class="radar"></div>${tr("Finding your location…", "Recherche de votre position…")}</div>`;
    setTimeout(() => { if (state.view?.type === "home" && !state.gps) render({ first: true }); }, 6200 - (Date.now() - bootAt));
    return;
  }
  const loc = here();
  if (first && state.stack.length === 0) flyVis(loc, 16, { duration: 0.8 });
  state.lastNearby = loc;
  const d = await api(`/api/nearby?lat=${loc[0]}&lon=${loc[1]}&radius=650`);
  if (state.view.type !== "home" || state.searching) return;

  setStops(d.stops);

  // merge the two directions of each line into one card
  const lines = new Map();
  for (const g of d.groups) {
    if (!lines.has(g.route.route_id)) lines.set(g.route.route_id, { route: g.route, dirs: [] });
    lines.get(g.route.route_id).dirs.push(g);
  }
  for (const l of lines.values()) l.dirs.sort((a, b) => a.direction_id - b.direction_id);

  const banner = state.gpsState === "off" ? `<div class="banner press" id="loc-on">${tr("Showing downtown. <u>Use my location</u> to see what's near you. It stays on this phone.",
      "Centre-ville affiché. <u>Utiliser ma position</u> pour voir ce qui est près de vous. Elle reste sur ce téléphone.")}</div>`
    : state.gpsState === "denied" ? `<div class="banner press" id="loc-help">${tr("Location is off, so this shows downtown. <u>Turn it on</u>", "Localisation désactivée : centre-ville affiché. <u>L'activer</u>")}</div>`
    : state.gpsState === "outside" ? `<div class="banner">${tr("You're outside Montréal, so this shows downtown.", "Vous êtes hors de Montréal : centre-ville affiché.")}</div>`
    : !state.gps ? `<div class="banner">${tr("Still looking for GPS… showing downtown for now.", "Recherche du GPS… centre-ville affiché pour l'instant.")}</div>` : "";

  const cta = "";
  if (!lines.size) {
    panel.innerHTML = banner + cta + `<div class="empty">${tr("Nothing leaving nearby in the next 90 minutes.<br><br>Search any line, stop or station above.",
      "Aucun départ à proximité dans les 90 prochaines minutes.<br><br>Cherchez une ligne, un arrêt ou une station ci-dessus.")}</div>`;
  } else {
    // plain list: one row per line, a sub-row per direction, hairlines between lines
    panel.innerHTML = banner + cta + `<div class="list-title">${tr("Nearby", "À proximité")}</div><div class="nl">` + [...lines.values()].map((l) => `
      <div class="nl-line" style="--c:#${l.route.color}">
        <div class="nl-id">${lineMark(l.route)}</div>
        <div class="nl-dirs">${l.dirs.map((g) => {
          const [f, ...rest] = g.departures;
          const nexts = rest.map((x) => (minsTo(x.eta) >= 60 ? clock(x.eta) : `${Math.max(0, minsTo(x.eta))}`)).join(", ");
          const then = nexts ? `${tr("then", "puis")} ${nexts}${rest.every((x) => minsTo(x.eta) < 60) ? " min" : ""}` : "";
          const net = l.route.network !== "STM" ? l.route.network : "";
          const it = g.issue;
          const warn = !it ? "" : `<div class="nl-warn">${WARN_ICON}<span>${it.partial
            ? tr(`${it.skipped} upcoming bus${it.skipped > 1 ? "es skip" : " skips"} ${esc(it.stop.name)}`,
              `${it.skipped} prochain${it.skipped > 1 ? "s bus ne s'arrêtent" : " bus ne s'arrête"} pas à ${esc(it.stop.name)}`)
            : `${esc(it.stop.name)}${tr(": ", " : ")}${issueTitle(it).toLowerCase()}${it.alt ? ` · ${tr("times are for", "heures pour")} ${esc(it.alt.name)}, ${tr(`${it.alt.distance} m away`, `à ${it.alt.distance} m`)}` : ""}`}</span></div>`;
          return `<div class="nl-dir" data-r="${esc(g.route.route_id)}" data-d="${g.direction_id}" data-s="${esc(g.stop.stop_id)}">
            <div class="nl-to"><div class="nl-head">${esc(g.headsign)}</div>
              <div class="nl-then">${[net, then].filter(Boolean).join(" · ")}</div>${warn}</div>
            <div class="nl-min">${bigTime(f)}</div>
          </div>`;
        }).join("")}</div>
      </div>`).join("") + `</div>`;
  }
  // pinned lines/stops below the nearby list (last result shown at once, then refreshed)
  panel.insertAdjacentHTML("beforeend", `<div id="pinned">${state.pinnedHTML || ""}</div>` +
    `<p class="hint">${tr("Times with", "Les heures avec")} <span class="hint-live">${RT_ICON}</span> ${tr("are predicted from live GPS; the others are the timetable.", "sont prédites par GPS en direct; les autres viennent de l'horaire.")}</p>`);
  const pbox = $("#pinned");
  if (state.pinnedHTML) wirePinnedRows(pbox, Pins.all());
  renderPinned(pbox);
  panel.querySelectorAll(".nl-dir").forEach((el) => (el.onclick = () =>
    go({ type: "route", id: el.dataset.r, dir: +el.dataset.d, stop: el.dataset.s })));
  const lh = $("#loc-help"); if (lh) lh.onclick = locationHelp;
  const lo = $("#loc-on"); if (lo) lo.onclick = enableLocation;
}

/* ---------------------------------------------------------------- line page */
async function getRoute(rid) {
  return (state.routeCache[rid] ??= await api(`/api/route/${encodeURIComponent(rid)}`));
}
function nearestIdx(stops, loc) {
  let bi = 0, bd = Infinity;
  stops.forEach((s, i) => { const d = distM(loc, [s.lat, s.lon]); if (d < bd) { bd = d; bi = i; } });
  return bi;
}
async function viewRoute(v, first) {
  const det = await getRoute(v.id);
  if (!det.directions.length) { panel.innerHTML = `<div class="empty">${tr("No map for this line.", "Pas de carte pour cette ligne.")}</div>`; return; }
  // pick direction: the one containing the chosen stop, else first
  if (v.dir == null || !det.directions.some((x) => x.direction_id === v.dir))
    v.dir = (det.directions.find((x) => v.stop && x.stops.some((s) => s.stop_id === v.stop)) || det.directions[0]).direction_id;
  const D = det.directions.find((x) => x.direction_id === v.dir);
  let k = v.stop ? D.stops.findIndex((s) => s.stop_id === v.stop) : -1;
  if (k < 0) { k = nearestIdx(D.stops, here()); v.stop = D.stops[k]?.stop_id; }
  const S = D.stops[k];
  const color = "#" + det.route.color;
  state.focusRoute = v.id; state.focusDir = v.dir; state.focusTrip = null;

  // ---- map: chosen direction bold from your stop onward, rest faded
  const key = `${v.id}|${v.dir}|${v.stop}`;
  if (state.drawnKey !== key) {
    const redrawOnly = state.drawnKey && state.drawnKey.startsWith(v.id + "|");
    state.drawnKey = key;
    selClear(); setStops([]);
    for (const o of det.directions) if (o.direction_id !== v.dir && o.shape.length > 1) selLine(o.shape, color, 3, 0.35, "dash");
    let j = 0;
    if (S && D.shape.length) {
      let bd = Infinity;
      D.shape.forEach((p, i) => { const dd = distM(p, [S.lat, S.lon]); if (dd < bd) { bd = dd; j = i; } });
    }
    const before = D.shape.slice(0, j + 1), after = D.shape.slice(j);
    if (before.length > 1) selLine(before, color, 5, 0.3);
    let main = false, draw = [];
    if (after.length > 1) {
      main = true;
      draw = [selLine(after, Theme.c.paper, 10, 0.9, "case"), selLine(after, color, 6, 1)];
    }
    D.stops.forEach((s, i) => {
      if (i === k) return;
      selPt([s.lat, s.lon], { r: 4, c: i < k ? Theme.c.passed : color, sw: 2, f: Theme.c.paper, name: s.name,
        act: () => { v.stop = s.stop_id; render({ first: true }); } });
    });
    if (S) selPt([S.lat, S.lon], { r: 8, c: color, sw: 4, f: Theme.c.paper, name: S.name });   // drawn last: on top
    selFlush();
    if (draw.length) selDrawIn(...draw);
    const pts = D.shape.slice();   // the whole line, end to end
    if (state.gps && S && distM(state.gps, [S.lat, S.lon]) < 1500) pts.push(state.gps);
    if (!redrawOnly) flyBoundsVis(pts, { padding: [36, 36], duration: 0.9, maxZoom: 16 });   // (a new stop or direction: the line is already in view)
    renderVehicles();
  }

  const [up, times] = await Promise.all([
    api(`/api/route/${encodeURIComponent(v.id)}/upcoming?dir=${v.dir}&stop=${encodeURIComponent(v.stop)}`),
    api(`/api/route/${encodeURIComponent(v.id)}/times?dir=${v.dir}`),
  ]);
  if (state.view !== v || state.searching) return;
  const nLive = state.vehicles.buses.filter((b) => b.route_id === v.id && b.direction_id === v.dir).length;
  const di = det.directions.indexOf(D);
  const away = state.gps ? Math.round(distM(state.gps, [S.lat, S.lon])) : null;
  // a pin remembers this line, direction and stop
  const pinOf = () => ({ type: "route", id: v.id, dir: v.dir, stop: v.stop, label: D.label });
  // "Start route": the next bus from this stop that will come (the metro has no trips to follow)
  const rideable = up.departures.find((x) => x.trip_id && !isOff(x) && x.source !== "frequency");

  panel.innerHTML = `
    <div class="hero route-hero" style="--c:${color}">${badge(det.route)}
      <div><h2>${esc(det.route.long_name)}</h2>
      <div class="meta">${det.route.type === "metro" ? tr("Metro · approximate train frequency", "Métro · fréquence approximative des trains") : isRail(det.route) ? `${KIND_LABEL[det.route.type]} · ${tr("times and positions from the timetable", "heures et positions selon l'horaire")}` :
        tr(`${nLive} bus${nLive === 1 ? "" : "es"} live in this direction`, `${nLive} bus en direct dans cette direction`)}</div></div>${pinButton(pinOf())}</div>
    ${det.directions.length > 1 ? `<div class="seg" style="--n:${det.directions.length};--k:${di}"><span class="pill"></span>
      ${det.directions.map((x, i) => `<button class="press ${i === di ? "on" : ""}" data-d="${x.direction_id}">→ ${esc(x.label)}</button>`).join("")}</div>` : ""}
    ${up.issue ? issueBox(up.issue, v.dir) : ""}
    ${rideable ? `<button class="ride-start press" id="ride-start">${PLAY_ICON}<span><b>${tr("Start route", "Démarrer le trajet")}</b>
      <small>${tr(`Next bus from ${esc(S?.name)}, then pick where you get off`, `Prochain départ de ${esc(S?.name)}, puis choisissez où descendre`)}</small></span></button>` : ""}
    <div class="section-title">${tr("Upcoming at", "Prochains passages à")} ${esc(S?.name)}${away != null ? ` <span class="muted">· ${away < 1000 ? away + " m" : (away / 1000).toFixed(1) + " km"}</span>` : ""}</div>
    <div class="up-list">${up.departures.length ? up.departures.map((x, i) => {
      const range = x.source === "model" && x.eta_high - x.eta_low >= 60
        ? `<span class="range-inline">${tr("likely", "probablement")} ${Math.max(0, minsTo(x.eta_low))}–${Math.max(0, minsTo(x.eta_high))} min</span>` : "";
      const sa = x.vehicle && x.vehicle.stops_away != null
        ? (x.vehicle.stops_away === 0 ? tr("arriving", "arrive") : tr(`${x.vehicle.stops_away} stop${x.vehicle.stops_away > 1 ? "s" : ""} away`, `à ${x.vehicle.stops_away} arrêt${x.vehicle.stops_away > 1 ? "s" : ""}`)) : "";
      return `<div class="up press ${isRT(x) ? "is-live" : ""} ${isOff(x) ? "off" : ""}" data-i="${i}">
        <div class="up-time">${bigTime(x)}</div>
        <div class="up-mid">
          <div class="up-line1">${isOff(x) ? offTag(x) : sourceChip(x) + delayTag(x)}</div>
          <div class="up-line2">${[
            x.source === "frequency" ? tr("Times not shown for the metro", "Heures non affichées pour le métro") :
            (minsTo(x.eta) < 60 ? clock(x.eta) : "") + (isRT(x) && Math.abs(x.eta - x.sched) >= 60 ? ` <s>${clock(x.sched)}</s>` : ""),
            sa, range].filter((s) => s.trim()).join(" · ")}</div>
        </div>
        <div class="up-end">${x.vehicle ? occ(x.vehicle.occupancy) : ""}
          <svg class="chev" viewBox="0 0 24 24" width="16" height="16"><path d="M9 6l6 6-6 6" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg></div>
      </div>`;
    }).join("") : `<div class="empty small">${tr("No more departures here in the next 4 hours.", "Plus aucun départ ici d'ici 4 heures.")}</div>`}</div>
    <div class="section-title">${tr("Stops", "Arrêts")} <span class="muted">· ${tr("tap one to see buses there", "touchez-en un pour voir ses passages")}</span></div>
    <div class="line" style="--c:${color}">${D.stops.map((s, i) => {
      const t = times[s.stop_id];
      const tt = !t ? "—" : t.source === "frequency" ? (t.freq ? `${t.freq[0] === t.freq[1] ? t.freq[0] : t.freq.join("–")} min` : "") :
        minsTo(t.eta) >= 60 ? clock(t.eta) : `${Math.max(0, minsTo(t.eta))} min`;
      const sk = (times._skipped || {})[s.stop_id];
      return `<div class="ls press ${i < k ? "passed" : ""} ${i === k ? "mine" : ""} ${sk ? "skipped" : ""}" data-s="${esc(s.stop_id)}"><div class="rail"></div>
        <div class="name">${esc(s.name)}${i === k ? ` <span class="you">${tr("your stop", "votre arrêt")}</span>` : ""}${sk ? ` <span class="skip-tag">${tr("not served", "non desservi")}</span>` : ""}</div>
        <div class="t" style="color:${t && isRT(t) ? "var(--ok)" : "inherit"}">${tt}${t ? `<small>${t.source === "frequency" ? tr("between trains", "entre les trains") : isRT(t) ? tr("live", "direct") : tr("sched.", "prévu")}</small>` : ""}</div></div>`;
    }).join("")}</div>`;

  wirePin(pinOf());
  wireAlerts();
  panel.querySelectorAll(".seg button").forEach((b, i) => (b.onclick = () => {
    if (+b.dataset.d === v.dir) return;
    const seg = b.parentElement;
    seg.style.setProperty("--k", i);
    seg.querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
    setTimeout(() => {   // let the pill slide, then swap content
      v.dir = +b.dataset.d;
      const nd = det.directions.find((x) => x.direction_id === v.dir);
      v.stop = nd.stops[nearestIdx(nd.stops, state.gps || [S.lat, S.lon])]?.stop_id;
      render({ first: true });
    }, 180);
  }));
  panel.querySelectorAll(".up").forEach((el) => (el.onclick = () =>
    up.departures[+el.dataset.i].trip_id && go({ type: "trip", id: up.departures[+el.dataset.i].trip_id, board: v.stop })));
  const rs = $("#ride-start");
  if (rs) rs.onclick = () => go({ type: "trip", id: rideable.trip_id, board: v.stop, pick: true });
  panel.querySelectorAll(".ls").forEach((el) => (el.onclick = () => {
    if (el.dataset.s === v.stop) return;
    v.stop = el.dataset.s;
    panel.scrollTo({ top: 0, behavior: "smooth" });
    render({ first: true });
  }));
}

/* ---------------------------------------------------------------- stop page */
async function viewStop(id, first) {
  const d = await api(`/api/stop/${encodeURIComponent(id)}`);
  if (state.view.type !== "stop" || state.searching) return;
  state.focusRoute = state.focusDir = state.focusTrip = null;
  if (first) {
    selClear(); state.drawnKey = null;
    selPt([d.stop.lat, d.stop.lon], { r: 9, c: Theme.c.accent, sw: 4, f: Theme.c.paper, name: d.stop.name });
    selFlush();
    flyVis([d.stop.lat, d.stop.lon], Math.max(lz(), 16), { duration: 0.7 });
    renderVehicles();
  }
  const deps = d.departures;
  const pin = { type: "stop", id };
  panel.innerHTML = `<div class="hero with-pin"><div class="hero-text">
      <h2>${esc(d.stop.name)}</h2>
      <div class="meta">${d.stop.code ? `${tr("Stop", "Arrêt")} ${esc(d.stop.code)}` : "Station"}${d.stop.wheelchair ? " · ♿ accessible" : ""}</div>
      <div class="chips">${d.routes.map((r) => `<span class="press" data-r="${esc(r.route_id)}">${badge(r, true)}</span>`).join("")}</div>
    </div>${pinButton(pin)}</div>
    ${d.issues.map((it) => issueBox(it)).join("")}
    <div class="section-title">${tr("Next departures", "Prochains départs")}</div>
    <div class="up-list">${deps.length ? deps.map((x, i) => `<div class="dep press ${isOff(x) ? "off" : ""}" data-i="${i}">
      ${badge(x.route)}
      <div><div class="headsign">→ ${esc(x.headsign)}</div>
        <div class="detail">${isOff(x) ? offTag(x) : sourceChip(x) + delayTag(x) + (x.vehicle ? occ(x.vehicle.occupancy) : "")}</div></div>
      <div class="times">${bigTime(x)}</div></div>`).join("") : `<div class="empty small">${tr("No departures in the next 2 hours.", "Aucun départ d'ici 2 heures.")}</div>`}</div>`;
  panel.querySelectorAll("[data-r]").forEach((el) => (el.onclick = () =>
    go({ type: "route", id: el.dataset.r, dir: null, stop: d.stop.stop_id })));
  panel.querySelectorAll(".dep").forEach((el) => (el.onclick = () => {
    const x = deps[+el.dataset.i];
    if (x.trip_id) go({ type: "trip", id: x.trip_id, board: x.stop_id });
  }));
  wirePin(pin);
  wireAlerts();
}

/* ---------------------------------------------------------------- trip page */
async function viewTrip(tv, first) {
  const id = tv.id;
  const d = await api(`/api/trip/${encodeURIComponent(id)}`);
  if (state.view.type !== "trip" || state.searching) return;
  state.focusTrip = id; state.focusRoute = d.route.route_id; state.focusDir = null;
  const color = "#" + d.route.color;
  if (first) {
    selClear(); setStops([]); state.drawnKey = null;
    if (d.shape.length > 1) selLine(d.shape, color, 6, 0.9);
    d.stops.forEach((s) => selPt([s.lat, s.lon], { r: 4, c: s.passed ? Theme.c.passed : color, sw: 2, f: Theme.c.paper, name: s.name }));
    selFlush();
    if (d.vehicle) flyVis([d.vehicle.lat, d.vehicle.lon], 15, { duration: 0.8 });
    else if (d.shape.length) flyBoundsVis(d.shape, { padding: [30, 30], duration: 0.8 });
    renderVehicles();
  }
  const v = d.vehicle;
  const firstUpcoming = d.stops.findIndex((s) => !s.passed);
  const status = v ? `${delayTag({ source: "model", delay_min: v.delay })}<span class="src live">${RT_ICON}${tr(`Live GPS · ${v.age}s ago`, `GPS en direct · il y a ${v.age} s`)}</span>${occ(v.occupancy)}`
    : `<span class="src sched">${tr("Schedule · no live bus yet", "Horaire · pas encore de bus en direct")}</span>`;
  // starting a ride: you board at bi, then tap the stop where you get off
  const bi = boardIndex(d, tv), canRide = !d.canceled && bi < d.stops.length - 1 && !(d.stops[d.stops.length - 1].passed);
  const pick = tv.pick && canRide;
  panel.innerHTML = `<div class="hero route-hero" style="--c:${color}">${badge(d.route)}
      <div><h2>→ ${esc(d.headsign)}</h2><div class="meta row">${status}</div></div></div>
    ${d.canceled ? `<div class="alert"><div class="alert-ico">${WARN_ICON}</div><div class="alert-body">
      <div class="alert-title">${tr("Trip cancelled", "Trajet annulé")}</div><div class="alert-text">${tr("The STM has cancelled this trip. Take the next one.", "La STM a annulé ce trajet. Prenez le suivant.")}</div></div></div>` : ""}
    ${pick ? `<div class="ride-pick"><b>${tr("Where do you get off?", "Où descendez-vous ?")}</b>
        <span>${tr(`Tap your stop below. You board at ${esc(d.stops[bi].name)}.`, `Touchez votre arrêt ci-dessous. Vous montez à ${esc(d.stops[bi].name)}.`)}</span>
        <button class="press" id="pick-x">${tr("Cancel", "Annuler")}</button></div>`
      : canRide ? `<button class="ride-start press" id="ride-start">${PLAY_ICON}<span><b>${tr("Start this trip", "Démarrer ce trajet")}</b>
        <small>${tr("Count down to your stop and see your connections", "Compte à rebours jusqu'à votre arrêt et correspondances")}</small></span></button>` : ""}
    <div class="line ${pick ? "picking" : ""}" style="--c:${color}">${d.stops.map((s, i) => {
      const live = isRT(s);
      const sub = s.skipped ? tr("not served", "non desservi") : s.passed ? tr("passed", "passé") : s.source === "model" && s.eta_high - s.eta_low >= 90 ? `${clock(s.eta_low)}–${clock(s.eta_high)}` : live ? tr("predicted", "prédit") : tr("sched.", "prévu");
      const pk = pick ? (i > bi && !s.skipped ? "press pickable" : i === bi ? "mine" : "dim") : "";
      return `<div class="ls ${s.passed ? "passed" : ""} ${s.skipped ? "skipped" : ""} ${pk}" data-s="${esc(s.stop_id)}" data-i="${i}">
        ${v && i === firstUpcoming && firstUpcoming > 0 ? `<div class="bus-here" style="top:0">🚌</div>` : ""}
        <div class="rail"></div><div class="name">${esc(s.name)}${pick && i === bi ? ` <span class="you">${tr("you board", "montée")}</span>` : ""}${pick && i > bi && !s.skipped ? ` <span class="get-off">${tr("get off here", "descendre ici")}</span>` : ""}</div>
        <div class="t" style="color:${live && !s.passed ? "var(--ok)" : "inherit"}">${clock(s.passed ? s.sched : s.eta)}<small>${sub}</small></div></div>`;
    }).join("")}</div>
    <p class="hint">${tr("Live predictions come from a delay model trained on recorded STM GPS data. The range covers 80% of outcomes.",
      "Les prédictions en direct viennent d'un modèle de retard entraîné sur des données GPS enregistrées de la STM. L'intervalle couvre 80 % des cas.")}</p>`;
  const rs = $("#ride-start");
  if (rs) rs.onclick = () => { tv.pick = true; render({ first: false }).then(() => {
    const el = panel.querySelector(".ls.mine"); if (el) el.scrollIntoView({ block: "start", behavior: "smooth" }); }); };
  const px = $("#pick-x");
  if (px) px.onclick = () => { tv.pick = false; render(); };
  if (pick) panel.querySelectorAll(".ls.pickable").forEach((el) => (el.onclick = () => { tv.pick = false; startRide(d, id, bi, +el.dataset.i); }));
  const upEl = panel.querySelector(pick ? ".ls.mine" : ".ls:not(.passed)");
  if (first && upEl && (pick || firstUpcoming > 2)) setTimeout(() => upEl.scrollIntoView({ block: "center", behavior: "smooth" }), 250);
}

/* ---------------------------------------------------------------- ride mode ("Start route")
 * You pick a bus and the stop where you get off; the ride screen then counts down to your bus, then to your stop,
 * warns you (and vibrates) one stop before, and lists what you can catch where you get off. The ride is saved on
 * the phone, so it is still there after the screen was off or the app was closed, until you end it or 15 min after
 * you arrived. */
const PLAY_ICON = `<svg viewBox="0 0 24 24" width="18" height="18"><path d="M8 5.5v13l10.5-6.5z" fill="currentColor"/></svg>`;
const Ride = {
  get() {
    try { const r = JSON.parse(localStorage.getItem("paRide") || "null"); return r && Date.now() - r.at < 5 * 3600e3 ? r : null; }
    catch (e) { return null; }
  },
  set(r) { localStorage.setItem("paRide", JSON.stringify(r)); },
  clear() { localStorage.removeItem("paRide"); Wake.off(); },
};
// keep the screen on during a ride (only if asked: it costs battery); the phone drops the lock whenever the app is
// hidden, so it is asked for again on return
const Wake = {
  lock: null,
  async on() {
    if (!("wakeLock" in navigator) || this.lock) return;
    try { this.lock = await navigator.wakeLock.request("screen"); this.lock.addEventListener("release", () => (this.lock = null)); }
    catch (e) { this.lock = null; }
  },
  off() { if (this.lock) this.lock.release().catch(() => {}); this.lock = null; },
};
document.addEventListener("visibilitychange", () => {
  const r = Ride.get();
  if (document.visibilityState === "visible" && r && r.wake) Wake.on();
});
function startRide(d, tripId, bi, ai) {
  const S = d.stops;
  Ride.set({ trip: String(tripId), board: S[bi].stop_id, alight: S[ai].stop_id, boardName: S[bi].name, alightName: S[ai].name,
    route: d.route, headsign: d.headsign, at: Date.now(), wake: false, buzzed: false, arrivedAt: 0 });
  go({ type: "ride" });
}
function endRide() {
  Ride.clear();
  if (state.stack.length) history.back(); else goHome();
}
// board stop for a trip page: the stop you came from, else the coming stop nearest to you, else the next one
function boardIndex(d, tv) {
  let bi = tv.board ? d.stops.findIndex((s) => s.stop_id === tv.board) : -1;
  if (bi >= 0) return bi;
  const fu = Math.max(0, d.stops.findIndex((s) => !s.passed));
  if (state.gps) {
    let best = -1, bd = 800;
    d.stops.forEach((s, i) => { if (i >= Math.max(0, fu - 1)) { const x = distM(state.gps, [s.lat, s.lon]); if (x < bd) { bd = x; best = i; } } });
    if (best >= 0) return best;
  }
  return fu;
}
const stopsWord = (n) => tr(`${n} stop${n === 1 ? "" : "s"}`, `${n} arrêt${n === 1 ? "" : "s"}`);
const minWord = (s) => { const m = Math.max(0, Math.round(s / 60)); return m >= 60 ? durText(s) : `${m} min`; };

async function viewRide(v, first) {
  const R = Ride.get();
  if (!R) {
    panel.innerHTML = `<div class="empty">${tr("No trip in progress.", "Aucun trajet en cours.")}<br><br><small>${tr("Open a line or a bus and tap “Start”.", "Ouvrez une ligne ou un bus et touchez « Démarrer ».")}</small></div>`;
    return;
  }
  let d = null;
  try { d = await api(`/api/trip/${encodeURIComponent(R.trip)}`); } catch (e) { d = null; }
  if (state.view !== v || state.searching) return;
  const S = d ? d.stops : [], bi = S.findIndex((s) => s.stop_id === R.board), ai = S.findIndex((s) => s.stop_id === R.alight);
  const endBtn = `<button class="ride-end press" id="ride-end">${tr("End trip", "Terminer le trajet")}</button>`;
  if (!d || bi < 0 || ai < 0) {
    panel.innerHTML = `<div class="empty">${tr("This trip is no longer in the timetable.", "Ce trajet n'est plus dans l'horaire.")}</div>${endBtn}`;
    $("#ride-end").onclick = endRide;
    return;
  }
  state.focusTrip = R.trip; state.focusRoute = d.route.route_id; state.focusDir = null;
  const color = "#" + d.route.color, B = S[bi], A = S[ai], n = Date.now() / 1000, live = !!d.vehicle;
  if (first) {
    selClear(); setStops([]); state.drawnKey = null;
    if (d.shape.length > 1) selLine(d.shape, color, 5, 0.35);
    S.forEach((s, i) => { if (i > bi && i < ai) selPt([s.lat, s.lon], { r: 4, c: color, sw: 2, f: Theme.c.paper, name: s.name }); });
    selPt([B.lat, B.lon], { r: 7, c: color, sw: 3, f: Theme.c.paper, name: B.name });
    selPt([A.lat, A.lon], { r: 9, c: Theme.c.accent, sw: 4, f: Theme.c.paper, name: A.name });
    selFlush();
    const pts = S.slice(bi, ai + 1).map((s) => [s.lat, s.lon]);
    if (d.vehicle) pts.push([d.vehicle.lat, d.vehicle.lon]);
    flyBoundsVis(pts, { padding: [40, 40], duration: 0.8, maxZoom: 16 });
    renderVehicles();
  }

  // where is the bus, and are you on it? (from its live position; without one, from the times)
  const arrived = A.passed || (!live && n > A.eta + 90);
  const boarded = arrived || B.passed || (!live && n > B.eta + 30);
  let cur = live ? S.findIndex((s) => !s.passed) : S.findIndex((s, i) => i > bi && s.eta > n);
  if (cur < 0) cur = ai;
  cur = Math.max(cur, bi + (boarded ? 1 : 0));
  const left = Math.max(0, ai - cur + 1);
  const nextIsMine = boarded && !arrived && cur === ai;
  if (arrived && !R.arrivedAt) { R.arrivedAt = Date.now(); Ride.set(R); }
  if (R.arrivedAt && Date.now() - R.arrivedAt > 15 * 60000) { Ride.clear(); panel.innerHTML = ""; goHome(); return; }
  if (nextIsMine && !R.buzzed) { R.buzzed = true; Ride.set(R); if (navigator.vibrate) navigator.vibrate([250, 120, 250]); }
  if (R.wake) Wake.on();

  const rangeA = A.source === "model" && A.eta_high - A.eta_low >= 90 ? ` · ${tr("likely", "probablement")} ${clock(A.eta_low)}–${clock(A.eta_high)}` : "";
  const status = d.vehicle ? `${delayTag({ source: "model", delay_min: d.vehicle.delay })}<span class="src live">${RT_ICON}${tr("Live GPS", "GPS en direct")}</span>${occ(d.vehicle.occupancy)}`
    : `<span class="src sched">${tr("Timetable · no live bus yet", "Horaire · pas encore de bus en direct")}</span>`;
  let card;
  if (arrived) {
    card = `<div class="rc-label">${tr("You've arrived", "Vous êtes arrivé")}</div><div class="rc-stop">${esc(A.name)}</div>`;
  } else if (!boarded) {
    const wait = B.eta - n;
    card = `<div class="rc-label">${tr("Your bus arrives in", "Votre bus arrive dans")}</div>
      <div class="rc-big">${wait < 45 ? tr("Now", "Maint.") : `${Math.round(wait / 60)}<small>min</small>`}</div>
      <div class="rc-sub">${tr("at", "à")} <b>${esc(B.name)}</b> · ${clock(B.eta)}</div>
      <div class="rc-then">${tr("Then get off at", "Puis descendez à")} <b>${esc(A.name)}</b> ${tr("around", "vers")} ${clock(A.eta)}
        · ${stopsWord(ai - bi)}, ${minWord(A.eta - B.eta)}</div>`;
  } else {
    const togo = A.eta - n;
    card = `<div class="rc-label">${nextIsMine ? tr("Get off at the next stop", "Descendez au prochain arrêt") : tr("Get off in", "Descendez dans")}</div>
      <div class="rc-big">${togo < 45 ? tr("Now", "Maint.") : `${Math.round(togo / 60)}<small>min</small>`}</div>
      <div class="rc-sub"><b>${esc(A.name)}</b> · ${left > 1 ? stopsWord(left) + " · " : ""}${clock(A.eta)}${rangeA}</div>`;
  }
  const prog = arrived ? 1 : boarded ? Math.min(1, (cur - bi - 1 + 0.5) / Math.max(1, ai - bi)) : 0;

  // what you can catch where you get off: lines within a short walk (stations a little further), with the first
  // departure you can still make after walking there
  const arriveAt = arrived ? n : A.eta;
  let conns = [];
  try {
    const near = await api(`/api/nearby?lat=${A.lat}&lon=${A.lon}&radius=300`);
    if (state.view !== v) return;
    for (const g of near.groups) {
      if (g.route.route_id === d.route.route_id) continue;
      const rail = g.route.type !== "bus";
      if (g.distance > (rail ? 500 : 300)) continue;
      const walk = 30 + g.distance / 1.2;
      const x = g.departures.find((x) => x.source === "frequency" || (!isOff(x) && x.eta >= arriveAt + walk - 30));
      if (x) conns.push({ g, x, walk });
    }
    conns.sort((a, b) => (a.g.route.type === "bus") - (b.g.route.type === "bus") || (a.x.eta || 0) - (b.x.eta || 0));
    conns = conns.slice(0, 8);
  } catch (e) { console.warn(e); }
  const connHTML = conns.length ? conns.map(({ g, x, walk }) => {
    const after = x.source === "frequency" ? "" : Math.max(0, Math.round((x.eta - arriveAt) / 60));
    const sub = [g.distance > 40 ? `${WALK_ICON} ${minWord(walk)}` : tr("same stop", "même arrêt"),
      x.source === "frequency" ? "" : arrived ? "" : tr(`${after} min after you get off`, `${after} min après votre arrivée`)].filter(Boolean).join(" · ");
    return `<div class="dep press" data-r="${esc(g.route.route_id)}" data-d="${g.direction_id}" data-s="${esc(g.stop.stop_id)}">${badge(g.route)}
      <div><div class="headsign">→ ${esc(g.headsign)}</div><div class="detail">${sub}</div></div>
      <div class="times">${bigTime(x)}</div></div>`;
  }).join("") : `<div class="empty small">${tr("No other lines within a short walk in the next 90 minutes.", "Aucune autre ligne à courte distance d'ici 90 minutes.")}</div>`;

  panel.innerHTML = `<div class="hero route-hero" style="--c:${color}">${badge(d.route)}
      <div><h2>→ ${esc(d.headsign)}</h2><div class="meta row">${status}</div></div></div>
    ${d.canceled ? `<div class="alert"><div class="alert-ico">${WARN_ICON}</div><div class="alert-body">
      <div class="alert-title">${tr("Trip cancelled", "Trajet annulé")}</div><div class="alert-text">${tr("The STM has cancelled this trip. Take the next one.", "La STM a annulé ce trajet. Prenez le suivant.")}</div></div></div>` : ""}
    <div class="ride-card ${nextIsMine ? "now" : ""} ${arrived ? "done" : ""}">${card}
      <div class="rc-bar"><i style="width:${Math.round(prog * 100)}%"></i></div></div>
    <div class="ride-actions">${endBtn}
      ${"wakeLock" in navigator ? `<button class="ride-wake press ${R.wake ? "on" : ""}" id="ride-wake" aria-pressed="${!!R.wake}">${tr("Keep screen on", "Garder l'écran allumé")}</button>` : ""}</div>
    <div class="section-title">${tr("Connections at", "Correspondances à")} ${esc(A.name)}</div>
    <div class="up-list">${connHTML}</div>
    <div class="section-title">${tr("Your stops", "Vos arrêts")}</div>
    <div class="line" style="--c:${color}">${S.slice(bi, ai + 1).map((s, j) => {
      const i = bi + j, gone = i < cur || arrived;
      const tag = i === bi ? tr("board", "montée") : i === ai ? tr("get off", "descente") : "";
      return `<div class="ls ${gone ? "passed" : ""} ${i === ai ? "mine" : ""}">
        ${live && !arrived && i === cur && i > bi ? `<div class="bus-here" style="top:0">🚌</div>` : ""}
        <div class="rail"></div><div class="name">${esc(s.name)}${tag ? ` <span class="you">${tag}</span>` : ""}</div>
        <div class="t" style="color:${isRT(s) && !gone ? "var(--ok)" : "inherit"}">${clock(gone ? s.sched : s.eta)}<small>${gone ? tr("passed", "passé") : isRT(s) ? tr("predicted", "prédit") : tr("sched.", "prévu")}</small></div></div>`;
    }).join("")}</div>
    <p class="hint">${tr("This trip stays open when your screen turns off or you close the app. It ends by itself 15 minutes after you arrive.",
      "Ce trajet reste ouvert quand l'écran s'éteint ou que vous fermez l'appli. Il se termine seul 15 minutes après votre arrivée.")}</p>`;
  $("#ride-end").onclick = endRide;
  const wb = $("#ride-wake");
  if (wb) wb.onclick = () => {
    const r = Ride.get(); if (!r) return;
    r.wake = !r.wake; Ride.set(r);
    if (r.wake) Wake.on(); else Wake.off();
    wb.classList.toggle("on", r.wake); wb.setAttribute("aria-pressed", r.wake);
  };
  panel.querySelectorAll(".dep[data-r]").forEach((el) => (el.onclick = () =>
    go({ type: "route", id: el.dataset.r, dir: +el.dataset.d, stop: el.dataset.s })));
}
// on every other screen, a bar that brings you back to your ride
function rideBar(v) {
  const R = Ride.get();
  if (!R || v.type === "ride" || panel.querySelector(".ride-bar")) return;
  panel.insertAdjacentHTML("afterbegin", `<button class="ride-bar press">${badge(R.route, true)}
    <span>${tr("Trip in progress", "Trajet en cours")} · ${tr("get off at", "descente à")} <b>${esc(R.alightName)}</b></span>
    <svg class="chev" viewBox="0 0 24 24" width="16" height="16"><path d="M9 6l6 6-6 6" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg></button>`);
  panel.querySelector(".ride-bar").onclick = () => go({ type: "ride" });
}

/* ---------------------------------------------------------------- trip planner: address -> fastest route
 * The route is worked out on the phone (Engine.plan). Addresses are looked up through the
 * Prochain Arrêt relay; stops and stations are found locally without any network request. */
const WALK_ICON = `<svg class="walk-ico" viewBox="0 0 24 24" width="15" height="15"><circle cx="13" cy="4" r="2" fill="currentColor"/><path d="M10.5 21l2-6.5 2.5 2.5V21M8 12.5l2.2-4.6 3.3.3 2 3.3 2.5 1M10.2 7.9L7 10.5l-.8 3.2M12.5 14.5l-1-3.2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const ROUTE_ICON = `<svg viewBox="0 0 24 24" width="18" height="18"><circle cx="6" cy="18" r="2.4" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="18" cy="6" r="2.4" fill="currentColor"/><path d="M8.4 18H15a3 3 0 0 0 0-6H9a3 3 0 0 1 0-6h6.6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>`;
const SWAP_ICON = `<svg viewBox="0 0 24 24" width="18" height="18"><path d="M8 4v15M8 4L4.5 7.5M8 4l3.5 3.5M16 20V5M16 20l-3.5-3.5M16 20l3.5-3.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const ME = { me: true };
const endLabel = (e) => (!e ? "" : e.me ? tr("My location", "Ma position") : e.name);
const durText = (s) => { const m = Math.max(1, Math.round(s / 60)); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")}`; };
const distText = (m) => (m < 1000 ? `${Math.round(m / 10) * 10} m` : `${(m / 1000).toFixed(1).replace(".", tr(".", ","))} km`);
function leaveText(t) {
  const m = minsTo(t);
  if (m >= 60 && dayKey(t) !== dayKey(Date.now() / 1000)) return tr(`Leave ${dayLabel(t)} at ${clock(t)}`, `Partez ${dayLabel(t)} à ${clock(t)}`);
  return m <= 0 ? tr("Leave now", "Partez maintenant") : m < 60 ? tr(`Leave in ${m} min`, `Partez dans ${m} min`) : tr(`Leave at ${clock(t)}`, `Partez à ${clock(t)}`);
}
/* saved places (home, school, work): kept only in this phone's storage, never sent anywhere.
 * First tap: choose the address. Later taps: route there. Long-press (or right-click) to change it. */
const PLACE_KINDS = ["home", "school", "work"];
const PLACE_ICON = {
  home: `<svg viewBox="0 0 24 24" width="16" height="16"><path d="M4 11l8-6.5 8 6.5M6.5 9.5V19h11V9.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  school: `<svg viewBox="0 0 24 24" width="16" height="16"><path d="M2.5 9.5L12 5l9.5 4.5L12 14 2.5 9.5zM6.5 11.5V16c0 1.3 2.5 2.8 5.5 2.8s5.5-1.5 5.5-2.8v-4.5M21.5 9.5v5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  work: `<svg viewBox="0 0 24 24" width="16" height="16"><rect x="3.5" y="7.5" width="17" height="12" rx="2" fill="none" stroke="currentColor" stroke-width="2"/><path d="M9 7.5V5.8c0-.7.6-1.3 1.3-1.3h3.4c.7 0 1.3.6 1.3 1.3v1.7M3.5 12.5h17" fill="none" stroke="currentColor" stroke-width="2"/></svg>`,
};
const placeName = (k) => ({ home: tr("Home", "Maison"), school: tr("School", "École"), work: tr("Work", "Travail") })[k];
const placeOf = (k) => ({ home: tr("your home", "votre maison"), school: tr("your school", "votre école"), work: tr("your work", "votre travail") })[k];
const Places = {
  all() { try { return JSON.parse(localStorage.getItem("paPlaces") || "{}"); } catch { return {}; } },
  get(k) { return this.all()[k] || null; },
  set(k, p) { const a = this.all(); if (p) a[k] = p; else delete a[k]; localStorage.setItem("paPlaces", JSON.stringify(a)); },
};
function renderPlaceChips() {
  const a = Places.all(), box = $("#places");
  box.innerHTML = PLACE_KINDS.map((k) => `<button class="pl press${a[k] ? "" : " unset"}" data-place="${k}"
    aria-label="${placeName(k)}" title="${placeName(k)}${a[k] ? " · " + esc(a[k].name) + " · " + tr("hold to change", "maintenir pour modifier") : " · " + tr("set the address", "choisir l'adresse")}">${PLACE_ICON[k]}${a[k] ? "" : "<i>+</i>"}</button>`).join("");
  wirePlaceChips(box);
}
function wirePlaceChips(root) {
  root.querySelectorAll("[data-place]").forEach((b) => {
    const k = b.dataset.place;
    let timer = 0, held = false;
    b.addEventListener("pointerdown", () => { held = false; timer = setTimeout(() => { held = true; editPlace(k); }, 550); });
    for (const ev of ["pointerup", "pointerleave", "pointercancel"]) b.addEventListener(ev, () => clearTimeout(timer));
    b.oncontextmenu = (e) => { e.preventDefault(); clearTimeout(timer); if (!held) editPlace(k); held = true; };
    b.onclick = () => { if (held) { held = false; return; } openPlace(k); };
  });
}
const placeEnd = (k, p) => ({ name: placeName(k), lat: p.lat, lon: p.lon, place: k });
function openPlace(k) {
  const p = Places.get(k);
  if (!p) return editPlace(k);
  go({ type: "plan", from: ME, to: placeEnd(k, p), at: null });
}
function editPlace(k) { go({ type: "plan", from: ME, to: null, at: null, setPlace: k }); }

// dates in Montréal time
function tzParts(t) {
  const p = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(new Date(t * 1000));
  const g = (x) => +p.find((y) => y.type === x).value;
  return { y: g("year"), m: g("month"), d: g("day"), h: g("hour"), mi: g("minute") };
}
const dayKey = (t) => { const p = tzParts(t); return p.y * 10000 + p.m * 100 + p.d; };
const dayLabel = (t, long = false) => new Date(t * 1000).toLocaleDateString(LANG === "fr" ? "fr-CA" : "en-CA",
  { weekday: long ? "long" : "short", day: "numeric", month: "short", timeZone: TZ });
// leave on day `day` (0 = today) at "HH:MM" (or the current time of day)
function setWhen(v, day, hhmm) {
  const nowS = Math.floor(Date.now() / 60000) * 60, n = tzParts(nowS), nowMin = n.h * 60 + n.mi;
  const [h, mi] = hhmm ? hhmm.split(":").map(Number) : [n.h, n.mi];
  if (day === 0 && h * 60 + mi < nowMin - 5) day = 1;   // a time already past today means tomorrow
  let at = Math.round(nowS + (day * 1440 + h * 60 + mi - nowMin) * 60);
  const q = tzParts(at), drift = h * 60 + mi - (q.h * 60 + q.mi);   // daylight-saving change in between
  if (Math.abs(drift) <= 120) at += drift * 60;
  v.at = at; v.day = day;
  return { day, hhmm: `${String(h).padStart(2, "0")}:${String(mi).padStart(2, "0")}` };
}

function openPlanner(toQuery = "") { go({ type: "plan", from: ME, to: null, toQuery, at: null }); }

async function viewPlan(v, first) {
  state.focusRoute = state.focusDir = state.focusTrip = null;
  if (v.sel != null && v.res) return planDetail(v, first);
  if (!first) {   // periodic refresh: new times once a minute, never while typing
    if (document.activeElement && document.activeElement.closest && document.activeElement.closest(".plan-fields")) return;
    if (v.res && !v.at && Date.now() - v.resAt > 60000) computePlan(v);
    return;
  }
  selClear(); setStops([]); state.drawnKey = null; renderVehicles();
  Engine.prepareWalk();
  PlaceIndex.load().catch(() => {});
  if (v.setPlace) return viewSetPlace(v);
  const atVal = v.at ? new Date(v.at * 1000).toLocaleTimeString("en-CA", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: TZ }) : "";
  // with a destination, the routes come first: start, destination and time fold into one line with an Edit button
  const folded = !!v.to && !v.editOpen;
  panel.innerHTML = `<button id="plan-sum" class="plan-sum press" aria-expanded="${!folded}">
      <span class="ps-text"><span class="ps-route"></span><span class="ps-when"></span></span>
      <span class="ps-btn">${tr("Edit", "Modifier")}<svg viewBox="0 0 24 24" width="14" height="14"><path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg></span>
    </button>
    <div id="plan-edit" class="plan-edit"${folded ? " hidden" : ""}>
    <div class="plan-fields">
      <div class="pf"><span class="pf-dot from"></span>
        <input id="pf-from" data-end="from" autocomplete="off" spellcheck="false" enterkeyhint="search"
          placeholder="${tr("Starting point", "Point de départ")}" aria-label="${tr("From", "Départ")}"></div>
      <div class="pf"><span class="pf-dot to"></span>
        <input id="pf-to" data-end="to" autocomplete="off" spellcheck="false" enterkeyhint="search"
          placeholder="${tr("Where to? Address, place or stop", "Où allez-vous ? Adresse, lieu ou arrêt")}" aria-label="${tr("To", "Destination")}"></div>
      <button id="pf-swap" class="pf-swap press" aria-label="${tr("Swap start and destination", "Inverser départ et destination")}">${SWAP_ICON}</button>
    </div>
    <div class="plan-when">
      <button id="pw-now" class="press ${v.at ? "" : "on"}">${tr("Leave now", "Partir maintenant")}</button>
      <label class="press pw-day ${v.at && v.day ? "on" : ""}"><select id="pw-day" aria-label="${tr("Day", "Jour")}">${[0, 1, 2, 3, 4, 5, 6].map((d) =>
        `<option value="${d}"${(v.day || 0) === d ? " selected" : ""}>${d === 0 ? tr("Today", "Aujourd'hui") : d === 1 ? tr("Tomorrow", "Demain") : dayLabel(Date.now() / 1000 + d * 86400)}</option>`).join("")}</select></label>
      <label class="press ${v.at ? "on" : ""}">${tr("Leave at", "Partir à")} <input id="pw-time" type="time" value="${atVal}"></label>
    </div>
    </div>
    <div id="plan-sugg" class="plan-sugg"></div>
    <div id="plan-res"></div>`;
  const fIn = $("#pf-from"), tIn = $("#pf-to");
  fIn.value = endLabel(v.from); tIn.value = v.to ? endLabel(v.to) : v.toQuery || "";
  planSummary(v);
  $("#plan-sum").onclick = () => {
    const ed = $("#plan-edit"), open = ed.hidden;
    ed.hidden = !open; v.editOpen = open;
    $("#plan-sum").setAttribute("aria-expanded", String(open));
  };
  for (const inp of [fIn, tIn]) wirePlanInput(v, inp);
  $("#pf-swap").onclick = () => {
    [v.from, v.to] = [v.to || null, v.from || null];
    fIn.value = endLabel(v.from); tIn.value = endLabel(v.to);
    computePlan(v);
  };
  $("#pw-now").onclick = () => { v.at = null; v.day = 0; $("#pw-time").value = ""; $("#pw-day").value = "0"; markWhen(false); computePlan(v); };
  const applyWhen = (day, hhmm) => {
    const w = setWhen(v, day, hhmm);
    $("#pw-time").value = w.hhmm; $("#pw-day").value = String(w.day);
    markWhen(true); computePlan(v);
  };
  $("#pw-time").onchange = (e) => { if (/^\d\d:\d\d/.test(e.target.value)) applyWhen(v.day || 0, e.target.value); };
  // another day keeps the chosen time (or the time it is now)
  $("#pw-day").onchange = (e) => applyWhen(+e.target.value, $("#pw-time").value || null);
  if (v.res && Date.now() - v.resAt < 60000) { renderPlanResults(v); drawPlan(v.res.options[0], v); }
  else if (v.to) computePlan(v);
  else {
    planMessage(tr("Type an address, a place or a stop. Routes include walking, buses, the metro, the REM and exo trains.",
      "Entrez une adresse, un lieu ou un arrêt. Les trajets combinent la marche, le bus, le métro, le REM et les trains d'exo."));
    if (v.toQuery) suggest(v, tIn, v.toQuery); else setTimeout(() => tIn.focus(), 350);
  }
}
// the folded line: "Dawson → Home" and "Leave now" / "Tomorrow · 15:00"
function planSummary(v) {
  const r = $(".ps-route"), w = $(".ps-when");
  if (!r) return;
  r.textContent = `${endLabel(v.from) || tr("Starting point", "Départ")} → ${v.to ? endLabel(v.to) : "…"}`;
  w.textContent = v.at ? `${(v.day || 0) ? dayLabel(v.at) : tr("Today", "Aujourd'hui")} · ${tr("leave at", "départ à")} ${clock(v.at)}` : tr("Leave now", "Partir maintenant");
}
const markWhen = (at) => {
  $("#pw-now").classList.toggle("on", !at); $("#pw-time").parentElement.classList.toggle("on", at);
  $("#pw-day").parentElement.classList.toggle("on", at && +$("#pw-day").value > 0);
};
// choosing the address of a saved place (home, school, work)
function viewSetPlace(v) {
  const k = v.setPlace, cur = Places.get(k);
  panel.innerHTML = `<div class="list-title">${PLACE_ICON[k]} ${tr(`Set ${placeOf(k)}`, `Choisir l'adresse : ${placeName(k).toLowerCase()}`)}</div>
    <div class="plan-fields one">
      <div class="pf"><span class="pf-dot to"></span>
        <input id="pf-to" data-end="to" autocomplete="off" spellcheck="false" enterkeyhint="search"
          placeholder="${tr(`Address of ${placeOf(k)}`, `Adresse de ${placeOf(k)}`)}" aria-label="${placeName(k)}"></div>
    </div>
    <div id="plan-sugg" class="plan-sugg"></div>
    <div id="plan-res"></div>
    <p class="hint plan-msg">${cur ? `${tr("Now", "Actuellement")} : <b>${esc(cur.name)}</b>. ` : ""}${tr(
      "Saved only on this phone. Hold the button to change it later.",
      "Enregistrée seulement sur ce téléphone. Maintenez le bouton pour la modifier plus tard.")}</p>
    ${cur ? `<button id="place-del" class="plan-row press place-del">${tr("Remove", "Supprimer")} ${placeName(k).toLowerCase()}</button>` : ""}`;
  const inp = $("#pf-to");
  wirePlanInput(v, inp);
  setTimeout(() => inp.focus(), 350);
  const del = $("#place-del");
  if (del) del.onclick = () => { Places.set(k, null); $("#back").click(); };
}
const planMessage = (html) => { const b = $("#plan-res"); if (b) b.innerHTML = `<p class="hint plan-msg">${html}</p>`; };

let sugTimer = 0, sugSeq = 0;
function wirePlanInput(v, inp) {
  inp.addEventListener("focus", () => {
    document.body.classList.add("plan-typing");
    inp.select();
    suggest(v, inp, inp.value === endLabel(v[inp.dataset.end]) ? "" : inp.value);
  });
  inp.addEventListener("blur", () => setTimeout(() => {
    if (!document.activeElement || !document.activeElement.closest || !document.activeElement.closest(".plan-fields")) {
      document.body.classList.remove("plan-typing");
      const box = $("#plan-sugg"); if (box) box.innerHTML = "";
      inp.value = endLabel(v[inp.dataset.end]) || (inp.dataset.end === "to" ? inp.value : "");
    }
  }, 180));
  inp.addEventListener("input", () => {
    clearTimeout(sugTimer);
    sugTimer = setTimeout(() => suggest(v, inp, inp.value), PlaceIndex.ready() ? 90 : 250);
  });
  inp.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { const first = $("#plan-sugg .sug"); if (first) first.click(); }
    if (e.key === "Escape") inp.blur();
  });
}
/* address search, made forgiving: when nothing matches the whole text (e.g. a shop the map doesn't know,
 * plus its town), try it with a word left out and say the results are only close. Results matching more of
 * the typed words come first, then the ones nearest to you (worked out here: your position isn't sent). */
const foldText = (x) => x.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
// what a place is, under its name (helps pick the right one of several with the same name)
const KIND_NAME = { station: ["Station", "Station"], airport: ["Airport", "Aéroport"], university: ["University / college", "Université / cégep"],
  hospital: ["Hospital", "Hôpital"], mall: ["Shopping centre", "Centre commercial"], stadium: ["Sports centre", "Centre sportif"],
  cinema: ["Cinema / venue", "Cinéma / salle"], museum: ["Museum / attraction", "Musée / attraction"], park: ["Park", "Parc"],
  school: ["School / library", "École / bibliothèque"], gov: ["Public building", "Édifice public"], health: ["Clinic / pharmacy", "Clinique / pharmacie"],
  grocery: ["Grocery", "Épicerie"], food: ["Restaurant / café", "Restaurant / café"], hotel: ["Hotel", "Hôtel"], shop: ["Shop", "Commerce"],
  leisure: ["Leisure", "Loisirs"], office: ["Office", "Bureau"], tourism: ["Landmark", "Lieu d'intérêt"], amenity: ["Place", "Lieu"],
  building: ["Building", "Édifice"], street: ["Street", "Rue"], address: ["Address", "Adresse"] };
const kindLabel = (k) => (KIND_NAME[k] ? tr(...KIND_NAME[k]) : "");
// how much of what was typed a result's text covers (for the online results, which come unscored)
function coverOf(text, g) {
  const ws = PlaceIndex.fold(text).split(" ").filter((w) => w.length > 1 && !/^\d+$/.test(w));
  if (!ws.length) return 0.9;
  const h = " " + PlaceIndex.fold(g.name + " " + g.sub) + " ";
  return ws.filter((w) => h.includes(" " + w)).length / ws.length;
}
function mergePlaces(list, more) {
  const out = list.slice();
  for (const g of more)
    if (!out.some((y) => distM([g.lat, g.lon], [y.lat, y.lon]) < (PlaceIndex.fold(y.name) === PlaceIndex.fold(g.name) ? 300 : 20))) out.push(g);
  return out;
}
/* places for what was typed, most likely first. The phone's own list answers at once (onLocal); the online
 * geocoder (through the relay) is asked only when that list isn't sure, and its extras are merged in. Matching is
 * loose: partial names, typos and words in any order still find the place, and you tap the one you mean. */
async function findPlaces(raw, onLocal) {
  const text = raw.trim(), near = state.gps || here(), hasNum = /\d/.test(text);
  let list = [];
  try {
    await PlaceIndex.load();
    list = PlaceIndex.search(raw, near, 10);
    if (hasNum) list = mergePlaces(await PlaceIndex.address(text, near), list);
  } catch (e) { console.warn("places", e); }
  if (onLocal && list.length) onLocal({ geo: list, loose: list[0].cover < 0.9, waiting: true });
  const sure = list.length >= 5 && list[0].cover >= 0.9 && (!hasNum || list[0].exact);
  if (!sure && text.length >= 3) {
    try {
      const geo = (await Engine.geocode(text, LANG)).map((g) => ({ ...g, kind: g.addr ? "address" : "", cover: coverOf(text, g), online: true }));
      // online results that match more of what was typed go ahead of loose local ones
      list = mergePlaces(list, geo).map((g, i) => [g, i]).sort((a, b) => Math.round(b[0].cover * 4) - Math.round(a[0].cover * 4) || a[1] - b[1]).map((x) => x[0]);
    } catch (e) { if (!list.length) throw e; }
  }
  return { geo: list.slice(0, 10), loose: !!list.length && list[0].cover < 0.9 };
}
const placeSub = (g) => [kindLabel(g.kind), g.sub].filter(Boolean).join(" · ");
async function suggest(v, inp, raw) {
  const text = raw.trim(), box = $("#plan-sugg"), end = inp.dataset.end, seq = ++sugSeq;
  if (!box) return;
  const base = [];
  if (end === "from" || !text) base.push({ me: true, name: tr("My location", "Ma position"), sub: state.gps ? "" : tr("Turns on location", "Active la localisation") });
  let items = base;
  const draw = (geoNote = "") => {
    if (seq !== sugSeq || !box.isConnected) return;
    box.innerHTML = items.map((x, i) => x.note ? `<div class="sug-wait sug-note">${esc(x.note)}</div>` : `<button class="sug press" data-i="${i}">
      <span class="sug-ico">${x.me ? `<svg viewBox="0 0 24 24" width="16" height="16"><path d="M20.5 3.5L3.8 10.4c-.8.3-.7 1.4.1 1.6l6.6 1.5 1.5 6.6c.2.8 1.3.9 1.6.1L20.5 3.5z" fill="currentColor"/></svg>` : x.stop ? STOP_ICON : `<svg viewBox="0 0 24 24" width="16" height="16"><path d="M12 21s-6.5-5.7-6.5-11a6.5 6.5 0 0 1 13 0c0 5.3-6.5 11-6.5 11z" fill="none" stroke="currentColor" stroke-width="2"/></svg>`}</span>
      <span class="sug-txt"><b>${esc(x.name)}</b>${x.sub ? `<small>${esc(x.sub)}</small>` : ""}</span></button>`).join("") + geoNote;
    box.querySelectorAll(".sug").forEach((b) => {
      b.addEventListener("pointerdown", (e) => e.preventDefault());   // keep the keyboard until the tap lands
      b.onclick = () => pickEnd(v, inp, items[+b.dataset.i]);
    });
  };
  const stops = [];
  if (text.length >= 2) {
    try {
      const loc = await api(`/api/search?q=${enc(text)}`);
      for (const s of loc.stops.slice(0, 3)) stops.push({ stop: true, name: s.name, sub: s.code ? `${tr("Stop", "Arrêt")} ${s.code} · ${s.routes.slice(0, 6).join(" · ")}` : s.routes.slice(0, 6).join(" · "), lat: s.lat, lon: s.lon });
    } catch {}
  }
  items = [...base, ...stops];
  if (text.length < 2) return draw();
  // places that match all of what was typed come before stops; looser ones after
  const show = (res, wait) => {
    const geo = res.geo.slice(0, 8).map((g) => ({ ...g, sub: placeSub(g) }));
    const good = geo.filter((g) => g.cover >= 0.9), rest = geo.filter((g) => g.cover < 0.9);
    items = [...base, ...good, ...stops];
    if (rest.length) {
      if (!good.length) items.push({ note: tr(`Closest matches for “${text}”:`, `Résultats proches de « ${text} » :`) });
      items.push(...rest);
    }
    const tip = /\d/.test(text) ? "" : tr("Can't find it? Type the street address.", "Introuvable? Entrez l'adresse.");
    draw(wait ? `<div class="sug-wait">${tr("Searching more places…", "Recherche d'autres lieux…")}</div>`
      : `<div class="sug-wait">${geo.length || stops.length ? tip : tr("No match in the Montréal area.", "Aucun résultat dans la région de Montréal.") + " " + tip}</div>`);
  };
  draw(`<div class="sug-wait">${tr("Searching places…", "Recherche de lieux…")}</div>`);
  try {
    const res = await findPlaces(raw, (r) => seq === sugSeq && show(r, true));
    if (seq !== sugSeq) return;
    show(res, false);
  } catch {
    draw(`<div class="sug-wait">${tr("Place search isn't available right now; stops and stations still work.", "La recherche de lieux est indisponible pour l'instant; les arrêts et stations fonctionnent.")}</div>`);
  }
}
function pickEnd(v, inp, item) {
  const end = inp.dataset.end;
  if (v.setPlace) {
    const k = v.setPlace;
    if (item.me && !state.gps) { if (state.gpsState === "off") enableLocation(); planMessage(tr("Waiting for your location… try again in a moment.", "En attente de votre position… réessayez dans un instant.")); return; }
    const p = item.me ? { name: tr("Location saved", "Position enregistrée"), lat: state.gps[0], lon: state.gps[1] } : { name: item.name + (item.sub && !item.stop ? ", " + item.sub : ""), lat: item.lat, lon: item.lon };
    Places.set(k, { name: p.name.slice(0, 120), lat: +(+p.lat).toFixed(6), lon: +(+p.lon).toFixed(6) });
    inp.blur();
    // straight on to the route there
    delete v.setPlace; v.to = placeEnd(k, p);
    render({ first: true });
    return;
  }
  v[end] = item.me ? ME : { name: item.name, lat: item.lat, lon: item.lon };
  inp.value = endLabel(v[end]);
  if (item.me && !state.gps && state.gpsState === "off") enableLocation();
  $("#plan-sugg").innerHTML = "";
  if (end === "from" && !v.to) $("#pf-to").focus();
  else { inp.blur(); computePlan(v); }
}
function resolveEnd(e) {
  if (!e) return null;
  if (!e.me) return e;
  return state.gps ? { name: tr("My location", "Ma position"), lat: state.gps[0], lon: state.gps[1] } : null;
}
async function computePlan(v) {
  const from = resolveEnd(v.from), to = resolveEnd(v.to);
  if (!v.to || !v.from) return;
  if (!from || !to) {
    planMessage(state.gpsState === "pending" ? tr("Finding your location…", "Recherche de votre position…")
      : tr("Your location is off. Choose a starting point, or turn on location.", "La localisation est désactivée. Choisissez un point de départ ou activez la localisation."));
    if (state.gpsState === "pending") setTimeout(() => state.view === v && computePlan(v), 2500);
    return;
  }
  const box = $("#plan-res");
  if (box) box.innerHTML = `<div class="finding"><div class="radar"></div>${tr("Finding the fastest route…", "Recherche du trajet le plus rapide…")}</div>`;
  await new Promise((r) => setTimeout(r, 40));   // let the spinner paint
  try {
    const res = await api(`/api/plan?flat=${from.lat}&flon=${from.lon}&tlat=${to.lat}&tlon=${to.lon}${v.at ? `&at=${v.at}` : ""}`);
    if (state.view !== v) return;
    v.res = res; v.resAt = Date.now(); v.ends = { from, to };
    planSummary(v);
    renderPlanResults(v);
    drawPlan(res.options[0], v);
  } catch (e) {
    console.error(e);
    planMessage(tr("Couldn't work out a route.", "Impossible de calculer un trajet."));
  }
}
function legChips(o) {
  return o.legs.map((l) => l.mode === "walk"
    ? `<span class="lg walk">${WALK_ICON}<b>${Math.max(1, Math.round(l.secs / 60))}</b></span>`
    : badge(l.route, true)).join(`<span class="lg-sep">›</span>`);
}
function renderPlanResults(v) {
  const box = $("#plan-res");
  if (!box) return;
  const opts = v.res.options;
  if (!opts.length) {
    box.innerHTML = `<div class="empty small">${tr("No route found. Try another time or a nearby address.", "Aucun trajet trouvé. Essayez une autre heure ou une adresse voisine.")}</div>`;
    return;
  }
  box.innerHTML = opts.map((o, i) => {
    const r1 = o.legs.find((l) => l.mode !== "walk");
    const BEST = { fastest: tr("Fastest", "Le plus rapide"), earliest: tr("Earliest arrival", "Arrivée la plus tôt"), shortest: tr("Shortest trip", "Trajet le plus court") };
    const tag = (o.best ? `<span class="tag ok">${BEST[o.best]}</span>` : "") + (o.walkOnly ? `<span class="tag sched">${tr("Walk only", "À pied")}</span>` : "")
      + (o.train ? `<span class="tag train">${o.train === "metro" ? tr("Slower by metro", "Plus long en métro") : o.train === "rem" ? tr("Slower by REM", "Plus long en REM") : tr("Next train", "Prochain train")}</span>` : "");
    const live = r1 && r1.live ? `<span class="src live">${RT_ICON}${tr("Live", "Direct")}</span>` : "";
    const head = o.train ? `<div class="list-title opt-train-title">${o.train === "metro" ? tr("By metro", "En métro") : o.train === "rem" ? tr("By REM", "En REM") : tr("By train", "En train")}</div>` : "";
    return head + `<div class="opt press" data-o="${i}">
      <div class="opt-top"><span class="opt-dur">${durText(o.duration)}</span><span class="opt-times">${clock(o.leave)} – ${clock(o.arrive)}</span>${tag}</div>
      <div class="opt-legs">${legChips(o)}</div>
      <div class="opt-sub">${leaveText(o.leave)}${r1 ? ` · <span class="opt-stop">${STOP_ICON.replace('width="18" height="18"', 'width="13" height="13"')}${esc(r1.from.name)}</span>` : ""} · ${distText(o.walk_m)} ${tr("walking", "à pied")}${
        o.transfers ? ` · ${o.transfers} ${tr(o.transfers > 1 ? "changes" : "change", o.transfers > 1 ? "correspondances" : "correspondance")}` : ""} ${live}</div>
    </div>`;
  }).join("") + `<p class="hint">${tr("Walks follow streets and paths (OpenStreetMap) at 4.5 km/h. Metro times are approximate: trains every few minutes.",
    "La marche suit les rues et sentiers (OpenStreetMap) à 4,5 km/h. Les temps de métro sont approximatifs (un train aux quelques minutes).")}</p>`;
  box.querySelectorAll(".opt").forEach((el) => {
    el.onclick = () => go({ ...v, sel: +el.dataset.o });
    el.onmouseenter = () => drawPlan(opts[+el.dataset.o], v, false);
  });
}
function drawPlan(o, v, fly = true) {
  selClear();
  if (!o || !v.ends) return;
  const pts = [];
  for (const l of o.legs) {
    if (l.mode === "walk") {
      const ll = l.path && l.path.length > 1 ? l.path : [[l.from.lat, l.from.lon], [l.to.lat, l.to.lon]];   // along streets when known
      selLine(ll, Theme.c.ink, 4, 0.75, "dot");
      pts.push(...ll);
    } else {
      const c = "#" + l.route.color;
      selLine(l.path, Theme.c.paper, 10, 0.9, "case");
      selLine(l.path, c, 6, 1);
      for (const s of [l.from, l.to]) selPt([s.lat, s.lon], { r: 5, c, sw: 3, f: Theme.c.paper, name: s.name });
      pts.push(...l.path);
    }
  }
  const { from, to } = v.ends;
  selPt([from.lat, from.lon], { r: 7, c: Theme.c.paper, sw: 3, f: Theme.c.ink });
  selPt([to.lat, to.lon], { r: 9, c: Theme.c.paper, sw: 3, f: Theme.c.accent, name: endLabel(v.to) });
  selFlush();
  if (fly && pts.length) flyBoundsVis(pts, { padding: [40, 40], duration: 0.8, maxZoom: 16 });
}
function planDetail(v, first) {
  const o = v.res.options[v.sel];
  if (first) drawPlan(o, v);
  const step = (cls, body, time = "") => `<div class="st ${cls}"><div class="st-rail"></div><div class="st-body">${body}</div><div class="st-time">${time}</div></div>`;
  let html = step("end start", `<b>${esc(endLabel(v.from))}</b>`, clock(o.leave));
  o.legs.forEach((l, i) => {
    if (l.mode === "walk") {
      const toName = i === o.legs.length - 1 ? endLabel(v.to) : l.to.name;
      html += step("walk", `${WALK_ICON} ${tr("Walk", "Marchez")} ${distText(l.meters)} · ${durText(l.secs)}<small>${tr("to", "jusqu'à")} ${esc(toName)}</small>`);
      return;
    }
    const metro = l.mode === "metro";
    const live = l.live ? (Math.abs(l.live.delay) < 1.5 ? tr("on time", "à l'heure") : l.live.delay > 0 ? tr(`${Math.round(l.live.delay)} min late`, `${Math.round(l.live.delay)} min de retard`)
      : tr(`${Math.round(-l.live.delay)} min early`, `${Math.round(-l.live.delay)} min d'avance`)) : "";
    const boardT = metro ? "" : clock(l.live ? l.live.eta : l.dep);
    html += step(`ride${metro ? " metro" : ""}" style="--c:#${l.route.color}`, `<div class="st-line press" data-leg="${i}">${badge(l.route)}<span>→ ${esc(l.headsign)}</span></div>
      <div class="st-sub">${tr("Board at", "Montez à")} <b>${esc(l.from.name)}</b></div>
      <div class="st-sub">${metro ? `${tr("Trains", "Trains")} ${freqText(l)}` : l.live ? `<span class="src live">${RT_ICON}${tr("Live GPS", "GPS en direct")}</span> ${live}` :
        `<span class="src sched">${tr("Schedule", "Horaire")}</span>${l.typical_delay >= 1 ? ` ${tr("usually", "souvent")} +${Math.round(l.typical_delay)} min` : ""}`}</div>
      <div class="st-sub muted">${l.stops} ${tr(l.stops > 1 ? "stops" : "stop", l.stops > 1 ? "arrêts" : "arrêt")} · ${durText(l.ride_secs)}</div>`, boardT);
    html += step(`ride off${metro ? " metro" : ""}" style="--c:#${l.route.color}`, `${tr("Get off at", "Descendez à")} <b>${esc(l.to.name)}</b>`, (metro ? "~" : "") + clock(l.arr));
  });
  html += step("end dest", `<b>${esc(endLabel(v.to))}</b><small>${tr("Arrive", "Arrivée")}</small>`, (o.legs.some((l) => l.mode === "metro") ? "~" : "") + clock(o.arrive));
  panel.innerHTML = `<div class="hero"><div class="hero-text"><h2>${durText(o.duration)} <span class="muted plan-times">${clock(o.leave)} – ${clock(o.arrive)}</span></h2>
      <div class="meta">${leaveText(o.leave)} · ${distText(o.walk_m)} ${tr("walking", "à pied")}</div>
      <div class="opt-legs">${legChips(o)}</div></div></div>
    <div class="steps">${html}</div>
    <p class="hint">${tr("Tap a line to see its stops and live buses.", "Touchez une ligne pour voir ses arrêts et ses bus en direct.")}</p>`;
  panel.querySelectorAll("[data-leg]").forEach((el) => (el.onclick = () => {
    const l = o.legs[+el.dataset.leg];
    go({ type: "route", id: l.route.route_id, dir: l.direction_id, stop: l.from.stop_id });
  }));
}

/* ---------------------------------------------------------------- search any line or stop */
let searchTimer, allRoutes = null;
const q = $("#q");
function openSearch() {
  Engine.prepareWalk();   // start loading the walking network now (in the background), so directions are ready sooner
  PlaceIndex.load().catch(() => {});   // and the place list
  if (state.searching) return;
  state.searching = true;
  history.pushState({ pa: state.stack.length + 1, search: true }, "");   // the phone's back button closes the search
  document.body.classList.add("searching");
  showSearch(q.value.trim());
}
function closeSearch(rerender = true) {
  if (!state.searching) return;
  state.searching = false;
  document.body.classList.remove("searching");
  q.value = "";
  q.blur();
  if (rerender) render({ first: true });
}
async function showSearch(text) {
  if (!text) {
    allRoutes ??= await api("/api/routes");
    const grid = (list) => `<div class="browse">${list.map((r) =>
      `<span class="press" data-r="${esc(r.route_id)}" title="${esc(r.long_name)}">${badge(r)}</span>`).join("")}</div>`;
    const rows = (list) => list.map((r) =>
      `<div class="route-row" data-r="${esc(r.route_id)}">${lineMark(r)}<div class="name">${esc(r.long_name)}</div></div>`).join("");
    panel.innerHTML = `<div class="section-title">${KIND_LABEL.metro}</div>${rows(allRoutes.filter((r) => r.type === "metro"))}
      <div class="section-title">REM</div>${rows(allRoutes.filter((r) => r.type === "rem"))}
      <div class="section-title">${tr("exo trains", "Trains exo")}</div>${rows(allRoutes.filter((r) => r.type === "train"))}
      <div class="section-title">${tr("Bus lines", "Lignes de bus")}</div>${grid(allRoutes.filter((r) => r.type === "bus" && !r.night))}
      <div class="section-title">${tr("Night buses", "Bus de nuit")}</div>${grid(allRoutes.filter((r) => r.type === "bus" && r.night))}`;
  } else {
    const d = await api(`/api/search?q=${encodeURIComponent(text)}`);
    if (q.value.trim() !== text) return;
    const lines = d.routes.length ? `<div class="section-title">${tr("Lines", "Lignes")}</div>` + d.routes.map((r) =>
        `<div class="route-row" data-r="${esc(r.route_id)}">${lineMark(r)}<div><div class="name">${esc(r.long_name)}</div>
          <div class="sub">${KIND_LABEL[r.type]}${r.network !== "STM" ? " · " + r.network : ""}</div></div></div>`).join("") : "";
    const stopsH = d.stops.length ? `<div class="section-title">${tr("Stops", "Arrêts")}</div>` + d.stops.map((s) =>
        `<div class="route-row" data-s="${esc(s.stop_id)}"><span class="badge code">${esc(s.code || "•")}</span>
         <div><div class="name">${esc(s.name)}</div><div class="sub">${s.routes.slice(0, 12).map(esc).join(" · ")}</div></div></div>`).join("") : "";
    // places and addresses (looked up through the relay) come first, unless a line number was typed
    const places = text.length >= 2 ? `<div id="sr-places"><div class="section-title">${tr("Places and addresses", "Lieux et adresses")}</div>
      <div class="sug-wait">${tr("Searching places…", "Recherche de lieux…")}</div></div>` : "";
    const lineFirst = d.routes.some((r) => foldText(r.short_name) === foldText(text));
    panel.innerHTML = (lineFirst ? lines + places : places + lines) + stopsH ||
      `<div class="empty">${tr(`Nothing matches “${esc(text)}”.`, `Aucun résultat pour « ${esc(text)} ».`)}</div>`;
    if (places) searchPlaces(text);
  }
  animateIn(null);
  panel.querySelectorAll("[data-r]").forEach((el) => (el.onclick = () => go({ type: "route", id: el.dataset.r, dir: null, stop: null })));
  panel.querySelectorAll("[data-s]").forEach((el) => (el.onclick = () => go({ type: "stop", id: el.dataset.s })));
  const pr = panel.querySelector("[data-plan]");
  if (pr) pr.onclick = () => openPlanner(text);
}
// address / place results inside the main search; tapping one gives the route there from where you are
async function searchPlaces(text) {
  const box = () => (state.searching && q.value.trim() === text ? $("#sr-places") : null);
  const pin = `<svg viewBox="0 0 24 24" width="18" height="18"><path d="M12 21s-6.5-5.7-6.5-11a6.5 6.5 0 0 1 13 0c0 5.3-6.5 11-6.5 11z" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="12" cy="10" r="2.3" fill="currentColor"/></svg>`;
  const title = `<div class="section-title">${tr("Places and addresses", "Lieux et adresses")}</div>`;
  const show = (res, wait) => {
    const b = box();
    if (!b) return;
    const geo = res.geo.slice(0, 7);
    b.innerHTML = title +
      (res.loose && geo.length ? `<div class="sug-wait sug-note">${tr(`Closest matches for “${esc(text)}”:`, `Résultats proches de « ${esc(text)} » :`)}</div>` : "") +
      geo.map((g, i) => `<div class="route-row sr-place press" data-gi="${i}"><span class="sr-pin">${pin}</span>
        <div><div class="name">${esc(g.name)}</div>${placeSub(g) ? `<div class="sub">${esc(placeSub(g))}</div>` : ""}</div>
        <span class="sr-go" aria-hidden="true">${ROUTE_ICON}</span></div>`).join("") +
      (wait ? `<div class="sug-wait">${tr("Searching more places…", "Recherche d'autres lieux…")}</div>`
        : geo.length ? "" : `<div class="sug-wait">${tr("No place found in the Montréal area.", "Aucun lieu trouvé dans la région de Montréal.")}</div>`) +
      (wait || /\d/.test(text) ? "" : `<div class="sug-wait">${tr("Can't find it? Type the street address.", "Introuvable? Entrez l'adresse.")}</div>`);
    b.querySelectorAll("[data-gi]").forEach((el) => (el.onclick = () => {
      const g = geo[+el.dataset.gi];
      go({ type: "plan", from: ME, to: { name: g.name, lat: g.lat, lon: g.lon }, at: null });
    }));
  };
  try { show(await findPlaces(q.value, (r) => show(r, true)), false); } catch {
    const b = box(); if (b) b.innerHTML = title + `<div class="sug-wait">${tr("Place search isn't available right now.", "La recherche de lieux est indisponible pour l'instant.")}</div>`;
  }
}
q.addEventListener("focus", openSearch);
q.addEventListener("keydown", (e) => {   // Enter: first place found, else the first line or stop
  if (e.key !== "Enter") return;
  const first = panel.querySelector("[data-gi], [data-r], [data-s]");
  if (first) first.click();
});
q.addEventListener("input", () => {
  if (!state.searching) openSearch();
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => showSearch(q.value.trim()), 160);
});
q.addEventListener("keydown", (e) => { if (e.key === "Escape") closeSearch(); });
$("#cancel").onclick = () => (history.state && history.state.search ? history.back() : closeSearch());

/* ---------------------------------------------------------------- vehicles on the map */
async function loadVehicles() {
  try { state.vehicles = await api("/api/vehicles"); renderVehicles(); } catch (e) { console.warn(e); }
}
function vehTip(v, r, rail) {
  if (rail) return `${KIND_LABEL[v.kind]} ${esc(r.short_name)} → ${esc(v.headsign)}<br><small>${tr("timetable position", "position selon l'horaire")}</small>`;
  return `Bus ${esc(r.short_name)} · ${v.delay == null ? tr("no delay data", "retard inconnu") : v.delay >= 1.5 ? `${Math.round(v.delay)} ${tr("min late", "min de retard")}`
    : v.delay <= -1 ? `${Math.round(-v.delay)} ${tr("min early", "min d'avance")}` : tr("on time", "à l'heure")}`;
}
/* Buses report about every 20 s. In between, each bus keeps moving along its line, following what buses
 * usually do on each stretch at this time of day (the motion profiles below): slowing for busy stops,
 * lights and stop signs. Trains run between
 * stations from the timetable.
 * When a new report comes in, the bus isn't moved there at once: the difference is blended away over
 * a few seconds, and a bus that ran a little ahead waits instead of reversing.
 * Redraws are paced to the zoom (a bus must move about half a pixel to be worth a frame), so zoomed out
 * it costs about one redraw a second, and nothing runs while the app is in the background. */
const KX = Math.cos(45.5 * Math.PI / 180) * 111320, KY = 110540;   // metres per degree in Montréal
const SHAPES = new Map();
function shapeOf(rid, dir) {
  const key = rid + "|" + dir;
  if (SHAPES.has(key)) return SHAPES.get(key);
  const pts = Engine.dirShape ? Engine.dirShape(rid, dir) : null;
  let sh = null;
  if (pts && pts.length > 1) {
    const n = pts.length, x = new Float64Array(n), y = new Float64Array(n), cum = new Float64Array(n);
    for (let i = 0; i < n; i++) { x[i] = pts[i][1] * KX; y[i] = pts[i][0] * KY; if (i) cum[i] = cum[i - 1] + Math.hypot(x[i] - x[i - 1], y[i] - y[i - 1]); }
    sh = { x, y, cum, len: cum[n - 1] };
  }
  SHAPES.set(key, sh);
  return sh;
}
// distance along the shape of the point nearest (px, py), and how far off the line it is
function onShape(sh, px, py) {
  let best = Infinity, bs = 0;
  for (let i = 0; i < sh.x.length - 1; i++) {
    const ax = sh.x[i], ay = sh.y[i], dx = sh.x[i + 1] - ax, dy = sh.y[i + 1] - ay, l2 = dx * dx + dy * dy || 1e-9;
    const t = Math.min(1, Math.max(0, ((px - ax) * dx + (py - ay) * dy) / l2));
    const ex = px - ax - t * dx, ey = py - ay - t * dy, d2 = ex * ex + ey * ey;
    if (d2 < best) { best = d2; bs = sh.cum[i] + t * (sh.cum[i + 1] - sh.cum[i]); }
  }
  return [bs, Math.sqrt(best)];
}
function shapePoint(sh, s) {
  s = Math.min(sh.len, Math.max(0, s));
  let lo = 0, hi = sh.cum.length - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (sh.cum[m] <= s) lo = m; else hi = m; }
  const L = sh.cum[hi] - sh.cum[lo] || 1e-9, t = (s - sh.cum[lo]) / L;
  const dx = sh.x[hi] - sh.x[lo], dy = sh.y[hi] - sh.y[lo];
  return [(sh.x[lo] + t * dx) / KX, (sh.y[lo] + t * dy) / KY, (Math.atan2(dx, dy) * 180 / Math.PI + 360) % 360];
}
/* ---- motion profiles (data/motion.bin, built from weeks of recorded bus positions by
 * research/profiles_*.py): for every 25 m of every bus line, how long buses take to get through (moving,
 * plus the expected wait at lights, stop signs and stops), the part of that spent moving, and how long a
 * bus seen stopped there usually stays; and per line, how much slower each time of day is. */
const PBIN = 25, PH = 45;   // m per bin; how many seconds ahead a report is carried
let PROF = null;
async function loadProfiles() {
  try {
    const buf = await (await fetch("data/motion.bin")).arrayBuffer(), dv = new DataView(buf);
    if (new TextDecoder().decode(new Uint8Array(buf, 0, 4)) !== "PAMO" || dv.getUint16(4, true) !== 2) return;
    const n = dv.getUint16(6, true), heads = [];
    let o = 8;
    for (let i = 0; i < n; i++, o += 18) heads.push([dv.getUint32(o, true), dv.getUint8(o + 4), dv.getUint16(o + 6, true), new Uint8Array(buf, o + 8, 10)]);
    const P = new Map();
    let off = 0, si = 0;   // where each line's 25 m pieces sit among all lines' (for the network's location code)
    for (const [route, dir, nb, ratio] of heads) {
      const T = new Uint8Array(buf, o, nb); o += nb;
      const TM = new Uint8Array(buf, o, nb); o += nb;
      const R = new Uint8Array(buf, o, nb); o += nb;
      P.set(route + "|" + dir, { nb, T, TM, R, ratio, off, si });
      off += nb; si++;
    }
    PROF = P;
  } catch (e) { console.warn("motion profiles", e); }
  try { [NET, ROAD] = await Promise.all([loadNet(), loadRoad()]); } catch (e) { console.warn("motion network", e); }
}
/* ---- the motion network, v3 (research/motion3_*.py, data/motion-net3.bin): corrects the profile's guess of how far
 * the bus goes in the next 8-45 s, from: the report and the bus's last 6 reports; the buses just ahead and behind on
 * its line; the next 3 stops / lights / stop signs (data/motion-road.bin); the profile for every 25 m from 100 m back
 * to 600 m ahead; what buses really did next at this spot at this time of day on other days (data/loc/, one file per
 * line, fetched when needed); a learned code per 100 m and per line; time of day. */
let NET = null, ROAD = null;
const F16 = new Float32Array(65536);
for (let h = 0; h < 65536; h++) { const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, f = h & 1023;
  F16[h] = e === 0 ? s * f * 2 ** -24 : e === 31 ? (f ? NaN : s * Infinity) : s * (1 + f / 1024) * 2 ** (e - 15); }
let NetWorker = null;
async function loadNet() {
  if (typeof Worker === "undefined") return null;
  const buf = await (await fetch("data/motion-net3.bin")).arrayBuffer(), dv = new DataView(buf);
  if (new TextDecoder().decode(new Uint8Array(buf, 0, 4)) !== "PAN3") return null;
  const n = dv.getUint32(4, true), H = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 8, n)));
  let o = 8 + n;
  for (const [out, inp] of H.layers) o += 2 * (out * inp + out);   // the layers: read by the worker
  const h16 = (cnt) => { const a = new Float32Array(cnt); for (let i = 0; i < cnt; i++, o += 2) a[i] = F16[dv.getUint16(o, true)]; return a; };
  H.E = H.emb[0] ? h16(H.emb[0] * H.emb[1]) : null;
  H.SE = H.semb[0] ? h16(H.semb[0] * H.semb[1]) : null;
  H.nF = H.inputs.length; H.nIn = H.layers[0][1];
  NetWorker = new Worker("net-worker.js");
  NetWorker.onmessage = (e) => netDone(e.data);
  return H;
}
async function loadRoad() {
  const buf = await (await fetch("data/motion-road.bin")).arrayBuffer(), dv = new DataView(buf);
  if (new TextDecoder().decode(new Uint8Array(buf, 0, 4)) !== "PARD") return null;
  const n = dv.getUint16(6, true), heads = [], M = new Map();
  let o = 8;
  for (let i = 0; i < n; i++, o += 12) heads.push([dv.getUint32(o, true), dv.getUint8(o + 4), dv.getUint16(o + 6, true), dv.getUint16(o + 8, true), dv.getUint16(o + 10, true)]);
  for (const [route, dir, a, b, c] of heads) {
    const take = (k) => { const v = new Uint16Array(buf.slice(o, o + 2 * k)); o += 2 * k; return v; };
    M.set(route + "|" + dir, { stops: take(a), lights: take(b), signs: take(c) });
  }
  return M;
}
// spot tables, per line (route|dir): a Uint8Array once fetched, "wait" while fetching, null if unavailable
const SPOT = new Map();
function spotFor(key) {
  if (SPOT.has(key)) { const s = SPOT.get(key); return s === "wait" ? null : s; }
  if (typeof DecompressionStream === "undefined") { SPOT.set(key, null); return null; }
  SPOT.set(key, "wait");
  fetch(`data/loc/${key.replace("|", "_")}.bin.gz`).then((r) => {
    if (!r.ok) throw new Error(r.status);
    return new Response(r.body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
  }).then((b) => SPOT.set(key, new Uint8Array(b))).catch(() => SPOT.set(key, null));
  return null;
}
const firstAfter = (a, x) => { let lo = 0, hi = a.length; while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] <= x) lo = m + 1; else hi = m; } return lo; };
// asked only at the usual report gaps: in the recordings an odd gap (8 s, 30 s) mostly means the bus sent an
// extra report as it pulled away, so the network's answers in between carry that and aren't usable here
const NET_H = [20, 40];
// zoomed in, on or near the screen (the rest keep the profile's guess until their next report)
let netBox = null, netBoxAt = 0;
function netWanted(v) {
  if (!map || lz() < 12.5) return false;
  if (Date.now() - netBoxAt > 500) {
    const bb = map.getBounds(), pl = (bb.getEast() - bb.getWest()) * 0.5, pa = (bb.getNorth() - bb.getSouth()) * 0.5;
    netBox = [bb.getWest() - pl, bb.getEast() + pl, bb.getSouth() - pa, bb.getNorth() + pa]; netBoxAt = Date.now();
  }
  return v.lon > netBox[0] && v.lon < netBox[1] && v.lat > netBox[2] && v.lat < netBox[3];
}
// the bus's reports on this trip and line, oldest first: { t (ms), s (m, never going back), v }
const Hist = new Map();
// which buses are on each line (route|dir), for the buses ahead and behind
const LineBuses = new Map();
const SPOT_Q = [1 / 2.5, 1 / 2.5, 1 / 4, 250, 250, 1 / 2.5, 40, 40];
const SPOT_N = ["D20", "D20_allday", "D40", "still20", "slow20", "sd20", "nA", "nB"];
function netFeatures(id, key, sh, pr, rd, s0, v0, tRep, b) {
  const F = {};
  const h = (Hist.get(id) || []).filter((x) => tRep - x.t < 300000 && x.t < tRep);
  // a run: consecutive reports no more than 60 s apart; the app's history keeps the last 6
  let k = h.length;
  while (k > 0 && (k === h.length ? tRep : h[k].t) - h[k - 1].t <= 60000) k--;
  const run = h.slice(k).slice(-6), n = run.length, has = n >= 3;
  F.v0 = v0; F.stopped = v0 < 1 ? 1 : 0; F.has_hist = has ? 1 : 0; F.n_hist = has ? n : 0;
  for (let j = 1; j <= 6; j++) {
    const e = has && j <= n ? run[n - j] : null;
    F["d" + j] = e ? s0 - Math.min(e.s, s0) : 0; F["t" + j] = e ? (tRep - e.t) / 1000 : 0; F["v" + j] = e ? e.v : 0;
  }
  // time stopped and since it last stood still (the same reports)
  const all = run.concat([{ t: tRep, s: s0, v: v0 }]);
  let lastMove = -1, still = -1;
  for (let i = 0; i < all.length; i++) {
    const mv = all[i].v >= 2 || (i > 0 && all[i].s - all[i - 1].s > 10);
    if (mv) lastMove = all[i].t;
    if (all[i].v < 1 && !mv) still = i;
  }
  F.stop_for = has ? (lastMove >= 0 ? Math.min(300, (tRep - lastMove) / 1000) : 300) : 0;
  F.since_stop_d = has ? (still >= 0 ? Math.min(s0 - all[still].s, 2000) : 2000) : 0;
  F.since_stop_t = has ? (still >= 0 ? Math.min((tRep - all[still].t) / 1000, 600) : 600) : 0;
  // buses ahead and behind on this line: each one's latest report no later than this one, within 60 s
  let aG = 2000, a = null, bG = 2000, bb = null, nAhead = 0;
  for (const oid of LineBuses.get(key) || []) {
    if (oid === id) continue;
    const oh = Hist.get(oid);
    if (!oh || !oh.length || oh[oh.length - 1].sh !== sh) continue;
    let j = oh.length - 1;
    while (j >= 0 && oh[j].t > tRep) j--;
    if (j < 0 || tRep - oh[j].t > 60000) continue;
    const e = oh[j], g = e.s - s0;
    const p = j > 0 && e.t - oh[j - 1].t <= 60000 ? oh[j - 1] : null;
    const info = { e, d1: p ? e.s - p.s : 0, t1: p ? (e.t - p.t) / 1000 : 0 };
    if (g > 0) { if (g <= 500) nAhead++; if (g < aG) { aG = g; a = info; } }
    else if (-g < bG) { bG = -g; bb = info; }
  }
  F.a_ok = a ? 1 : 0; F.a_gap = a ? aG : 2000; F.a_age = a ? (tRep - a.e.t) / 1000 : 60; F.a_v = a ? a.e.v : 0;
  F.a_d1 = a ? a.d1 : 0; F.a_t1 = a ? a.t1 : 0;
  F.b_ok = bb ? 1 : 0; F.b_gap = bb ? bG : 2000; F.b_age = bb ? (tRep - bb.e.t) / 1000 : 60; F.b_v = bb ? bb.e.v : 0;
  F.n_ahead = nAhead;
  // stops, lights, stop signs: the next three and the last one passed (capped at 600 m)
  for (const [nm, arr] of [["stop", rd && rd.stops], ["light", rd && rd.lights], ["sign", rd && rd.signs]]) {
    const i = arr ? firstAfter(arr, s0 + 2) : 0;
    for (let q = 1; q <= 3; q++) F[`nx${q}_${nm}`] = arr && i + q - 1 < arr.length ? Math.min(arr[i + q - 1] - s0, 600) : 600;
    F["pv_" + nm] = arr && i > 0 ? Math.min(s0 - arr[i - 1], 600) : 600;
  }
  // the profile
  const nb = pr.nb, bi = (x) => Math.min(nb - 1, Math.max(0, Math.floor(x / PBIN))), rb = pr.ratio[b] / 64;
  const tAt = (j) => pr.T[j] / 4 * rb, tmAt = (j) => Math.min(pr.TM[j] / 4, tAt(j)), b0 = bi(s0);
  const ptime = (L, mov) => { let t = 0; for (let j = b0; j <= bi(s0 + L); j++) t += mov ? tmAt(j) : tAt(j); return t; };
  F.pT_50 = ptime(50); F.pT_100 = ptime(100); F.pT_200 = ptime(200); F.pT_400 = ptime(400); F.pR = pr.R[b0]; F.pTM_50 = ptime(50, true);
  F.frac = s0 / Math.max(sh.len, 1);
  // time of day
  const ck = Engine.clock(tRep / 1000);
  F.hour_s = Math.sin(ck.h / 24 * 2 * Math.PI); F.hour_c = Math.cos(ck.h / 24 * 2 * Math.PI); F.weekend = ck.dow >= 5 ? 1 : 0;
  for (let q = 0; q < 7; q++) F["dow" + q] = ck.dow === q ? 1 : 0;
  // what buses did next at this spot: plain (moving / stopped) and fine (speed band / time stopped) tables
  const sp = SPOT.get(key);
  const stride = (NET.spot.plain ? 124 : 0) + (NET.spot.fine ? 434 : 0), base = 2 + b0 * stride;
  const put = (pre, at, nSt, st) => {
    const A = at + (st * 10 + b) * 6, B = at + nSt * 60 + st * 2;
    const raw = [sp[A], sp[B], sp[A + 1], sp[A + 2], sp[A + 3], sp[A + 4], sp[A + 5], sp[B + 1]];
    for (let q = 0; q < 8; q++) F[pre + SPOT_N[q]] = raw[q] / SPOT_Q[q];
  };
  if (NET.spot.plain) put("L_", base, 2, v0 < 1 ? 1 : 0);
  if (NET.spot.fine) {
    if (has) {
      const sf = F.stop_for, st = v0 >= 1 ? (v0 < 5 ? 0 : v0 < 10 ? 1 : 2) : 3 + (sf < 10 ? 0 : sf < 30 ? 1 : sf < 60 ? 2 : 3);
      put("L2_", base + (NET.spot.plain ? 124 : 0), 7, st);
    } else for (const nm of SPOT_N) F["L2_" + nm] = 0;
  }
  // the input vector: named inputs (normalised), 3 per-horizon inputs (filled in later), profile window, codes
  const x = new Float32Array(NET.nIn);
  NET.inputs.forEach((nm, i) => { x[i] = Math.max(-60, Math.min(60, (F[nm] - NET.mu[i]) / NET.sd[i])); });
  let o = NET.nF + 3;
  if (NET.pwin) {
    const l1 = (v) => Math.log1p(v) - 1.5, js = [];
    for (let q = NET.pwin[0]; q < NET.pwin[1]; q++) js.push(Math.min(nb - 1, Math.max(0, b0 + q)));
    for (const j of js) x[o++] = l1(tAt(j));
    for (const j of js) x[o++] = l1(tmAt(j));
    for (const j of js) x[o++] = l1(pr.R[j]);
  }
  if (NET.E) { const d = NET.emb[1], r = Math.floor((pr.off + b0) / NET.coarse) * d; for (let q = 0; q < d; q++) x[o++] = NET.E[r + q]; }
  if (NET.SE) { const d = NET.semb[1], r = pr.si * d; for (let q = 0; q < d; q++) x[o++] = NET.SE[r + q]; }
  return { x, F };
}
// the 3 per-horizon inputs (normalised): horizon, the profile's distance by then, its speed
function netHz(s0, prof) {
  return NET_H.map((dt) => { const p = prof[dt] - s0;
    return [(dt - NET.rmu[0]) / NET.rsd[0], (p - NET.rmu[1]) / NET.rsd[1], (p / dt - NET.rmu[2]) / NET.rsd[2]]; });
}
// the path from the network's corrections at 20 s and 40 s (never going back)
function netPath(sh, s0, v0, prof, ys) {
  const D = [0], Ht = [0];
  NET_H.forEach((dt, i) => { D.push(Math.max(D[D.length - 1], prof[dt] - s0 + ys[i])); Ht.push(dt); });
  D.push(D[2] + (D[2] - D[1]) / 4); Ht.push(45);
  // a smooth, never-reversing path through those points (monotone cubic), sampled every second
  const m = Ht.length, dl = [], tg = new Array(m).fill(0);
  for (let i = 0; i < m - 1; i++) dl.push((D[i + 1] - D[i]) / (Ht[i + 1] - Ht[i]));
  for (let i = 1; i < m - 1; i++) tg[i] = dl[i - 1] * dl[i] <= 0 ? 0 : (dl[i - 1] + dl[i]) / 2;
  tg[0] = Math.min(dl[0] * 1.5, Math.max(v0, dl[0] * 0.5)); tg[m - 1] = dl[m - 2];
  for (let i = 0; i < m - 1; i++) {
    if (dl[i] === 0) { tg[i] = tg[i + 1] = 0; continue; }
    const a = tg[i] / dl[i], c = tg[i + 1] / dl[i], q = a * a + c * c;
    if (q > 9) { const t = 3 / Math.sqrt(q); tg[i] = t * a * dl[i]; tg[i + 1] = t * c * dl[i]; }
  }
  const out = new Float32Array(PH + 1);
  let seg = 0;
  for (let t = 0; t <= PH; t++) {
    while (seg < m - 2 && t > Ht[seg + 1]) seg++;
    const hh = Ht[seg + 1] - Ht[seg], u = (t - Ht[seg]) / hh, u2 = u * u, u3 = u2 * u;
    const d = (2 * u3 - 3 * u2 + 1) * D[seg] + (u3 - 2 * u2 + u) * hh * tg[seg] + (-2 * u3 + 3 * u2) * D[seg + 1] + (u3 - u2) * hh * tg[seg + 1];
    out[t] = Math.min(sh.len, s0 + Math.max(0, d));
  }
  for (let t = 1; t <= PH; t++) out[t] = Math.max(out[t], out[t - 1]);
  return out;
}
// tested on 3 held-out days (1.1 M samples): 20 s after a report the bus is a median 9 m from where the model
// puts it (30 m with the previous speed model, 30 m standing still); 40 s after, 22 m (77 m, 115 m).
// Scaling by how slow the bus had been lately made it slightly worse, so the profile is used as is.
const P_TAU = 3;   // s for a moving bus's reported speed to give way to the profile
// where the bus will be each second for the next PH s after its report (same as research/profiles_export.py)
function profTrack(sh, pr, s0, v0, b, f = 1) {
  const out = new Float32Array(PH + 1), bi = (s) => Math.min(pr.nb - 1, Math.max(0, Math.floor(s / PBIN)));
  const stopped = v0 < 1, wait = stopped ? pr.R[bi(s0)] * f : 0;
  let s = out[0] = s0;
  const rb = pr.ratio[b] / 64;   // this time of day on this line
  for (let k = 0; k < PH; k++) {
    const tau = k + 0.5, j = bi(s), t = pr.T[j] / 4 * rb;
    const pace = (stopped && s - s0 < 2 * PBIN ? Math.min(pr.TM[j] / 4, t) : t) * f;
    const a = stopped ? 0 : Math.exp(-tau / P_TAU);
    const v = stopped && tau < wait ? 0 : a * v0 + (1 - a) * PBIN / pace;
    out[k + 1] = s = Math.min(sh.len, s + v);
  }
  return out;
}
// no profile for this line: the reported speed easing into the usual speed for the next stops
function plainTrack(sh, s0, vi, vt) {
  const out = new Float32Array(PH + 1);
  for (let k = 0; k <= PH; k++) out[k] = Math.min(sh.len, s0 + 0.9 * (vt * k + (vi - vt) * 25 * (1 - Math.exp(-k / 25))));
  return out;
}
// trains: from the timetable, wait at the platform, speed up, cruise, slow into the next station
const RAIL = { rem: [30, 1.0], metro: [25, 1.0], train: [45, 0.5] };   // platform wait (s), acceleration (m/s²)
function trap(L, T, acc, tau) {
  const disc = acc * acc * T * T - 4 * acc * L;
  if (disc < 0) { const x = tau / T; return L * x * x * (3 - 2 * x); }   // too tight for the numbers: just ease
  const v = (acc * T - Math.sqrt(disc)) / 2, t1 = v / acc;
  if (tau < t1) return 0.5 * acc * tau * tau;
  if (tau < T - t1) return 0.5 * acc * t1 * t1 + v * (tau - t1);
  const r = T - tau;
  return L - 0.5 * acc * r * r;
}
function railS(m, t) {
  const K = m.knots;
  if (t <= K[0].t) return K[0].s;
  for (let i = 0; i < K.length - 1; i++) {
    const a = K[i], b = K[i + 1];
    if (t > b.t) continue;
    const gap = b.t - a.t, T = gap - Math.min(m.dwell, gap * 0.35);
    return t - a.t >= T || T <= 0 ? b.s : a.s + trap(b.s - a.s, T, m.acc, t - a.t);
  }
  return K[K.length - 1].s;
}
// a new report is blended in over CORR_T s along an ease-in-out curve: no sudden start or stop
const CORR_T = 3;
const ease = (u) => (u >= 1 ? 1 : u <= 0 ? 0 : u * u * u * (u * (u * 6 - 15) + 10));
const Motion = new Map();   // vehicle id -> how it is moving
let vData = null, vItems = [], vLoop = 0, vUpdAt = 0, vHooked = false;
// distance along the line the motion model puts the vehicle at time T (ms)
function baseS(m, T) {
  if (m.knots) return railS(m, T / 1000);
  const tau = Math.min(PH, Math.max(0, (T - m.tRep) / 1000)), k = Math.floor(tau), f = tau - k;
  return k >= PH ? m.track[PH] : m.track[k] + (m.track[k + 1] - m.track[k]) * f;
}
// where a vehicle is drawn at time T (ms)
function motionAt(m, T) {
  if (m.sh) {
    let s = baseS(m, T) + m.corr * (1 - ease((T - m.tCorr) / 1000 / CORR_T));
    if (!m.back && s < m.sLast) s = m.sLast;   // a bus that ran ahead waits rather than reversing
    m.sLast = s = Math.min(s, m.sh.len);
    return m.last = shapePoint(m.sh, s);
  }
  const k = Math.min(1, Math.max(0, (T - m.tCorr) / 1200)), e = k * (2 - k);   // no line to follow: glide to the report
  return m.last = [m.from[0] + (m.to[0] - m.from[0]) * e, m.from[1] + (m.to[1] - m.from[1]) * e, m.bearing];
}
// a new report: keep the vehicle where it is drawn and blend the difference away
function motionUpdate(v, T) {
  const old = Motion.get(v.id), was = old && old.last;
  const rail = v.kind !== "bus";
  const tRep = rail ? T : T - (v.age || 0) * 1000;
  const key = rail ? (v.legs ? v.legs.map((l) => l[2]).join(",") : v.lat + "," + v.lon) : v.lat + "," + v.lon + "," + Math.round(tRep / 2000);
  if (old && old.trip === v.trip_id && old.key === key) return old;   // nothing new
  const m = { trip: v.trip_id, key, tRep, tCorr: T, corr: 0, back: false, sLast: -Infinity, bearing: v.bearing ?? 0, sh: null };
  const sh = shapeOf(v.route_id, v.direction_id);
  if (sh && rail && v.legs && v.legs.length > 1 && RAIL[v.kind]) {
    let prev = -Infinity, ok = true;
    const knots = v.legs.map(([la, lo, t]) => { const [s, d] = onShape(sh, lo * KX, la * KY); if (d > 150 || s < prev - 30) ok = false; prev = Math.max(prev, s); return { s: prev, t }; });
    if (ok) { m.sh = sh; m.knots = knots; [m.dwell, m.acc] = RAIL[v.kind]; }
  } else if (sh && !rail) {
    const [s, d] = onShape(sh, v.lon * KX, v.lat * KY);
    if (d < 70) {
      const key = v.route_id + "|" + v.direction_id, pr = PROF && PROF.get(key), b = Engine.bucket ? Engine.bucket() : 2;
      m.sh = sh;
      m.track = pr ? profTrack(sh, pr, s, v.spd || 0, b) : plainTrack(sh, s, v.spd || 0, v.typ || v.spd || 0);
      // the network, for the buses worth the work: on screen when zoomed in (zoomed out it isn't visible)
      m.s0 = s; m.v0 = v.spd || 0; m.b = b; m.pr = pr;   // kept for checking predictions against the next report
      // worked out over the next frames (a few ms each), not all at once when 200 reports land together
      if (pr && NET && netWanted(v)) NetQ.push([v.id, key, m, sh, pr, ROAD && ROAD.get(key), s, v.spd || 0, tRep, b]);
      const hl = Hist.get(v.id) || [];
      if (!hl.length && Engine.recent) {   // just opened: start from the reports the relay saw before
        for (const [ts, lat, lon, spd, trip] of Engine.recent(v.id) || []) {
          if (trip !== v.trip_id || ts * 1000 > tRep - 1000 || tRep - ts * 1000 > 300000) continue;
          const [s1, d1] = onShape(sh, lon * KX, lat * KY);
          if (d1 < 70) hl.push({ t: ts * 1000, s: Math.min(s, Math.max(s1, hl.length ? hl[hl.length - 1].s : s1)), v: spd, trip, sh });
        }
      }
      // a new run (as in training): another trip or line, or the bus now well behind an earlier report (a bad position)
      if (!hl.length || hl[hl.length - 1].trip !== v.trip_id || hl[hl.length - 1].sh !== sh || s < hl[hl.length - 1].s - 40) hl.length = 0;
      if (!hl.length || hl[hl.length - 1].t < tRep - 1000) hl.push({ t: tRep, s: Math.max(s, hl.length ? hl[hl.length - 1].s : s), v: v.spd || 0, trip: v.trip_id, sh });
      while (hl.length > 7) hl.shift();
      Hist.set(v.id, hl);
      if (!LineBuses.has(key)) LineBuses.set(key, new Set());
      LineBuses.get(key).add(v.id);
    }
  }
  if (m.sh) {
    if (old && old.sh === m.sh && old.trip === v.trip_id && was) {
      const diff = old.sLast - baseS(m, T);   // > 0: it was drawn ahead of where it really is
      if (Math.abs(diff) < 4000) {
        m.corr = diff;
        m.back = diff > 150;   // far ahead: slide back; a little ahead: wait for it
        m.sLast = m.back ? -Infinity : old.sLast;
      }
    } else if (was) {   // just joined this line (new trip, back on route): glide over from where it was drawn
      m.pending = { sh: m.sh, track: m.track, knots: m.knots };
      m.sh = null; m.from = was; m.to = shapePoint(m.pending.sh, m.knots ? railS(m, T / 1000) : m.track[0]);
    }
  }
  if (!m.sh && !m.pending) { m.to = [v.lon, v.lat, v.bearing ?? 0]; m.from = was && Math.hypot((was[0] - v.lon) * KX, (was[1] - v.lat) * KY) < 4000 ? was : m.to; }
  Motion.set(v.id, m);
  return m;
}
function renderVehicles() {
  if (!map) return;
  const { buses, metro, routes } = state.vehicles;
  const T = Date.now(), fresh = vData !== state.vehicles;
  if (fresh) { vData = state.vehicles; vUpdAt = T; }
  const ids = new Set();
  vItems = [];
  for (const v of [...buses, ...metro]) {
    const r = routes[v.route_id] || { color: "CF5C36", text_color: "050517", short_name: v.route_id };
    const isSel = state.focusTrip ? v.trip_id === state.focusTrip : false;
    const off = !isSel && state.focusRoute && (v.route_id !== state.focusRoute ||
      (state.focusDir != null && v.direction_id !== state.focusDir));
    const rail = v.kind !== "bus";
    const ring = rail ? "#EFC88B" : ringColor(v.delay);
    const m = fresh || !Motion.has(v.id) ? motionUpdate(v, T) : Motion.get(v.id);
    ids.add(v.id);
    const label = String(r.short_name);
    vItems.push({ m, arrow: v.bearing != null && !rail && !off, props: {
      color: "#" + r.color, tc: "#" + r.text_color, ring, label, ts: label.length > 3 ? 0.72 : 1,
      m: isSel ? 1.3 : off ? 0.7 : rail ? 1.12 : 1, op: off ? 0.3 : 1, sw: isSel ? 1.6 : rail ? 1.3 : 1,
      bs: rail || isSel ? 0 : 1, lbl: off ? 0 : 1, arrow: 0, arrowImg: ring === "#050517" ? "arrow-black" : "arrow-cream", bearing: 0,
      z: isSel ? 3 : off ? 0 : rail ? 2 : 1, trip: v.trip_id, tip: vehTip(v, r, rail) } });
  }
  if (fresh) for (const id of Motion.keys()) if (!ids.has(id)) Motion.delete(id);
  if (!vHooked) {
    vHooked = true;
    map.on("moveend", () => { vehFrame(); vehSchedule(); locateIcon(); });
    document.addEventListener("visibilitychange", () => { if (!document.hidden) { vehFrame(); vehSchedule(); } });
  }
  vehFrame(); vehSchedule();
}
// network paths waiting to be worked out; each replaces the profile's path without moving the bus on screen
const NetQ = [], NetWait = new Map();
let netSeq = 0;
function netDrain() {
  const t0 = performance.now(), jobs = [];
  while (NetQ.length && performance.now() - t0 < 4) {
    const [id, key, m, sh, pr, rd, s, v0, tRep, b] = NetQ.shift();
    if (Motion.get(id) !== m) continue;   // a newer report came in meanwhile
    if ((NET.spot.plain || NET.spot.fine) && !spotFor(key)) continue;   // its line's spot table isn't here yet: profile until the next report
    const tgt = m.pending || m, { x } = netFeatures(id, key, sh, pr, rd, s, v0, tRep, b);
    const k = ++netSeq;
    NetWait.set(k, { id, m, sh, s, v0, prof: tgt.track });
    jobs.push({ k, x, hz: netHz(s, tgt.track) });
  }
  if (jobs.length) NetWorker.postMessage(jobs);
}
// the worker's answers: each replaces the profile's path without moving the bus on screen
function netDone(res) {
  for (const { k, y } of res) {
    const w = NetWait.get(k); NetWait.delete(k);
    if (!w || Motion.get(w.id) !== w.m) continue;
    const m = w.m, tgt = m.pending || m;
    if (tgt.track !== w.prof) continue;
    const tr = netPath(w.sh, w.s, w.v0, w.prof, y);
    if (m.sh) {
      const T = Date.now(), drawn = baseS(m, T) + m.corr * (1 - ease((T - m.tCorr) / 1000 / CORR_T));
      m.track = tr; m.corr = drawn - baseS(m, T); m.tCorr = T;
    } else tgt.track = tr;
    m.net = true;
  }
}
function vehFrame() {
  if (NetQ.length) netDrain();
  if (!map) return;
  const T = Date.now();
  // zoomed in, only the vehicles on (or just off) the screen are drawn and moved
  let inView = () => true;
  if (lz() >= 12.5) {
    const bb = map.getBounds(), pl = (bb.getEast() - bb.getWest()) * 0.4, pa = (bb.getNorth() - bb.getSouth()) * 0.4;
    const w = bb.getWest() - pl, e = bb.getEast() + pl, s = bb.getSouth() - pa, n = bb.getNorth() + pa;
    inView = (c) => c[0] > w && c[0] < e && c[1] > s && c[1] < n;
  }
  const features = [];
  for (const it of vItems) {
    const m = it.m;
    if (m.pending && T - m.tCorr >= 1200) {   // finished gliding onto its line: follow it from here
      Object.assign(m, m.pending); m.pending = null; m.sLast = -Infinity;
    }
    const c = motionAt(m, T);
    if (!inView(c)) continue;
    const p = it.props;
    p.arrow = it.arrow ? 1 : 0;
    p.bearing = m.sh ? c[2] : m.bearing;
    features.push({ type: "Feature", geometry: { type: "Point", coordinates: [c[0], c[1]] }, properties: p });
  }
  setData("veh", FC(features));
}
// next redraw: when the fastest bus will have moved about half a pixel (quicker while reports are blending in)
function vehSchedule() {
  clearTimeout(vLoop);
  if (!map || document.hidden) return;
  // about a sixth of a pixel per frame for a bus at city speed: ~30 fps zoomed in on the street,
  // a few per second for the whole island
  const mpp = 40075016 * Math.cos(45.5 * Math.PI / 180) / (512 * 2 ** map.getZoom());
  let ms = Math.min(1000, Math.max(33, mpp * 0.15 / 12 * 1000));
  if (Date.now() - vUpdAt < CORR_T * 1000 + 500) ms = Math.max(33, ms / 3);
  vLoop = setTimeout(() => requestAnimationFrame(() => { vehFrame(); vehSchedule(); }), ms);
}

/* ---------------------------------------------------------------- status, key, model info */
async function loadStatus() {
  const el = $("#status");
  try {
    const s = await api("/api/status");
    state.status = s;
    const live = s.realtime_age != null && s.realtime_age < 120 && !s.realtime_error;
    if (live && !state.wasLive) { render(); loadVehicles(); }
    state.wasLive = live;
    // new skipped-stop / cancellation data: refresh the warnings on screen
    const dk = `${s.disruptions_age != null}|${s.skipped_stops}|${s.canceled_trips}|${s.service_alerts}`;
    if (state.disKey && dk !== state.disKey) render();
    state.disKey = dk;
    if (!live && s.has_key) setTimeout(loadStatus, 3000);
    el.className = "status press " + (live ? "live" : "err");
    el.querySelector("span").textContent = !s.has_key ? tr("Add API key", "Ajouter une clé API") : live ? tr(`Live · ${s.vehicles} buses`, `En direct · ${s.vehicles} bus`) :
      s.realtime_error ? (navigator.onLine ? tr("Feed error", "Erreur du flux") : tr("Offline", "Hors ligne")) : tr("Connecting…", "Connexion…");
  } catch { el.className = "status press err"; el.querySelector("span").textContent = tr("Offline", "Hors ligne"); }
}
/* the little ring by the status label fills up until the next live update. A CSS animation does the
 * drawing (no timers or per-frame work); it is restarted at each update, offset by the time already gone. */
function tickRing() {
  const ring = $("#status .tick-ring"), { at, every } = Engine.nextPoll ? Engine.nextPoll() : {};
  if (!ring || !at) return;
  const left = Math.max(0, Math.min(every, at - Date.now()));
  const fill = ring.querySelector(".tr-fill");
  fill.style.animation = "none";
  void fill.getBoundingClientRect();   // restart it
  fill.style.animation = `tick-fill ${every}ms linear ${left - every}ms forwards`;
}
function keyDialog() {
  $("#about").innerHTML = CLOSE_BTN + `<h3>${tr("STM API key", "Clé API de la STM")}</h3>` + tr(`
    <p>Live bus positions normally come from Prochain Arrêt's shared feed, so no key is needed.
    If you have your own free STM key you can use it instead; it's saved only on this device.
    Leave the box empty and save to go back to the shared feed.</p>
    <p>1. Get a key from the <a href="https://www.stm.info/en/node/529" target="_blank" rel="noopener">STM developer portal</a>
    (sign up → create an application → subscribe to GTFS-realtime).<br>2. Paste it here:</p>`, `
    <p>Les positions des bus en direct viennent normalement du flux partagé de Prochain Arrêt : aucune clé n'est nécessaire.
    Si vous avez votre propre clé gratuite de la STM, vous pouvez l'utiliser à la place; elle est enregistrée seulement sur cet appareil.
    Laissez la case vide et enregistrez pour revenir au flux partagé.</p>
    <p>1. Obtenez une clé sur le <a href="https://www.stm.info/fr/node/529" target="_blank" rel="noopener">portail des développeurs de la STM</a>
    (inscription → créer une application → s'abonner à GTFS-realtime).<br>2. Collez-la ici :</p>`) + `
    <form id="keyform" class="keyform">
      <input id="keyin" autocomplete="off" spellcheck="false" placeholder="${tr("Paste your STM API key", "Collez votre clé API de la STM")}">
      <button class="press">${tr("Save", "Enregistrer")}</button>
    </form>
    <p style="font-size:12px">${tr("Without live data the app still works with timetables only.", "Sans données en direct, l'appli fonctionne quand même avec les horaires.")}
    <a href="legal.html">${tr("Notice, terms, STM data &amp; privacy", "Avis, conditions, données de la STM et confidentialité")}</a></p>`;
  $("#keyin").value = Engine.apiKey();
  $("#keyform").onsubmit = (e) => {
    e.preventDefault();
    Engine.setKey($("#keyin").value);
    $("#about").close();
    setTimeout(() => { loadStatus(); loadVehicles(); }, 2500);
  };
  $("#about").showModal();
}
// every dialog's ✕ button
$("#about").addEventListener("click", (e) => { if (e.target.closest(".close")) $("#about").close(); });
const langSwitch = () => `<div class="lang-row"><span>Langue · Language</span><div class="lang-seg">
  <button class="press ${LANG === "fr" ? "on" : ""}" data-lang="fr" aria-pressed="${LANG === "fr"}">Français</button>
  <button class="press ${LANG === "en" ? "on" : ""}" data-lang="en" aria-pressed="${LANG === "en"}">English</button></div></div>`;
const wireLang = (root) => root.querySelectorAll("[data-lang]").forEach((b) => (b.onclick = () => setLang(b.dataset.lang)));
$("#status").onclick = () => {
  const s = state.status || {};
  if (!s.has_key) return keyDialog();
  const m = s.model_metrics, v2 = s.model_version === 2;
  const num = (x, d) => x.toLocaleString(tr("en-CA", "fr-CA"), { minimumFractionDigits: d, maximumFractionDigits: d });
  let table = "";
  if (m && v2) {
    // one row per method tested on held-out days; the shipped one is highlighted
    const show = [["timetable", tr("Timetable only", "Horaire seulement")], ["delay holds", tr("Current delay holds", "Le retard actuel se maintient")],
      ["historical travel times", tr("Typical travel times", "Temps de parcours habituels")], ["current MLP (in app)", tr("Previous model", "Ancien modèle")],
      [s.model_method, tr("New model (in use)", "Nouveau modèle (utilisé)")]].filter(([k]) => m[k]);
    const cols = ["MAE", "MAE 0-5", "MAE 5-15", "MAE 15-30", "MAE 30-90"];
    const rows = show.map(([k, label]) => `<tr class="${k === s.model_method ? "best" : ""}"><td>${label}</td>${
      cols.map((c) => `<td>${m[k][c] != null ? num(m[k][c], 1) : "–"}</td>`).join("")}</tr>`).join("");
    const cov = m[s.model_method] && m[s.model_method].cover80;
    const n = s.model_test_pairs ? s.model_test_pairs.toLocaleString(tr("en-CA", "fr-CA")) : "";
    table = `<table><tr><th>${tr("Method", "Méthode")}</th><th>${tr("All", "Tout")}</th><th>&lt;5 min</th><th>5–15</th><th>15–30</th><th>30+</th></tr>${rows}</table>
      <p style="font-size:12px">${tr(`Average error in minutes, by how far ahead the bus is, on ${n} predictions from days the models never trained on.`,
        `Erreur moyenne en minutes, selon l'avance de la prédiction, sur ${n} prédictions faites des jours que les modèles n'ont jamais vus.`)}${
      cov ? " " + tr(`The real arrival fell inside the predicted range ${Math.round(cov * 100)}% of the time (target 80%).`,
        `L'arrivée réelle était dans l'intervalle prédit ${Math.round(cov * 100)} % du temps (cible : 80 %).`) : ""}</p>`;
  } else if (m) {
    const rows = [m.overall, ...m.by_horizon].map((b) => {
      const best = Math.min(b.mae_schedule, b.mae_persistence, b.mae_model);
      const td = (x) => `<td class="${x === best ? "best" : ""}">${num(x, 2)}</td>`;
      return `<tr><td>${b.bucket}</td>${td(b.mae_schedule)}${td(b.mae_persistence)}${td(b.mae_model)}<td>${Math.round(b.coverage_80 * 100)}%</td></tr>`;
    }).join("");
    table = `<table><tr><th>${tr("Look-ahead", "Horizon")}</th><th>${tr("Timetable", "Horaire")}</th><th>${tr("Delay holds", "Retard maintenu")}</th><th>${tr("Model", "Modèle")}</th><th>${tr("Range hit", "Dans l'intervalle")}</th></tr>${rows}</table>
      <p style="font-size:12px">${tr(`Average error in minutes on days the model never trained on. "Range hit" is how often the real arrival fell inside the predicted range (target 80%).`,
        `Erreur moyenne en minutes, des jours que le modèle n'a jamais vus. « Dans l'intervalle » : part des arrivées réelles tombées dans l'intervalle prédit (cible : 80 %).`)}</p>`;
  }
  const days = s.model_days || tr("weeks of", "plusieurs semaines de");
  const dis = s.disruptions_age == null ? tr("not loaded yet", "pas encore chargées")
    : tr(`${s.skipped_stops} stops being skipped, ${s.canceled_trips} trips cancelled (updated ${Math.round(s.disruptions_age / 60)} min ago)`,
      `${s.skipped_stops} arrêts non desservis, ${s.canceled_trips} trajets annulés (mis à jour il y a ${Math.round(s.disruptions_age / 60)} min)`);
  const notices = s.service_alerts == null ? tr(". STM written stop notices aren't available on this feed", ". Les avis écrits de la STM ne sont pas offerts sur ce flux")
    : tr(`, ${s.service_alerts} STM stop notices`, `, ${s.service_alerts} avis de la STM`);
  const fe = /^(\d{4})(\d\d)(\d\d)$/.exec(s.feed_end || "");
  const feedEnd = fe ? new Date(+fe[1], fe[2] - 1, +fe[3]).toLocaleDateString(tr("en-CA", "fr-CA"), { year: "numeric", month: "long", day: "numeric" }) : s.feed_end;
  const feedErr = { "STM rejected the API key": "La STM a refusé la clé API", "Live relay refused the request": "Le relais a refusé la demande" };
  $("#about").innerHTML = CLOSE_BTN + `
    <h3>${tr("How predictions work", "Comment fonctionnent les prédictions")}</h3>
    <p>${tr(`Everything runs on this phone. Live bus positions come from the STM feed every 20 s while the app is open.
    Each bus is matched to its trip to see how late it is now.`, `Tout se passe sur ce téléphone. Les positions des bus arrivent du flux de la STM toutes les 20 s quand l'appli est ouverte.
    Chaque bus est associé à son trajet pour savoir son retard actuel.`)} ${v2
      ? tr(`The model then adds up how long each stretch of road to your stop usually takes at this time of day
    (learned from ${days} days of recorded bus positions), and a neural network corrects that using the bus's delay, speed and whether it is catching up or falling behind.`,
        `Le modèle additionne ensuite le temps que prend habituellement chaque tronçon jusqu'à votre arrêt à cette heure-ci
    (appris sur ${days} jours de positions de bus enregistrées), puis un réseau de neurones corrige le tout selon le retard du bus, sa vitesse et s'il rattrape ou perd du temps.`)
      : tr(`A neural network trained on ${m ? m.days : "?"} days of recorded positions predicts how that delay changes by the time it reaches your stop.`,
        `Un réseau de neurones entraîné sur ${m ? m.days : "?"} jours de positions enregistrées prédit comment ce retard évoluera d'ici votre arrêt.`)}</p>
    <p>${tr(`The STM metro has no live feed, and its timetable may not be used for countdowns, so the metro shows how often trains run.
    REM and exo trains are placed using their timetables.`, `Le métro de la STM n'a pas de flux en direct et son horaire ne peut pas servir aux comptes à rebours : le métro affiche donc la fréquence des trains.
    Les trains du REM et d'exo sont placés selon leurs horaires.`)}</p>
    ${table}
    <p style="font-size:12px">${tr("Live data:", "Données en direct :")} ${s.live_source === "relay" ? tr("shared Prochain Arrêt feed (no key needed)", "flux partagé de Prochain Arrêt (aucune clé requise)") : tr("your own STM key", "votre propre clé de la STM")}.
    ${tr("Feed:", "Flux :")} ${s.realtime_error ? esc(LANG === "fr" && feedErr[s.realtime_error] || s.realtime_error)
      : tr(`${s.vehicles ?? 0} vehicles, ${s.realtime_age ?? "?"}s old`, `${s.vehicles ?? 0} véhicules, il y a ${s.realtime_age ?? "?"} s`)}
    · ${tr("Timetable valid until", "Horaire valide jusqu'au")} ${esc(feedEnd)}.</p>
    <p style="font-size:12px">${tr("Disruptions:", "Perturbations :")} ${dis}${notices}.</p>
    <p style="font-size:12px">${tr("Prochain Arrêt is an unofficial app, not affiliated with or endorsed by the STM, exo or the REM.",
      "Prochain Arrêt est une appli non officielle, sans lien avec la STM, exo ou le REM, ni approuvée par eux.")}
    ${tr("Data:", "Données :")} Société de transport de Montréal, exo, REM (CC BY 4.0). <a href="legal.html">${tr("Notice, terms, STM data &amp; privacy", "Avis, conditions, données de la STM et confidentialité")}</a></p>
    ${langSwitch()}
    <p><button id="re-tour" class="ghost press">${tr("Show the tour again", "Revoir la visite guidée")}</button></p>
    <p><button id="chg-key" class="ghost press">${s.live_source === "key" ? tr("Change API key", "Changer la clé API") : tr("Use my own STM key (optional)", "Utiliser ma propre clé de la STM (facultatif)")}</button></p>`;
  $("#chg-key").onclick = () => keyDialog();
  $("#re-tour").onclick = () => { $("#about").close(); if (state.view?.type !== "home") goHome(); setTimeout(() => tour(true), 500); };
  wireLang($("#about"));
  $("#about").showModal();
};

/* ---------------------------------------------------------------- welcome (first launch)
 * Pick a language and agree to the terms once. Shown again only if the terms change
 * (bump TERMS_VERSION when legal.html changes in a way people must re-accept). */
const TERMS_VERSION = "2026-12-06";
function welcome() {
  if (localStorage.getItem("paTerms") === TERMS_VERSION) return Promise.resolve();
  const TXT = {
    fr: { hi: "Bienvenue", lang: "Langue", sum: [
      ["Appli indépendante", "Prochain Arrêt n'est ni créée ni approuvée par la STM, exo ou le REM."],
      ["Des estimations", "Les heures et positions peuvent être fausses. Vérifiez les sources officielles pour un trajet important."],
      ["Votre vie privée", "Aucun compte, aucun suivi. Votre position est facultative et ne quitte jamais votre téléphone."]],
      agree: `J'ai lu et j'accepte les <a href="legal.html#conditions" target="_blank" rel="noopener">conditions d'utilisation</a> et la <a href="legal.html#confidentialite" target="_blank" rel="noopener">politique de confidentialité</a>.`,
      go: "Continuer" },
    en: { hi: "Welcome", lang: "Language", sum: [
      ["Independent app", "Prochain Arrêt is not made or endorsed by the STM, exo or the REM."],
      ["Estimates only", "Times and positions can be wrong. Check official sources for important trips."],
      ["Your privacy", "No account, no tracking. Your location is optional and never leaves your phone."]],
      agree: `I have read and agree to the <a href="legal.html#conditions" target="_blank" rel="noopener">Terms of use</a> and the <a href="legal.html#confidentialite" target="_blank" rel="noopener">Privacy policy</a>.`,
      go: "Continue" },
  };
  let lang = LANG;
  const el = document.createElement("div");
  el.id = "welcome";
  el.setAttribute("role", "dialog"); el.setAttribute("aria-modal", "true"); el.setAttribute("aria-labelledby", "wel-hi");
  document.body.appendChild(el);
  $("#app").setAttribute("aria-hidden", "true");
  return new Promise((done) => {
    const draw = () => {
      const t = TXT[lang], agreed = el.querySelector("#wel-ok")?.checked || false;
      document.documentElement.lang = lang;
      el.innerHTML = `<div class="wel-card">
        <img class="wel-logo" src="icons/logo.svg" alt="" width="64" height="64">
        <h1 id="wel-hi">${t.hi}</h1>
        <div class="wel-brand">Prochain <b>Arrêt</b></div>
        <div class="lang-seg wel-lang" role="group" aria-label="${t.lang}">
          <button class="press ${lang === "fr" ? "on" : ""}" data-l="fr" aria-pressed="${lang === "fr"}">Français</button>
          <button class="press ${lang === "en" ? "on" : ""}" data-l="en" aria-pressed="${lang === "en"}">English</button>
        </div>
        <ul class="wel-sum">${t.sum.map(([h, p]) => `<li><b>${h}</b><span>${p}</span></li>`).join("")}</ul>
        <label class="wel-agree"><input type="checkbox" id="wel-ok" ${agreed ? "checked" : ""}><span>${t.agree}</span></label>
        <button id="wel-go" class="wel-go press" ${agreed ? "" : "disabled"}>${t.go}</button>
      </div>`;
      el.querySelectorAll("[data-l]").forEach((b) => (b.onclick = () => { lang = b.dataset.l; draw(); el.querySelector(`[data-l="${lang}"]`).focus(); }));
      el.querySelector("#wel-ok").onchange = (e) => { el.querySelector("#wel-go").disabled = !e.target.checked; };
      el.querySelector("#wel-go").onclick = () => {
        if (!el.querySelector("#wel-ok").checked) return;
        localStorage.setItem("paTerms", TERMS_VERSION);
        localStorage.setItem("paTermsAt", new Date().toISOString());
        if (lang !== LANG) return setLang(lang);   // reloads in the chosen language
        localStorage.setItem("paLang", lang);
        el.classList.add("out");
        $("#app").removeAttribute("aria-hidden");
        setTimeout(() => el.remove(), 350);
        done();
      };
    };
    draw();
    el.querySelector(".wel-lang .on").focus();
  });
}

/* ---------------------------------------------------------------- first-launch tour
 * The screen darkens except one feature at a time, with a small box explaining it; its ✕ moves on to the next.
 * Shown once (paTour); "Show the tour again" in the status panel replays it. */
function tour(force = false) {
  if (!force && localStorage.getItem("paTour") === "1") return;
  if (state.view?.type !== "home" || state.searching || $("#tour")) return;
  const locOn = state.gpsState === "ok" || state.gpsState === "pending";
  const steps = [
    { el: $("#locate"), round: true,
      title: locOn ? tr("Your location", "Votre position") : tr("Turn on your location (recommended)", "Activez votre position (recommandé)"),
      text: locOn
        ? tr("Location is on, so you see the lines and departures near you. Tap this button to bring the map back to where you are.",
          "La localisation est activée : vous voyez les lignes et les départs près de vous. Touchez ce bouton pour recentrer la carte sur vous.")
        : tr("The app works best with your location: it shows the lines and departures near you and plans trips from where you are. It stays on this phone and is never sent anywhere. Tap here, then choose Allow.",
          "L'appli fonctionne mieux avec votre position : elle affiche les lignes et départs près de vous et planifie vos trajets à partir d'où vous êtes. Elle reste sur ce téléphone et n'est jamais envoyée. Touchez ici, puis choisissez Autoriser."),
      action: locOn ? null : { label: tr("Turn on location", "Activer la localisation"), run: () => enableLocation() } },
    { el: $("#places"),
      title: tr("Home, school and work", "Maison, école et travail"),
      text: tr("The first time you tap one of these buttons, type its address. After that, one tap shows the routes there from where you are. Hold a button to change or remove its address.",
        "La première fois que vous touchez un de ces boutons, entrez son adresse. Ensuite, un seul toucher affiche les trajets pour y aller d'où vous êtes. Maintenez un bouton pour modifier ou supprimer son adresse.") },
  ].filter((st) => st.el && st.el.getBoundingClientRect().width > 0);
  if (!steps.length) return;
  const ov = document.createElement("div");
  ov.id = "tour"; ov.setAttribute("role", "dialog"); ov.setAttribute("aria-modal", "true"); ov.setAttribute("aria-labelledby", "tour-title");
  // a dark layer with the feature's shape cut out of it (clip-path, even-odd), plus an outline ring
  ov.innerHTML = `<div class="tour-dim"></div><div class="tour-hole"></div><div class="tour-tip"></div>`;
  document.body.appendChild(ov);
  const hole = ov.querySelector(".tour-hole"), tip = ov.querySelector(".tour-tip"), dim = ov.querySelector(".tour-dim");
  let i = 0;
  const place = () => {
    const st = steps[i], r = st.el.getBoundingClientRect(), pad = 6;
    const x = r.left - pad, y = r.top - pad, w0 = r.width + pad * 2, h0 = r.height + pad * 2, rad = st.round ? w0 / 2 : Math.min(h0 / 2, 999);
    Object.assign(hole.style, { left: `${x}px`, top: `${y}px`, width: `${w0}px`, height: `${h0}px`, borderRadius: `${rad}px` });
    const W = innerWidth, H = innerHeight, rr = Math.min(rad, w0 / 2, h0 / 2);
    dim.style.clipPath = `path(evenodd, "M0 0H${W}V${H}H0Z M${x + rr} ${y}H${x + w0 - rr}A${rr} ${rr} 0 0 1 ${x + w0} ${y + rr}V${y + h0 - rr}A${rr} ${rr} 0 0 1 ${x + w0 - rr} ${y + h0}H${x + rr}A${rr} ${rr} 0 0 1 ${x} ${y + h0 - rr}V${y + rr}A${rr} ${rr} 0 0 1 ${x + rr} ${y}Z")`;
    // the box goes below the feature if it fits, else above; horizontally under it, kept on screen
    const w = Math.min(320, innerWidth - 24), h = tip.offsetHeight;
    const below = r.bottom + pad + 12 + h < innerHeight - 8;
    tip.style.width = `${w}px`;
    tip.style.left = `${Math.max(12, Math.min(innerWidth - w - 12, r.left + r.width / 2 - w / 2))}px`;
    tip.style.top = `${below ? r.bottom + pad + 12 : Math.max(8, r.top - pad - 12 - h)}px`;
    tip.classList.toggle("above", !below);
  };
  const next = () => { i++; if (i >= steps.length) return end(); show(); };
  const end = () => {
    localStorage.setItem("paTour", "1");
    removeEventListener("resize", place); removeEventListener("keydown", key);
    ov.classList.add("out"); setTimeout(() => ov.remove(), 250);
  };
  const key = (e) => { if (e.key === "Escape") end(); };
  const show = () => {
    const st = steps[i];
    tip.innerHTML = `<button class="tour-x press" aria-label="${i < steps.length - 1 ? tr("Next", "Suivant") : tr("Close", "Fermer")}">✕</button>
      <div class="tour-step">${i + 1} / ${steps.length}</div>
      <h3 id="tour-title">${st.title}</h3><p>${st.text}</p>
      ${st.action ? `<button class="tour-act press">${st.action.label}</button>` : ""}`;
    tip.querySelector(".tour-x").onclick = next;
    const act = tip.querySelector(".tour-act");
    if (act) act.onclick = () => { st.action.run(); next(); };
    place();
    tip.querySelector(".tour-x").focus();
  };
  addEventListener("resize", place); addEventListener("keydown", key);
  show();
}

/* ---------------------------------------------------------------- boot */
(async () => {
  panel.innerHTML = `<div class="finding"><div class="radar"></div>${tr("Loading timetable…", "Chargement de l'horaire…")}</div>`;
  const loading = Engine.load();   // download the timetable while the welcome screen is up
  loading.catch(() => {});
  await welcome();
  try { await loading; } catch (e) {
    panel.innerHTML = `<div class="empty">${tr("Couldn't load the timetable.", "Impossible de charger l'horaire.")}<br><small>${esc(e.message)}</small><br><br>${
      tr("Check your connection and reopen the app.", "Vérifiez votre connexion et rouvrez l'appli.")}</div>`;
    return;
  }
  state.view = { type: "home" };
  if (Ride.get()) {   // a ride in progress (the app was closed or reloaded): straight back to it, Back goes home
    state.stack = [state.view]; state.view = { type: "ride" };
    history.pushState({ pa: 1 }, "");
  }
  drawNetwork().catch(console.warn);
  initLocation();
  render({ first: true });
  setTimeout(() => tour(), 900);   // after the first screen has settled
  loadProfiles();
  loadVehicles(); loadStatus();
  if (!Engine.liveSource()) keyDialog();   // only if there's no shared feed configured
  // the live feed updates every 20 s; nothing runs while the app is in the background
  const visible = () => document.visibilityState === "visible";
  // the status label follows the same update, so it never shows an old "Connecting…" or "Feed error"
  addEventListener("pa-tick", () => { loadVehicles(); loadStatus(); tickRing(); refreshView(); });
  setInterval(applyTheme, 60000);   // sunrise / sunset
  document.addEventListener("visibilitychange", () => { if (visible()) { applyTheme(); refreshView(); } });
  // the screen you have open is redrawn after each live update (above), at once when the phone wakes up or the app
  // comes back to the front, and at least every 20 s; a watchdog restarts the timer if the phone dropped it
  // (home-screen apps on iPhone can lose timers after the screen was off)
  addEventListener("pageshow", (e) => { if (e.persisted) refreshView(); });
  addEventListener("focus", () => refreshView());
  addEventListener("online", () => refreshView());
  setInterval(() => { if (visible() && Date.now() - viewAt > 30000) refreshView(); }, 5000);
  refreshView.armed = true;
  viewTimer = setTimeout(refreshView, 20000);
})();
