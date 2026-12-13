/** measure.js — Mesures du mix : loudness intégré (ITU-R BS.1770 / EBU R128), crête, true peak ; silences. */

const lin2db = (x) => (x > 0 ? 20 * Math.log10(x) : -Infinity);

function biquad(b, a) {
  let z1 = 0, z2 = 0;
  return (x) => { const y = b[0] * x + z1; z1 = b[1] * x - a[0] * y + z2; z2 = b[2] * x - a[1] * y; return y; };
}
/** Filtre de pondération K (étage haut + passe-haut RLB) pour la fréquence fs. */
function kWeight(fs) {
  let f0 = 1681.974450955533, Q = 0.7071752369554196, K = Math.tan((Math.PI * f0) / fs);
  const Vh = 10 ** (3.999843853973347 / 20), Vb = Vh ** 0.4996667741545416;
  let a0 = 1 + K / Q + K * K;
  const s = biquad([(Vh + (Vb * K) / Q + K * K) / a0, (2 * (K * K - Vh)) / a0, (Vh - (Vb * K) / Q + K * K) / a0], [(2 * (K * K - 1)) / a0, (1 - K / Q + K * K) / a0]);
  f0 = 38.13547087602444; Q = 0.5003270373238773; K = Math.tan((Math.PI * f0) / fs); a0 = 1 + K / Q + K * K;
  const h = biquad([1, -2, 1], [(2 * (K * K - 1)) / a0, (1 - K / Q + K * K) / a0]);
  return (x) => h(s(x));
}

/** Crête vraie : suréchantillonnage ×4 (sinc fenêtré, 16 points). */
function truePeak(data) {
  const T = 8, ph = [0.25, 0.5, 0.75], taps = ph.map((p) => Array.from({ length: 2 * T }, (_, i) => {
    const x = i - T + 1 - p, w = 0.5 + 0.5 * Math.cos((Math.PI * x) / T);
    return (x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x)) * w;
  }));
  let m = 0;
  for (let i = 0; i < data.length; i++) {
    const a = Math.abs(data[i]); if (a > m) m = a;
    if (i < T || i >= data.length - T) continue;
    for (const t of taps) { let s = 0; for (let k = 0; k < 2 * T; k++) s += data[i - T + 1 + k] * t[k]; if (Math.abs(s) > m) m = Math.abs(s); }
  }
  return m;
}

/** → { lufs, shortTermMax, samplePeak (dBFS), truePeak (dBTP) } ; -Infinity si silence. */
export function measureBuffer(buf) {
  const fs = buf.sampleRate, n = buf.length, ch = Math.min(2, buf.numberOfChannels);
  const data = Array.from({ length: ch }, (_, c) => buf.getChannelData(c));
  const kw = data.map((d) => { const f = kWeight(fs), o = new Float32Array(n); for (let i = 0; i < n; i++) o[i] = f(d[i]); return o; });
  const win = Math.round(0.4 * fs), hop = Math.round(0.1 * fs);
  const powers = [];
  const blockPower = (a, b) => { let z = 0; for (const k of kw) { let s = 0; for (let i = a; i < b; i++) s += k[i] * k[i]; z += s / (b - a); } return z; };
  if (n >= win) for (let a = 0; a + win <= n; a += hop) powers.push(blockPower(a, a + win));
  else if (n > 0) powers.push(blockPower(0, n));
  const L = (z) => -0.691 + 10 * Math.log10(z);
  const abs = powers.filter((z) => z > 0 && L(z) > -70);
  let lufs = -Infinity;
  if (abs.length) {
    const rel = L(abs.reduce((s, z) => s + z, 0) / abs.length) - 10;
    const g = abs.filter((z) => L(z) > rel);
    if (g.length) lufs = L(g.reduce((s, z) => s + z, 0) / g.length);
  }
  const st = Math.round(3 * fs); let stMax = -Infinity;
  if (n >= st) for (let a = 0; a + st <= n; a += hop * 10) stMax = Math.max(stMax, L(blockPower(a, a + st)));
  let sp = 0, tp = 0;
  for (const d of data) { for (let i = 0; i < n; i++) { const a = Math.abs(d[i]); if (a > sp) sp = a; } tp = Math.max(tp, truePeak(d)); }
  return { lufs, shortTermMax: stMax, samplePeak: lin2db(sp), truePeak: lin2db(tp) };
}

/** Crête (valeur absolue max) d'une plage [a, b) secondes de la source. */
export function peakOf(buf, a, b) {
  let m = 0;
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const d = buf.getChannelData(c);
    for (let i = Math.max(0, Math.floor(a * buf.sampleRate)), e = Math.min(d.length, Math.ceil(b * buf.sampleRate)); i < e; i++) { const v = Math.abs(d[i]); if (v > m) m = v; }
  }
  return m;
}

/** Silences de la source entre a et b (s) : fenêtres de 10 ms sous `thresholdDb` pendant ≥ `minDur`. → [{ a, b }] en temps source. */
export function detectSilences(buf, a, b, thresholdDb = -40, minDur = 0.4) {
  const sr = buf.sampleRate, w = Math.max(1, Math.round(sr * 0.01)), thr = 10 ** (thresholdDb / 20);
  const chs = Array.from({ length: buf.numberOfChannels }, (_, c) => buf.getChannelData(c));
  const i0 = Math.max(0, Math.floor(a * sr)), i1 = Math.min(buf.length, Math.ceil(b * sr)), out = [];
  let start = -1;
  for (let i = i0; i < i1; i += w) {
    const e = Math.min(i1, i + w); let m = 0;
    for (const d of chs) for (let j = i; j < e; j++) { const v = Math.abs(d[j]); if (v > m) m = v; }
    if (m < thr) { if (start < 0) start = i; }
    else if (start >= 0) { if ((i - start) / sr >= minDur) out.push({ a: start / sr, b: i / sr }); start = -1; }
  }
  if (start >= 0 && (i1 - start) / sr >= minDur) out.push({ a: start / sr, b: i1 / sr });
  return out;
}
