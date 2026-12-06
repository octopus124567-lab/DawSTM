/* Prochain Arrêt — UI (all data comes from engine.js, on the device) */
const $ = (s) => document.querySelector(s);
const panel = $("#panel");
const DEFAULT_LOC = [45.5153, -73.561]; // Berri-UQAM, used only if location is unavailable
const TZ = "America/Montreal";
const api = async (p) => Engine.api(p);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
let bootAt = Date.now();

const state = {
  gps: null, gpsState: "pending", lastNearby: null,
  view: null, stack: [], vehicles: { buses: [], metro: [], routes: {} },
  focusRoute: null, focusDir: null, focusTrip: null, routeCache: {}, drawnKey: null,
};

// make :active work on iOS so presses feel physical
document.addEventListener("touchstart", () => {}, { passive: true });

/* ---------------------------------------------------------------- map */
const map = L.map("map", { zoomControl: false, zoomSnap: 0.25 }).setView(DEFAULT_LOC, 13);
map.attributionControl.setPrefix(false);
// data licences (CC BY 4.0) need the sources named; STM's terms also ask that unofficial apps say so
const DATA_CREDIT = 'Data: STM, exo, REM · <a href="legal.html">Unofficial app · Legal</a>';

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
let baseGL = null;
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
  const first = Theme.dark === null;
  Theme.dark = dark;
  document.documentElement.classList.toggle("dark", dark);
  document.querySelector('meta[name="theme-color"]').content = dark ? "#050517" : "#FFFFFF";
  if (baseGL) {
    const ml = baseGL.getMaplibreMap();
    if (!first) { ml.once("style.load", () => tuneMap(ml)); ml.setStyle(dark ? STYLE.dark : STYLE.light, { diff: false }); }
  }
  netLayer.eachLayer((l) => l.setStyle(netStyle(l.options._kind, l.options._color)));
  if (!first && state.view) { state.drawnKey = null; render(); }
  if (accCircle) accCircle.setStyle({ color: Theme.c.accent });
}

// clean vector basemap (OpenFreeMap Positron / Dark, no key needed); muted raster tiles if WebGL is unavailable
(function baseMap() {
  const loc = DEFAULT_LOC;
  Theme.dark = FORCE_THEME ? FORCE_THEME === "dark" : sunElevation(new Date(), loc[0], loc[1]) < -0.833;
  document.documentElement.classList.toggle("dark", Theme.dark);
  const gl = (() => { try { return !!document.createElement("canvas").getContext("webgl"); } catch { return false; } })();
  if (gl && window.maplibregl && L.maplibreGL) {
    baseGL = L.maplibreGL({ style: Theme.dark ? STYLE.dark : STYLE.light, interactive: false,
      attribution: `<a href="https://openfreemap.org" target="_blank" rel="noopener">OpenFreeMap</a> <a href="https://openmaptiles.org" target="_blank" rel="noopener">© OpenMapTiles</a> <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">© OpenStreetMap</a> · ${DATA_CREDIT}` }).addTo(map);
    const ml = baseGL.getMaplibreMap();
    // repaint as soon as the style arrives (not after every tile has loaded)
    if (ml.isStyleLoaded()) tuneMap(ml); else ml.once("style.load", () => tuneMap(ml));
  } else {
    document.body.classList.add("raster");
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19,
      attribution: `<a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">© OpenStreetMap</a> · ${DATA_CREDIT}` }).addTo(map);
  }
})();
// every line, faint, under everything else
map.createPane("net").style.zIndex = 350;
const netRenderer = L.canvas({ pane: "net", padding: 0.4 });
const netLayer = L.layerGroup().addTo(map);
async function drawNetwork() {
  const lines = (await api("/api/network")).filter((l) => l.shape.length > 1 && !l.night);
  lines.sort((a, b) => (a.type === "bus" ? 0 : 1) - (b.type === "bus" ? 0 : 1));   // rail on top
  for (const l of lines)
    L.polyline(l.shape, { renderer: netRenderer, interactive: false, lineCap: "round", lineJoin: "round", smoothFactor: 1.5,
      _kind: l.type, _color: l.color, ...netStyle(l.type, l.color) }).addTo(netLayer);
}
// zoomed right out the bus web gets thinner and fainter so the metro/REM lines read clearly
const netFar = () => (map.getZoom() < 12 ? 2 : map.getZoom() < 13.5 ? 1 : 0);
function netStyle(kind, color) {
  const bus = kind === "bus", far = netFar();
  // every line in its own colour, faint for buses
  return { color: "#" + color, weight: bus ? [1.6, 1.2, 0.8][far] : [3, 2.6, 2.2][far],
    opacity: bus ? (Theme.dark ? 0.2 : 0.16) * [1, 0.8, 0.6][far] : Theme.dark ? 0.6 : 0.5 };
}
let netFarNow = null;
function restyleNet() {
  if (netFar() === netFarNow) return;
  netFarNow = netFar();
  netLayer.eachLayer((l) => l.setStyle(netStyle(l.options._kind, l.options._color)));
}
const setNetFade = (on) => map.getPane("net").classList.toggle("faded", on);
const selLayer = L.layerGroup().addTo(map);
const stopLayer = L.layerGroup().addTo(map);
const vehLayer = L.layerGroup().addTo(map);
const vehMarkers = new Map();
// fallback (no WebGL): zoomed out, vehicles are tiny dots painted on one canvas instead of HTML icons
map.createPane("vdots").style.zIndex = 590;
const dotRenderer = L.canvas({ pane: "vdots", padding: 0.3 });
const vehDots = new Map();
let meMarker = null, accCircle = null;

/* ---------------------------------------------------------------- vehicles drawn by the GPU
 * Every bus and train is drawn by a small transparent MapLibre map stacked over the route lines.
 * Sizes are smooth functions of the zoom (specks for the whole island, numbered badges up close),
 * so nothing pops in or out while you zoom or pan, and the GPU does all the work. */
const PHONE = matchMedia("(max-width: 760px)");
let vehGL = null;            // { ml, ready }
// zoom curve in Leaflet zoom levels (the GL layer runs one level lower, so shift every stop)
const zcurve = (kind, ...stops) => ["interpolate", kind, ["zoom"], ...stops.map((x, i) => (i % 2 ? x : x - 1))];
const VEH_R = (m) => zcurve(["exponential", 1.5],
  9, ["*", 1.4, m], 11, ["*", 2.2, m], 12.5, ["*", 3.4, m], 13.5, ["*", 6, m], 14.5, ["*", 10.5, m], 15.5, ["*", 12.5, m], 17, ["*", 13.5, m]);
function initVehGL() {
  map.createPane("vehgl").style.zIndex = 590;
  const M = ["get", "m"], SW = ["get", "sw"], TS = ["get", "ts"];
  const lay = L.maplibreGL({ pane: "vehgl", interactive: false, padding: 0.15, fadeDuration: 0,
    style: { version: 8, glyphs: "https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf",
      sources: { veh: { type: "geojson", data: { type: "FeatureCollection", features: [] } } },
      layers: [
        // heading arrow just outside the badge (buses with a bearing, from mid zoom)
        { id: "veh-arrow", type: "symbol", source: "veh", filter: ["==", ["get", "arrow"], 1],
          layout: { "icon-image": ["get", "arrowImg"], "icon-rotate": ["get", "bearing"], "icon-rotation-alignment": "map",
            "icon-size": zcurve(["exponential", 1.5], 13.5, ["*", 0.53, M], 14.5, ["*", 0.93, M], 15.5, ["*", 1.1, M], 17, ["*", 1.18, M]),
            "icon-allow-overlap": true, "icon-ignore-placement": true, "symbol-sort-key": ["get", "z"] },
          paint: { "icon-opacity": zcurve(["linear"], 13.4, 0, 13.9, 1) } },
        { id: "veh-dot", type: "circle", source: "veh",
          layout: { "circle-sort-key": ["get", "z"] },
          paint: { "circle-radius": VEH_R(M), "circle-color": ["get", "color"],
            "circle-opacity": ["get", "op"], "circle-stroke-opacity": ["get", "op"],
            "circle-stroke-color": ["get", "ring"],
            "circle-stroke-width": zcurve(["linear"], 10, ["*", 0.5, SW], 12.5, ["*", 0.9, SW], 14, ["*", 2, SW], 15, ["*", 2.5, SW]) } },
        // the line number fades in once the badges are big enough to read
        { id: "veh-label", type: "symbol", source: "veh", filter: ["==", ["get", "lbl"], 1],
          layout: { "text-field": ["get", "label"], "text-font": ["Noto Sans Bold"],
            "text-size": zcurve(["linear"], 13.8, ["*", 6.5, TS], 15, ["*", 10.5, TS], 16, ["*", 11.5, TS]),
            "text-allow-overlap": true, "text-ignore-placement": true, "text-letter-spacing": -0.04, "symbol-sort-key": ["get", "z"] },
          paint: { "text-color": ["get", "tc"], "text-opacity": zcurve(["linear"], 13.7, 0, 14.2, 1) } },
      ] } }).addTo(map);
  const ml = lay.getMaplibreMap();
  vehGL = { ml, ready: false, lay };
  ml.on("load", () => {
    // arrow images (one per ring colour), drawn at 2x for sharpness
    for (const [name, col] of [["arrow-cream", "#EFC88B"], ["arrow-black", "#050517"]]) {
      const c = document.createElement("canvas"); c.width = c.height = 128;
      const g = c.getContext("2d"); g.fillStyle = col; g.beginPath();
      g.moveTo(64, 20); g.lineTo(74, 35); g.lineTo(54, 35); g.closePath(); g.fill();
      ml.addImage(name, g.getImageData(0, 0, 128, 128), { pixelRatio: 2 });
    }
    vehGL.ready = true;
    renderVehicles();
  });
  // taps / hover: find the vehicle under the pointer (generous radius for fingers)
  const hit = (latlng, r) => {
    if (!vehGL.ready) return null;
    const p = ml.project([latlng.lng, latlng.lat]);
    const fs = ml.queryRenderedFeatures([[p.x - r, p.y - r], [p.x + r, p.y + r]], { layers: ["veh-dot"] });
    let best = null, bd = Infinity;
    for (const f of fs) {
      const q = ml.project(f.geometry.coordinates), dd = (q.x - p.x) ** 2 + (q.y - p.y) ** 2 - f.properties.z * 50;
      if (dd < bd) { bd = dd; best = f; }
    }
    return best;
  };
  map.on("click", (e) => { const f = hit(e.latlng, 14); if (f) go({ type: "trip", id: f.properties.trip }); });
  const tip = L.tooltip({ className: "vt", direction: "top", offset: [0, -12] });
  let hoverT = 0;
  map.on("mousemove", (e) => {
    if (PHONE.matches || performance.now() - hoverT < 60) return;
    hoverT = performance.now();
    const f = hit(e.latlng, 6);
    map.getContainer().style.cursor = f ? "pointer" : "";
    if (f) { tip.setLatLng([f.geometry.coordinates[1], f.geometry.coordinates[0]]).setContent(f.properties.tip); map.openTooltip(tip); }
    else map.closeTooltip(tip);
  });
}
if (baseGL) initVehGL();
// phone: the list covers the bottom of the map, so aim at the part you can actually see
function visPad() {
  if (!PHONE.matches || state.searching) return [0, 0];
  const mapH = state.sheet === "low" ? innerHeight - SHEET_PEEK : innerHeight * 0.46;
  return [64, innerHeight - mapH + 18];
}
function flyVis(ll, z, opts) {
  const [t, b] = visPad();
  map.flyTo(map.unproject(map.project(ll, z).add([0, (b - t) / 2]), z), z, opts);
}
function flyBoundsVis(bounds, { padding = [30, 30], ...opts } = {}) {
  const [t, b] = visPad();
  map.flyToBounds(bounds, { ...opts, paddingTopLeft: [padding[0], padding[1] + t], paddingBottomRight: [padding[0], padding[1] + b] });
}

map.getContainer().classList.add("anim");
map.on("zoomstart", () => map.getContainer().classList.remove("anim"));
map.on("zoomend", () => { restyleNet(); showStops(); setTimeout(() => map.getContainer().classList.add("anim"), 60); });
map.on("moveend", () => { if (!vehGL) renderVehicles(); });
// keep Leaflet in step when the map area changes size (sheet dragged, search opened)
if (window.ResizeObserver) {
  let rq = 0;
  new ResizeObserver(() => { cancelAnimationFrame(rq); rq = requestAnimationFrame(() => map.invalidateSize({ pan: false, debounceMoveend: true })); })
    .observe(map.getContainer());
}
// individual stops only appear once you zoom in close
function showStops() {
  if (map.getZoom() >= 16.5) { if (!map.hasLayer(stopLayer)) stopLayer.addTo(map); }
  else if (map.hasLayer(stopLayer)) map.removeLayer(stopLayer);
}

/* ---------------------------------------------------------------- helpers */
const isRail = (r) => r && r.type !== "bus";
const KIND_LABEL = { metro: "Metro", rem: "REM", train: "exo train", bus: "Bus" };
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
const freqText = (d) => (d.freq ? (d.freq[0] === d.freq[1] ? `every ${d.freq[0]} min` : `every ${d.freq[0]}–${d.freq[1]} min`) : "few trains now");
function bigTime(d) {
  if (d.source === "frequency") {
    return d.freq ? `<div class="big freq"><small>every</small>${d.freq[0] === d.freq[1] ? d.freq[0] : `${d.freq[0]}–${d.freq[1]}`}<small>min</small></div>`
      : `<div class="big freq" style="font-size:16px">few trains</div>`;
  }
  const m = minsTo(d.eta);
  const cls = isRT(d) ? `rt ${delayClass(d.delay_min)}` : "";
  const ico = isRT(d) ? RT_ICON : "";
  if (m <= 0) return `<div class="big ${cls}">Now${ico}</div>`;
  if (m >= 60) return `<div class="big ${cls}" style="font-size:20px">${clock(d.eta)}${ico}</div>`;
  return `<div class="big ${cls}">${m}<small>min</small>${ico}</div>`;
}
function delayTag(d) {
  if (!isRT(d)) {
    if (d.typical_delay != null && d.typical_delay >= 1)
      return `<span class="tag sched" title="Median delay for this line at this hour">usually +${Math.round(d.typical_delay)} min</span>`;
    return "";
  }
  const x = d.delay_min ?? 0;
  if (x <= -1) return `<span class="tag early">${Math.round(-x)} min early</span>`;
  if (x < 1.5) return `<span class="tag ok">On time</span>`;
  return `<span class="tag ${x >= 5 ? "vlate" : "late"}">${Math.round(x)} min late</span>`;
}
function sourceChip(d) {
  if (d.source === "frequency") return `<span class="src sched" title="Approximate train frequency">Frequency</span>`;
  return isRT(d)
    ? `<span class="src live" title="Predicted from the bus's live GPS position">${RT_ICON}Live GPS</span>`
    : `<span class="src sched" title="No live position yet: timetable time">Schedule</span>`;
}
function occ(o) {
  const lvl = { empty: 1, many_seats: 1, few_seats: 2, standing: 3, crushed: 3, full: 3 }[o];
  if (!lvl) return "";
  const label = { 1: "Many seats", 2: "Few seats", 3: "Standing room" }[lvl];
  return `<span class="occ l${lvl}" title="${label}"><i></i><i></i><i></i></span>`;
}
function ringColor(delay) {
  // palette only: cream ring = on time / no data, black ring = running late
  if (delay == null || delay < 1.5) return "#EFC88B";
  return "#050517";
}
/* ---------------------------------------------------------------- stop moved / cancelled warnings */
const WARN_ICON = `<svg viewBox="0 0 24 24" width="18" height="18" class="warn-ico"><path d="M12 3.5L2.5 20h19L12 3.5z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><path d="M12 10v4.5" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/><circle cx="12" cy="17.2" r="1.25" fill="currentColor"/></svg>`;
const issueTitle = (it) => ({ moved: "Stop moved", cancelled: "Stop cancelled", notice: "Service notice" }[it.kind] || "Stop not served");
function issueText(it) {
  if (it.text) return esc(it.text);
  const n = it.skipped, what = isRail(it.route) ? "train" : "bus";
  return `${n > 1 ? `The next ${n} ${what}es` : `The next ${what}`} on line ${esc(it.route.short_name)} ${n > 1 ? "are" : "is"} skipping this stop, usually because of a detour, a moved stop or a closure.`;
}
// a warning block; tapping the suggestion opens the closest stop that's still served
function issueBox(it, dir = null) {
  const a = it.alt;
  return `<div class="alert"><div class="alert-ico">${WARN_ICON}</div><div class="alert-body">
    <div class="alert-title">${issueTitle(it)} <span class="muted">· line ${esc(it.route.short_name)}</span></div>
    <div class="alert-text">${issueText(it)}</div>
    ${a ? `<button class="alert-alt press" data-alt="${esc(a.stop_id)}" data-alt-r="${esc(it.route.route_id)}" data-alt-d="${dir ?? ""}">
      <span>Closest stop still served: <b>${esc(a.name)}</b> · ${a.distance < 1000 ? a.distance + " m" : (a.distance / 1000).toFixed(1) + " km"}</span>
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
const offTag = (x) => (x.canceled ? `<span class="tag vlate">Cancelled</span>` : x.skips_stop ? `<span class="tag vlate">Skips this stop</span>` : "");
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
const pinButton = (p) => `<button class="pin-btn press ${Pins.has(p) ? "on" : ""}" aria-label="Pin" aria-pressed="${Pins.has(p)}">${PIN_ICON}</button>`;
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
    box.innerHTML = `<div class="pin-tip">Open any line or stop and tap ${PIN_ICON.replace('width="20" height="20"', 'width="15" height="15"')} to keep it here.</div>`;
    return;
  }
  const rows = await Promise.all(pins.map(async (p, i) => {
    try {
      if (p.type === "route") {
        const [det, up] = await Promise.all([getRoute(p.id),
          api(`/api/route/${enc(p.id)}/upcoming?dir=${p.dir}&stop=${enc(p.stop)}`)]);
        const [f, ...rest] = up.departures.filter((x) => !isOff(x)).slice(0, 3);
        const warn = up.issue ? `<div class="nl-warn">${WARN_ICON}<span>${issueTitle(up.issue)}${up.issue.alt ? ` · try ${esc(up.issue.alt.name)}` : ""}</span></div>` : "";
        const then = rest.length ? `then ${rest.map((x) => minsLabel(x.eta)).join(", ")}${rest.every((x) => minsTo(x.eta) < 60) ? " min" : ""}` : "";
        return `<div class="nl-line" style="--c:#${det.route.color}"><div class="nl-id">${lineMark(det.route)}</div><div class="nl-dirs">
          <div class="nl-dir" data-pin="${i}"><div class="nl-to"><div class="nl-head">${esc(p.label || f?.headsign || "")}</div>
            <div class="nl-then">${[esc(up.stop.name), f ? then : "none in the next 4 h"].filter(Boolean).join(" · ")}</div>${warn}</div>
          <div class="nl-min">${f ? bigTime(f) : `<div class="big" style="color:var(--ink-3)">–</div>`}</div></div></div></div>`;
      }
      const d = await api(`/api/stop/${enc(p.id)}`);
      const deps = d.departures.filter((x) => !isOff(x)).slice(0, 4);
      const warn = d.issues.length ? `<div class="nl-warn">${WARN_ICON}<span>${issueTitle(d.issues[0])} for ${d.issues.map((x) => esc(x.route.short_name)).join(", ")}</span></div>` : "";
      return `<div class="nl-line"><div class="nl-id"><span class="lm stopmark">${STOP_ICON}</span></div><div class="nl-dirs">
        <div class="nl-dir" data-pin="${i}"><div class="nl-to"><div class="nl-head">${esc(d.stop.name)}</div>
          <div class="nl-then">${deps.slice(1).map((x) => (x.source === "frequency" ? `${esc(x.route.short_name)} ${freqText(x)}` : minsTo(x.eta) < 60 ? `${esc(x.route.short_name)} in ${minsLabel(x.eta)} min` : `${esc(x.route.short_name)} at ${clock(x.eta)}`)).join(" · ") || "No departures soon"}</div>${warn}</div>
        <div class="nl-min">${deps[0] ? `<div class="pin-first">${esc(deps[0].route.short_name)}</div>${bigTime(deps[0])}` : ""}</div></div></div></div>`;
    } catch { return ""; }
  }));
  if (!box.isConnected) return;
  state.pinnedHTML = `<div class="list-title">Pinned</div><div class="nl">${rows.join("")}</div>`;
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
function go(view) {
  if (state.sheet === "low") setSheet("half");   // bring the list back up to show what you tapped
  if (state.view) state.stack.push(state.view);
  state.view = view;
  closeSearch(false);
  render({ first: true, dir: "fwd" });
}
function goHome() {
  state.stack = [];
  state.view = { type: "home" };
  render({ first: true, dir: "back" });
}
$("#back").onclick = () => {
  if (!state.stack.length) return;
  state.view = state.stack.pop();
  closeSearch(false);
  render({ first: true, dir: "back" });
};

/* ---------------------------------------------------------------- phone: slide the list down for more map
 * Drag the handle (or pull down on the list when it's scrolled to the top) to lower the list so only
 * a strip stays visible; tap the handle or drag it back up to raise it. */
const SHEET_PEEK = 150;   // px of list left showing when lowered
function setSheet(s) {
  state.sheet = s;
  document.body.classList.toggle("sheet-low", s === "low");
  $("#grab").setAttribute("aria-label", s === "low" ? "Show the list" : "Show more map");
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
  setNetFade(v.type === "route" || v.type === "trip");
  try {
    if (v.type === "home") await viewHome(first);
    else if (v.type === "stop") await viewStop(v.id, first);
    else if (v.type === "route") await viewRoute(v, first);
    else if (v.type === "trip") await viewTrip(v.id, first);
    if (first) { if (dir) panel.scrollTop = 0; animateIn(dir); }
  } catch (e) {
    console.error(e);
    if (first) panel.innerHTML = `<div class="empty">Couldn't load this view.<br><small>${esc(e.message)}</small></div>`;
  }
}

/* ---------------------------------------------------------------- location (follows your GPS) */
function drawMe(ll, acc) {
  if (!meMarker) {
    meMarker = L.marker(ll, { zIndexOffset: 2000, interactive: false,
      icon: L.divIcon({ className: "", html: '<div class="me"></div>', iconSize: [18, 18], iconAnchor: [9, 9] }) }).addTo(map);
    accCircle = L.circle(ll, { radius: acc || 30, color: Theme.c.accent, weight: 1, fillOpacity: 0.08, interactive: false }).addTo(map);
  } else {
    meMarker.setLatLng(ll);
    accCircle.setLatLng(ll).setRadius(acc || 30);
  }
}
function startGPS() {
  if (!navigator.geolocation) { state.gpsState = "denied"; return; }
  navigator.geolocation.watchPosition((p) => {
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
  }, { enableHighAccuracy: true, maximumAge: 10000, timeout: 20000 });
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
$("#locate").onclick = () => {
  if (state.gpsState === "off") return enableLocation();
  if (state.gps) flyVis(state.gps, Math.max(map.getZoom(), 16), { duration: 0.7 });
  else if (state.gpsState === "denied") locationHelp();
  if (state.view?.type === "home") render();
};
function locationHelp() {
  $("#about").innerHTML = `<button class="icon-btn close press" aria-label="Close">✕</button>
    <h3>Turn on location</h3>
    <p>Prochain Arrêt uses your position only on this phone to show nearby lines.</p>
    <p>iPhone: <b>Settings › Privacy &amp; Security › Location Services › Safari Websites</b> → <b>While Using the App</b>.
    Then close and reopen Prochain Arrêt.</p>`;
  $("#about").showModal();
}

/* ---------------------------------------------------------------- home: nearby lines (one card per line) */
async function viewHome(first) {
  state.focusRoute = state.focusDir = state.focusTrip = null;
  if (first) { selLayer.clearLayers(); state.drawnKey = null; renderVehicles(); }
  if (state.gpsState === "pending" && Date.now() - bootAt < 6000) {
    panel.innerHTML = `<div class="finding"><div class="radar"></div>Finding your location…</div>`;
    setTimeout(() => { if (state.view?.type === "home" && !state.gps) render({ first: true }); }, 6200 - (Date.now() - bootAt));
    return;
  }
  const loc = here();
  if (first && state.stack.length === 0) flyVis(loc, 16, { duration: 0.8 });
  state.lastNearby = loc;
  const d = await api(`/api/nearby?lat=${loc[0]}&lon=${loc[1]}&radius=650`);
  if (state.view.type !== "home" || state.searching) return;

  stopLayer.clearLayers();
  d.stops.forEach((s) => {
    L.circleMarker([s.lat, s.lon], { radius: 3.5, color: Theme.c.ink, weight: 1.5, opacity: 0.7, fillColor: Theme.c.paper, fillOpacity: 1 })
      .bindTooltip(esc(s.name)).on("click", () => go({ type: "stop", id: s.stop_id })).addTo(stopLayer);
  });
  showStops();

  // merge the two directions of each line into one card
  const lines = new Map();
  for (const g of d.groups) {
    if (!lines.has(g.route.route_id)) lines.set(g.route.route_id, { route: g.route, dirs: [] });
    lines.get(g.route.route_id).dirs.push(g);
  }
  for (const l of lines.values()) l.dirs.sort((a, b) => a.direction_id - b.direction_id);

  const banner = state.gpsState === "off" ? `<div class="banner press" id="loc-on">Showing downtown. <u>Use my location</u> to see what's near you. It stays on this phone.</div>`
    : state.gpsState === "denied" ? `<div class="banner press" id="loc-help">Location is off, so this shows downtown. <u>Turn it on</u></div>`
    : state.gpsState === "outside" ? `<div class="banner">You're outside Montréal, so this shows downtown.</div>`
    : !state.gps ? `<div class="banner">Still looking for GPS… showing downtown for now.</div>` : "";

  if (!lines.size) {
    panel.innerHTML = banner + `<div class="empty">Nothing leaving nearby in the next 90 minutes.<br><br>Search any line, stop or station above.</div>`;
  } else {
    // plain list: one row per line, a sub-row per direction, hairlines between lines
    panel.innerHTML = banner + `<div class="list-title">Nearby</div><div class="nl">` + [...lines.values()].map((l) => `
      <div class="nl-line" style="--c:#${l.route.color}">
        <div class="nl-id">${lineMark(l.route)}</div>
        <div class="nl-dirs">${l.dirs.map((g) => {
          const [f, ...rest] = g.departures;
          const nexts = rest.map((x) => (minsTo(x.eta) >= 60 ? clock(x.eta) : `${Math.max(0, minsTo(x.eta))}`)).join(", ");
          const then = nexts ? `then ${nexts}${rest.every((x) => minsTo(x.eta) < 60) ? " min" : ""}` : "";
          const net = l.route.network !== "STM" ? l.route.network : "";
          const it = g.issue;
          const warn = !it ? "" : `<div class="nl-warn">${WARN_ICON}<span>${it.partial
            ? `${it.skipped} upcoming bus${it.skipped > 1 ? "es skip" : " skips"} ${esc(it.stop.name)}`
            : `${esc(it.stop.name)}: ${issueTitle(it).toLowerCase()}${it.alt ? ` · times are for ${esc(it.alt.name)}, ${it.alt.distance} m away` : ""}`}</span></div>`;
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
    `<p class="hint">Times with <span class="hint-live">${RT_ICON}</span> are predicted from live GPS; the others are the timetable.</p>`);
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
function animateDraw(pl) {
  const el = pl.getElement && pl.getElement();
  if (!el || !el.getTotalLength) return;
  const len = el.getTotalLength();
  el.style.strokeDasharray = `${len}`;
  el.style.strokeDashoffset = `${len}`;
  el.getBoundingClientRect();
  el.style.transition = "stroke-dashoffset 1s cubic-bezier(.3,.7,.2,1)";
  el.style.strokeDashoffset = "0";
  setTimeout(() => { el.style.transition = ""; el.style.strokeDasharray = ""; el.style.strokeDashoffset = ""; }, 1100);
}

async function viewRoute(v, first) {
  const det = await getRoute(v.id);
  if (!det.directions.length) { panel.innerHTML = `<div class="empty">No map for this line.</div>`; return; }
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
    selLayer.clearLayers(); stopLayer.clearLayers();
    for (const o of det.directions) if (o.direction_id !== v.dir && o.shape.length)
      L.polyline(o.shape, { color, weight: 3, opacity: 0.25, dashArray: "4 8", interactive: false }).addTo(selLayer);
    let j = 0;
    if (S && D.shape.length) {
      let bd = Infinity;
      D.shape.forEach((p, i) => { const dd = distM(p, [S.lat, S.lon]); if (dd < bd) { bd = dd; j = i; } });
    }
    const before = D.shape.slice(0, j + 1), after = D.shape.slice(j);
    if (before.length > 1) L.polyline(before, { color, weight: 5, opacity: 0.3, interactive: false }).addTo(selLayer);
    let main = null;
    if (after.length > 1) {
      L.polyline(after, { color: Theme.c.paper, weight: 10, opacity: 0.9, interactive: false }).addTo(selLayer);
      main = L.polyline(after, { color, weight: 6, opacity: 1, interactive: false }).addTo(selLayer);
      animateDraw(main);
    }
    D.stops.forEach((s, i) => {
      const passed = i < k;
      L.circleMarker([s.lat, s.lon], { radius: i === k ? 8 : 4, color: passed ? Theme.c.passed : color,
        weight: i === k ? 4 : 2, fillColor: Theme.c.paper, fillOpacity: 1 })
        .bindTooltip(esc(s.name)).on("click", () => { v.stop = s.stop_id; render({ first: true }); }).addTo(selLayer);
    });
    const bounds = L.latLngBounds((main ? after : D.shape).map((p) => L.latLng(p[0], p[1])));
    if (state.gps && distM(state.gps, [S.lat, S.lon]) < 1500) bounds.extend(state.gps);
    if (bounds.isValid()) flyBoundsVis(bounds, { padding: [36, 36], duration: redrawOnly ? 0.6 : 0.9, maxZoom: 16 });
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

  panel.innerHTML = `
    <div class="hero route-hero" style="--c:${color}">${badge(det.route)}
      <div><h2>${esc(det.route.long_name)}</h2>
      <div class="meta">${det.route.type === "metro" ? "Metro · approximate train frequency" : isRail(det.route) ? `${KIND_LABEL[det.route.type]} · times and positions from the timetable` :
        `${nLive} bus${nLive === 1 ? "" : "es"} live in this direction`}</div></div>${pinButton(pinOf())}</div>
    ${det.directions.length > 1 ? `<div class="seg" style="--n:${det.directions.length};--k:${di}"><span class="pill"></span>
      ${det.directions.map((x, i) => `<button class="press ${i === di ? "on" : ""}" data-d="${x.direction_id}">→ ${esc(x.label)}</button>`).join("")}</div>` : ""}
    ${up.issue ? issueBox(up.issue, v.dir) : ""}
    <div class="section-title">Upcoming at ${esc(S?.name)}${away != null ? ` <span class="muted">· ${away < 1000 ? away + " m" : (away / 1000).toFixed(1) + " km"}</span>` : ""}</div>
    <div class="up-list">${up.departures.length ? up.departures.map((x, i) => {
      const range = x.source === "model" && x.eta_high - x.eta_low >= 60
        ? `<span class="range-inline">likely ${Math.max(0, minsTo(x.eta_low))}–${Math.max(0, minsTo(x.eta_high))} min</span>` : "";
      const sa = x.vehicle && x.vehicle.stops_away != null
        ? (x.vehicle.stops_away === 0 ? "arriving" : `${x.vehicle.stops_away} stop${x.vehicle.stops_away > 1 ? "s" : ""} away`) : "";
      return `<div class="up press ${isRT(x) ? "is-live" : ""} ${isOff(x) ? "off" : ""}" data-i="${i}">
        <div class="up-time">${bigTime(x)}</div>
        <div class="up-mid">
          <div class="up-line1">${isOff(x) ? offTag(x) : sourceChip(x) + delayTag(x)}</div>
          <div class="up-line2">${[
            x.source === "frequency" ? "Times not shown for the metro" :
            (minsTo(x.eta) < 60 ? clock(x.eta) : "") + (isRT(x) && Math.abs(x.eta - x.sched) >= 60 ? ` <s>${clock(x.sched)}</s>` : ""),
            sa, range].filter((s) => s.trim()).join(" · ")}</div>
        </div>
        <div class="up-end">${x.vehicle ? occ(x.vehicle.occupancy) : ""}
          <svg class="chev" viewBox="0 0 24 24" width="16" height="16"><path d="M9 6l6 6-6 6" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg></div>
      </div>`;
    }).join("") : `<div class="empty small">No more departures here in the next 4 hours.</div>`}</div>
    <div class="section-title">Stops <span class="muted">· tap one to see buses there</span></div>
    <div class="line" style="--c:${color}">${D.stops.map((s, i) => {
      const t = times[s.stop_id];
      const tt = !t ? "—" : t.source === "frequency" ? (t.freq ? `${t.freq[0] === t.freq[1] ? t.freq[0] : t.freq.join("–")} min` : "") :
        minsTo(t.eta) >= 60 ? clock(t.eta) : `${Math.max(0, minsTo(t.eta))} min`;
      const sk = (times._skipped || {})[s.stop_id];
      return `<div class="ls press ${i < k ? "passed" : ""} ${i === k ? "mine" : ""} ${sk ? "skipped" : ""}" data-s="${esc(s.stop_id)}"><div class="rail"></div>
        <div class="name">${esc(s.name)}${i === k ? ' <span class="you">your stop</span>' : ""}${sk ? ` <span class="skip-tag">not served</span>` : ""}</div>
        <div class="t" style="color:${t && isRT(t) ? "var(--ok)" : "inherit"}">${tt}${t ? `<small>${t.source === "frequency" ? "between trains" : isRT(t) ? "live" : "sched."}</small>` : ""}</div></div>`;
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
    up.departures[+el.dataset.i].trip_id && go({ type: "trip", id: up.departures[+el.dataset.i].trip_id })));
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
    selLayer.clearLayers(); state.drawnKey = null;
    L.circleMarker([d.stop.lat, d.stop.lon], { radius: 9, color: Theme.c.accent, weight: 4, fillColor: Theme.c.paper, fillOpacity: 1 }).addTo(selLayer);
    flyVis([d.stop.lat, d.stop.lon], Math.max(map.getZoom(), 16), { duration: 0.7 });
    renderVehicles();
  }
  const deps = d.departures;
  const pin = { type: "stop", id };
  panel.innerHTML = `<div class="hero with-pin"><div class="hero-text">
      <h2>${esc(d.stop.name)}</h2>
      <div class="meta">${d.stop.code ? `Stop ${esc(d.stop.code)}` : "Station"}${d.stop.wheelchair ? " · ♿ accessible" : ""}</div>
      <div class="chips">${d.routes.map((r) => `<span class="press" data-r="${esc(r.route_id)}">${badge(r, true)}</span>`).join("")}</div>
    </div>${pinButton(pin)}</div>
    ${d.issues.map((it) => issueBox(it)).join("")}
    <div class="section-title">Next departures</div>
    <div class="up-list">${deps.length ? deps.map((x, i) => `<div class="dep press ${isOff(x) ? "off" : ""}" data-i="${i}">
      ${badge(x.route)}
      <div><div class="headsign">→ ${esc(x.headsign)}</div>
        <div class="detail">${isOff(x) ? offTag(x) : sourceChip(x) + delayTag(x) + (x.vehicle ? occ(x.vehicle.occupancy) : "")}</div></div>
      <div class="times">${bigTime(x)}</div></div>`).join("") : `<div class="empty small">No departures in the next 2 hours.</div>`}</div>`;
  panel.querySelectorAll("[data-r]").forEach((el) => (el.onclick = () =>
    go({ type: "route", id: el.dataset.r, dir: null, stop: d.stop.stop_id })));
  panel.querySelectorAll(".dep").forEach((el) => (el.onclick = () => deps[+el.dataset.i].trip_id && go({ type: "trip", id: deps[+el.dataset.i].trip_id })));
  wirePin(pin);
  wireAlerts();
}

/* ---------------------------------------------------------------- trip page */
async function viewTrip(id, first) {
  const d = await api(`/api/trip/${encodeURIComponent(id)}`);
  if (state.view.type !== "trip" || state.searching) return;
  state.focusTrip = id; state.focusRoute = d.route.route_id; state.focusDir = null;
  const color = "#" + d.route.color;
  if (first) {
    selLayer.clearLayers(); stopLayer.clearLayers(); state.drawnKey = null;
    const pl = L.polyline(d.shape, { color, weight: 6, opacity: 0.9 }).addTo(selLayer);
    d.stops.forEach((s) => L.circleMarker([s.lat, s.lon], { radius: 4, color: s.passed ? Theme.c.passed : color, weight: 2, fillColor: Theme.c.paper, fillOpacity: 1 })
      .bindTooltip(esc(s.name)).addTo(selLayer));
    if (d.vehicle) flyVis([d.vehicle.lat, d.vehicle.lon], 15, { duration: 0.8 });
    else if (d.shape.length) flyBoundsVis(pl.getBounds(), { padding: [30, 30], duration: 0.8 });
    renderVehicles();
  }
  const v = d.vehicle;
  const firstUpcoming = d.stops.findIndex((s) => !s.passed);
  const status = v ? `${delayTag({ source: "model", delay_min: v.delay })}<span class="src live">${RT_ICON}Live GPS · ${v.age}s ago</span>${occ(v.occupancy)}`
    : `<span class="src sched">Schedule · no live bus yet</span>`;
  panel.innerHTML = `<div class="hero route-hero" style="--c:${color}">${badge(d.route)}
      <div><h2>→ ${esc(d.headsign)}</h2><div class="meta row">${status}</div></div></div>
    ${d.canceled ? `<div class="alert"><div class="alert-ico">${WARN_ICON}</div><div class="alert-body">
      <div class="alert-title">Trip cancelled</div><div class="alert-text">The STM has cancelled this trip. Take the next one.</div></div></div>` : ""}
    <div class="line" style="--c:${color}">${d.stops.map((s, i) => {
      const live = isRT(s);
      const sub = s.skipped ? "not served" : s.passed ? "passed" : s.source === "model" && s.eta_high - s.eta_low >= 90 ? `${clock(s.eta_low)}–${clock(s.eta_high)}` : live ? "predicted" : "sched.";
      return `<div class="ls ${s.passed ? "passed" : ""} ${s.skipped ? "skipped" : ""}" data-s="${esc(s.stop_id)}">
        ${v && i === firstUpcoming && firstUpcoming > 0 ? `<div class="bus-here" style="top:0">🚌</div>` : ""}
        <div class="rail"></div><div class="name">${esc(s.name)}</div>
        <div class="t" style="color:${live && !s.passed ? "var(--ok)" : "inherit"}">${clock(s.passed ? s.sched : s.eta)}<small>${sub}</small></div></div>`;
    }).join("")}</div>
    <p class="hint">Live predictions come from a delay model trained on recorded STM GPS data. The range covers 80% of outcomes.</p>`;
  const upEl = panel.querySelector(".ls:not(.passed)");
  if (first && upEl && firstUpcoming > 2) setTimeout(() => upEl.scrollIntoView({ block: "center", behavior: "smooth" }), 250);
}

/* ---------------------------------------------------------------- search any line or stop */
let searchTimer, allRoutes = null;
const q = $("#q");
function openSearch() {
  if (state.searching) return;
  state.searching = true;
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
    panel.innerHTML = `<div class="section-title">Metro</div>${rows(allRoutes.filter((r) => r.type === "metro"))}
      <div class="section-title">REM</div>${rows(allRoutes.filter((r) => r.type === "rem"))}
      <div class="section-title">exo trains</div>${rows(allRoutes.filter((r) => r.type === "train"))}
      <div class="section-title">Bus lines</div>${grid(allRoutes.filter((r) => r.type === "bus" && !r.night))}
      <div class="section-title">Night buses</div>${grid(allRoutes.filter((r) => r.type === "bus" && r.night))}`;
  } else {
    const d = await api(`/api/search?q=${encodeURIComponent(text)}`);
    if (q.value.trim() !== text) return;
    panel.innerHTML =
      (d.routes.length ? `<div class="section-title">Lines</div>` + d.routes.map((r) =>
        `<div class="route-row" data-r="${esc(r.route_id)}">${lineMark(r)}<div><div class="name">${esc(r.long_name)}</div>
          <div class="sub">${KIND_LABEL[r.type]}${r.network !== "STM" ? " · " + r.network : ""}</div></div></div>`).join("") : "") +
      (d.stops.length ? `<div class="section-title">Stops</div>` + d.stops.map((s) =>
        `<div class="route-row" data-s="${esc(s.stop_id)}"><span class="badge code">${esc(s.code || "•")}</span>
         <div><div class="name">${esc(s.name)}</div><div class="sub">${s.routes.slice(0, 12).map(esc).join(" · ")}</div></div></div>`).join("") : "") ||
      `<div class="empty">Nothing matches “${esc(text)}”.</div>`;
  }
  animateIn(null);
  panel.querySelectorAll("[data-r]").forEach((el) => (el.onclick = () => go({ type: "route", id: el.dataset.r, dir: null, stop: null })));
  panel.querySelectorAll("[data-s]").forEach((el) => (el.onclick = () => go({ type: "stop", id: el.dataset.s })));
}
q.addEventListener("focus", openSearch);
q.addEventListener("input", () => {
  if (!state.searching) { state.searching = true; document.body.classList.add("searching"); }
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => showSearch(q.value.trim()), 160);
});
q.addEventListener("keydown", (e) => { if (e.key === "Escape") closeSearch(); });
$("#cancel").onclick = () => closeSearch();

/* ---------------------------------------------------------------- vehicles on the map */
async function loadVehicles() {
  try { state.vehicles = await api("/api/vehicles"); renderVehicles(); } catch (e) { console.warn(e); }
}
let vPos = new Map(), vTween = 0;   // where each vehicle is drawn right now (GPU mode)
function renderVehiclesGL() {
  if (!vehGL.ready) return;
  const { buses, metro, routes } = state.vehicles;
  const items = [];
  for (const v of [...buses, ...metro]) {
    const r = routes[v.route_id] || { color: "CF5C36", text_color: "050517", short_name: v.route_id };
    const isSel = state.focusTrip ? v.trip_id === state.focusTrip : false;
    const off = !isSel && state.focusRoute && (v.route_id !== state.focusRoute ||
      (state.focusDir != null && v.direction_id !== state.focusDir));
    const rail = v.kind !== "bus";
    const ring = rail ? "#EFC88B" : ringColor(v.delay);
    const tip = rail ? `${KIND_LABEL[v.kind]} ${esc(r.short_name)} → ${esc(v.headsign)}<br><small>timetable position</small>`
      : `Bus ${esc(r.short_name)} · ${v.delay == null ? "no delay data" : v.delay >= 1.5 ? `${Math.round(v.delay)} min late` : v.delay <= -1 ? `${Math.round(-v.delay)} min early` : "on time"}`;
    const to = [v.lon, v.lat];
    let from = vPos.get(v.id) || to;
    if (Math.abs(from[0] - to[0]) + Math.abs(from[1] - to[1]) > 0.012) from = to;   // big jump: don't slide across town
    const label = String(r.short_name);
    items.push({ id: v.id, from, to, props: {
      color: "#" + r.color, tc: "#" + r.text_color, ring, label, ts: label.length > 3 ? 0.72 : 1,
      m: isSel ? 1.3 : off ? 0.7 : rail ? 1.12 : 1, op: off ? 0.3 : 1, sw: isSel ? 1.6 : rail ? 1.3 : 1,
      lbl: off ? 0 : 1, arrow: v.bearing != null && !rail && !off ? 1 : 0,
      arrowImg: ring === "#050517" ? "arrow-black" : "arrow-cream", bearing: v.bearing ?? 0,
      z: isSel ? 3 : off ? 0 : rail ? 2 : 1, trip: v.trip_id, tip } });
  }
  // glide every vehicle from where it's drawn now to its new position
  const moving = items.some((it) => it.from[0] !== it.to[0] || it.from[1] !== it.to[1]);
  const t0 = performance.now(), DUR = 1100;
  let last = 0;
  const frame = (now) => {
    const k = moving ? Math.min(1, (now - t0) / DUR) : 1;
    if (k < 1 && now - last < 30) { vTween = requestAnimationFrame(frame); return; }   // ~30 fps is plenty
    last = now;
    const pos = new Map();
    const features = items.map((it) => {
      const c = k === 1 ? it.to : [it.from[0] + (it.to[0] - it.from[0]) * k, it.from[1] + (it.to[1] - it.from[1]) * k];
      pos.set(it.id, c);
      return { type: "Feature", geometry: { type: "Point", coordinates: c }, properties: it.props };
    });
    vPos = pos;
    vehGL.ml.getSource("veh").setData({ type: "FeatureCollection", features });
    vTween = k < 1 ? requestAnimationFrame(frame) : 0;
  };
  cancelAnimationFrame(vTween);
  frame(t0);
}
function renderVehicles() {
  if (vehGL) { renderVehiclesGL(); return; }
  const { buses, metro, routes } = state.vehicles;
  const z = map.getZoom();
  const small = z < 14;
  const view = map.getBounds().pad(0.25);
  // dot size follows the zoom: specks for the whole island, small dots closer in
  const dotR = Math.max(1.6, Math.min(5, (z - 9.5) * 1.05));
  const seen = new Set(), seenDot = new Set();
  for (const v of [...buses, ...metro]) {
    const r = routes[v.route_id] || { color: "CF5C36", text_color: "050517", short_name: v.route_id };
    const isSel = state.focusTrip ? v.trip_id === state.focusTrip : false;
    const off = state.focusRoute && (v.route_id !== state.focusRoute ||
      (state.focusDir != null && v.direction_id !== state.focusDir));
    const rail = v.kind !== "bus";
    const ring = rail ? "#EFC88B" : ringColor(v.delay);
    // full icons only where they help: the vehicle you picked, the line you're viewing, or
    // everything on screen once zoomed in; the rest are canvas dots (ones off your line dimmed)
    const big = isSel || (state.focusRoute ? !off : !small && view.contains([v.lat, v.lon]));
    if (!big) {
      seenDot.add(v.id);
      const st = { radius: off ? dotR * 0.75 : rail ? dotR * 1.15 : dotR, fillColor: "#" + r.color,
        fillOpacity: off ? 0.3 : 1, color: Theme.dark ? "#050517" : "#FFFFFF", weight: z < 12 ? 0.6 : 1.2,
        opacity: off ? 0.3 : 0.9 };
      const dk = [st.radius, st.fillColor, st.fillOpacity, st.color, st.weight].join("|");
      let d = vehDots.get(v.id);
      if (!d) {
        d = L.circleMarker([v.lat, v.lon], { renderer: dotRenderer, bubblingMouseEvents: false, ...st })
          .on("click", () => go({ type: "trip", id: v.trip_id })).addTo(vehLayer);
        d._dk = dk; vehDots.set(v.id, d);
      } else {
        d.setLatLng([v.lat, v.lon]);
        if (d._dk !== dk) { d._dk = dk; d.setStyle(st); d.setRadius(st.radius); }
      }
      continue;
    }
    const sm = false;
    const key = [sm, off, isSel, ring, v.bearing].join("|");
    seen.add(v.id);
    let m = vehMarkers.get(v.id);
    if (!m) {
      m = L.marker([v.lat, v.lon]).on("click", () => go({ type: "trip", id: v.trip_id }));
      m.addTo(vehLayer);
      vehMarkers.set(v.id, m);
    } else m.setLatLng([v.lat, v.lon]);
    if (m._key !== key) {
      m._key = key;
      const size = sm ? (off ? 8 : 12) : 30;
      m.setIcon(L.divIcon({ className: "vicon", iconSize: [size, size], iconAnchor: [size / 2, size / 2],
        html: `<div class="veh ${sm ? "small" : ""} ${off ? "dim" : ""} ${isSel ? "sel" : ""} ${v.kind} ${rail ? "rail" : ""}"
          style="--c:#${r.color};--tc:#${r.text_color};--ring:${ring};--rot:${v.bearing ?? 0}deg">
          ${v.bearing != null && v.kind === "bus" ? '<div class="arrow"></div>' : ""}<div class="b">${esc(r.short_name)}</div></div>` }));
      m.setZIndexOffset(isSel ? 1000 : off ? -100 : rail ? 500 : 0);
    }
    const tip = rail ? `${KIND_LABEL[v.kind]} ${esc(r.short_name)} → ${esc(v.headsign)}<br><small>timetable position</small>`
      : `Bus ${esc(r.short_name)} · ${v.delay == null ? "no delay data" : v.delay >= 1.5 ? `${Math.round(v.delay)} min late` : v.delay <= -1 ? `${Math.round(-v.delay)} min early` : "on time"}`;
    if (m._tip !== tip) { m._tip = tip; m.unbindTooltip().bindTooltip(tip, { className: "vt", direction: "top", offset: [0, -12] }); }
  }
  for (const [id, m] of vehMarkers) if (!seen.has(id)) { vehLayer.removeLayer(m); vehMarkers.delete(id); }
  for (const [id, d] of vehDots) if (!seenDot.has(id)) { vehLayer.removeLayer(d); vehDots.delete(id); }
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
    el.querySelector("span").textContent = !s.has_key ? "Add API key" : live ? `Live · ${s.vehicles} buses` :
      s.realtime_error ? (navigator.onLine ? "Feed error" : "Offline") : "Connecting…";
  } catch { el.className = "status press err"; el.querySelector("span").textContent = "Offline"; }
}
function keyDialog(firstRun = false) {
  $("#about").innerHTML = `<button class="icon-btn close press" aria-label="Close">✕</button>
    <h3>${firstRun ? "Bienvenue · Welcome to Prochain Arrêt" : "STM API key"}</h3>
    <p>Live bus positions normally come from Prochain Arrêt's shared feed, so no key is needed.
    If you have your own free STM key you can use it instead; it's saved only on this device.
    Leave the box empty and save to go back to the shared feed.</p>
    <p>1. Get a key from the <a href="https://www.stm.info/en/node/529" target="_blank" rel="noopener">STM developer portal</a>
    (sign up → create an application → subscribe to GTFS-realtime).<br>2. Paste it here:</p>
    <form id="keyform" class="keyform">
      <input id="keyin" autocomplete="off" spellcheck="false" placeholder="Paste your STM API key">
      <button class="press">Save</button>
    </form>
    <p style="font-size:12px">Without live data the app still works with timetables only.
    <a href="legal.html">Notice, terms, STM data &amp; privacy</a></p>`;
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
$("#status").onclick = () => {
  const s = state.status || {};
  if (!s.has_key) return keyDialog();
  const m = s.model_metrics, v2 = s.model_version === 2;
  let table = "";
  if (m && v2) {
    // one row per method tested on held-out days; the shipped one is highlighted
    const show = [["timetable", "Timetable only"], ["delay holds", "Current delay holds"],
      ["historical travel times", "Typical travel times"], ["current MLP (in app)", "Previous model"],
      [s.model_method, "New model (in use)"]].filter(([k]) => m[k]);
    const cols = ["MAE", "MAE 0-5", "MAE 5-15", "MAE 15-30", "MAE 30-90"];
    const rows = show.map(([k, label]) => `<tr class="${k === s.model_method ? "best" : ""}"><td>${label}</td>${
      cols.map((c) => `<td>${m[k][c] != null ? m[k][c].toFixed(1) : "–"}</td>`).join("")}</tr>`).join("");
    const cov = m[s.model_method] && m[s.model_method].cover80;
    table = `<table><tr><th>Method</th><th>All</th><th>&lt;5 min</th><th>5–15</th><th>15–30</th><th>30+</th></tr>${rows}</table>
      <p style="font-size:12px">Average error in minutes, by how far ahead the bus is, on ${s.model_test_pairs ? s.model_test_pairs.toLocaleString() : ""} predictions from days the models never trained on.${
      cov ? ` The real arrival fell inside the predicted range ${Math.round(cov * 100)}% of the time (target 80%).` : ""}</p>`;
  } else if (m) {
    const rows = [m.overall, ...m.by_horizon].map((b) => {
      const best = Math.min(b.mae_schedule, b.mae_persistence, b.mae_model);
      const td = (x) => `<td class="${x === best ? "best" : ""}">${x.toFixed(2)}</td>`;
      return `<tr><td>${b.bucket}</td>${td(b.mae_schedule)}${td(b.mae_persistence)}${td(b.mae_model)}<td>${Math.round(b.coverage_80 * 100)}%</td></tr>`;
    }).join("");
    table = `<table><tr><th>Look-ahead</th><th>Timetable</th><th>Delay holds</th><th>Model</th><th>Range hit</th></tr>${rows}</table>
      <p style="font-size:12px">Average error in minutes on days the model never trained on. "Range hit" is how often the real arrival fell inside the predicted range (target 80%).</p>`;
  }
  $("#about").innerHTML = `<button class="icon-btn close press" aria-label="Close">✕</button>
    <h3>How predictions work</h3>
    <p>Everything runs on this phone. Live bus positions come from the STM feed every 20 s while the app is open.
    Each bus is matched to its trip to see how late it is now. ${v2
      ? `The model then adds up how long each stretch of road to your stop usually takes at this time of day
    (learned from ${s.model_days || "weeks of"} days of recorded bus positions), and a neural network corrects that using the bus's delay, speed and whether it is catching up or falling behind.`
      : `A neural network trained on ${m ? m.days : "?"} days of recorded positions predicts how that delay changes by the time it reaches your stop.`}</p>
    <p>The STM metro has no live feed, and its timetable may not be used for countdowns, so the metro shows how often trains run.
    REM and exo trains are placed using their timetables.</p>
    ${table}
    <p style="font-size:12px">Live data: ${s.live_source === "relay" ? "shared Prochain Arrêt feed (no key needed)" : "your own STM key"}.
    Feed: ${s.realtime_error ? esc(s.realtime_error) : `${s.vehicles ?? 0} vehicles, ${s.realtime_age ?? "?"}s old`}
    · Timetable valid until ${esc(s.feed_end)}.</p>
    <p style="font-size:12px">Disruptions: ${s.disruptions_age == null ? "not loaded yet" :
      `${s.skipped_stops} stops being skipped, ${s.canceled_trips} trips cancelled (updated ${Math.round(s.disruptions_age / 60)} min ago)`}${
      s.service_alerts == null ? ". STM written stop notices aren't available on this feed." : `, ${s.service_alerts} STM stop notices`}.</p>
    <p style="font-size:12px">Prochain Arrêt is an unofficial app, not affiliated with or endorsed by the STM, exo or the REM.
    Data: Société de transport de Montréal, exo, REM (CC BY 4.0). <a href="legal.html">Notice, terms, STM data &amp; privacy</a></p>
    <p><button id="chg-key" class="ghost press">${s.live_source === "key" ? "Change API key" : "Use my own STM key (optional)"}</button></p>`;
  $("#chg-key").onclick = () => keyDialog();
  $("#about").showModal();
};

/* ---------------------------------------------------------------- boot */
(async () => {
  panel.innerHTML = `<div class="finding"><div class="radar"></div>Loading timetable…</div>`;
  try { await Engine.load(); } catch (e) {
    panel.innerHTML = `<div class="empty">Couldn't load the timetable.<br><small>${esc(e.message)}</small><br><br>Check your connection and reopen the app.</div>`;
    return;
  }
  state.view = { type: "home" };
  drawNetwork().catch(console.warn);
  initLocation();
  render({ first: true });
  loadVehicles(); loadStatus();
  if (!Engine.liveSource()) keyDialog(true);   // only if there's no shared feed configured
  setInterval(loadVehicles, 12000);
  setInterval(loadStatus, 20000);
  setInterval(applyTheme, 60000);   // sunrise / sunset
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") applyTheme(); });
  setInterval(() => { if (document.visibilityState === "visible") render(); }, 20000);
})();
