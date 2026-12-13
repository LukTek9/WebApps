/**
 * dsp.js — Effets audio du module : chaque `create(ctx, valeurs)` renvoie { input, output } et sert
 * à l'identique en lecture (AudioContext) et à l'export (OfflineAudioContext).
 * Les effets dépendants du signal (porte, de-esser, hauteur, réduction de bruit) passent par un
 * ScriptProcessor (tampon 512 échantillons : ~11 ms de latence), seul moyen synchrone sans AudioWorklet.
 */
export const dB = (x) => 10 ** (x / 20);
const BLOCK = 512;

const node = (ctx) => ctx.createGain();

/** Mélange sec / traité : `wetIn` → … → `wetOut`. */
function wetDry(ctx, wetIn, wetOut, mix) {
  const input = node(ctx), output = node(ctx), dry = node(ctx), wet = node(ctx);
  dry.gain.value = 1 - mix; wet.gain.value = mix;
  input.connect(dry).connect(output);
  input.connect(wetIn); wetOut.connect(wet).connect(output);
  return { input, output };
}

/** Chaîne de nœuds en série. */
function chain(ctx, nodes) {
  const input = node(ctx), output = node(ctx);
  let head = input;
  for (const n of nodes) { head.connect(n); head = n; }
  head.connect(output);
  return { input, output };
}

/** ScriptProcessor stéréo : `mk()` crée l'état d'un canal → fonction (entrée, sortie, canal). */
function processor(ctx, mk) {
  const sp = ctx.createScriptProcessor(BLOCK, 2, 2);
  const states = [mk(0), mk(1)];
  sp.onaudioprocess = (e) => {
    for (let c = 0; c < 2; c++) states[c](e.inputBuffer.getChannelData(c), e.outputBuffer.getChannelData(c), c);
  };
  return sp;
}

/* ---------- Gain, phase, piste ---------- */
export function gainFx(ctx, v) {
  const g = ctx.createGain();
  g.gain.value = dB(v.gain) * (v.invert ? -1 : 1);
  return { input: g, output: g };
}

/** Voies de mixage : fader, pan, sous-groupe, master (+ silence pour mute/solo) ; mesure en direct. */
export const meters = { ctx: null, list: [] };
export function stripFx(ctx, v) {
  const total = v.silent ? 0 : [v.gain, v.bus, v.master].some((x) => x <= -60) ? 0 : dB(v.gain + v.bus + v.master);
  const g = ctx.createGain(); g.gain.value = total;
  const pan = ctx.createStereoPanner(); pan.pan.value = v.pan;
  g.connect(pan);
  if (typeof OfflineAudioContext === 'undefined' || !(ctx instanceof OfflineAudioContext)) {
    if (meters.ctx !== ctx) { meters.ctx = ctx; meters.list = []; }
    const an = ctx.createAnalyser(); an.fftSize = 1024;
    pan.connect(an);
    meters.list.push(an);
    if (meters.list.length > 64) meters.list.shift();
  }
  return { input: g, output: pan };
}

/* ---------- Égaliseur ---------- */
export function eqFx(ctx, v) {
  const f = (type, freq, gain, q) => { const b = ctx.createBiquadFilter(); b.type = type; b.frequency.value = freq; b.Q.value = q ?? 0.707; if (gain !== undefined) b.gain.value = gain; return b; };
  const list = [];
  if (v.hp > 20) list.push(f('highpass', v.hp));
  if (v.lp < 20000) list.push(f('lowpass', v.lp));
  if (v.lowGain) list.push(f('lowshelf', 120, v.lowGain));
  if (v.midGain) list.push(f('peaking', v.midFreq, v.midGain, v.midQ));
  if (v.hmidGain) list.push(f('peaking', v.hmidFreq, v.hmidGain, v.hmidQ));
  if (v.highGain) list.push(f('highshelf', 8000, v.highGain));
  if (!list.length) list.push(node(ctx));
  return chain(ctx, list);
}

/* ---------- Dynamique ---------- */
export function compressorFx(ctx, v) {
  const c = ctx.createDynamicsCompressor();
  c.threshold.value = v.threshold; c.knee.value = v.knee; c.ratio.value = v.ratio;
  c.attack.value = v.attack / 1000; c.release.value = v.release / 1000;
  const mk = node(ctx); mk.gain.value = dB(v.makeup);
  return chain(ctx, [c, mk]);
}

export function limiterFx(ctx, v) {
  const c = ctx.createDynamicsCompressor();
  c.threshold.value = v.ceiling; c.knee.value = 0; c.ratio.value = 20; c.attack.value = 0.001; c.release.value = v.release / 1000;
  const ws = ctx.createWaveShaper(), lim = dB(v.ceiling), n = 2049;
  ws.curve = Float32Array.from({ length: n }, (_, i) => Math.max(-lim, Math.min(lim, (i / (n - 1)) * 2 - 1)));
  return chain(ctx, [c, ws]);
}

export function gateFx(ctx, v) {
  const thr = dB(v.threshold), floor = dB(v.floor);
  const sr = ctx.sampleRate, ca = Math.exp(-1 / (sr * Math.max(0.0001, v.attack / 1000))), cr = Math.exp(-1 / (sr * Math.max(0.001, v.release / 1000)));
  const sp = ctx.createScriptProcessor(BLOCK, 2, 2);
  let env = 0, g = floor;
  sp.onaudioprocess = (e) => {
    const a = e.inputBuffer.getChannelData(0), b = e.inputBuffer.getChannelData(1), oa = e.outputBuffer.getChannelData(0), ob = e.outputBuffer.getChannelData(1);
    for (let i = 0; i < a.length; i++) {
      const lv = Math.max(Math.abs(a[i]), Math.abs(b[i]));
      env = lv > env ? lv : env * 0.9995; // maintien court de l'enveloppe
      const target = env > thr ? 1 : floor;
      g = target > g ? target + (g - target) * ca : target + (g - target) * cr;
      oa[i] = a[i] * g; ob[i] = b[i] * g;
    }
  };
  return { input: sp, output: sp };
}

export function deesserFx(ctx, v) {
  const thr = dB(v.threshold), minG = dB(-v.reduction), sr = ctx.sampleRate;
  const k = Math.exp(-2 * Math.PI * v.freq / sr);
  const sp = processor(ctx, () => {
    let lp = 0, env = 0;
    return (x, y) => {
      for (let i = 0; i < x.length; i++) {
        lp = (1 - k) * x[i] + k * lp;          // passe-bas à une pôle
        const s = x[i] - lp;                   // bande sifflante
        const a = Math.abs(s);
        env = a > env ? env + (a - env) * 0.3 : env * 0.998;
        const g = env > thr ? Math.max(minG, thr / env) : 1;
        y[i] = x[i] - s * (1 - g);
      }
    };
  });
  return { input: sp, output: sp };
}

/* ---------- Espace et modulation ---------- */
export function reverbFx(ctx, v) {
  const conv = ctx.createConvolver();
  const len = Math.max(1, Math.floor(ctx.sampleRate * v.decay)), buf = ctx.createBuffer(2, len, ctx.sampleRate);
  const pre = Math.floor(ctx.sampleRate * v.predelay / 1000);
  let seed = 12345; // bruit déterministe : même rendu à chaque lecture / export
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2147483648 - 1; };
  for (let c = 0; c < 2; c++) {
    const d = buf.getChannelData(c);
    for (let i = pre; i < len; i++) d[i] = rnd() * Math.exp((-6.9 * (i - pre)) / len);
  }
  conv.buffer = buf;
  return wetDry(ctx, conv, conv, v.mix);
}

export function delayFx(ctx, v) {
  const d = ctx.createDelay(2); d.delayTime.value = v.time / 1000;
  const fb = node(ctx); fb.gain.value = Math.min(0.95, v.feedback);
  const tone = ctx.createBiquadFilter(); tone.type = 'lowpass'; tone.frequency.value = v.tone;
  d.connect(tone).connect(fb).connect(d);
  return wetDry(ctx, d, tone, v.mix);
}

function modFx(ctx, v, baseMs, depthMs) {
  const d = ctx.createDelay(0.1); d.delayTime.value = baseMs / 1000;
  const lfo = ctx.createOscillator(); lfo.frequency.value = v.rate;
  const depth = node(ctx); depth.gain.value = depthMs / 1000;
  lfo.connect(depth).connect(d.delayTime); lfo.start();
  let out = d;
  if (v.feedback) { const fb = node(ctx); fb.gain.value = v.feedback; d.connect(fb).connect(d); }
  return wetDry(ctx, d, out, v.mix);
}
export const chorusFx = (ctx, v) => modFx(ctx, v, 20, v.depth);
export const flangerFx = (ctx, v) => modFx(ctx, v, 3, v.depth);

export function distortionFx(ctx, v) {
  const ws = ctx.createWaveShaper(), n = 2048, k = 1 + v.drive * 40;
  ws.curve = Float32Array.from({ length: n }, (_, i) => Math.tanh(((i / (n - 1)) * 2 - 1) * k) / Math.tanh(k));
  ws.oversample = '4x';
  const tone = ctx.createBiquadFilter(); tone.type = 'lowpass'; tone.frequency.value = v.tone;
  ws.connect(tone);
  const lvl = node(ctx); lvl.gain.value = dB(v.level); tone.connect(lvl);
  return wetDry(ctx, ws, lvl, v.mix);
}

/* ---------- Hauteur (deux grains en fondu sur une ligne à retard) ---------- */
export function pitchFx(ctx, v) {
  const ratio = 2 ** (v.semitones / 12), W = Math.floor(ctx.sampleRate * 0.06);
  const sp = processor(ctx, () => {
    const ring = new Float32Array(W * 2 + 4); let w = 0, ph = 0;
    return (x, y) => {
      for (let i = 0; i < x.length; i++) {
        ring[w] = x[i];
        let o = 0;
        for (let t = 0; t < 2; t++) {
          const p = (ph + t * 0.5) % 1, d = p * W, r = w - d;
          const i0 = Math.floor(r), f = r - i0, L = ring.length;
          const s = ring[((i0 % L) + L) % L] * (1 - f) + ring[(((i0 + 1) % L) + L) % L] * f;
          o += s * Math.sin(Math.PI * p) ** 2;
        }
        y[i] = o;
        w = (w + 1) % ring.length;
        ph = (ph + (1 - ratio) / W + 1) % 1;
      }
    };
  });
  if (Math.abs(v.semitones) < 0.001) { const g = node(ctx); return { input: g, output: g }; }
  return { input: sp, output: sp };
}

/* ---------- Réduction de bruit spectrale (STFT, bruit estimé par minimum glissant) ---------- */
const N = 1024, HOP = 256;
const WIN = Float32Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));
function fft(re, im, inv) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) { let b = n >> 1; for (; j & b; b >>= 1) j ^= b; j ^= b; if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; } }
  for (let len = 2; len <= n; len <<= 1) {
    const a = ((inv ? 2 : -2) * Math.PI) / len, wr = Math.cos(a), wi = Math.sin(a);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const u = i + k, t = u + len / 2, xr = re[t] * cr - im[t] * ci, xi = re[t] * ci + im[t] * cr;
        re[t] = re[u] - xr; im[t] = im[u] - xi; re[u] += xr; im[u] += xi;
        const nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr;
      }
    }
  }
}
export function denoiseFx(ctx, v) {
  const floor = dB(-v.reduction), strength = v.sensitivity;
  const sp = processor(ctx, () => {
    const inR = new Float32Array(N), outR = new Float32Array(N), re = new Float32Array(N), im = new Float32Array(N);
    const noise = new Float32Array(N / 2 + 1).fill(-1), sm = new Float32Array(N / 2 + 1), gs = new Float32Array(N / 2 + 1).fill(1);
    let c = 0;
    const frame = (end) => {
      for (let i = 0; i < N; i++) { re[i] = inR[(end - N + 1 + i + N * 2) % N] * WIN[i]; im[i] = 0; }
      fft(re, im, false);
      for (let k = 0; k <= N / 2; k++) {
        const m = Math.hypot(re[k], im[k]);
        sm[k] = noise[k] < 0 ? m : sm[k] * 0.9 + m * 0.1;           // module lissé : son minimum ≈ niveau moyen du bruit
        noise[k] = noise[k] < 0 ? m : sm[k] < noise[k] ? sm[k] : noise[k] * 1.002;
        const g = Math.max(floor, 1 - (strength * noise[k]) / (m + 1e-12));
        gs[k] = g < gs[k] ? g : gs[k] + (g - gs[k]) * 0.3; // lissage : moins de « bruit musical »
        re[k] *= gs[k]; im[k] *= gs[k];
        if (k > 0 && k < N / 2) { re[N - k] = re[k]; im[N - k] = -im[k]; }
      }
      fft(re, im, true);
      for (let i = 0; i < N; i++) outR[(end - N + 1 + i + N * 2) % N] += (re[i] / N) * WIN[i] * (2 / 3);
    };
    return (x, y) => {
      for (let i = 0; i < x.length; i++) {
        const k = c % N;
        inR[k] = x[i]; c++;
        if (c % HOP === 0) frame(k);
        const nk = (k + 1) % N;
        y[i] = outR[nk]; outR[nk] = 0;
      }
    };
  });
  return { input: sp, output: sp };
}
