/**
 * dsp.js — Effets audio du module : `create(ctx, valeurs, info)` renvoie { input, output, latency? } et sert
 * à l'identique en lecture (AudioContext) et à l'export (OfflineAudioContext). Les paramètres continus suivent
 * leurs images clés (info.automate). Les effets dépendants du signal (porte, de-esser, hauteur, réduction de
 * bruit) tournent en AudioWorklet (./worklet.js), Firefox compris ; leur latence algorithmique est déclarée.
 */
export const dB = (x) => 10 ** (x / 20);
const fromDb = (x) => dB(x);
const ms = (x) => x / 1000;

const node = (ctx) => ctx.createGain();

/** Mélange sec / traité automatisé : `wetIn` → … → `wetOut`. */
function wetDry(ctx, info, wetIn, wetOut) {
  const input = node(ctx), output = node(ctx), dry = node(ctx), wet = node(ctx);
  info.automate(dry.gain, 'mix', (m) => 1 - m); info.automate(wet.gain, 'mix');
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

/** Vrai si le paramètre a des images clés (le nœud doit alors exister même à sa valeur neutre). */
const keyed = (info, key) => !!info.fx?.keyframes?.[key]?.length;

/** Nœud AudioWorklet stéréo `name` ; paramètres automatisés. Worklet indisponible : effet contourné, signalé. */
function worklet(ctx, info, name, keys) {
  let w;
  try { w = new AudioWorkletNode(ctx, name, { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2], channelCount: 2, channelCountMode: 'explicit' }); }
  catch (err) { console.warn(`[audio] ${name} indisponible, effet contourné`, err); const g = node(ctx); return { input: g, output: g }; }
  for (const k of keys) info.automate(w.parameters.get(k), k);
  return { input: w, output: w };
}

/* ---------- Gain, phase ---------- */
export function gainFx(ctx, v, info) {
  const g = ctx.createGain();
  info.automate(g.gain, 'gain', (x) => dB(x) * (v.invert ? -1 : 1));
  return { input: g, output: g };
}

/* ---------- Égaliseur ---------- */
export function eqFx(ctx, v, info) {
  const f = (type, freqKey, freq, gainKey, qKey) => {
    const b = ctx.createBiquadFilter(); b.type = type; b.Q.value = 0.707;
    if (freqKey) info.automate(b.frequency, freqKey); else b.frequency.value = freq;
    if (gainKey) info.automate(b.gain, gainKey);
    if (qKey) info.automate(b.Q, qKey);
    return b;
  };
  const on = (key, neutral) => v[key] !== neutral || keyed(info, key);
  const list = [];
  if (on('hp', 20)) list.push(f('highpass', 'hp'));
  if (on('lp', 20000)) list.push(f('lowpass', 'lp'));
  if (on('lowGain', 0)) list.push(f('lowshelf', null, 120, 'lowGain'));
  if (on('midGain', 0)) list.push(f('peaking', 'midFreq', 0, 'midGain', 'midQ'));
  if (on('hmidGain', 0)) list.push(f('peaking', 'hmidFreq', 0, 'hmidGain', 'hmidQ'));
  if (on('highGain', 0)) list.push(f('highshelf', null, 8000, 'highGain'));
  if (!list.length) list.push(node(ctx));
  return chain(ctx, list);
}

/* ---------- Dynamique ---------- */
export function compressorFx(ctx, v, info) {
  const c = ctx.createDynamicsCompressor();
  info.automate(c.threshold, 'threshold'); info.automate(c.knee, 'knee'); info.automate(c.ratio, 'ratio');
  info.automate(c.attack, 'attack', ms); info.automate(c.release, 'release', ms);
  const mk = node(ctx); info.automate(mk.gain, 'makeup', fromDb);
  return chain(ctx, [c, mk]);
}

export function limiterFx(ctx, v, info) {
  const c = ctx.createDynamicsCompressor();
  c.knee.value = 0; c.ratio.value = 20; c.attack.value = 0.001;
  info.automate(c.threshold, 'ceiling'); info.automate(c.release, 'release', ms);
  // Écrêtage de sécurité au plafond le plus haut des images clés (la courbe d'un WaveShaper n'est pas automatisable).
  const top = Math.max(v.ceiling, ...(info.fx?.keyframes?.ceiling || []).map((k) => k.v));
  const ws = ctx.createWaveShaper(), lim = dB(top), n = 2049;
  ws.curve = Float32Array.from({ length: n }, (_, i) => Math.max(-lim, Math.min(lim, (i / (n - 1)) * 2 - 1)));
  return chain(ctx, [c, ws]);
}

export const gateFx = (ctx, v, info) => worklet(ctx, info, 'audio-gate', ['threshold', 'floor', 'attack', 'release']);
export const deesserFx = (ctx, v, info) => worklet(ctx, info, 'audio-deesser', ['freq', 'threshold', 'reduction']);

/* ---------- Espace et modulation ---------- */
export function reverbFx(ctx, v, info) {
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
  return wetDry(ctx, info, conv, conv);
}

export function delayFx(ctx, v, info) {
  const d = ctx.createDelay(2); info.automate(d.delayTime, 'time', ms);
  const fb = node(ctx); info.automate(fb.gain, 'feedback', (x) => Math.min(0.95, x));
  const tone = ctx.createBiquadFilter(); tone.type = 'lowpass'; info.automate(tone.frequency, 'tone');
  d.connect(tone).connect(fb).connect(d);
  return wetDry(ctx, info, d, tone);
}

function modFx(ctx, v, info, baseMs) {
  const d = ctx.createDelay(0.1); d.delayTime.value = baseMs / 1000;
  const lfo = ctx.createOscillator(); info.automate(lfo.frequency, 'rate');
  const depth = node(ctx); info.automate(depth.gain, 'depth', ms);
  lfo.connect(depth).connect(d.delayTime); lfo.start();
  const fb = node(ctx); info.automate(fb.gain, 'feedback'); d.connect(fb).connect(d);
  return wetDry(ctx, info, d, d);
}
export const chorusFx = (ctx, v, info) => modFx(ctx, v, info, 20);
export const flangerFx = (ctx, v, info) => modFx(ctx, v, info, 3);

export function distortionFx(ctx, v, info) {
  const ws = ctx.createWaveShaper(), n = 2048, k = 1 + v.drive * 40;
  ws.curve = Float32Array.from({ length: n }, (_, i) => Math.tanh(((i / (n - 1)) * 2 - 1) * k) / Math.tanh(k));
  ws.oversample = '4x';
  const tone = ctx.createBiquadFilter(); tone.type = 'lowpass'; info.automate(tone.frequency, 'tone');
  ws.connect(tone);
  const lvl = node(ctx); info.automate(lvl.gain, 'level', fromDb); tone.connect(lvl);
  return wetDry(ctx, info, ws, lvl);
}

/* ---------- Hauteur (étirement temporel : « Garder la hauteur ») ---------- */
export function pitchFx(ctx, v, info) {
  if (Math.abs(v.semitones) < 0.001 && !keyed(info, 'semitones')) { const g = node(ctx); return { input: g, output: g }; }
  // Retard des grains entre 0 et 60 ms : 30 ms en moyenne, compensés.
  const w = worklet(ctx, info, 'audio-pitch', ['semitones']);
  return { ...w, latency: w.input.parameters ? Math.floor(ctx.sampleRate * 0.06) / 2 / ctx.sampleRate : 0 };
}

/* ---------- Réduction de bruit spectrale ---------- */
export function denoiseFx(ctx, v, info) {
  const w = worklet(ctx, info, 'audio-denoise', ['reduction', 'sensitivity']);
  return { ...w, latency: w.input.parameters ? 1023 / ctx.sampleRate : 0 };
}
