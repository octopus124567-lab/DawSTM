/* Prochain Arrêt: the place search, on the phone.
 * data/places.json.gz (tools/build_places.py, from OpenStreetMap) lists every named place, shop, school, park ...
 * and every street in Montréal, Laval and Longueuil; data/addresses.json.gz every house number (read only once a
 * number is typed). Nothing typed leaves the phone for these.
 *
 * Matching is loose on purpose: the list shows the most likely places and you tap the one you mean.
 * Each word typed is compared with the words of each place's names (also its old and other names and brand),
 * then its address and neighbourhood: whole word, start of a word (as you type), or with a typo or two. Words
 * typed together that the place writes apart ("cinestarz" / "Ciné Starz") count too. Places matching more of what
 * you typed come first, then bigger destinations (malls, stations, schools), then the ones nearer you.
 */
const PlaceIndex = (() => {
  const FILE = "data/places.json.gz?v=1", ADDR_FILE = "data/addresses.json.gz?v=1";
  const STOP = new Set(["de", "du", "des", "la", "le", "les", "l", "d", "the", "of", "rue", "street", "et", "and", "a", "au", "aux", "en", "sur"]);
  const CANON = { saint: "st", sainte: "st", ste: "st", boulevard: "bd", boul: "bd", blvd: "bd", blv: "bd", avenue: "av", ave: "av",
    chemin: "ch", mount: "mt", mont: "mt", centre: "ctr", center: "ctr", place: "pl", montreal: "mtl", universite: "univ",
    university: "univ", hopital: "hosp", hospital: "hosp", ecole: "school", college: "college", cegep: "college", stn: "station" };
  const fold = (s) => String(s).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/(\d)(?=[a-z])/g, "$1 ").replace(/[^a-z0-9]+/g, " ").trim();
  const canon = (w) => CANON[w] || w;
  const words = (s) => fold(s).split(" ").filter(Boolean).map(canon);

  let D = null, loading = null, A = null, aLoading = null;
  async function gunzipJSON(url) {
    const r = await fetch(url);
    if (!r.ok) throw new Error(url + " " + r.status);
    const buf = await new Response(r.body.pipeThrough(new DecompressionStream("gzip"))).text();
    return JSON.parse(buf);
  }
  function build(raw) {
    const P = raw.places, S = raw.streets, N = P.length + S.length;
    const name = new Array(N), sub = new Array(N), lat = new Float64Array(N), lon = new Float64Array(N),
      weight = new Uint8Array(N), kind = new Array(N);
    const vocab = new Map(), toks = [], post = [];   // token -> id; postings: [entry, field weight x10]
    const add = (tok, e, fw) => {
      let id = vocab.get(tok);
      if (id === undefined) { id = toks.length; vocab.set(tok, id); toks.push(tok); post.push([]); }
      const p = post[id];
      if (p.length >= 2 && p[p.length - 2] === e) { if (p[p.length - 1] < fw) p[p.length - 1] = fw; return; }
      p.push(e, fw);
    };
    const index = (e, names, extra) => {
      for (const nm of names) {
        const ws = words(nm);
        ws.forEach((w, i) => {
          add(w, e, 10);
          if (i + 1 < ws.length && w.length <= 6) add(w + ws[i + 1], e, 10);   // "cine starz" -> "cinestarz"
        });
      }
      for (const w of words(extra)) add(w, e, 5);
    };
    P.forEach((p, i) => {
      const names = p[0].split("|"), area = raw.areas[p[5]] || "";
      name[i] = names[0]; kind[i] = raw.kinds[p[1]]; weight[i] = p[2];
      lat[i] = p[3] / 1e5; lon[i] = p[4] / 1e5;
      sub[i] = [p[6], area].filter(Boolean).join(", ");
      index(i, names, p[6] + " " + area);
    });
    S.forEach((s, j) => {
      const i = P.length + j, area = raw.areas[s[3]] || "";
      name[i] = s[0]; kind[i] = "street"; weight[i] = 3 + Math.min(4, s[4] >> 1);
      lat[i] = s[1] / 1e5; lon[i] = s[2] / 1e5; sub[i] = area;
      index(i, [s[0]], area);
    });
    const postings = post.map((p) => Int32Array.from(p));
    // tokens by length, for the typo search
    return { N, name, sub, lat, lon, weight, kind, toks, postings, vocab, nPlaces: P.length };
  }
  function load() {
    if (D) return Promise.resolve(D);
    if (!loading) loading = gunzipJSON(FILE).then((raw) => (D = build(raw))).catch((e) => { loading = null; throw e; });
    return loading;
  }
  function loadAddr() {
    if (A) return Promise.resolve(A);
    if (!aLoading) aLoading = gunzipJSON(ADDR_FILE).then((raw) => {
      A = new Map();
      // one street written several ways ("rue Sherbrooke ouest", "Rue Sherbrooke Ouest"): one list
      for (const [st, flat] of raw.streets) {
        const k = words(st).join(" "), a = A.get(k);
        if (a) a.flat = a.flat.concat(flat); else A.set(k, { st, flat });
      }
      return A;
    }).catch((e) => { aLoading = null; throw e; });
    return aLoading;
  }

  // edit distance with adjacent swaps, giving up past k
  function dist(a, b, k) {
    const n = a.length, m = b.length;
    if (Math.abs(n - m) > k) return k + 1;
    let p2 = null, p1 = new Array(m + 1), cur;
    for (let j = 0; j <= m; j++) p1[j] = j;
    for (let i = 1; i <= n; i++) {
      cur = new Array(m + 1); cur[0] = i;
      let best = cur[0];
      for (let j = 1; j <= m; j++) {
        const c = a[i - 1] === b[j - 1] ? 0 : 1;
        let v = Math.min(p1[j] + 1, cur[j - 1] + 1, p1[j - 1] + c);
        if (p2 && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, p2[j - 2] + 1);
        cur[j] = v; if (v < best) best = v;
      }
      if (best > k) return k + 1;
      p2 = p1; p1 = cur;
    }
    return p1[m];
  }
  // how well a typed word w fits an indexed word t (0 = not at all)
  function fit(w, t, prefix) {
    if (t === w) return 1;
    if (t.startsWith(w)) return prefix ? 0.92 : w.length >= 3 ? 0.8 : 0;
    if (w.length < 4) return 0;
    const k = w.length >= 8 ? 2 : 1;
    if (Math.abs(t.length - w.length) <= k && dist(w, t, k) <= k) return 0.78;
    if (prefix && t.length > w.length && dist(w, t.slice(0, w.length), k) <= k) return 0.7;
    return 0;
  }

  /* places for what was typed, best first: [{ name, sub, lat, lon, kind, cover }] */
  function search(text, near, limit = 8) {
    if (!D) return [];
    const typing = !/\s$/.test(text);
    const nums = words(text).filter((w) => /^\d+$/.test(w));   // a house number: places at it go up (streets: see address())
    let qw = words(text).filter((w) => !/^\d+[a-z]?$/.test(w));
    if (!qw.length) return [];
    if (qw.length > 6) qw = qw.slice(0, 6);
    const N = D.N, score = new Float32Array(N), hits = new Uint8Array(N), best = new Float32Array(N);
    let totalW = 0;
    const kindOf = [], wordHit = [];
    qw.forEach((w, qi) => {
      const stop = STOP.has(w) && qw.length > 1, wq = stop ? 0.25 : 1;
      totalW += wq;
      best.fill(0);
      const prefix = qi === qw.length - 1 && typing;
      const touched = [];
      wordHit[qi] = new Set();
      for (let id = 0; id < D.toks.length; id++) {
        const t = D.toks[id];
        if (t.charCodeAt(0) !== w.charCodeAt(0) && (w.length < 4 || t.charCodeAt(1) !== w.charCodeAt(1))) continue;
        const f = fit(w, t, prefix);
        if (!f) continue;
        const p = D.postings[id];
        for (let j = 0; j < p.length; j += 2) {
          const e = p[j], v = f * p[j + 1] / 10;
          if (v > best[e]) { if (!best[e]) touched.push(e); best[e] = v; }
        }
      }
      for (const e of touched) { score[e] += best[e] * wq; if (!stop) hits[e]++; wordHit[qi].add(e); }
      // what kind of place this word means ("cinestarz" -> cinemas): other places of that kind that match the rest
      // of what was typed get some credit for it ("cinestarz cavendish" -> the cinema at Cavendish mall)
      if (!stop && qw.length > 1) {
        const kinds = new Map(); let n = 0;
        for (const e of touched) if (best[e] >= 0.9 && D.kind[e] !== "street") { kinds.set(D.kind[e], (kinds.get(D.kind[e]) || 0) + 1); n++; }
        let top = null, tn = 0;
        for (const [k, c] of kinds) if (c > tn) { top = k; tn = c; }
        if (top && n >= 2 && tn / n >= 0.6) { kindOf.push([qi, top, wq]); }
      }
    });
    for (const [qi, k, wq] of kindOf)
      for (let e = 0; e < N; e++) if (hits[e] && D.kind[e] === k && !wordHit[qi].has(e)) score[e] += 0.45 * wq;
    const nReal = qw.filter((w) => !(STOP.has(w) && qw.length > 1)).length || 1;
    const fq = fold(text);
    const cands = [];
    for (let e = 0; e < N; e++) {
      if (!hits[e]) continue;
      const cover = score[e] / totalW;
      if (cover < 0.3) continue;
      const fn = fold(D.name[e]);
      let r = cover * 10 + D.weight[e] * 0.22 + (nums.length && nums.some((x) => D.sub[e].startsWith(x + " ")) ? 2.5 : 0) + (hits[e] === nReal ? 1.5 : 0) + (fn.startsWith(fq) ? 1.5 : 0) + (fn === fq ? 1 : 0);
      if (near) {
        const km = Math.hypot((D.lat[e] - near[0]) * 111, (D.lon[e] - near[1]) * 78);
        r -= Math.log10(1 + km) * 0.9;
      }
      cands.push([r, e, cover]);
    }
    cands.sort((a, b) => b[0] - a[0]);
    const out = [];
    for (const [r, e, cover] of cands) {
      // the same name close by (a street's pieces, a place drawn twice) once
      if (out.some((o) => o.name === D.name[e] && Math.hypot((o.lat - D.lat[e]) * 111, (o.lon - D.lon[e]) * 78) < (D.kind[e] === "street" ? 4 : 0.3))) continue;
      out.push({ name: D.name[e], sub: D.sub[e], lat: D.lat[e], lon: D.lon[e], kind: D.kind[e], cover, rank: r });
      if (out.length >= limit) break;
    }
    return out;
  }

  /* "5800 cavendish": the house number on the best matching streets (the nearest number on that street, if that
   * exact one isn't listed) */
  async function address(text, near, limit = 4) {
    const m = fold(text).match(/(^|\s)(\d+)([a-z]?)(?=\s|$)/);
    if (!m) return [];
    const num = +m[2], rest = text.replace(new RegExp(m[2] + m[3]), " ");
    await Promise.all([load(), loadAddr()]);
    const streets = search(rest, near, 30).filter((x) => x.kind === "street");
    const out = [], done = new Set();
    for (const s of streets) {
      const a = A.get(words(s.name).join(" "));
      if (!a || done.has(a.st)) continue;
      done.add(a.st);
      let bi = -1, bd = Infinity;
      for (let j = 0; j < a.flat.length; j += 3) {
        const n = parseInt(a.flat[j], 10);
        if (!(n >= 0)) continue;
        const d = Math.abs(n - num) + (n % 2 !== num % 2 ? 0.5 : 0);
        if (d < bd || (d === bd && near && Math.hypot(a.flat[j + 1] / 1e5 - near[0], a.flat[j + 2] / 1e5 - near[1]) <
          Math.hypot(a.flat[bi + 1] / 1e5 - near[0], a.flat[bi + 2] / 1e5 - near[1]))) { bd = d; bi = j; }
      }
      if (bi < 0 || bd > 400) continue;
      const exact = parseInt(a.flat[bi], 10) === num;
      out.push({ name: `${exact ? a.flat[bi] : num} ${a.st}`, sub: (exact ? "" : `≈ ${a.flat[bi]} · `) + s.sub,
        lat: a.flat[bi + 1] / 1e5, lon: a.flat[bi + 2] / 1e5, kind: "address", cover: s.cover, exact });
      if (out.length >= limit) break;
    }
    return out.sort((x, y) => y.exact - x.exact);
  }

  return { load, search, address, ready: () => !!D, fold };
})();
