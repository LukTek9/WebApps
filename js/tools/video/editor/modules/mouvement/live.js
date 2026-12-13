/**
 * live.js — Textures calculées à la volée pour les effets en direct (aperçu et export) :
 *  - flux optique entre l'image source affichée et la suivante (ralenti fluide), calculé dans le Worker,
 *    une fois par paire d'images (gardé en cache : toutes les images intermédiaires le réutilisent) ;
 *  - image source à sa résolution d'origine (mise à l'échelle Lanczos / bicubique depuis les vrais pixels).
 */
import * as A from './algos.js';
import { compute, workSize } from './analysis.js';

// shortcut: un seul éditeur par page (celui monté en dernier) ; plusieurs éditeurs → passer l'éditeur dans le contexte des textures.
let ED = null;
export const bindEditor = (editor) => { ED = editor; return () => { if (ED === editor) ED = null; }; };

/** Source vidéo du clip et échantillon affiché au temps local `time`. */
function sourceAt(clip, time) {
  const e = clip?.mediaId ? ED?.pool.get(clip.mediaId) : null;
  if (!e?.video?.sampleAt) return { e };
  const v = e.video, m = Math.max(0, clip.in + time * clip.speed) + v.startTime;
  return { e, v, s: v.sampleAt(m) };
}

/* ---------- Flux optique (ralenti fluide) ---------- */

const FLOW_W = 320;               // même finesse que le recalcul (bake.js)
const flows = new Map();          // `${mediaId}|${pts}` → Promise<descripteur>
const small = new Map();          // taille → contexte 2D de lecture

async function gray(v, t, w, h) {
  const key = `${w}x${h}`;
  if (!small.has(key)) small.set(key, new OffscreenCanvas(w, h).getContext('2d', { willReadFrequently: true }));
  const g = small.get(key), f = await v.getFrame(t);
  if (!f) return null;
  try { g.drawImage(f, 0, 0, w, h); } finally { f.close(); }
  return A.toGray(g.getImageData(0, 0, w, h).data, w, h);
}

/** Met en cache (12 entrées au plus, les plus anciennes sortent) le résultat d'une promesse. */
function cached(map, key, make) {
  if (!map.has(key)) {
    const job = make();
    map.set(key, job);
    job.catch(() => map.delete(key));
    for (const k of map.keys()) { if (map.size <= 12) break; map.delete(k); }
  }
  return map.get(key);
}
const projected = new Map();      // `${paire}|${phase}` → Promise<descripteur>

/**
 * Flux de l'image affichée vers la suivante, ramené à l'instant u_phase (projection avant, comme le recalcul) :
 * fraction de la largeur / hauteur, RG flottant, haut en premier. Une analyse par paire, une projection par phase.
 */
export function flowTexture({ clip, time }) {
  const { v, s } = sourceAt(clip, time);
  if (!s) return null;
  const meta = ED.project.media.find((m) => m.id === clip.mediaId);
  if (!meta?.width) return null;
  const t0 = s.pts / 1e6, m = Math.max(0, clip.in + time * clip.speed) + v.startTime;
  const phase = Math.round(Math.min(1, Math.max(0, (m - t0) / v.frameDuration)) * 1000) / 1000;
  if (phase < 1e-3) return null;
  const pair = `${clip.mediaId}|${s.pts}`;
  return cached(projected, `${pair}|${phase}`, async () => {
    const { w, h } = workSize(meta, FLOW_W);
    const f = await cached(flows, pair, async () => {
      const a = await gray(v, t0, w, h), b = await gray(v, t0 + 1.5 * v.frameDuration, w, h);
      return a && b ? compute('denseFlow', a, b, w, h) : null;
    });
    if (!f) return null;
    const p = await compute('projectFlow', f, phase);
    const data = new Float32Array(w * h * 2);
    for (let k = 0; k < w * h; k++) { data[2 * k] = p.u[k] / w; data[2 * k + 1] = p.v[k] / h; }
    return { data, width: w, height: h };
  });
}

/* ---------- Image source à sa résolution d'origine (mise à l'échelle) ---------- */

const raws = new Map();           // clipId → { image: OffscreenCanvas, version, pts }

export async function rawTexture({ clip, time }) {
  const { e, v, s } = sourceAt(clip, time);
  if (e?.image) return { image: e.image };
  if (!s) return null;
  let d = raws.get(clip.id);
  if (d?.pts === s.pts && d.mediaId === clip.mediaId) return d;
  const f = await v.getFrame(s.pts / 1e6);
  if (!f) return d || null;
  try {
    if (!d) { d = { image: new OffscreenCanvas(f.displayWidth, f.displayHeight), version: 0 }; raws.set(clip.id, d); }
    if (d.image.width !== f.displayWidth || d.image.height !== f.displayHeight) { d.image.width = f.displayWidth; d.image.height = f.displayHeight; }
    d.image.getContext('2d').drawImage(f, 0, 0);
  } finally { f.close(); }
  Object.assign(d, { pts: s.pts, mediaId: clip.mediaId, version: d.version + 1 });
  if (raws.size > 16) raws.delete(raws.keys().next().value);
  return d;
}
