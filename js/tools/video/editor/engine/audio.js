/**
 * audio.js — Mixage WebAudio des pistes audio : lecture en direct (AudioContext) et rendu hors ligne
 * (OfflineAudioContext) pour l'export. Le même graphe sert aux deux : ce qu'on entend = ce qu'on exporte.
 *
 * Graphe : clip (source → effets du clip → volume du clip) → voie de la piste (volume, panoramique, automation)
 * → sous-groupe éventuel → master (volume, limiteur) → sortie. Tous les réglages par défaut sont neutres :
 * un projet sans réglage de mixage sonne exactement comme avant.
 *
 * Données (optionnelles) : track.mix = { params: { volume, pan }, keyframes } (t = temps timeline), track.solo,
 * track.bus (id d'un sous-groupe) ; project.mix = { master: { params: { volume }, keyframes }, limiter: { enabled,
 * threshold (dBFS), release (s) }, buses: [{ id, name, muted?, mix }] }.
 */
import { clipEnd, paramValue, paramValues } from '../core/project.js';
import { Registry } from '../core/registry.js';

/**
 * Programme l'automation d'un paramètre enregistré (rec.params / rec.keyframes, temps relatifs à `origin`) sur
 * l'AudioParam entre les temps timeline t0 et t1. `map` (facultatif) convertit la valeur (dB → gain…) : la courbe
 * est alors échantillonnée toutes les 10 ms. Une image clé posée pile à t1 (fin du clip) est jouée.
 */
export function automate(param, rec, key, def, t0, t1, at, map = null, origin = 0) {
  const val = (tl) => paramValue(rec, key, tl - origin) ?? def;
  const conv = map || ((v) => v);
  param.setValueAtTime(conv(val(t0)), at(t0));
  const kf = rec?.keyframes?.[key];
  if (!kf?.length) return;
  let prev = t0;
  const rampTo = (tb) => {
    if (map) for (let x = prev + 0.01; x < tb - 1e-4; x += 0.01) param.linearRampToValueAtTime(conv(val(x)), at(x));
    param.linearRampToValueAtTime(conv(val(tb)), at(tb));
    prev = tb;
  };
  for (const k of kf) { const tl = origin + k.t; if (tl > t0 && tl <= t1 + 1e-9) rampTo(tl); }
  if (Number.isFinite(t1) && kf.some((k) => origin + k.t > t1)) rampTo(t1);
}

/** Limiteur : compresseur à pente forte, gain de compensation automatique de WebAudio retiré (plafond ≈ seuil). */
function limiter(ctx, lim, graph) {
  const comp = ctx.createDynamicsCompressor();
  const thr = Math.min(0, Number(lim.threshold ?? -1)), ratio = 20;
  comp.threshold.value = thr;
  comp.knee.value = 0;
  comp.ratio.value = ratio;
  comp.attack.value = 0.001;
  comp.release.value = Math.max(0.01, Number(lim.release ?? 0.1));
  // Spécification WebAudio : gain de compensation = (1 / courbe(1))^0,6, appliqué en interne → on l'annule.
  const curve1 = 10 ** ((thr + (0 - thr) / ratio) / 20);
  const undo = ctx.createGain();
  undo.gain.value = curve1 ** 0.6;
  comp.connect(undo);
  graph.push(comp, undo);
  return { input: comp, output: undo };
}

/** Voie (volume + panoramique automatisés, en temps timeline) vers `dest` ; panoramique seulement s'il sert. */
function strip(ctx, rec, dest, from, to, at, graph, meter) {
  const gain = ctx.createGain();
  automate(gain.gain, rec, 'volume', 1, from, to, at);
  graph.push(gain);
  let out = gain;
  if (rec && (Number(rec.params?.pan) || rec.keyframes?.pan?.length)) {
    const pan = ctx.createStereoPanner();
    automate(pan.pan, rec, 'pan', 0, from, to, at);
    gain.connect(pan);
    graph.push(pan);
    out = pan;
  }
  out.connect(dest);
  if (meter) { const a = ctx.createAnalyser(); a.fftSize = 2048; out.connect(a); graph.push(a); meter(a); }
  return gain;
}

/**
 * Programme les clips audio de [from, to) dans `ctx` à partir de `when` (temps du contexte).
 * Renvoie les nœuds sources (pour les arrêter) ; `nodes.graph` : les autres nœuds (à déconnecter).
 * meters (facultatif, lecture en direct) : Map remplie avec un AnalyserNode par piste et 'master'.
 */
export function scheduleMix(ctx, dest, project, pool, registry, from, to, when, rate = 1, meters = null) {
  const nodes = [], graph = [];
  nodes.graph = graph;
  const at = (tl) => when + (tl - from) / rate;
  const mix = project.mix || {};
  // Master : volume, limiteur.
  let out = dest;
  if (mix.limiter?.enabled) { const l = limiter(ctx, mix.limiter, graph); l.output.connect(dest); out = l.input; }
  const master = strip(ctx, mix.master, out, from, to, at, graph, meters && ((a) => meters.set('master', a)));
  const buses = new Map();
  for (const b of mix.buses || []) if (!b.muted && b.id) buses.set(b.id, strip(ctx, b.mix, master, from, to, at, graph, meters && ((a) => meters.set(b.id, a))));
  const audioTracks = project.tracks.filter((t) => t.kind === 'audio');
  const anySolo = audioTracks.some((t) => t.solo && !t.muted);
  for (const tr of audioTracks) {
    if (tr.muted || (anySolo && !tr.solo)) continue;
    let input = null; // voie de la piste, créée au premier clip
    for (const c of project.clips) {
      if (c.trackId !== tr.id || !c.enabled || !c.mediaId) continue;
      const buf = pool.get(c.mediaId)?.audio;
      if (!buf) continue;
      const end = Math.min(clipEnd(c), to);
      if (end <= from || c.start >= to) continue;
      const t0 = Math.max(c.start, from);
      let offset = c.in + (t0 - c.start) * c.speed;
      if (offset >= buf.duration) continue;
      input ||= strip(ctx, tr.mix, buses.get(tr.bus) || master, from, to, at, graph, meters && ((a) => meters.set(tr.id, a)));
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.playbackRate.value = c.speed * rate;
      // Volume du clip (+ images clés), en temps du contexte.
      const gain = ctx.createGain();
      automate(gain.gain, c.audio, 'volume', 1, t0, end, at, null, c.start);
      // Effets audio empilés (modules) : valeurs à t0, automation et temps fournis par `info`.
      let head = src, latency = 0;
      for (const fx of c.audioEffects || []) {
        const def = fx.enabled !== false && registry.audioEffects.get(fx.type);
        if (!def) continue;
        const defaults = Registry.defaults(def);
        const info = {
          clip: c, fx, rate, start: t0 - c.start, end: end - c.start,
          at: (local) => at(c.start + local),
          local: (ctxTime) => from + (ctxTime - when) * rate - c.start,
          value: (key, local) => paramValue(fx, key, local) ?? defaults[key],
          automate: (param, key, map) => automate(param, fx, key, defaults[key], t0, end, at, map, c.start),
        };
        const node = def.create(ctx, { ...defaults, ...paramValues(fx, t0 - c.start) }, info);
        head.connect(node.input);
        head = node.output;
        latency += Math.max(0, Number(node.latency) || 0);
      }
      head.connect(gain).connect(input);
      graph.push(gain);
      // Latence déclarée des effets (ScriptProcessor…) : la source part plus tôt d'autant.
      let startAt = at(t0) - latency, dur = (end - t0) * c.speed;
      const early = ctx.currentTime - startAt;
      if (early > 0) { offset += early * c.speed * rate; dur -= early * c.speed * rate; startAt = ctx.currentTime; }
      if (dur <= 0) continue;
      src.start(startAt, offset, dur);
      nodes.push(src);
    }
  }
  return nodes;
}

/** Charge les modules AudioWorklet du registre dans un contexte (une fois par contexte et par URL). */
const loadedWorklets = new WeakMap();
export function loadWorklets(ctx, registry) {
  const urls = registry?.audioWorklets || [];
  if (!ctx.audioWorklet) return Promise.resolve();
  let done = loadedWorklets.get(ctx);
  if (!done) loadedWorklets.set(ctx, (done = new Map()));
  return Promise.all(urls.map((u) => { if (!done.has(u)) done.set(u, ctx.audioWorklet.addModule(u)); return done.get(u); }));
}

/** Lecture en direct. L'horloge de l'AudioContext sert d'horloge maîtresse de la lecture. */
export class AudioPlayer {
  constructor(env) { this.env = env; this.ctx = null; this.nodes = []; this.meters = new Map(); this.token = null; }
  ensure(sampleRate) {
    if (!this.ctx || this.ctx.state === 'closed') this.ctx = new AudioContext({ sampleRate, latencyHint: 'interactive' });
    if (this.ctx.state === 'suspended') this.ctx.resume();
    return this.ctx;
  }
  /** Analyseur de crêtes d'une piste (id), d'un sous-groupe ou 'master' pendant la lecture, sinon null. */
  meter(id) { return this.meters.get(id) || null; }
  /** Démarre au temps timeline `from` ; renvoie le temps contexte de départ. */
  start(project, from, rate = 1) {
    this.stop();
    const ctx = this.ensure(project.settings.sampleRate);
    const when = ctx.currentTime + 0.05;
    if (rate <= 0) return when;
    const reg = this.env.registry, token = (this.token = {});
    const go = () => {
      if (this.token !== token) return;
      // Worklets chargés après `when` : on rattrape le retard (le son reste calé sur l'horloge).
      const late = Math.max(0, ctx.currentTime + 0.01 - when);
      this.meters = new Map();
      this.nodes = scheduleMix(ctx, ctx.destination, project, this.env.pool, reg, from + late * rate, Infinity, when + late, rate, this.meters);
    };
    if (reg?.audioWorklets?.length) loadWorklets(ctx, reg).then(go, (err) => { console.error('[montage] AudioWorklet', err); go(); });
    else go();
    return when;
  }
  stop() {
    this.token = null;
    for (const n of this.nodes) { try { n.stop(); } catch { /* déjà arrêté */ } try { n.disconnect(); } catch { /* déjà déconnecté */ } }
    for (const n of this.nodes.graph || []) { try { n.disconnect(); } catch { /* déjà déconnecté */ } }
    this.nodes = [];
    this.meters = new Map();
  }
  get now() { return this.ctx ? this.ctx.currentTime : performance.now() / 1000; }
  close() { this.stop(); this.ctx?.close().catch(() => {}); this.ctx = null; }
}

/** Mixage hors ligne de [from, to) → AudioBuffer stéréo. */
export async function renderMix(project, pool, registry, from, to, sampleRate = project.settings.sampleRate) {
  const len = Math.max(1, Math.ceil((to - from) * sampleRate));
  const ctx = new OfflineAudioContext(2, len, sampleRate);
  await loadWorklets(ctx, registry);
  scheduleMix(ctx, ctx.destination, project, pool, registry, from, to, 0, 1);
  return ctx.startRendering();
}
