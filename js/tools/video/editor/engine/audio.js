/**
 * audio.js — Mixage WebAudio des pistes audio : lecture en direct (AudioContext) et rendu hors ligne
 * (OfflineAudioContext) pour l'export. Le même graphe sert aux deux : ce qu'on entend = ce qu'on exporte.
 */
import { clipEnd, paramValue } from '../core/project.js';
import { Registry } from '../core/registry.js';

/**
 * Programme les clips audio de [from, to) dans `ctx` à partir de `when` (temps du contexte).
 * Renvoie les nœuds sources (pour les arrêter).
 */
export function scheduleMix(ctx, dest, project, pool, registry, from, to, when, rate = 1) {
  const nodes = [];
  for (const tr of project.tracks) {
    if (tr.kind !== 'audio' || tr.muted) continue;
    for (const c of project.clips) {
      if (c.trackId !== tr.id || !c.enabled || !c.mediaId) continue;
      const buf = pool.get(c.mediaId)?.audio;
      if (!buf) continue;
      const end = Math.min(clipEnd(c), to);
      if (end <= from || c.start >= to) continue;
      const t0 = Math.max(c.start, from);
      const offset = c.in + (t0 - c.start) * c.speed;
      if (offset >= buf.duration) continue;
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.playbackRate.value = c.speed * rate;
      // Volume (+ images clés), en temps du contexte.
      const gain = ctx.createGain();
      const at = (tl) => when + (tl - from) / rate;
      const kf = c.audio?.keyframes?.volume;
      gain.gain.setValueAtTime(paramValue(c.audio, 'volume', t0 - c.start) ?? 1, at(t0));
      if (kf?.length) for (const k of kf) { const tl = c.start + k.t; if (tl > t0 && tl < end) gain.gain.linearRampToValueAtTime(k.v, at(tl)); }
      // Effets audio empilés (modules).
      let head = src;
      for (const fx of c.audioEffects || []) {
        const def = fx.enabled !== false && registry.audioEffects.get(fx.type);
        if (!def) continue;
        const node = def.create(ctx, { ...Registry.defaults(def), ...fx.params });
        head.connect(node.input);
        head = node.output;
      }
      head.connect(gain).connect(dest);
      src.start(at(t0), offset, (end - t0) * c.speed);
      nodes.push(src);
    }
  }
  return nodes;
}

/** Lecture en direct. L'horloge de l'AudioContext sert d'horloge maîtresse de la lecture. */
export class AudioPlayer {
  constructor(env) { this.env = env; this.ctx = null; this.nodes = []; }
  ensure(sampleRate) {
    if (!this.ctx || this.ctx.state === 'closed') this.ctx = new AudioContext({ sampleRate, latencyHint: 'interactive' });
    if (this.ctx.state === 'suspended') this.ctx.resume();
    return this.ctx;
  }
  /** Démarre au temps timeline `from` ; renvoie le temps contexte de départ. */
  start(project, from, rate = 1) {
    this.stop();
    const ctx = this.ensure(project.settings.sampleRate);
    const when = ctx.currentTime + 0.05;
    if (rate > 0) this.nodes = scheduleMix(ctx, ctx.destination, project, this.env.pool, this.env.registry, from, Infinity, when, rate);
    return when;
  }
  stop() {
    for (const n of this.nodes) { try { n.stop(); n.disconnect(); } catch { /* déjà arrêté */ } }
    this.nodes = [];
  }
  get now() { return this.ctx ? this.ctx.currentTime : performance.now() / 1000; }
  close() { this.stop(); this.ctx?.close().catch(() => {}); this.ctx = null; }
}

/** Mixage hors ligne de [from, to) → AudioBuffer stéréo. */
export async function renderMix(project, pool, registry, from, to, sampleRate = project.settings.sampleRate) {
  const len = Math.max(1, Math.ceil((to - from) * sampleRate));
  const ctx = new OfflineAudioContext(2, len, sampleRate);
  scheduleMix(ctx, ctx.destination, project, pool, registry, from, to, 0, 1);
  return ctx.startRendering();
}
