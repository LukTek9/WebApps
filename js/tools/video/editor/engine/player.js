/**
 * player.js — Transport (lecture, pause, J/K/L, saut image par image) et boucle d'aperçu.
 * Horloge : AudioContext en lecture avant (synchro audio/vidéo), performance.now() en arrière.
 * L'aperçu suit requestAnimationFrame : plafonné à la fréquence de l'écran.
 */
import { timelineDuration } from '../core/project.js';

export class Player {
  constructor(editor) {
    this.ed = editor;
    this.playing = false;
    this.rate = 0;
    this.raf = 0;
    this.rendering = false;
    this.pending = null;
    this.stats = { frames: 0, since: 0, fps: 0, slow: false };
  }

  /** Demande un rendu de l'aperçu à t (fusionne les demandes pendant un rendu en cours). */
  requestRender(t = this.ed.time) {
    this.pending = t;
    if (this.rendering) return this.idle;
    this.rendering = true;
    this.idle = (async () => {
      while (this.pending != null) {
        const at = this.pending;
        this.pending = null;
        try { await this.ed.renderPreview(at); } catch (err) { console.error('[montage] rendu', err); }
        this.stats.frames++;
      }
      this.rendering = false;
    })();
    return this.idle;
  }

  play(rate = 1) {
    const ed = this.ed;
    const end = timelineDuration(ed.project);
    if (rate > 0 && ed.time >= end - 1e-3) ed.seek(0);
    this.stop(false);
    this.playing = true;
    this.rate = rate;
    this.origin = ed.time;
    this.clockStart = this.ed.audio.start(ed.project, ed.time, rate);
    this.useAudioClock = rate > 0;
    this.perfStart = performance.now();
    this.stats = { frames: 0, since: performance.now(), fps: 0, slow: false };
    const loop = () => {
      if (!this.playing) return;
      // Horloge audio seulement si le contexte tourne vraiment (sans sortie audio, il reste suspendu).
      const perfElapsed = (performance.now() - this.perfStart) / 1000;
      if (this.useAudioClock && perfElapsed > 0.25 && (this.ed.audio.ctx?.state !== 'running' || this.ed.audio.now <= this.clockStart)) {
        this.useAudioClock = false;
        this.perfStart = performance.now() - perfElapsed * 1000;
      }
      const elapsed = this.useAudioClock ? Math.max(0, this.ed.audio.now - this.clockStart) : perfElapsed;
      let t = this.origin + elapsed * this.rate;
      const stopAt = timelineDuration(ed.project);
      if ((this.rate > 0 && t >= stopAt) || (this.rate < 0 && t <= 0)) { t = Math.min(Math.max(0, t), stopAt); this.ed.setTime(t); this.pause(); return; }
      this.ed.setTime(t, { fromPlayer: true });
      this.requestRender(t);
      this.#measure();
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
    ed.emit('play', { playing: true, rate });
  }

  /** Fréquence d'aperçu effective : avertit si la machine ne suit pas le projet. */
  #measure() {
    const now = performance.now(), dt = now - this.stats.since;
    if (dt < 1000) return;
    const fps = (this.stats.frames * 1000) / dt;
    const want = Math.min(this.ed.project.settings.fps * Math.abs(this.rate), this.ed.screenHz || 60);
    this.stats = { frames: 0, since: now, fps, slow: fps < want * 0.8 };
    this.ed.emit('perf', this.stats);
  }

  stop(emit = true) {
    cancelAnimationFrame(this.raf);
    this.ed.audio.stop();
    const was = this.playing;
    this.playing = false;
    this.rate = 0;
    if (emit && was) this.ed.emit('play', { playing: false, rate: 0 });
  }

  pause() { this.stop(true); this.requestRender(); }
  toggle() { if (this.playing) this.pause(); else this.play(1); }

  /** L : avant (×1, ×2, ×4…) ; J : arrière ; K : pause. */
  shuttle(dir) {
    if (dir === 0) return this.pause();
    const r = this.playing && Math.sign(this.rate) === dir ? Math.min(8, Math.abs(this.rate) * 2) * dir : dir;
    this.play(r);
  }
}

/** Fréquence de rafraîchissement de l'écran, mesurée sur quelques images. */
export function measureScreenHz() {
  return new Promise((resolve) => {
    const ts = [];
    const step = (t) => { ts.push(t); if (ts.length < 12) requestAnimationFrame(step); else resolve(Math.round(1000 / ((ts.at(-1) - ts[1]) / (ts.length - 2)))); };
    requestAnimationFrame(step);
    setTimeout(() => resolve(60), 1000);
  });
}
