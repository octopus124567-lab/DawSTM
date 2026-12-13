// Runs the motion network (data/motion-net3.bin, research/motion3_*.py) off the main thread, so the map never
// stutters while it works. The app sends each bus's inputs (already normalised, the location codes included) with
// the 3 per-horizon inputs for 20 s and 40 s; this answers with the network's correction for each.
const F16 = new Float32Array(65536);
for (let h = 0; h < 65536; h++) { const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, f = h & 1023;
  F16[h] = e === 0 ? s * f * 2 ** -24 : e === 31 ? (f ? NaN : s * Infinity) : s * (1 + f / 1024) * 2 ** (e - 15); }
let NET = null;
const ready = (async () => {
  const buf = await (await fetch("data/motion-net3.bin")).arrayBuffer(), dv = new DataView(buf);
  const n = dv.getUint32(4, true), H = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 8, n)));
  let o = 8 + n;
  const h16 = (cnt) => { const a = new Float32Array(cnt); for (let i = 0; i < cnt; i++, o += 2) a[i] = F16[dv.getUint16(o, true)]; return a; };
  H.L = H.layers.map(([out, inp]) => ({ out, inp, W: h16(out * inp), b: h16(out) }));
  H.nF = H.inputs.length;
  NET = H;
})();
// the first layer without the 3 per-horizon inputs, shared by both horizons
function layer0Base(x) {
  const { out, inp, W, b } = NET.L[0], nF = NET.nF, base = new Float32Array(out);
  for (let r = 0; r < out; r++) {
    const w = r * inp;
    let a0 = b[r], a1 = 0;
    for (let c = 0; c < nF; c++) a0 += W[w + c] * x[c];
    for (let c = nF + 3; c < inp; c++) a1 += W[w + c] * x[c];
    base[r] = a0 + a1;
  }
  return base;
}
function run(base, x, hz) {
  const L0 = NET.L[0], nF = NET.nF;
  let h = new Float32Array(L0.out);
  for (let r = 0; r < L0.out; r++) {
    const w = r * L0.inp + nF, acc = base[r] + L0.W[w] * hz[0] + L0.W[w + 1] * hz[1] + L0.W[w + 2] * hz[2];
    h[r] = acc < 0 ? 0 : acc;
  }
  for (let li = 1; li < NET.L.length; li++) {
    const { out, inp, W, b } = NET.L[li], last = li === NET.L.length - 1, y = new Float32Array(out);
    for (let r = 0; r < out; r++) {
      const w0 = r * inp;
      let a0 = 0, a1 = 0, a2 = 0, a3 = 0, c = 0;
      for (; c + 3 < inp; c += 4) { a0 += W[w0 + c] * h[c]; a1 += W[w0 + c + 1] * h[c + 1]; a2 += W[w0 + c + 2] * h[c + 2]; a3 += W[w0 + c + 3] * h[c + 3]; }
      for (; c < inp; c++) a0 += W[w0 + c] * h[c];
      const acc = b[r] + a0 + a1 + a2 + a3;
      y[r] = last ? acc : acc < 0 ? 0 : acc;
    }
    if (!last && NET.res && out === h.length) for (let r = 0; r < out; r++) y[r] += h[r];
    h = y;
  }
  return h[0];
}
self.onmessage = async (e) => {
  await ready;
  const out = [];
  for (const { k, x, hz } of e.data) {
    const base = layer0Base(x);
    out.push({ k, y: hz.map((v) => run(base, x, v)) });
  }
  self.postMessage(out);
};
