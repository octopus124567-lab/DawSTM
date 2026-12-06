/* The home page background: a quiet map of Montréal with every STM bus moving live.
 * Positions come from the Prochain Arrêt relay (the same feed the app uses); nothing about the
 * visitor is sent. Without WebGL, or with "reduce motion", the map simply stays still. */
(() => {
  const el = document.getElementById("bg");
  if (!el || !window.maplibregl) return;
  let gl = false;
  try { gl = !!document.createElement("canvas").getContext("webgl"); } catch (e) {}
  if (!gl) { el.classList.add("nogl"); return; }

  const RELAY = "https://prochain-arret.prochainarret.workers.dev";
  const POLL_MS = 20000;
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const phone = matchMedia("(max-width: 700px)").matches;
  const map = new maplibregl.Map({
    container: el, style: "https://tiles.openfreemap.org/styles/dark",
    center: phone ? [-73.64, 45.535] : [-73.655, 45.53], zoom: phone ? 10.25 : 11.1,
    interactive: false, attributionControl: false, fadeDuration: 0,
  });

  // repaint the base map in the app's night palette: black land, cream lines, no labels but places
  const BLACK = [5, 5, 23], CREAM = [239, 200, 139];
  const mix = (t) => `rgb(${BLACK.map((x, i) => Math.round(x + (CREAM[i] - x) * t)).join(",")})`;
  function tune() {
    const set = (id, k, v) => { try { map.setPaintProperty(id, k, v); } catch (e) {} };
    for (const l of map.getStyle().layers) {
      const id = l.id;
      if (l.type === "symbol") {
        if (!/place|city|town|suburb|neighbourhood/.test(id) || /village|hamlet|country|state/.test(id)) {
          try { map.setLayoutProperty(id, "visibility", "none"); } catch (e) {}
        } else { set(id, "text-color", mix(0.42)); set(id, "text-halo-color", mix(0)); }
        continue;
      }
      if (l.type === "background") set(id, "background-color", mix(0));
      else if (l.type === "fill") {
        set(id, "fill-color", mix(/water/.test(id) ? 0.1 : /park|wood|grass|landcover|landuse/.test(id) ? 0.04 : 0.025));
        set(id, "fill-outline-color", mix(0.05));
      } else if (l.type === "line") {
        set(id, "line-color", mix(/water|river/.test(id) ? 0.12 : /motorway|trunk|primary|major/.test(id) ? 0.2 : /rail/.test(id) ? 0.16 : 0.1));
      } else if (l.type === "fill-extrusion") {
        try { map.setLayoutProperty(id, "visibility", "none"); } catch (e) {}
      }
    }
  }

  /* ---- GTFS-realtime vehicle positions: just enough protobuf to read id, lat, lon */
  const td = new TextDecoder();
  function decode(buf) {
    const b = new Uint8Array(buf), dv = new DataView(buf), out = [];
    const varint = (p) => { let x = 0, s = 0, c; do { c = b[p.i++]; x += (c & 0x7f) * 2 ** s; s += 7; } while (c & 0x80 && p.i < b.length); return x; };
    function each(start, end, cb) {
      const p = { i: start };
      while (p.i < end) {
        const tag = varint(p), f = Math.floor(tag / 8), wt = tag & 7;
        if (wt === 0) cb(f, 0, varint(p));
        else if (wt === 2) { const n = varint(p), s = p.i; p.i += n; cb(f, 2, s, s + n); }
        else if (wt === 5) { cb(f, 5, p.i); p.i += 4; }
        else if (wt === 1) { p.i += 8; }
        else return;
      }
    }
    each(0, b.length, (f, wt, a, z) => {
      if (f !== 2 || wt !== 2) return;                     // FeedMessage.entity
      let id = null, lat = null, lon = null;
      each(a, z, (f2, w2, a2, z2) => {
        if (f2 === 1 && w2 === 2) id = td.decode(b.subarray(a2, z2));
        if (f2 !== 4 || w2 !== 2) return;                  // FeedEntity.vehicle
        each(a2, z2, (f3, w3, a3, z3) => {
          if (f3 !== 2 || w3 !== 2) return;                // VehiclePosition.position
          each(a3, z3, (f4, w4, a4) => {
            if (w4 !== 5) return;
            if (f4 === 1) lat = dv.getFloat32(a4, true);
            if (f4 === 2) lon = dv.getFloat32(a4, true);
          });
        });
      });
      if (id && lat && lon) out.push({ id, lon, lat });
    });
    return out;
  }

  let shown = new Map(), anim = 0, timer = 0;
  const fc = (pos) => ({ type: "FeatureCollection", features: [...pos].map(([, c]) => ({ type: "Feature", geometry: { type: "Point", coordinates: c }, properties: {} })) });
  function show(list) {
    const src = map.getSource("buses");
    if (!src) return;
    const target = new Map(list.map((v) => [v.id, [v.lon, v.lat]]));
    const from = new Map();
    for (const [id, c] of target) {
      const o = shown.get(id);
      from.set(id, o && Math.abs(o[0] - c[0]) + Math.abs(o[1] - c[1]) < 0.02 ? o : c);
    }
    cancelAnimationFrame(anim);
    if (reduce) { shown = target; src.setData(fc(target)); return; }
    const t0 = performance.now(), DUR = 1800;
    let last = 0;
    const frame = (t) => {
      const k = Math.min(1, (t - t0) / DUR), e = k * (2 - k);
      if (k < 1 && t - last < 33) { anim = requestAnimationFrame(frame); return; }
      last = t;
      const cur = new Map();
      for (const [id, c] of target) { const f = from.get(id); cur.set(id, [f[0] + (c[0] - f[0]) * e, f[1] + (c[1] - f[1]) * e]); }
      shown = cur;
      src.setData(fc(cur));
      if (k < 1) anim = requestAnimationFrame(frame);
    };
    anim = requestAnimationFrame(frame);
  }
  async function poll() {
    clearTimeout(timer);
    if (document.visibilityState === "visible") {
      try {
        const r = await fetch(RELAY + "/vehicles", { cache: "no-store" });
        if (r.ok) show(decode(await r.arrayBuffer()));
      } catch (e) {}
    }
    timer = setTimeout(poll, POLL_MS);
  }
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") poll(); });

  map.once("style.load", () => {
    tune();
    map.addSource("buses", { type: "geojson", data: fc(new Map()) });
    // a soft glow under each bus, then the dot
    map.addLayer({ id: "bus-glow", type: "circle", source: "buses", paint: {
      "circle-radius": ["interpolate", ["linear"], ["zoom"], 9, 4, 12, 8], "circle-color": "#CF5C36",
      "circle-opacity": 0.22, "circle-blur": 1 } });
    map.addLayer({ id: "bus-dot", type: "circle", source: "buses", paint: {
      "circle-radius": ["interpolate", ["linear"], ["zoom"], 9, 1.6, 12, 3.2], "circle-color": "#EFC88B",
      "circle-stroke-color": "#CF5C36", "circle-stroke-width": ["interpolate", ["linear"], ["zoom"], 9, 0.6, 12, 1.2] } });
    el.classList.add("ready");
    poll();
  });
})();
