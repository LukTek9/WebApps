/**
 * analysis.js — Tâches de fond du module « Mouvement » : lecture des images d'un clip (WebCodecs),
 * calculs dans un Worker, progression et annulation (une tâche à la fois par éditeur).
 */
import * as A from './algos.js';
import { abortError } from '../../core/util.js';

export const MOD = 'mouvement';

/* ---------- Worker (repli sur le fil principal s'il ne démarre pas) ---------- */
let worker = null, seq = 0;
const pending = new Map();

function getWorker() {
  if (worker === false) return null;
  if (!worker) {
    try {
      worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
      worker.onmessage = (e) => {
        const p = pending.get(e.data.id);
        pending.delete(e.data.id);
        if (e.data.error) p?.ko(new Error(e.data.error)); else p?.ok(e.data.result);
      };
      worker.onerror = (e) => {
        e.preventDefault?.();
        worker = false;
        for (const [id, p] of pending) { pending.delete(id); p.retry(); }
      };
    } catch { worker = false; return null; }
  }
  return worker;
}

/** Appelle une fonction de algos.js dans le Worker. */
export function compute(fn, ...args) {
  const w = getWorker();
  if (!w) return Promise.resolve(A[fn](...args));
  return new Promise((ok, ko) => {
    const id = ++seq;
    pending.set(id, { ok, ko, retry: () => { try { ok(A[fn](...args)); } catch (err) { ko(err); } } });
    w.postMessage({ id, fn, args });
  });
}

/* ---------- Tâche unique avec progression ---------- */
const tasks = new WeakMap();
export const currentTask = (editor) => tasks.get(editor) || null;
export const cancelTask = (editor) => tasks.get(editor)?.ctl.abort();

export async function runTask(editor, label, fn) {
  if (tasks.has(editor)) throw new Error('Une analyse est déjà en cours.');
  const ctl = new AbortController();
  const st = { label, progress: 0, msg: '', ctl };
  tasks.set(editor, st);
  editor.emit('mouvement-task', st);
  let last = 0;
  const progress = (p, msg) => {
    st.progress = p; if (msg) st.msg = msg;
    const now = performance.now();
    if (now - last > 80 || p >= 1) { last = now; editor.emit('mouvement-task', st); }
  };
  const check = () => { if (ctl.signal.aborted) throw abortError(); };
  try {
    return await fn({ signal: ctl.signal, progress, check });
  } finally {
    tasks.delete(editor);
    editor.emit('mouvement-task', null);
  }
}

/* ---------- Clips et images ---------- */

/** Clip vidéo visé : id donné, sinon premier clip vidéo sélectionné. */
export function videoClip(editor, clipId) {
  const p = editor.project;
  const isVideo = (c) => c?.mediaId && editor.pool.get(c.mediaId)?.video && p.tracks.find((t) => t.id === c.trackId)?.kind === 'video';
  const clip = clipId ? p.clips.find((c) => c.id === clipId) : editor.selectedClips().find(isVideo);
  if (!isVideo(clip)) throw new Error('Sélectionnez un clip vidéo.');
  return clip;
}

/** Informations de source : { meta, entry, fps, k0, k1 } (images k0..k1 incluses couvertes par le clip). */
export function sourceOf(editor, clip) {
  const meta = editor.project.media.find((m) => m.id === clip.mediaId);
  const entry = editor.pool.get(clip.mediaId);
  const fps = meta?.fps || 30;
  const k0 = Math.max(0, Math.round(clip.in * fps));
  const k1 = Math.max(k0, Math.ceil(clip.out * fps - 1e-6) - 1);
  return { meta, entry, fps, k0, k1 };
}

/** Taille de travail : largeur ≤ maxW (paire), proportions de la source. */
export function workSize(meta, maxW) {
  const w = Math.max(16, Math.min(maxW, meta.width) & ~1);
  return { w, h: Math.max(16, Math.round((w * meta.height) / meta.width) & ~1) };
}

/**
 * Lit les images k = from..to (pas `step`) d'un clip à la taille w×h et appelle onFrame(k, rgba, i, n).
 * Les VideoFrame sont fermées aussitôt (pool matériel limité).
 */
export async function readFrames(editor, clip, { w, h, from, to, step = 1, task, onFrame }) {
  const { entry, fps } = sourceOf(editor, clip);
  const cv = new OffscreenCanvas(w, h);
  const g = cv.getContext('2d', { willReadFrequently: true });
  const n = Math.floor((to - from) / step) + 1;
  for (let i = 0; i < n; i++) {
    task.check();
    const k = from + i * step;
    const f = await entry.video.getFrame(k / fps + entry.video.startTime);
    if (!f) continue;
    g.drawImage(f, 0, 0, w, h);
    f.close();
    await onFrame(k, g.getImageData(0, 0, w, h).data, i, n);
  }
}

/** Temps local au clip (s) de l'image source k. */
export const localTime = (clip, k, fps) => (k / fps - clip.in) / clip.speed;

/** Cache d'analyse du mouvement global : clé média + plage + taille. */
const motionKey = (clip, w) => `${clip.mediaId}|${clip.in.toFixed(3)}|${clip.out.toFixed(3)}|${w}`;
const r4 = (v) => Math.round(v * 1e4) / 1e4;

/** Mouvement global image à image du clip (en cache dans project.ext.mouvement.motion). */
export async function motionAnalysis(editor, clip, task, maxW = 192) {
  const { meta, fps, k0, k1 } = sourceOf(editor, clip);
  const { w, h } = workSize(meta, maxW);
  const key = motionKey(clip, w);
  const cached = editor.project.ext[MOD]?.motion?.[key];
  if (cached) return { ...cached, key, cached: true };
  const motions = [];
  let prev = null;
  await readFrames(editor, clip, {
    w, h, from: k0, to: k1, task,
    onFrame: async (k, rgba, i, n) => {
      const g = A.toGray(rgba, w, h);
      const m = prev ? await compute('globalMotion', prev, g, w, h) : { dx: 0, dy: 0, rot: 0, scale: 1 };
      motions.push([r4(m.dx), r4(m.dy), r4(m.rot), r4(m.scale)]);
      prev = g;
      task.progress((i + 1) / n, `Analyse du mouvement : image ${i + 1} / ${n}`);
    },
  });
  return { key, w, h, fps, k0, motions, at: Date.now() };
}

/** Écrit une analyse dans le cache du projet (dans un mutate) ; garde les 8 plus récentes. */
export function cacheMotion(p, an) {
  const ext = p.ext[MOD];
  ext.motion ||= {};
  const { key, cached, ...data } = an;
  ext.motion[key] = data;
  const keys = Object.keys(ext.motion).sort((a, b) => ext.motion[b].at - ext.motion[a].at);
  for (const k of keys.slice(8)) delete ext.motion[k];
}

export const motionObjects = (an) => an.motions.map(([dx, dy, rot, scale]) => ({ dx, dy, rot, scale }));
