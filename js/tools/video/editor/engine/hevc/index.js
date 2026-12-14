/**
 * hevc/index.js — Vidéos H.265 (HEVC) sur les navigateurs dont WebCodecs ne décode pas ce codec (Firefox…).
 *
 * - Décodeur : @hevcjs/core 1.9.2 (licence MIT), deux fichiers figés sur jsDelivr, téléchargés une seule fois
 *   après accord de l'utilisateur (nom + taille), vérifiés par SHA-256 puis gardés dans le Cache Storage
 *   (même cache que les modèles IA). Il tourne dans un Worker (worker.js), sans SharedArrayBuffer.
 * - Import : la vidéo est convertie en arrière-plan (file d'attente, annulable depuis le panneau Médias) en copie
 *   légère (720p max, H.264 ou VP9/VP8) pour un montage fluide ; la copie est gardée à côté de l'original
 *   (stockage local « <id>.proxy »). Page fermée pendant une conversion : elle reprend à l'ouverture du projet.
 * - Export : HevcSource relit l'original en pleine qualité.
 * Rien de tout cela n'est chargé quand le navigateur décode le H.265 lui-même.
 */
import { fmtBytes, abortError } from '../../core/util.js';
import { Mp4Muxer } from '../../export/mux-mp4.js';
import { WebmMuxer } from '../../export/mux-webm.js';
import * as store from '../../storage/persist.js';

const CACHE = 'vedit-models-v1';
const BASE = 'https://cdn.jsdelivr.net/npm/@hevcjs/core@1.9.2/dist/wasm/';

/** Décodeur vérifié le 13/12/2026 (npm @hevcjs/core 1.9.2, dépôt github.com/lid-labs/hevc.js, MIT). */
export const HEVC_DECODER = {
  name: '@hevcjs/core 1.9.2',
  files: [
    { url: `${BASE}hevc-decode.js`, size: 48170, sha256: '12401d76a5063082b9fd1e87ce1069c3ac73d45c2d4e434e32499755b19a99eb' },
    { url: `${BASE}hevc-decode.wasm`, size: 344949, sha256: '450601a71473125e772f01437877eb97abcb3a55332553e205f352f500208a1d' },
  ],
};

export const isHevc = (track) => /^(hvc1|hev1)\b/.test(track?.codec || '');
const even = (v) => Math.max(2, Math.round(v / 2) * 2);
/** Taille de la copie légère : petit côté ramené à 720 px au plus. */
export function proxySize(w, h) { const s = Math.min(1, 720 / Math.min(w, h)); return [even(w * s), even(h * s)]; }

async function verified(bufs) {
  const hex = async (b) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', b))].map((x) => x.toString(16).padStart(2, '0')).join('');
  for (let i = 0; i < bufs.length; i++) if (await hex(bufs[i]) !== HEVC_DECODER.files[i].sha256) return false;
  return true;
}

async function fetchDecoder(confirm) {
  const { files, name } = HEVC_DECODER;
  const cache = await caches.open(CACHE);
  const hits = await Promise.all(files.map((f) => cache.match(f.url)));
  if (hits.every(Boolean)) {
    const bufs = await Promise.all(hits.map((r) => r.arrayBuffer()));
    if (await verified(bufs)) return { js: bufs[0], wasm: bufs[1] };
    await Promise.all(files.map((f) => cache.delete(f.url)));
  }
  const size = files.reduce((n, f) => n + f.size, 0);
  const ok = confirm && await confirm({
    title: 'Télécharger le décodeur H.265 ?',
    body: `Ce navigateur ne lit pas cette vidéo (H.265). Décodeur ${name}, licence MIT, ${fmtBytes(size)}, gardé ensuite ici. La vidéo sera convertie en copie légère (720p) pour le montage.`,
    ok: 'Télécharger',
  });
  if (!ok) throw new Error('vidéo H.265 non importée (décodeur non téléchargé).');
  let bufs;
  try {
    bufs = await Promise.all(files.map(async (f) => {
      const res = await fetch(f.url);
      if (!res.ok) throw new Error(`erreur ${res.status}`);
      return res.arrayBuffer();
    }));
  } catch (err) {
    throw new Error(`téléchargement du décodeur H.265 impossible (${err.message || 'réseau'}).`);
  }
  if (!(await verified(bufs))) throw new Error('décodeur H.265 refusé : fichier différent de la version vérifiée.');
  await Promise.all(files.map((f, i) => cache.put(f.url, new Response(bufs[i], { headers: { 'content-type': 'application/octet-stream' } }))));
  return { js: bufs[0], wasm: bufs[1] };
}

let loading = null;
/** Octets du décodeur { js, wasm } : cache, sinon accord (confirm) puis téléchargement. */
export function loadDecoder(confirm) {
  loading ||= fetchDecoder(confirm).catch((err) => { loading = null; throw err; });
  return loading;
}

const spawn = () => new Worker(new URL('./worker.js', import.meta.url));
const initMsg = (file, track, bytes) => ({ type: 'init', js: bytes.js, wasm: bytes.wasm, file, samples: track.samples, description: track.description });

function eta(sec) {
  if (!Number.isFinite(sec)) return '';
  return sec < 60 ? ` · environ ${Math.max(1, Math.round(sec))} s restantes` : ` · environ ${Math.round(sec / 60)} min restantes`;
}

/** Convertit la piste H.265 en copie légère → Blob MP4 (H.264) ou WebM (VP9/VP8), vidéo seule. */
export function makeProxy(file, track, bytes, { signal, onProgress } = {}) {
  const [width, height] = proxySize(track.width, track.height);
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(abortError()); return; }
    const worker = spawn();
    let mux = null;
    const t0 = performance.now();
    const end = (fn, v) => { worker.terminate(); signal?.removeEventListener('abort', onAbort); fn(v); };
    const onAbort = () => end(reject, abortError());
    signal?.addEventListener('abort', onAbort);
    worker.onerror = (e) => { e.preventDefault(); end(reject, new Error(`conversion H.265 impossible (${e.message || 'décodeur'}).`)); };
    worker.onmessage = ({ data: m }) => {
      if (m.type === 'error') end(reject, new Error(`conversion H.265 impossible (${m.message}).`));
      else if (m.type === 'start') {
        mux = m.container === 'mp4' ? new Mp4Muxer({ video: { width, height } }) : new WebmMuxer({ video: { width, height, codec: m.codec === 'vp8' ? 'V_VP8' : 'V_VP9' } });
      } else if (m.type === 'chunk') {
        const chunk = new EncodedVideoChunk({ type: m.key ? 'key' : 'delta', timestamp: m.ts, duration: m.dur, data: m.data });
        mux.addVideoChunk(chunk, m.description ? { decoderConfig: { description: m.description } } : undefined);
      } else if (m.type === 'progress') {
        const p = m.done / m.total, el = (performance.now() - t0) / 1000;
        onProgress?.(p, `Image ${m.done} / ${m.total}${p > 0.02 ? eta((el / p) * (1 - p)) : ''}`);
      } else if (m.type === 'done') {
        try { end(resolve, mux.finalize()); } catch (err) { end(reject, err); }
      }
    };
    worker.postMessage(initMsg(file, track, bytes));
    worker.postMessage({ type: 'proxy', width, height });
  });
}

/** Copie légère déjà stockée (« <id>.proxy », écrite seulement une fois complète) ou null. */
export async function storedProxy(id) {
  const saved = await store.readMedia({ id: `${id}.proxy`, name: `${id}-proxy`, mime: '' }).catch(() => null);
  return saved?.size ? saved : null;
}

let queue = Promise.resolve();
/**
 * Conversion en arrière-plan de la copie légère d'un média H.265, sans bloquer l'interface.
 * File d'attente : une conversion à la fois (les autres « en attente »). État dans editor.conversions
 * (Map mediaId → { name, state: queued | running | cancelled | error, progress, msg, cancel() }),
 * événement « conversion » { id, state } à chaque changement (progression : au plus toutes les 100 ms).
 * Fin : copie stockée puis renvoyée (Blob) et état retiré ; annulation ou échec : rejet, état gardé pour l'interface.
 */
export function queueProxy(editor, id, file, track) {
  editor.conversions.get(id)?.cancel();
  const ctl = new AbortController();
  const st = { name: file.name, state: 'queued', progress: 0, msg: '', cancel: () => ctl.abort() };
  editor.conversions.set(id, st);
  const emit = () => { if (editor.conversions.get(id) === st) editor.emit('conversion', { id, state: st.state }); };
  emit();
  let last = 0;
  const run = queue.then(async () => {
    if (ctl.signal.aborted) throw abortError();
    st.state = 'running';
    emit();
    const bytes = await loadDecoder(editor.ui.confirm);
    const blob = await makeProxy(file, track, bytes, {
      signal: ctl.signal,
      onProgress: (p, msg) => {
        st.progress = p; st.msg = msg;
        const now = performance.now();
        if (now - last > 100 || p >= 1) { last = now; emit(); }
      },
    });
    await store.storeMedia(`${id}.proxy`, blob).catch(() => {}); // sinon : reconversion au prochain chargement
    return blob;
  });
  queue = run.catch(() => {});
  // Annulée en attente : rejet immédiat, sans attendre son tour dans la file.
  const aborted = new Promise((_, ko) => ctl.signal.addEventListener('abort', () => ko(abortError()), { once: true }));
  return Promise.race([run, aborted]).then((blob) => {
    if (editor.conversions.get(id) === st) editor.conversions.delete(id);
    return blob;
  }, (err) => {
    st.state = err?.name === 'AbortError' ? 'cancelled' : 'error';
    st.msg = st.state === 'error' ? err.message || String(err) : '';
    emit();
    throw err;
  });
}

const COLOR = (h) => ({ primaries: h >= 720 ? 'bt709' : 'smpte170m', transfer: 'bt709', matrix: h >= 720 ? 'bt709' : 'smpte170m', fullRange: false });

/**
 * Source pleine résolution d'une vidéo H.265 (décodage WASM), même interface que VideoSource :
 * getFrame(t) → VideoFrame à fermer, startTime, frameDuration, close(). Sert à l'export.
 */
export class HevcSource {
  constructor(file, track, confirm) {
    this.file = file;
    this.track = track;
    this.confirm = confirm;
    this.pts = track.samples.map((s) => s.pts).sort((a, b) => a - b);
    this.chain = Promise.resolve();
    this.waiting = new Map();
    this.seq = 0;
  }

  get startTime() { return this.pts[0] / 1e6; }
  get frameDuration() { return ((this.pts[1] - this.pts[0]) || 33333) / 1e6; }

  async init() {
    const bytes = await loadDecoder(this.confirm);
    this.worker = spawn();
    this.worker.onmessage = ({ data: m }) => { const w = this.waiting.get(m.id ?? 'init'); if (!w) return; this.waiting.delete(m.id ?? 'init'); w(m); };
    this.worker.onerror = (e) => { e.preventDefault(); for (const w of this.waiting.values()) w({ type: 'error', message: e.message || 'décodeur' }); this.waiting.clear(); };
    const ready = await this.#ask('init', initMsg(this.file, this.track, bytes));
    if (ready.type === 'error') { this.close(); throw new Error(`décodeur H.265 : ${ready.message}`); }
    return this;
  }

  #ask(id, msg) { return new Promise((r) => { this.waiting.set(id, r); this.worker.postMessage(msg); }); }

  getFrame(t) {
    const run = this.chain.then(async () => {
      if (!this.worker) return null;
      const us = t * 1e6 + 1, a = this.pts;
      let lo = 0, hi = a.length - 1;
      while (lo < hi) { const m = (lo + hi + 1) >> 1; if (a[m] <= us) lo = m; else hi = m - 1; }
      const id = ++this.seq;
      const m = await this.#ask(id, { type: 'frame', id, pts: a[lo] });
      if (m.type === 'error') throw new Error(`décodage H.265 impossible : ${m.message}`);
      if (!m.data) return null;
      const { width: w, height: h, cw, ch } = m;
      return new VideoFrame(m.data, {
        format: 'I420', codedWidth: w, codedHeight: h, timestamp: m.pts, colorSpace: COLOR(h),
        layout: [{ offset: 0, stride: w }, { offset: w * h, stride: cw }, { offset: w * h + cw * ch, stride: cw }],
      });
    });
    this.chain = run.catch(() => {});
    return run;
  }

  close() {
    this.worker?.terminate();
    this.worker = null;
    for (const w of this.waiting.values()) w({ type: 'frame', data: null });
    this.waiting.clear();
  }
}
