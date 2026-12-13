/**
 * bake.js — Traitements image par image qui ont besoin des images voisines (ralenti par flux optique,
 * débruitage temporel, mise à l'échelle) : le résultat est encodé en MP4 (WebCodecs), importé comme
 * nouveau média, puis remplace la source du clip. Visible tel quel dans l'aperçu et l'export.
 */
import { Mp4Muxer } from '../../export/mux-mp4.js';
import { clearRange, clipEnd } from '../../core/project.js';
import { compute, sourceOf, workSize, MOD } from './analysis.js';
import * as A from './algos.js';

/** Niveaux H.264 : [idc, macroblocs max par image, macroblocs max par seconde]. */
const LEVELS = [[0x1f, 3600, 108000], [0x28, 8192, 245760], [0x33, 36864, 983040], [0x34, 36864, 2073600], [0x3c, 139264, 4177920]];

async function encoderConfig(w, h, fps) {
  const mb = Math.ceil(w / 16) * Math.ceil(h / 16);
  const levels = LEVELS.filter(([, f, s]) => mb <= f && mb * fps <= s).map(([l]) => l.toString(16));
  for (const codec of ['6400', '4d00', '42e0'].flatMap((p) => levels.map((l) => `avc1.${p}${l}`))) {
    const cfg = { codec, width: w, height: h, bitrate: Math.round(w * h * fps * 0.15), framerate: fps, avc: { format: 'avc' } };
    try { if ((await VideoEncoder.isConfigSupported(cfg)).supported) return cfg; } catch { /* suivant */ }
  }
  throw new Error(`Encodage H.264 ${w}×${h} non pris en charge par ce navigateur.`);
}

/** Encode N images (render(i) → RGBA w×h) en MP4 : File. */
export async function encodeFrames({ w, h, fps, count, name, task, render }) {
  const mux = new Mp4Muxer({ video: { width: w, height: h, start: 0 } });
  let fail = null;
  const enc = new VideoEncoder({ output: (c, m) => mux.addVideoChunk(c, m), error: (e) => { fail = e; } });
  enc.configure(await encoderConfig(w, h, fps));
  const cv = new OffscreenCanvas(w, h), g = cv.getContext('2d');
  try {
    for (let i = 0; i < count; i++) {
      task.check();
      if (fail) throw fail;
      g.putImageData(new ImageData(await render(i), w, h), 0, 0);
      const f = new VideoFrame(cv, { timestamp: Math.round((i * 1e6) / fps), duration: Math.round(1e6 / fps) });
      enc.encode(f, { keyFrame: i % Math.round(fps * 2) === 0 });
      f.close();
      while (enc.encodeQueueSize > 4) await new Promise((r) => setTimeout(r, 1));
      task.progress((i + 1) / count, `Image ${i + 1} / ${count}`);
    }
    await enc.flush();
    if (fail) throw fail;
  } finally { if (enc.state !== 'closed') enc.close(); }
  return new File([mux.finalize()], name, { type: 'video/mp4' });
}

/** Lecteur d'images source RGBA w×h avec petit cache (accès quasi séquentiel). */
function frameReader(editor, clip, w, h) {
  const { entry, fps } = sourceOf(editor, clip);
  const cv = new OffscreenCanvas(w, h), g = cv.getContext('2d', { willReadFrequently: true });
  const cache = new Map();
  return async (k) => {
    if (cache.has(k)) return cache.get(k);
    const f = await entry.video.getFrame(k / fps + entry.video.startTime);
    if (f) { g.drawImage(f, 0, 0, w, h); f.close(); }
    const d = g.getImageData(0, 0, w, h).data;
    cache.set(k, d);
    for (const key of cache.keys()) if (key < k - 2) cache.delete(key);
    return d;
  };
}

/** Importe le fichier produit et fait pointer le clip dessus. `retime` : la durée change (ralenti). */
async function replaceSource(editor, clipId, file, label, { retime = false, info }) {
  const [mid] = await editor.importFiles([file]);
  if (!mid) throw new Error('Le résultat n’a pas pu être importé.');
  const meta = editor.project.media.find((m) => m.id === mid);
  editor.mutate(label, (p) => {
    const c = p.clips.find((x) => x.id === clipId);
    if (!c) return;
    c.mediaId = mid;
    c.in = 0;
    c.out = meta.duration;
    if (retime) {
      c.speed = 1;
      c.link = null; // le son lié n'est pas ralenti : on le délie
      clearRange(p, c.trackId, c.start, clipEnd(c), new Set([c.id]));
    }
    c.ext[MOD] = { ...(c.ext[MOD] || {}), baked: info };
  });
  return mid;
}

/** Ralenti fluide : `factor` images par image source, interpolées par flux optique. */
export async function bakeSlowMotion(editor, clip, task, { factor = 2, maxW = 1280 } = {}) {
  const { meta, fps, k0, k1 } = sourceOf(editor, clip);
  const { w, h } = workSize(meta, maxW);
  const fl = workSize(meta, 320);
  const read = frameReader(editor, clip, w, h);
  const small = new OffscreenCanvas(fl.w, fl.h).getContext('2d', { willReadFrequently: true });
  const flows = new Map();
  const grayOf = (rgba) => { small.putImageData(new ImageData(A.resizeRGBA(rgba, w, h, fl.w, fl.h, 'bilineaire'), fl.w, fl.h), 0, 0); return A.toGray(small.getImageData(0, 0, fl.w, fl.h).data, fl.w, fl.h); };
  const count = (k1 - k0) * factor + 1;
  const file = await encodeFrames({
    w, h, fps, count, task, name: `${meta.name.replace(/\.[^.]+$/, '')} (ralenti ×${factor}).mp4`,
    render: async (i) => {
      const s = k0 + i / factor, fa = Math.floor(s + 1e-9), alpha = s - fa;
      const a = await read(fa);
      if (alpha < 1e-6 || fa >= k1) return a;
      const b = await read(fa + 1);
      if (!flows.has(fa)) { flows.clear(); flows.set(fa, await compute('denseFlow', grayOf(a), grayOf(b), fl.w, fl.h)); }
      return compute('interpolateFrame', a, b, w, h, flows.get(fa), alpha);
    },
  });
  return replaceSource(editor, clip.id, file, 'Ralenti fluide', { retime: true, info: { kind: 'ralenti', factor, from: clip.mediaId } });
}

/** Débruitage temporel (+ spatial léger) image par image. */
export async function bakeDenoise(editor, clip, task, { strength = 0.6, spatial = 0.3, maxW = 1920 } = {}) {
  const { meta, fps, k0, k1 } = sourceOf(editor, clip);
  const { w, h } = workSize(meta, maxW);
  const read = frameReader(editor, clip, w, h);
  let prev = null;
  const file = await encodeFrames({
    w, h, fps, count: k1 - k0 + 1, task, name: `${meta.name.replace(/\.[^.]+$/, '')} (débruité).mp4`,
    render: async (i) => {
      let img = await read(k0 + i);
      if (spatial > 0) img = await compute('spatialDenoise', img, w, h, spatial);
      prev = await compute('temporalBlend', prev, img, strength);
      return prev.slice();
    },
  });
  return replaceSource(editor, clip.id, file, 'Réduction du bruit temporelle', { info: { kind: 'debruitage', strength, spatial, from: clip.mediaId } });
}

/** Tailles proposées pour la mise à l'échelle. */
export function upscaleSize(meta, target) {
  const even = (n) => Math.max(2, Math.round(n / 2) * 2);
  if (target === '2x') return { w: even(meta.width * 2), h: even(meta.height * 2) };
  const short = target === '4k' ? 2160 : target === '1440p' ? 1440 : 1080;
  const s = short / Math.min(meta.width, meta.height);
  return { w: even(meta.width * s), h: even(meta.height * s) };
}

/** Mise à l'échelle de qualité (Lanczos 3 ou bicubique), lue à la résolution d'origine. */
export async function bakeUpscale(editor, clip, task, { target = '2x', kernel = 'lanczos' } = {}) {
  const { meta, fps, k0, k1 } = sourceOf(editor, clip);
  const { w, h } = upscaleSize(meta, target);
  const read = frameReader(editor, clip, meta.width, meta.height);
  const file = await encodeFrames({
    w, h, fps, count: k1 - k0 + 1, task, name: `${meta.name.replace(/\.[^.]+$/, '')} (${w}×${h}).mp4`,
    render: async (i) => compute('resizeRGBA', await read(k0 + i), meta.width, meta.height, w, h, kernel),
  });
  return replaceSource(editor, clip.id, file, 'Mise à l’échelle', { info: { kind: 'echelle', target, kernel, from: clip.mediaId } });
}
