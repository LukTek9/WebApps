/**
 * worklet.js — Processeurs AudioWorklet du module audio (porte de bruit, de-esser, hauteur, réduction de bruit).
 * Chargé par api.audioWorklet avant tout mixage : même calcul en lecture et à l'export (OfflineAudioContext,
 * Firefox compris). Paramètres en k-rate (une valeur par bloc de 128 échantillons) : images clés via info.automate.
 */
const dB = (x) => 10 ** (x / 20);
const p = (name, defaultValue, minValue, maxValue) => ({ name, defaultValue, minValue, maxValue, automationRate: 'k-rate' });

/** Base : deux canaux, entrée absente = silence (la queue des effets continue de sortir). */
class Stereo extends AudioWorkletProcessor {
  constructor() { super(); this.zero = new Float32Array(128); }
  process(inputs, outputs, params) {
    const inp = inputs[0], out = outputs[0];
    if (this.zero.length < out[0].length) this.zero = new Float32Array(out[0].length);
    const x = [inp[0] || this.zero, inp[1] || inp[0] || this.zero];
    this.block(x, out, (k) => params[k][0]);
    return true;
  }
}

/* ---------- Porte de bruit : enveloppe crête stéréo, attaque / relâchement exponentiels ---------- */
registerProcessor('audio-gate', class extends Stereo {
  static get parameterDescriptors() { return [p('threshold', -50, -100, 0), p('floor', -60, -120, 0), p('attack', 2, 0.01, 1000), p('release', 120, 1, 5000)]; }
  constructor() { super(); this.env = 0; this.g = 0; }
  block([a, b], [oa, ob], v) {
    const thr = dB(v('threshold')), floor = dB(v('floor'));
    const ca = Math.exp(-1 / (sampleRate * Math.max(0.0001, v('attack') / 1000))), cr = Math.exp(-1 / (sampleRate * Math.max(0.001, v('release') / 1000)));
    let { env, g } = this;
    for (let i = 0; i < oa.length; i++) {
      const lv = Math.max(Math.abs(a[i]), Math.abs(b[i]));
      env = lv > env ? lv : env * 0.9995; // maintien court de l'enveloppe
      const target = env > thr ? 1 : floor;
      g = target > g ? target + (g - target) * ca : target + (g - target) * cr;
      oa[i] = a[i] * g; if (ob) ob[i] = b[i] * g;
    }
    this.env = env; this.g = g;
  }
});

/* ---------- De-esser : bande au-dessus de `freq` (passe-haut à une pôle) atténuée au-delà du seuil ---------- */
registerProcessor('audio-deesser', class extends Stereo {
  static get parameterDescriptors() { return [p('freq', 6000, 1000, 20000), p('threshold', -30, -100, 0), p('reduction', 8, 0, 60)]; }
  constructor() { super(); this.st = [{ lp: 0, env: 0 }, { lp: 0, env: 0 }]; }
  block(x, out, v) {
    const thr = dB(v('threshold')), minG = dB(-v('reduction')), k = Math.exp((-2 * Math.PI * v('freq')) / sampleRate);
    for (let c = 0; c < out.length; c++) {
      const s = this.st[c] || (this.st[c] = { lp: 0, env: 0 }), xi = x[c] || x[0], y = out[c];
      let { lp, env } = s;
      for (let i = 0; i < y.length; i++) {
        lp = (1 - k) * xi[i] + k * lp;
        const hi = xi[i] - lp, a = Math.abs(hi);
        env = a > env ? env + (a - env) * 0.3 : env * 0.998;
        const g = env > thr ? Math.max(minG, thr / env) : 1;
        y[i] = xi[i] - hi * (1 - g);
      }
      s.lp = lp; s.env = env;
    }
  }
});

/* ---------- Hauteur : deux grains en fondu sur une ligne à retard (retard moyen W/2) ---------- */
registerProcessor('audio-pitch', class extends Stereo {
  static get parameterDescriptors() { return [p('semitones', 0, -24, 24)]; }
  constructor() {
    super();
    this.W = Math.floor(sampleRate * 0.06);
    this.st = [0, 1].map(() => ({ ring: new Float32Array(this.W * 2 + 4), w: 0, ph: 0 }));
  }
  block(x, out, v) {
    const W = this.W, step = (1 - 2 ** (v('semitones') / 12)) / W;
    for (let c = 0; c < out.length; c++) {
      const s = this.st[c] || this.st[0], xi = x[c] || x[0], y = out[c], { ring } = s, L = ring.length;
      let { w, ph } = s;
      for (let i = 0; i < y.length; i++) {
        ring[w] = xi[i];
        let o = 0;
        for (let t = 0; t < 2; t++) {
          const q = (ph + t * 0.5) % 1, r = w - q * W, i0 = Math.floor(r), f = r - i0;
          o += (ring[((i0 % L) + L) % L] * (1 - f) + ring[(((i0 + 1) % L) + L) % L] * f) * Math.sin(Math.PI * q) ** 2;
        }
        y[i] = o;
        w = (w + 1) % L;
        ph = (ph + step + 1) % 1;
      }
      s.w = w; s.ph = ph;
    }
  }
});

/* ---------- Réduction de bruit spectrale (STFT 1024 / 256, bruit estimé par minimum glissant) ---------- */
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
function denoiser() {
  const inR = new Float32Array(N), outR = new Float32Array(N), re = new Float32Array(N), im = new Float32Array(N);
  const noise = new Float32Array(N / 2 + 1).fill(-1), sm = new Float32Array(N / 2 + 1), gs = new Float32Array(N / 2 + 1).fill(1);
  let c = 0;
  const frame = (end, floor, strength) => {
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
  // Sortie = entrée reconstruite N − 1 échantillons plus tôt (latence déclarée par l'effet).
  return (x, y, floor, strength) => {
    for (let i = 0; i < y.length; i++) {
      const k = c % N;
      inR[k] = x[i]; c++;
      if (c % HOP === 0) frame(k, floor, strength);
      const nk = (k + 1) % N;
      y[i] = outR[nk]; outR[nk] = 0;
    }
  };
}
registerProcessor('audio-denoise', class extends Stereo {
  static get parameterDescriptors() { return [p('reduction', 18, 0, 60), p('sensitivity', 1.8, 0, 10)]; }
  constructor() { super(); this.st = [denoiser(), denoiser()]; }
  block(x, out, v) {
    const floor = dB(-v('reduction')), strength = v('sensitivity');
    for (let c = 0; c < out.length; c++) (this.st[c] || this.st[0])(x[c] || x[0], out[c], floor, strength);
  }
});
