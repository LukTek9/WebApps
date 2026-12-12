/**
 * project.js — Modèle de projet (JSON versionné) et opérations pures sur la timeline.
 *
 * Unités : secondes partout (timeline et médias). Pistes vidéo : index 0 = V1 (couche du bas).
 * Un paramètre animable vit dans un « enregistrement » { params: {clé: valeur}, keyframes: {clé: [{t, v}]} }
 * (t = temps local au clip, en secondes) : transformation, audio, générateur et chaque effet partagent ce format.
 */
import { uid, clamp, EPS } from './util.js';

export const SCHEMA = 'webapps.video-editor';
export const VERSION = 1;

/** Migrations : MIGRATIONS[n] transforme un projet de version n en version n + 1. */
const MIGRATIONS = {};

export const defaultTransform = () => ({ params: { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 }, keyframes: {} });
export const defaultAudio = () => ({ params: { volume: 1 }, keyframes: {} });

export function createProject(name = 'Sans titre') {
  const now = Date.now();
  return {
    schema: SCHEMA,
    version: VERSION,
    id: uid('prj'),
    name,
    createdAt: now,
    updatedAt: now,
    settings: { width: 1920, height: 1080, fps: 30, sampleRate: 48000, background: '#000000' },
    media: [],
    tracks: [
      { id: uid('trk'), kind: 'video', name: 'V1', muted: false, hidden: false, locked: false },
      { id: uid('trk'), kind: 'video', name: 'V2', muted: false, hidden: false, locked: false },
      { id: uid('trk'), kind: 'audio', name: 'A1', muted: false, hidden: false, locked: false },
      { id: uid('trk'), kind: 'audio', name: 'A2', muted: false, hidden: false, locked: false },
    ],
    clips: [],
    markers: [],
    ext: {},
  };
}

/** Valide et migre un projet chargé (fichier, IndexedDB). Lève une Error lisible si invalide. */
export function normalizeProject(raw) {
  if (!raw || typeof raw !== 'object' || raw.schema !== SCHEMA) throw new Error("Ce fichier n'est pas un projet de montage.");
  let p = structuredClone(raw);
  if (!Number.isInteger(p.version) || p.version < 1) throw new Error('Version de projet inconnue.');
  if (p.version > VERSION) throw new Error('Projet créé par une version plus récente de l’outil.');
  while (p.version < VERSION) { p = MIGRATIONS[p.version](p); p.version += 1; }
  const s = p.settings || {};
  p.settings = {
    width: clamp(Math.round(s.width) || 1920, 16, 8192),
    height: clamp(Math.round(s.height) || 1080, 16, 8192),
    fps: clamp(Number(s.fps) || 30, 1, 240),
    sampleRate: [44100, 48000].includes(s.sampleRate) ? s.sampleRate : 48000,
    background: /^#[0-9a-f]{6}$/i.test(s.background) ? s.background : '#000000',
  };
  p.media = Array.isArray(p.media) ? p.media.filter((m) => m && m.id) : [];
  p.tracks = Array.isArray(p.tracks) ? p.tracks.filter((t) => t && t.id && (t.kind === 'video' || t.kind === 'audio')) : [];
  const trackIds = new Set(p.tracks.map((t) => t.id));
  p.clips = (Array.isArray(p.clips) ? p.clips : []).filter((c) => c && c.id && trackIds.has(c.trackId)).map((c) => ({
    speed: 1, enabled: true, link: null, effects: [], audioEffects: [], blend: 'normal', transitions: { in: null, out: null }, ext: {},
    ...c,
    transform: c.transform || defaultTransform(),
    audio: c.audio || defaultAudio(),
  }));
  p.markers = Array.isArray(p.markers) ? p.markers : [];
  p.ext = p.ext && typeof p.ext === 'object' ? p.ext : {};
  return p;
}

/* ---------- Requêtes ---------- */
export const clipDuration = (c) => (c.out - c.in) / c.speed;
export const clipEnd = (c) => c.start + clipDuration(c);
export const findTrack = (p, id) => p.tracks.find((t) => t.id === id);
export const findClip = (p, id) => p.clips.find((c) => c.id === id);
export const findMedia = (p, id) => p.media.find((m) => m.id === id);
export const clipsOnTrack = (p, trackId) => p.clips.filter((c) => c.trackId === trackId).sort((a, b) => a.start - b.start);
export const timelineDuration = (p) => p.clips.reduce((m, c) => Math.max(m, clipEnd(c)), 0);
export const frameDur = (p) => 1 / p.settings.fps;
/** Arrondit un temps à l'image la plus proche. */
export const snapFrame = (p, t) => Math.round(t * p.settings.fps) / p.settings.fps;

/** Clip actif sur une piste à l'instant t (début inclus, fin exclue). */
export const clipAt = (p, trackId, t) => p.clips.find((c) => c.trackId === trackId && c.enabled && t >= c.start - EPS && t < clipEnd(c) - EPS);

/** Temps média (secondes) correspondant au temps timeline t. */
export const mediaTime = (c, t) => c.in + (t - c.start) * c.speed;

/** Durée maximale de la source d'un clip (Infinity : image fixe ou générateur). */
export function sourceDuration(p, c) {
  const m = c.mediaId ? findMedia(p, c.mediaId) : null;
  return m && m.type !== 'image' ? m.duration : Infinity;
}

/** Valeur d'un paramètre à l'instant local t : interpolation linéaire entre images clés, sinon valeur fixe. */
export function paramValue(rec, key, t) {
  const kf = rec?.keyframes?.[key];
  if (!kf || !kf.length) return rec?.params?.[key];
  if (t <= kf[0].t) return kf[0].v;
  const last = kf[kf.length - 1];
  if (t >= last.t) return last.v;
  let i = 1;
  while (kf[i].t < t) i++;
  const a = kf[i - 1], b = kf[i];
  if (typeof a.v !== 'number' || typeof b.v !== 'number') return a.v; // couleurs, textes : palier
  return a.v + (b.v - a.v) * ((t - a.t) / (b.t - a.t));
}

/** Toutes les valeurs d'un enregistrement à l'instant local t. */
export function paramValues(rec, t) {
  const out = { ...(rec?.params || {}) };
  for (const key of Object.keys(rec?.keyframes || {})) out[key] = paramValue(rec, key, t);
  return out;
}

/** Pose (ou remplace) une image clé à t ; tolérance d'une demi-image. */
export function setKeyframe(rec, key, t, v, tol = 1e-3) {
  rec.keyframes ||= {};
  const kf = (rec.keyframes[key] ||= []);
  const hit = kf.find((k) => Math.abs(k.t - t) <= tol);
  if (hit) hit.v = v; else { kf.push({ t, v }); kf.sort((a, b) => a.t - b.t); }
}

export function removeKeyframe(rec, key, t, tol = 1e-3) {
  const kf = rec.keyframes?.[key];
  if (!kf) return;
  const i = kf.findIndex((k) => Math.abs(k.t - t) <= tol);
  if (i >= 0) kf.splice(i, 1);
  if (!kf.length) { rec.params[key] = paramValue({ params: rec.params, keyframes: { [key]: [] } }, key, t); delete rec.keyframes[key]; }
}

/* ---------- Mutations (sur un projet déjà cloné par l'historique) ---------- */

/** Décale les images clés d'un enregistrement (après rognage du début d'un clip). */
function shiftKeyframes(rec, dt) {
  for (const list of Object.values(rec?.keyframes || {})) for (const k of list) k.t -= dt;
}
const records = (c) => [c.transform, c.audio, c.generator, ...c.effects].filter(Boolean);

/** Coupe un clip au temps timeline t ; renvoie le nouveau clip (partie droite) ou null. */
export function splitClip(p, clip, t) {
  if (t <= clip.start + EPS || t >= clipEnd(clip) - EPS) return null;
  const right = structuredClone(clip);
  right.id = uid('clp');
  const cut = mediaTime(clip, t);
  clip.out = cut;
  right.in = cut;
  right.start = t;
  for (const r of records(right)) shiftKeyframes(r, t - clip.start);
  if (clip.transitions) clip.transitions.out = null;
  if (right.transitions) right.transitions.in = null;
  p.clips.push(right);
  return right;
}

/** Rogne le début d'un clip pour qu'il commence à t (le contenu ne bouge pas dans le temps). */
export function trimStartTo(clip, t) {
  const dt = t - clip.start;
  clip.in += dt * clip.speed;
  clip.start = t;
  for (const r of records(clip)) shiftKeyframes(r, dt);
}

/**
 * Libère l'intervalle [start, end) d'une piste (montage « écrasement ») : les clips qui le recouvrent
 * sont raccourcis, coupés ou supprimés. `except` : ids à ignorer (les clips qu'on y place).
 */
export function clearRange(p, trackId, start, end, except = new Set()) {
  for (const c of [...p.clips]) {
    if (c.trackId !== trackId || except.has(c.id)) continue;
    const cs = c.start, ce = clipEnd(c);
    if (ce <= start + EPS || cs >= end - EPS) continue;
    if (cs >= start - EPS && ce <= end + EPS) { p.clips.splice(p.clips.indexOf(c), 1); continue; }
    if (cs < start && ce > end) { const r = splitClip(p, c, end); c.out = mediaTime(c, start); if (r) continue; }
    if (cs < start) c.out = mediaTime(c, start);
    else trimStartTo(c, end);
  }
}

/** Décale (propagation) tous les clips d'une piste qui commencent à partir de `from`. */
export function rippleShift(p, trackIds, from, delta, except = new Set()) {
  for (const c of p.clips) if (trackIds.has(c.trackId) && !except.has(c.id) && c.start >= from - EPS) c.start = Math.max(0, c.start + delta);
}

/** Crée un clip à partir d'un média (sans l'insérer). */
export function makeClip(trackId, start, fields) {
  return {
    id: uid('clp'), trackId, mediaId: null, name: 'Clip', start, in: 0, out: 5, speed: 1, enabled: true, link: null,
    transform: defaultTransform(), audio: defaultAudio(), effects: [], audioEffects: [], blend: 'normal', transitions: { in: null, out: null }, ext: {},
    ...fields,
  };
}

/** Points d'aimantation : 0, clips (début/fin), marqueurs, plus les valeurs fournies (tête de lecture). */
export function snapPoints(p, exclude = new Set(), extra = []) {
  const pts = [0, ...extra];
  for (const c of p.clips) if (!exclude.has(c.id)) pts.push(c.start, clipEnd(c));
  for (const m of p.markers) pts.push(m.time);
  return pts;
}
