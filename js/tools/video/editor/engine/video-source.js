/**
 * video-source.js — Fournit l'image exacte d'une vidéo à un instant donné via WebCodecs (VideoDecoder).
 *
 * - Lecture vers l'avant : le décodeur reste ouvert, quelques échantillons d'avance sont envoyés.
 * - Saut arrière ou lointain : reset puis décodage depuis l'image clé précédente.
 * - Les VideoFrame sont rares (pool matériel limité) : petit tampon, fermeture systématique.
 * getFrame(t) renvoie un clone que l'appelant DOIT fermer (frame.close()).
 */
import { BlobReader } from './reader.js';

const MAX_BUFFER = 6;   // images décodées gardées
const LOOKAHEAD = 3;    // échantillons envoyés en avance (réordonnancement H.264, lecture fluide)

const decoderConfig = (track) => ({
  codec: track.codec,
  codedWidth: track.width,
  codedHeight: track.height,
  optimizeForLatency: true,
  ...(track.description ? { description: track.description } : {}),
});

/** Le navigateur sait-il décoder cette piste avec WebCodecs ? */
export async function canDecode(track) {
  if (typeof VideoDecoder === 'undefined') return false;
  return !!(await VideoDecoder.isConfigSupported(decoderConfig(track)).catch(() => null))?.supported;
}

export class VideoSource {
  constructor(blob, track) {
    this.reader = new BlobReader(blob);
    this.track = track;
    this.decodeOrder = track.samples;                               // ordre du fichier = ordre de décodage
    this.decodeOrder.forEach((s, i) => { s.di = i; });
    this.byPts = [...track.samples].sort((a, b) => a.pts - b.pts);   // ordre de présentation
    this.config = decoderConfig(track);
    this.buffer = [];
    this.maxBuffer = MAX_BUFFER;                                    // relevé par le compositeur (images voisines)
    this.decoder = null;
    this.cursor = 0;
    this.needKey = true;
    this.lastOut = -Infinity;
    this.waiter = null;
    this.chain = Promise.resolve();
    this.error = null;
  }

  async init() {
    if (typeof VideoDecoder === 'undefined') throw new Error('WebCodecs indisponible dans ce navigateur.');
    if (!this.byPts.length) throw new Error('Aucune image vidéo dans ce fichier.');
    if (!(await canDecode(this.track))) throw new Error(`Codec vidéo non pris en charge par ce navigateur (${this.track.codec}).`);
    return this;
  }

  get frameDuration() { return (this.byPts[1]?.pts - this.byPts[0].pts || this.byPts[0].dur || 33333) / 1e6; }
  get startTime() { return this.byPts[0].pts / 1e6; }

  /** Échantillon (ordre de présentation) affiché à l'instant t (secondes). */
  sampleAt(t) {
    const us = t * 1e6 + 1;
    const a = this.byPts;
    let lo = 0, hi = a.length - 1;
    if (us <= a[0].pts) return a[0];
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (a[m].pts <= us) lo = m; else hi = m - 1; }
    return a[lo];
  }

  /** Image à l'instant t (clone à fermer). Appels sérialisés. */
  getFrame(t) {
    const run = this.chain.then(() => this.#get(this.sampleAt(t)));
    this.chain = run.catch(() => {});
    return run;
  }

  #open() {
    try { this.decoder?.close(); } catch { /* déjà fermé */ }
    this.error = null;
    this.decoder = new VideoDecoder({
      output: (f) => this.#onFrame(f),
      error: (e) => { this.error = e; this.needKey = true; this.#wake(); },
    });
    this.decoder.configure(this.config);
  }

  #onFrame(f) {
    this.lastOut = Math.max(this.lastOut, f.timestamp);
    this.buffer.push(f);
    this.buffer.sort((a, b) => a.timestamp - b.timestamp);
    while (this.buffer.length > this.maxBuffer) {
      // Écarte l'image la plus éloignée de la cible courante.
      const target = this.target ?? f.timestamp;
      let worst = 0;
      for (let i = 1; i < this.buffer.length; i++) if (Math.abs(this.buffer[i].timestamp - target) > Math.abs(this.buffer[worst].timestamp - target)) worst = i;
      this.buffer.splice(worst, 1)[0].close();
    }
    this.#wake();
  }

  #wake() { const w = this.waiter; this.waiter = null; w?.(); }
  #waitOutput(ms) {
    return new Promise((resolve) => {
      const t = setTimeout(() => { this.waiter = null; resolve(false); }, ms);
      this.waiter = () => { clearTimeout(t); resolve(true); };
    });
  }

  #reset(fromDi) {
    for (const f of this.buffer) f.close();
    this.buffer = [];
    if (!this.decoder || this.decoder.state === 'closed') this.#open();
    else { this.decoder.reset(); this.decoder.configure(this.config); }
    let k = fromDi;
    while (k > 0 && !this.decodeOrder[k].key) k--;
    this.cursor = k;
    this.needKey = false;
    this.lastOut = -Infinity;
  }

  async #feed() {
    const s = this.decodeOrder[this.cursor++];
    const data = await this.reader.read(s.offset, s.size);
    this.decoder.decode(new EncodedVideoChunk({ type: s.key ? 'key' : 'delta', timestamp: s.pts, duration: s.dur, data }));
  }

  async #get(s) {
    this.target = s.pts;
    const hit = () => this.buffer.find((f) => f.timestamp === s.pts);
    let f = hit();
    if (f) return f.clone();
    const keyDi = (() => { let k = s.di; while (k > 0 && !this.decodeOrder[k].key) k--; return k; })();
    const passed = s.di < this.cursor && s.pts <= this.lastOut;
    if (this.needKey || this.error || !this.decoder || this.decoder.state !== 'configured' || passed || keyDi > this.cursor) this.#reset(s.di);
    const last = this.decodeOrder.length - 1;
    for (let guard = 0; guard < 2000; guard++) {
      f = hit();
      if (f) return f.clone();
      if (this.error) throw new Error(`Décodage vidéo impossible : ${this.error.message || this.error}`);
      if (this.cursor <= last && this.cursor <= s.di + LOOKAHEAD && this.decoder.decodeQueueSize < 8) { await this.#feed(); continue; }
      if (await this.#waitOutput(this.cursor > s.di ? 120 : 30)) continue;
      if (this.decoder.decodeQueueSize > 0) continue;
      if (this.cursor <= last && this.cursor <= s.di + 16) { await this.#feed(); continue; } // réordonnancement profond
      // Rien ne sort : on vide le décodeur (il exigera ensuite une image clé).
      await this.decoder.flush().catch(() => {});
      this.needKey = true;
      f = hit();
      if (f) return f.clone();
      const before = this.buffer.filter((x) => x.timestamp <= s.pts).at(-1) || this.buffer[0];
      return before ? before.clone() : null;
    }
    return null;
  }

  close() {
    for (const f of this.buffer) f.close();
    this.buffer = [];
    try { this.decoder?.close(); } catch { /* déjà fermé */ }
    this.decoder = null;
  }
}
