/**
 * proxy.js — Proxys (copies basse résolution pour un aperçu fluide) et qualité de lecture.
 *
 * Un proxy est une vidéo MP4 H.264 réduite, encodée ici avec WebCodecs et gardée dans l'OPFS
 * (dossier « montage-avance-proxies »). Activé, il remplace la source vidéo de l'entrée du pool pour l'aperçu
 * seulement : l'original est remis le temps de l'export (voir wrapExport) et à la fermeture de l'éditeur.
 */
import { findMedia } from '../../core/project.js';
import { openMedia } from '../../engine/media.js';
import { Mp4Muxer } from '../../export/mux-mp4.js';
import { data } from './ops.js';

const DIR = 'montage-avance-proxies';
const dir = async () => (await navigator.storage.getDirectory()).getDirectoryHandle(DIR, { create: true });
const even = (n) => Math.max(16, Math.round(n / 2) * 2);
let hold = false; // export en cours : originaux forcés
const attached = new Set(); // entrées du pool dont la vidéo est remplacée par un proxy
/** Ferme une source après ses lectures en cours (fermer pendant un décodage laisserait des images orphelines). */
const closeLater = (v) => (v?.chain || Promise.resolve()).then(() => v.close());

/** Encode le proxy d'un média vidéo (échelle 0.25 à 0.5). Renvoie { width, height, size }. */
export async function buildProxy(ed, mediaId, scale = 0.25, onProgress) {
  const meta = findMedia(ed.project, mediaId), entry = ed.pool.get(mediaId);
  const src = entry?.maOriginal || entry?.video;
  if (!meta || !src) throw new Error('Proxy : une vidéo chargée est requise.');
  const W = even(meta.width * scale), H = even(meta.height * scale);
  const fps = meta.fps || 30, n = Math.max(1, Math.round(meta.duration * fps));
  const mux = new Mp4Muxer({ video: { width: W, height: H } });
  let fail = null;
  const enc = new VideoEncoder({ output: (c, m) => mux.addVideoChunk(c, m), error: (e) => { fail = e; } });
  enc.configure({ codec: 'avc1.42001f', width: W, height: H, bitrate: Math.max(2e5, W * H * fps * 0.12), framerate: fps, avc: { format: 'avc' } });
  const cv = new OffscreenCanvas(W, H), g = cv.getContext('2d');
  for (let i = 0; i < n && !fail; i++) {
    const f = await src.getFrame(src.startTime + i / fps);
    try { if (f) g.drawImage(f, 0, 0, W, H); } finally { f?.close(); }
    const vf = new VideoFrame(cv, { timestamp: Math.round((i * 1e6) / fps), duration: Math.round(1e6 / fps) });
    enc.encode(vf, { keyFrame: i % Math.round(fps) === 0 });
    vf.close();
    if (enc.encodeQueueSize > 6) await new Promise((r) => setTimeout(r, 0));
    onProgress?.((i + 1) / n);
  }
  await enc.flush();
  enc.close();
  if (fail) throw fail;
  const blob = mux.finalize();
  const fh = await (await dir()).getFileHandle(`${mediaId}.mp4`, { create: true });
  const w = await fh.createWritable();
  await w.write(blob);
  await w.close();
  return { width: W, height: H, size: blob.size };
}

async function attach(ed, id) {
  const entry = ed.pool.get(id);
  if (!entry?.video || entry.maOriginal) return;
  const file = await (await (await dir()).getFileHandle(`${id}.mp4`)).getFile();
  const src = await openMedia(file, ed.project.settings.sampleRate);
  if (!src.video || ed.pool.get(id) !== entry || entry.maOriginal) { src.video?.close(); return; }
  entry.maOriginal = entry.video;
  entry.video = src.video;
  attached.add(entry);
}

function detach(ed, id) {
  const entry = ed.pool.get(id);
  if (!entry?.maOriginal) return;
  closeLater(entry.video);
  entry.video = entry.maOriginal;
  delete entry.maOriginal;
  attached.delete(entry);
}

export const proxyActive = (ed, id) => !!ed.pool.get(id)?.maOriginal;

/** Aligne le pool sur le réglage du projet (proxys on/off, liste des proxys) ; appelé à chaque changement. */
let busy = Promise.resolve();
export function reconcile(ed) {
  busy = busy.then(async () => {
    const d = data(ed.project);
    // Projet rouvert : le pool a été vidé (proxys fermés par le cœur), les originaux restent à fermer.
    const live = new Set(ed.pool.values());
    for (const e of [...attached]) if (!live.has(e)) { closeLater(e.maOriginal); attached.delete(e); }
    const want = (id) => d.proxy.on && !hold && !!d.proxy.items[id];
    let changed = false;
    for (const id of ed.pool.keys()) {
      if (want(id) && !proxyActive(ed, id)) { await attach(ed, id).catch((e) => ed.ui.toast(`Proxy : ${e.message}`, 'error')); changed = true; }
      else if (!want(id) && proxyActive(ed, id)) { detach(ed, id); changed = true; }
    }
    if (changed) { ed.player.requestRender(); ed.emit('montage-avance:proxy'); }
  });
  return busy;
}

export const detachAll = (ed) => { for (const id of ed.pool.keys()) detach(ed, id); };

/** Export : originaux pendant que la boîte d'export est ouverte, proxys rétablis ensuite. */
export function wrapExport(ed) {
  const orig = ed.ui.openExport;
  ed.ui.openExport = async () => {
    hold = true;
    await reconcile(ed);
    const d = await orig();
    const release = () => { hold = false; reconcile(ed); };
    if (d?.addEventListener) d.addEventListener('close', release); else release();
    return d;
  };
  return () => { ed.ui.openExport = orig; hold = false; };
}

/** Qualité de lecture : fraction de la résolution d'aperçu (1, 1/2, 1/4). */
export function applyQuality(ed) {
  const { width: W, height: H } = ed.project.settings;
  ed.previewScale = Math.min(1, 1920 / Math.max(W, H)) * (Number(data(ed.project).quality) || 1);
}
