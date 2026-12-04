/* DawSTM — frontend */
const $ = (s) => document.querySelector(s);
const panel = $("#panel");
const DEFAULT_LOC = [45.5153, -73.561]; // Berri-UQAM
const TZ = "America/Montreal";

// Everything runs on the device: the engine answers the same paths the old server did.
const api = async (p) => Engine.api(p);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const state = {
  loc: null, view: null, stack: [], vehicles: { buses: [], metro: [], routes: {} },
  focusRoute: null, focusTrip: null, routeCache: {},
};

/* ---------------------------------------------------------------- map */
const map = L.map("map", { zoomControl: false }).setView(DEFAULT_LOC, 15);
L.control.zoom({ position: "topright" }).addTo(map);
L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors · Data: STM',
  maxZoom: 19,
}).addTo(map);
const selLayer = L.layerGroup().addTo(map);
const stopLayer = L.layerGroup().addTo(map);
const vehLayer = L.layerGroup().addTo(map);
const vehMarkers = new Map();
let meMarker = null;

map.getContainer().classList.add("anim");
map.on("zoomstart", () => map.getContainer().classList.remove("anim"));
map.on("zoomend", () => {
  renderVehicles();
  setTimeout(() => map.getContainer().classList.add("anim"), 60);
});
map.on("contextmenu", (e) => setLoc(e.latlng.lat, e.latlng.lng, false));

/* ---------------------------------------------------------------- helpers */
function badge(r, sm = false) {
  if (!r) return "";
  return `<span class="badge ${r.type === "metro" ? "metro" : ""} ${sm ? "sm" : ""}"
    style="background:#${r.color};color:#${r.text_color}">${esc(r.short_name)}</span>`;
}
const minsTo = (epoch) => Math.round((epoch * 1000 - Date.now()) / 60000);
const clock = (epoch) => new Date(epoch * 1000).toLocaleTimeString("en-CA",
  { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: TZ });
const isRT = (d) => d.source === "model" || d.source === "stm";
const RT_ICON = `<svg class="rt-ico" viewBox="0 0 12 12"><path d="M2 10a8 8 0 0 1 8-8" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round"/><path d="M2 6.5A4.5 4.5 0 0 1 6.5 2" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round"/></svg>`;

function delayClass(d) {
  if (d == null) return "";
  if (d >= 5) return "vlate";
  if (d >= 1.5) return "late";
  return "";
}
function bigTime(d) {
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
      return `<span class="tag sched" title="Median delay for this line at this hour, from your recorded data">Scheduled · usually +${Math.round(d.typical_delay)} min</span>`;
    return `<span class="tag sched">Scheduled</span>`;
  }
  const x = d.delay_min ?? 0;
  if (x <= -1) return `<span class="tag early">${Math.round(-x)} min early</span>`;
  if (x < 1.5) return `<span class="tag ok">On time</span>`;
  return `<span class="tag ${x >= 5 ? "vlate" : "late"}">${Math.round(x)} min late</span>`;
}
function occ(o) {
  const lvl = { empty: 1, many_seats: 1, few_seats: 2, standing: 3, crushed: 3, full: 3 }[o];
  if (!lvl) return "";
  const label = { 1: "Many seats", 2: "Few seats", 3: "Standing room" }[lvl];
  return `<span class="occ l${lvl}" title="${label}"><i></i><i></i><i></i></span>`;
}
function ringColor(delay) {
  if (delay == null) return "#ffffff";
  if (delay <= -1) return "#6c5ce7";
  if (delay < 1.5) return "#17a35b";
  if (delay < 5) return "#e98a00";
  return "#e0393e";
}
function loading() { panel.innerHTML = `<div class="empty">Loading…</div>`; }

/* ---------------------------------------------------------------- navigation */
function go(view, push = true) {
  if (push && state.view) state.stack.push(state.view);
  state.view = view;
  $("#back").hidden = state.stack.length === 0;
  $("#q").value = "";
  render(true);
}
$("#back").onclick = () => {
  if (!state.stack.length) return;
  state.view = state.stack.pop();
  $("#back").hidden = state.stack.length === 0;
  render(true);
};

async function render(first = false) {
  const v = state.view;
  if (!v) return;
  if (first) loading();
  try {
    if (v.type === "home") await viewHome(first);
    else if (v.type === "stop") await viewStop(v.id, first);
    else if (v.type === "route") await viewRoute(v.id, v.dir, first);
    else if (v.type === "trip") await viewTrip(v.id, first);
    else if (v.type === "lines") await viewLines();
  } catch (e) {
    console.error(e);
    if (first) panel.innerHTML = `<div class="empty">Couldn't load this view.<br><small>${esc(e.message)}</small></div>`;
  }
}

/* ---------------------------------------------------------------- views */
async function viewHome(first) {
  state.focusRoute = state.focusTrip = null;
  if (first) selLayer.clearLayers();
  if (!state.loc) return;
  const [lat, lon] = state.loc;
  const d = await api(`/api/nearby?lat=${lat}&lon=${lon}&radius=650`);
  if (state.view.type !== "home") return;

  stopLayer.clearLayers();
  d.stops.forEach((s) => {
    L.circleMarker([s.lat, s.lon], { radius: 5, color: "#16181d", weight: 2, fillColor: "#fff", fillOpacity: 1 })
      .bindTooltip(esc(s.name)).on("click", () => go({ type: "stop", id: s.stop_id }))
      .addTo(stopLayer);
  });

  if (!d.groups.length) {
    panel.innerHTML = `<div class="empty">No departures within 650 m in the next 90 minutes.<br><br>
      Right-click the map (or drag the blue dot) to look somewhere else.</div>${linesLink()}`;
    return;
  }
  panel.innerHTML = `<div class="section-title">Nearby lines</div>` + d.groups.map((g, i) => {
    const [first, ...rest] = g.departures;
    const nexts = rest.map((x) => (minsTo(x.eta) >= 60 ? clock(x.eta) : `${Math.max(0, minsTo(x.eta))}`)).join(", ");
    return `<div class="card" data-i="${i}">
      ${badge(g.route)}
      <div class="mid">
        <div class="head">${esc(g.headsign)}</div>
        <div class="sub">${esc(g.stop.name)} · ${g.distance} m</div>
      </div>
      <div class="times">${bigTime(first)}
        <div class="next">${nexts ? `then ${nexts}${minsTo(rest[rest.length - 1].eta) < 60 ? " min" : ""}` : "&nbsp;"}</div>
      </div></div>`;
  }).join("") + linesLink() +
    `<p class="hint">Green times with the signal icon are live predictions; grey times are timetable only.
     Right-click the map or drag the blue dot to change location.</p>`;
  panel.querySelectorAll(".card").forEach((el) => {
    const g = d.groups[+el.dataset.i];
    el.onclick = () => go({ type: "stop", id: g.stop.stop_id });
  });
  bindLinesLink();
}
const linesLink = () => `<div class="section-title">Browse</div>
  <div class="route-row" id="all-lines"><span class="badge" style="background:#e6e8ec;color:#16181d">All</span>
  <div><div class="name">All metro & bus lines</div><div class="sub">Maps, stops and live vehicles</div></div></div>`;
function bindLinesLink() { const el = $("#all-lines"); if (el) el.onclick = () => go({ type: "lines" }); }

async function viewStop(id, first) {
  const d = await api(`/api/stop/${encodeURIComponent(id)}`);
  if (state.view.type !== "stop") return;
  state.focusRoute = state.focusTrip = null;
  if (first) {
    selLayer.clearLayers();
    L.circleMarker([d.stop.lat, d.stop.lon], { radius: 9, color: "#1283C6", weight: 4, fillColor: "#fff", fillOpacity: 1 })
      .addTo(selLayer);
    map.setView([d.stop.lat, d.stop.lon], Math.max(map.getZoom(), 16));
  }
  const deps = d.departures;
  panel.innerHTML = `<div class="hero">
      <h2>${esc(d.stop.name)}</h2>
      <div class="meta">Stop ${esc(d.stop.code)}${d.stop.wheelchair ? " · ♿ accessible" : ""}</div>
      <div class="chips">${d.routes.map((r) => `<span data-r="${esc(r.route_id)}">${badge(r, true)}</span>`).join("")}</div>
    </div>
    <div class="section-title">Next departures</div>` +
    (deps.length ? deps.map((x, i) => depRow(x, i)).join("") : `<div class="empty">No departures in the next 2 hours.</div>`);
  panel.querySelectorAll("[data-r]").forEach((el) =>
    (el.onclick = () => go({ type: "route", id: el.dataset.r, dir: null })));
  panel.querySelectorAll(".dep").forEach((el) =>
    (el.onclick = () => go({ type: "trip", id: deps[+el.dataset.i].trip_id })));
}
function depRow(x, i) {
  const range = x.source === "model" && x.eta_low && x.eta_high && x.eta_high - x.eta_low >= 60
    ? `<div class="range">likely ${Math.max(0, minsTo(x.eta_low))}–${Math.max(0, minsTo(x.eta_high))} min</div>` : "";
  const away = x.vehicle && x.vehicle.stops_away != null
    ? `<span>${x.vehicle.stops_away === 0 ? "arriving" : `${x.vehicle.stops_away} stop${x.vehicle.stops_away > 1 ? "s" : ""} away`}</span>` : "";
  return `<div class="dep" data-i="${i}">
    ${badge(x.route)}
    <div><div class="headsign">${esc(x.headsign)}</div>
      <div class="detail">${delayTag(x)}<span>${clock(x.sched)} sched.</span>${away}${x.vehicle ? occ(x.vehicle.occupancy) : ""}</div></div>
    <div class="times">${bigTime(x)}${range}</div></div>`;
}

async function viewRoute(rid, dir, first) {
  let det = state.routeCache[rid];
  if (!det) det = state.routeCache[rid] = await api(`/api/route/${encodeURIComponent(rid)}`);
  if (!det.directions.length) { panel.innerHTML = `<div class="empty">No pattern for this line.</div>`; return; }
  if (dir == null) { dir = det.directions[0].direction_id; state.view.dir = dir; }
  const D = det.directions.find((x) => x.direction_id === dir) || det.directions[0];
  state.focusRoute = rid; state.focusTrip = null;
  const color = "#" + det.route.color;
  if (first) {
    selLayer.clearLayers(); stopLayer.clearLayers();
    const pl = L.polyline(D.shape, { color, weight: 6, opacity: 0.9 }).addTo(selLayer);
    D.stops.forEach((s) => L.circleMarker([s.lat, s.lon], { radius: 4, color, weight: 2, fillColor: "#fff", fillOpacity: 1 })
      .bindTooltip(esc(s.name)).on("click", () => go({ type: "stop", id: s.stop_id })).addTo(selLayer));
    if (D.shape.length) map.fitBounds(pl.getBounds(), { padding: [30, 30] });
    renderVehicles();
  }
  const times = await api(`/api/route/${encodeURIComponent(rid)}/times?dir=${D.direction_id}`);
  if (state.view.type !== "route") return;
  const nLive = state.vehicles.buses.filter((b) => b.route_id === rid && b.direction_id === D.direction_id).length;
  panel.innerHTML = `<div class="hero" style="display:flex;gap:12px;align-items:center">${badge(det.route)}
      <div><h2 style="margin:0">${esc(det.route.long_name)}</h2>
      <div class="meta">${det.route.type === "metro" ? "Metro · positions estimated from timetable" :
        `${nLive} bus${nLive === 1 ? "" : "es"} live in this direction`}</div></div></div>
    <div class="seg">${det.directions.map((x) => `<button data-d="${x.direction_id}" class="${x.direction_id === D.direction_id ? "on" : ""}">→ ${esc(x.label)}</button>`).join("")}</div>
    <div class="line" style="--c:${color}">${D.stops.map((s, i) => {
      const t = times[s.stop_id];
      const tt = t ? (minsTo(t.eta) >= 60 ? clock(t.eta) : `${Math.max(0, minsTo(t.eta))} min`) : "—";
      return `<div class="ls" data-s="${esc(s.stop_id)}"><div class="rail"></div><div class="name">${esc(s.name)}</div>
        <div class="t" style="color:${t && isRT(t) ? "var(--ok)" : "inherit"}">${tt}${t ? `<small>${isRT(t) ? "live" : "sched."}</small>` : ""}</div></div>`;
    }).join("")}</div>`;
  panel.querySelectorAll("[data-d]").forEach((b) => (b.onclick = () => {
    state.view.dir = +b.dataset.d; render(true);
  }));
  panel.querySelectorAll("[data-s]").forEach((el) => (el.onclick = () => go({ type: "stop", id: el.dataset.s })));
}

async function viewTrip(id, first) {
  const d = await api(`/api/trip/${encodeURIComponent(id)}`);
  if (state.view.type !== "trip") return;
  state.focusTrip = id; state.focusRoute = d.route.route_id;
  const color = "#" + d.route.color;
  if (first) {
    selLayer.clearLayers(); stopLayer.clearLayers();
    const pl = L.polyline(d.shape, { color, weight: 6, opacity: 0.9 }).addTo(selLayer);
    d.stops.forEach((s) => L.circleMarker([s.lat, s.lon], { radius: 4, color, weight: 2, fillColor: s.passed ? "#ddd" : "#fff", fillOpacity: 1 })
      .bindTooltip(esc(s.name)).on("click", () => go({ type: "stop", id: s.stop_id })).addTo(selLayer));
    if (d.vehicle) map.setView([d.vehicle.lat, d.vehicle.lon], 15);
    else if (d.shape.length) map.fitBounds(pl.getBounds(), { padding: [30, 30] });
    renderVehicles();
  }
  const v = d.vehicle;
  const firstUpcoming = d.stops.findIndex((s) => !s.passed);
  const status = v ? `${delayTag({ source: "model", delay_min: v.delay })} <span>vehicle ${esc(v.id)} · updated ${v.age}s ago</span> ${occ(v.occupancy)}`
    : `<span class="tag sched">No live vehicle — timetable</span>`;
  panel.innerHTML = `<div class="hero" style="display:flex;gap:12px;align-items:center">${badge(d.route)}
      <div><h2 style="margin:0">→ ${esc(d.headsign)}</h2><div class="meta" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:4px">${status}</div></div></div>
    <div class="line" style="--c:${color}">${d.stops.map((s, i) => {
      const live = s.source === "model" || s.source === "stm";
      const range = s.source === "model" && s.eta_high - s.eta_low >= 90 ? `<small>${clock(s.eta_low)}–${clock(s.eta_high)}</small>` : `<small>${live ? "predicted" : "sched."}</small>`;
      return `<div class="ls ${s.passed ? "passed" : ""}" data-s="${esc(s.stop_id)}">
        ${v && i === firstUpcoming && firstUpcoming > 0 ? `<div class="bus-here" style="top:0">🚌</div>` : ""}
        <div class="rail"></div><div class="name">${esc(s.name)}</div>
        <div class="t" style="color:${live && !s.passed ? "var(--ok)" : "inherit"}">${s.passed ? clock(s.sched) : clock(s.eta)}${s.passed ? "<small>passed</small>" : range}</div></div>`;
    }).join("")}</div>
    <p class="hint">Predicted times come from the delay model trained on your recorded STM vehicle positions. The range covers 80% of outcomes.</p>`;
  panel.querySelectorAll("[data-s]").forEach((el) => (el.onclick = () => go({ type: "stop", id: el.dataset.s })));
  const up = panel.querySelector(".ls:not(.passed)");
  if (first && up && firstUpcoming > 2) up.scrollIntoView({ block: "center" });
}

async function viewLines() {
  state.focusRoute = state.focusTrip = null;
  selLayer.clearLayers();
  const rs = await api("/api/routes");
  const sect = (t, list) => list.length ? `<div class="section-title">${t}</div>` + list.map((r) =>
    `<div class="route-row" data-r="${esc(r.route_id)}">${badge(r)}<div><div class="name">${esc(r.long_name)}</div></div></div>`).join("") : "";
  panel.innerHTML = sect("Metro", rs.filter((r) => r.type === "metro")) +
    sect("Bus — day", rs.filter((r) => r.type === "bus" && !r.night)) +
    sect("Bus — night", rs.filter((r) => r.type === "bus" && r.night));
  panel.querySelectorAll("[data-r]").forEach((el) => (el.onclick = () => go({ type: "route", id: el.dataset.r, dir: null })));
}

/* ---------------------------------------------------------------- search */
let searchTimer;
$("#q").addEventListener("input", (e) => {
  clearTimeout(searchTimer);
  const q = e.target.value.trim();
  if (!q) { render(true); return; }
  searchTimer = setTimeout(async () => {
    const d = await api(`/api/search?q=${encodeURIComponent(q)}`);
    if ($("#q").value.trim() !== q) return;
    panel.innerHTML =
      (d.routes.length ? `<div class="section-title">Lines</div>` + d.routes.map((r) =>
        `<div class="route-row" data-r="${esc(r.route_id)}">${badge(r)}<div class="name">${esc(r.long_name)}</div></div>`).join("") : "") +
      (d.stops.length ? `<div class="section-title">Stops</div>` + d.stops.map((s) =>
        `<div class="route-row" data-s="${esc(s.stop_id)}"><span class="badge" style="background:#e6e8ec;color:#16181d;font-size:11px">${esc(s.code)}</span>
         <div><div class="name">${esc(s.name)}</div><div class="sub">${s.routes.slice(0, 12).map(esc).join(" · ")}</div></div></div>`).join("") : "") ||
      `<div class="empty">Nothing matches “${esc(q)}”.</div>`;
    panel.querySelectorAll("[data-r]").forEach((el) => (el.onclick = () => go({ type: "route", id: el.dataset.r, dir: null })));
    panel.querySelectorAll("[data-s]").forEach((el) => (el.onclick = () => go({ type: "stop", id: el.dataset.s })));
  }, 220);
});
$("#q").addEventListener("keydown", (e) => { if (e.key === "Escape") { e.target.value = ""; render(true); } });

/* ---------------------------------------------------------------- vehicles */
async function loadVehicles() {
  try {
    state.vehicles = await api("/api/vehicles");
    renderVehicles();
  } catch (e) { console.warn(e); }
}
function renderVehicles() {
  const { buses, metro, routes } = state.vehicles;
  const zoom = map.getZoom();
  const small = zoom < 14;
  const seen = new Set();
  const all = [...buses, ...metro];
  for (const v of all) {
    const r = routes[v.route_id] || { color: "009EE0", text_color: "FFFFFF", short_name: v.route_id };
    const focus = state.focusRoute;
    const isSel = state.focusTrip ? v.trip_id === state.focusTrip : false;
    const dim = focus && v.route_id !== focus;
    if (dim && small) continue;
    const sm = (small || dim) && !isSel;
    const ring = v.kind === "metro" ? "#ffffff" : ringColor(v.delay);
    const key = [sm, dim, isSel, ring, v.bearing].join("|");
    seen.add(v.id);
    let m = vehMarkers.get(v.id);
    if (!m) {
      m = L.marker([v.lat, v.lon], { zIndexOffset: v.kind === "metro" ? 500 : 0 })
        .on("click", () => go({ type: "trip", id: v.trip_id }));
      m.addTo(vehLayer);
      vehMarkers.set(v.id, m);
    } else {
      m.setLatLng([v.lat, v.lon]);
    }
    if (m._key !== key) {
      m._key = key;
      const size = sm ? 12 : 30;
      m.setIcon(L.divIcon({
        className: "vicon", iconSize: [size, size], iconAnchor: [size / 2, size / 2],
        html: `<div class="veh ${sm ? "small" : ""} ${dim ? "dim" : ""} ${isSel ? "sel" : ""} ${v.kind}"
          style="--c:#${r.color};--tc:#${r.text_color};--ring:${ring};--rot:${v.bearing ?? 0}deg">
          ${v.bearing != null && v.kind === "bus" ? '<div class="arrow"></div>' : ""}<div class="b">${esc(r.short_name)}</div></div>`,
      }));
      m.setZIndexOffset(isSel ? 1000 : v.kind === "metro" ? 500 : 0);
    }
    const tip = v.kind === "metro"
      ? `Metro ${esc(r.short_name)} → ${esc(v.headsign)} <br><small>timetable position</small>`
      : `Bus ${esc(r.short_name)} · ${v.delay == null ? "no delay data" : v.delay >= 1.5 ? `${Math.round(v.delay)} min late` : v.delay <= -1 ? `${Math.round(-v.delay)} min early` : "on time"}`;
    if (m._tip !== tip) { m._tip = tip; m.unbindTooltip().bindTooltip(tip, { className: "vt", direction: "top", offset: [0, -12] }); }
  }
  for (const [id, m] of vehMarkers) {
    if (!seen.has(id)) { vehLayer.removeLayer(m); vehMarkers.delete(id); }
  }
}

/* ---------------------------------------------------------------- status */
async function loadStatus() {
  const el = $("#status");
  try {
    const s = await api("/api/status");
    state.status = s;
    const live = s.realtime_age != null && s.realtime_age < 120 && !s.realtime_error;
    if (live && !state.wasLive && !$("#q").value) { render(false); loadVehicles(); }
    state.wasLive = live;
    if (!live && s.has_key) setTimeout(loadStatus, 3000);
    el.className = "status " + (live ? "live" : "err");
    el.querySelector("span").textContent = !s.has_key ? "Add API key" : live ? `Live · ${s.vehicles} buses` :
      s.realtime_error ? (navigator.onLine ? "Feed error" : "Offline") : "Connecting…";
    el.title = s.realtime_error || "Tap for prediction model details";
  } catch { el.className = "status err"; el.querySelector("span").textContent = "Offline"; }
}

function keyDialog(firstRun = false) {
  $("#about").innerHTML = `<button class="icon-btn close" onclick="this.closest('dialog').close()">✕</button>
    <h3>${firstRun ? "Welcome to DawSTM" : "STM API key"}</h3>
    <p>Live bus positions come straight from the STM's open-data feed, which needs a free personal key.
    It's saved only on this device.</p>
    <p>1. Get a key from the <a href="https://www.stm.info/en/node/529" target="_blank" rel="noopener">STM developer portal</a>
    (sign up → create an application → subscribe to GTFS-realtime).<br>2. Paste it here:</p>
    <form id="keyform" style="display:flex;gap:8px">
      <input id="keyin" autocomplete="off" spellcheck="false" placeholder="Paste your STM API key"
        style="flex:1;padding:10px;border:1px solid var(--line);border-radius:10px;font-size:15px">
      <button style="border:0;background:var(--accent);color:#fff;border-radius:10px;padding:0 16px;font-weight:700">Save</button>
    </form>
    <p style="font-size:12px">Without a key the app still works with timetables only.</p>`;
  $("#keyin").value = Engine.apiKey();
  $("#keyform").onsubmit = (e) => {
    e.preventDefault();
    Engine.setKey($("#keyin").value);
    $("#about").close();
    setTimeout(() => { loadStatus(); loadVehicles(); }, 2500);
  };
  $("#about").showModal();
}

$("#status").onclick = () => {
  const s = state.status || {};
  if (!s.has_key) return keyDialog();
  const m = s.model_metrics;
  const rows = m ? [m.overall, ...m.by_horizon].map((b) => {
    const best = Math.min(b.mae_schedule, b.mae_persistence, b.mae_model);
    const td = (x) => `<td class="${x === best ? "best" : ""}">${x.toFixed(2)}</td>`;
    return `<tr><td>${b.bucket}</td>${td(b.mae_schedule)}${td(b.mae_persistence)}${td(b.mae_model)}<td>${Math.round(b.coverage_80 * 100)}%</td><td>${b.n.toLocaleString()}</td></tr>`;
  }).join("") : "";
  $("#about").innerHTML = `<button class="icon-btn close" onclick="this.closest('dialog').close()">✕</button>
    <h3>How predictions work</h3>
    <p>Everything runs on this phone. Live bus positions come from the STM feed every 20 s while the app is open. Each bus is matched to its trip,
    which tells us how late it is right now. A neural network trained on your recorded positions
    (${m ? m.days : "?"} days, ${m ? m.train_pairs.toLocaleString() : "?"} examples) predicts how that delay will change by
    the time the bus reaches your stop, with a 10–90% range.</p>
    <p>Metro trains have no live feed, so they're placed on the map using the timetable.</p>
    ${m ? `<table><tr><th>Look-ahead</th><th>Timetable</th><th>Delay holds</th><th>Model</th><th>Range hit</th><th>n</th></tr>${rows}</table>
    <p style="font-size:12px">Mean absolute error in minutes on the held-out final days.
    "Delay holds" assumes the bus stays exactly as late as it is now. "Range hit" is how often the real time fell inside the predicted range (target 80%).</p>`
    : "<p><b>No trained model found.</b> Run <code>python train_model.py</code>; until then the app assumes the delay holds.</p>"}
    <p style="font-size:12px">Feed: ${s.realtime_error ? esc(s.realtime_error) : `${s.vehicles ?? 0} vehicles, ${s.realtime_age ?? "?"}s old`}
    · Timetable built ${esc(s.data_built)}, valid until ${esc(s.feed_end)}.</p>
    <p><button id="chg-key" style="border:1px solid var(--line);background:#fff;border-radius:10px;padding:8px 12px">Change API key</button></p>`;
  $("#chg-key").onclick = () => keyDialog();
  $("#about").showModal();
};

/* ---------------------------------------------------------------- location */
function setLoc(lat, lon, recenter = true) {
  state.loc = [lat, lon];
  if (!meMarker) {
    meMarker = L.marker([lat, lon], { draggable: true, zIndexOffset: 2000,
      icon: L.divIcon({ className: "", html: '<div class="me"></div>', iconSize: [18, 18], iconAnchor: [9, 9] }) })
      .addTo(map).bindTooltip("You (drag me)");
    meMarker.on("dragend", () => { const p = meMarker.getLatLng(); setLoc(p.lat, p.lng, false); });
  } else meMarker.setLatLng([lat, lon]);
  if (recenter) map.setView([lat, lon], 16);
  state.stack = [];
  go({ type: "home" }, false);
}
$("#locate").onclick = () => locate(true);
function locate(userAsked = false) {
  if (!navigator.geolocation) return setLoc(...DEFAULT_LOC);
  navigator.geolocation.getCurrentPosition(
    (p) => {
      const { latitude: la, longitude: lo } = p.coords;
      const inMtl = la > 45.3 && la < 45.75 && lo > -74.1 && lo < -73.4;
      if (inMtl) setLoc(la, lo);
      else if (userAsked) alert("You seem to be outside Montréal — showing downtown instead.");
      if (!inMtl && !state.loc) setLoc(...DEFAULT_LOC);
    },
    () => { if (!state.loc) setLoc(...DEFAULT_LOC); },
    { timeout: 5000, maximumAge: 60000 });
}

/* ---------------------------------------------------------------- boot */
(async () => {
  panel.innerHTML = `<div class="empty">Loading timetable…</div>`;
  try {
    await Engine.load();
  } catch (e) {
    panel.innerHTML = `<div class="empty">Couldn't load the timetable.<br><small>${esc(e.message)}</small><br><br>Check your connection and reopen the app.</div>`;
    return;
  }
  locate();
  setTimeout(() => { if (!state.loc) setLoc(...DEFAULT_LOC); }, 5500);
  loadVehicles(); loadStatus();
  if (!Engine.apiKey()) keyDialog(true);
  setInterval(loadVehicles, 12000);
  setInterval(loadStatus, 20000);
  setInterval(() => { if (!$("#q").value && document.visibilityState === "visible") render(false); }, 20000);
})();
