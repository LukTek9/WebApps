/**
 * ops.js — Opérations pures sur le projet (module montage-avance). Toutes prennent un projet déjà cloné par
 * l'historique (appel depuis editor.mutate) et ne touchent à aucun DOM : elles sont testables seules.
 */
import { uid, clamp, EPS } from '../../core/util.js';
import {
  clipEnd, clipDuration, splitClip, trimStartTo, clearRange, rippleShift, makeClip, findMedia, findClip,
  sourceDuration, frameDur, paramValue,
} from '../../core/project.js';

export const ID = 'montage-avance';

export const defaults = () => ({
  marks: { in: null, out: null },
  compounds: [],
  multicams: [],
  mediaMeta: {},          // mediaId → { label, bin, srcIn, srcOut }
  bins: [],
  snap: { on: true, clips: true, markers: true, head: true, tol: 6 },
  proxy: { on: false, items: {} },
  quality: 1,
});

/** Données du module dans le projet (créées au besoin). */
export function data(p) {
  const d = (p.ext[ID] ||= { v: 1 });
  for (const [k, v] of Object.entries(defaults())) if (d[k] === undefined) d[k] = v;
  return d;
}

/** Clips liés/groupés à `c` (lui compris). */
export const groupOf = (p, c) => (c.link ? p.clips.filter((x) => x.link === c.link) : [c]);
export const expand = (p, clips) => [...new Set(clips.flatMap((c) => groupOf(p, c)))];

/** Voisins qui touchent le clip sur sa piste (à une demi-image près). */
export function neighbours(p, c) {
  const fd = frameDur(p) / 2;
  const same = p.clips.filter((x) => x.trackId === c.trackId && x.id !== c.id);
  return {
    prev: same.find((x) => Math.abs(clipEnd(x) - c.start) < fd) || null,
    next: same.find((x) => Math.abs(x.start - clipEnd(c)) < fd) || null,
  };
}

/** Coupe les clips donnés à t ; les moitiés droites de clips liés restent liées entre elles. */
export function splitAt(p, clips, t) {
  const made = [];
  for (const c of [...clips]) { const r = splitClip(p, c, t); if (r) made.push(r); }
  const map = new Map();
  for (const r of made) if (r.link) { if (!map.has(r.link)) map.set(r.link, uid('lnk')); r.link = map.get(r.link); }
  return made;
}

/** Ouvre un vide de `dur` à t sur toutes les pistes non verrouillées (montage « insertion »). */
export function openGap(p, t, dur) {
  const ids = new Set(p.tracks.filter((x) => !x.locked).map((x) => x.id));
  splitAt(p, p.clips.filter((c) => ids.has(c.trackId)), t);
  rippleShift(p, ids, t, dur);
}

/* ---------- Magnétisme (réglable dans le projet) ---------- */
export function snapTo(p, t, extra = []) {
  const s = data(p).snap;
  if (!s.on) return t;
  const pts = [0];
  if (s.clips) for (const c of p.clips) pts.push(c.start, clipEnd(c));
  if (s.markers) for (const m of p.markers) pts.push(m.time, m.time + (m.duration || 0));
  if (s.head) pts.push(...extra);
  const tol = (s.tol || 0) * frameDur(p);
  let best = t, bd = tol + EPS;
  for (const x of pts) { const d = Math.abs(x - t); if (d < bd) { bd = d; best = x; } }
  return best;
}

/* ---------- Outils de timeline ---------- */

/** Glisser le contenu (slip) : la fenêtre source bouge, le clip reste en place. Renvoie le décalage appliqué (s). */
export function slip(p, clips, d) {
  const all = expand(p, clips);
  let lo = -Infinity, hi = Infinity;
  for (const c of all) {
    const src = sourceDuration(p, c);
    lo = Math.max(lo, -c.in / c.speed);
    if (Number.isFinite(src)) hi = Math.min(hi, (src - c.out) / c.speed);
  }
  const x = clamp(d, lo, hi);
  for (const c of all) { c.in += x * c.speed; c.out += x * c.speed; }
  return x;
}

/** Glisser le clip (slide) : il se déplace, ses voisins absorbent la différence. */
export function slide(p, clips, d) {
  const all = expand(p, clips);
  const fd = frameDur(p);
  let lo = -Infinity, hi = Infinity;
  for (const c of all) {
    const { prev, next } = neighbours(p, c);
    lo = Math.max(lo, -c.start);
    if (prev) { lo = Math.max(lo, -(clipDuration(prev) - fd)); const s = sourceDuration(p, prev); if (Number.isFinite(s)) hi = Math.min(hi, (s - prev.out) / prev.speed); }
    if (next) { hi = Math.min(hi, clipDuration(next) - fd); lo = Math.max(lo, -next.in / next.speed); }
  }
  const x = clamp(d, lo, hi);
  if (!x) return 0;
  const pairs = all.map((c) => ({ c, ...neighbours(p, c) }));
  for (const { c, prev, next } of pairs) {
    if (prev) prev.out += x * prev.speed;
    if (next) trimStartTo(next, next.start + x);
    c.start += x;
  }
  return x;
}

/** Raccord (roll) : déplace le point de montage entre deux clips. side : 'end' (avec le suivant) ou 'start' (avec le précédent). */
export function roll(p, clips, d, side = 'end') {
  const all = expand(p, clips);
  const fd = frameDur(p);
  const pairs = [];
  for (const c of all) {
    const n = neighbours(p, c);
    const L = side === 'end' ? c : n.prev, R = side === 'end' ? n.next : c;
    if (L && R) pairs.push({ L, R });
  }
  if (!pairs.length) return 0;
  let lo = -Infinity, hi = Infinity;
  for (const { L, R } of pairs) {
    lo = Math.max(lo, -(clipDuration(L) - fd), -R.in / R.speed);
    hi = Math.min(hi, clipDuration(R) - fd);
    const s = sourceDuration(p, L);
    if (Number.isFinite(s)) hi = Math.min(hi, (s - L.out) / L.speed);
  }
  const x = clamp(d, lo, hi);
  if (!x) return 0;
  for (const { L, R } of pairs) { L.out += x * L.speed; trimStartTo(R, R.start + x); }
  return x;
}

/* ---------- Montage à trois / quatre points, insertion et écrasement ---------- */

/**
 * spec : { mediaId, srcIn?, srcOut?, dstIn?, dstOut?, mode: 'insert'|'overwrite', videoTrack?, audioTrack? }.
 * Trois points suffisent ; avec quatre, la vitesse s'ajuste pour remplir (fit to fill). Renvoie les ids créés.
 */
export function threePoint(p, spec) {
  const m = findMedia(p, spec.mediaId);
  if (!m) throw new Error('Média introuvable.');
  const ok = (v) => Number.isFinite(v);
  let { srcIn, srcOut, dstIn, dstOut } = spec;
  srcIn = ok(srcIn) ? srcIn : null; srcOut = ok(srcOut) ? srcOut : null;
  dstIn = ok(dstIn) ? dstIn : null; dstOut = ok(dstOut) ? dstOut : null;
  let speed = 1, dur;
  if (dstIn != null && dstOut != null) {
    dur = dstOut - dstIn;
    if (dur <= EPS) throw new Error('Le point de sortie doit suivre le point d’entrée.');
    if (srcIn != null && srcOut != null) speed = (srcOut - srcIn) / dur;
    else if (srcIn != null) srcOut = srcIn + dur;
    else if (srcOut != null) srcIn = srcOut - dur;
    else { srcIn = 0; srcOut = dur; }
  } else {
    srcIn ??= 0; srcOut ??= m.duration;
    dur = srcOut - srcIn;
    if (dstIn == null && dstOut != null) dstIn = dstOut - dur;
    dstIn ??= 0;
  }
  if (srcIn < -EPS || srcOut > m.duration + 1e-3 || srcOut - srcIn <= EPS) throw new Error('Points source hors du média.');
  srcIn = Math.max(0, srcIn); srcOut = Math.min(m.duration, srcOut);
  if (dstIn < 0) throw new Error('Point d’entrée avant le début de la timeline.');
  const ids = [];
  const link = m.hasVideo && m.hasAudio ? uid('lnk') : null;
  const kinds = [m.hasVideo && 'video', m.hasAudio && 'audio'].filter(Boolean);
  const target = (kind, pref) => {
    const t = p.tracks.find((x) => x.id === pref && x.kind === kind) || p.tracks.find((x) => x.kind === kind && !x.locked) || p.tracks.find((x) => x.kind === kind);
    if (!t) throw new Error(`Aucune piste ${kind === 'video' ? 'vidéo' : 'audio'}.`);
    if (t.locked) throw new Error(`La piste ${t.name} est verrouillée.`);
    return t;
  };
  const tracks = kinds.map((k) => target(k, k === 'video' ? spec.videoTrack : spec.audioTrack));
  const clipDur = (srcOut - srcIn) / speed;
  if (spec.mode === 'insert') openGap(p, dstIn, clipDur);
  for (const tr of tracks) {
    const c = makeClip(tr.id, dstIn, { mediaId: m.id, name: m.name, in: srcIn, out: srcOut, speed, link });
    if (spec.mode !== 'insert') clearRange(p, tr.id, dstIn, dstIn + clipDur);
    p.clips.push(c);
    ids.push(c.id);
  }
  return ids;
}

/* ---------- Vitesse et retiming ---------- */

export function setSpeed(p, clips, speed, ripple = false) {
  const s = clamp(Number(speed) || 1, 0.05, 32);
  for (const c of expand(p, clips)) {
    const oldEnd = clipEnd(c);
    c.speed = s;
    const delta = clipEnd(c) - oldEnd;
    if (ripple) rippleShift(p, new Set([c.trackId]), oldEnd, delta, new Set([c.id]));
    else if (delta > EPS) clearRange(p, c.trackId, oldEnd, clipEnd(c), new Set([c.id]));
  }
}

/** Fige les paramètres animés d'un clip à l'instant local t (sans images clés). */
function bakeStatic(c, local) {
  for (const r of [c.transform, c.audio, c.generator, ...c.effects].filter(Boolean)) {
    for (const k of Object.keys(r.keyframes || {})) { r.params[k] = paramValue(r, k, local); delete r.keyframes[k]; }
  }
}

/** Image figée à t (secondes) sur le clip donné : coupe, insère un vide de `dur` secondes, y pose l'image. */
export function freeze(p, clip, t, dur = 2) {
  if (!clip.mediaId) throw new Error('Image figée : un clip média est requis.');
  if (t < clip.start - EPS || t >= clipEnd(clip) - EPS) throw new Error('La tête de lecture doit être sur le clip.');
  const right = splitClip(p, clip, t);
  const base = right || clip;
  openGap(p, t, dur);
  const eps = 1e-4;
  const f = structuredClone(base);
  f.id = uid('clp'); f.link = null; f.start = t; f.name = `${base.name} (image figée)`;
  f.out = f.in + eps; f.speed = eps / dur;
  f.transitions = { in: null, out: null };
  bakeStatic(f, 0);
  f.ext = { ...f.ext, [ID]: { freeze: true } };
  p.clips.push(f);
  return f.id;
}

/** Rampe de vitesse : points [{ p: 0..1 (position dans la source), s: vitesse }] → segments à vitesse constante. */
export function ramp(p, clip, points, segments = 16) {
  const pts = [...points].sort((a, b) => a.p - b.p);
  const speedAt = (u) => {
    if (u <= pts[0].p) return pts[0].s;
    for (let i = 1; i < pts.length; i++) if (u <= pts[i].p) { const a = pts[i - 1], b = pts[i]; return a.s + (b.s - a.s) * ((u - a.p) / Math.max(EPS, b.p - a.p)); }
    return pts.at(-1).s;
  };
  const group = groupOf(p, clip).filter((c) => Math.abs(c.start - clip.start) < EPS && Math.abs(c.in - clip.in) < EPS && Math.abs(c.out - clip.out) < EPS);
  const rid = uid('rmp');
  const links = Array.from({ length: segments }, (_, i) => (i === 0 ? clip.link : uid('lnk')));
  const made = new Set(group.map((c) => c.id));
  const oldEnds = new Map(group.map((c) => [c.trackId, clipEnd(c)]));
  const newEnds = new Map();
  for (const c of group) {
    const src = c.out - c.in, o = { in: c.in, speed: c.speed, rec: structuredClone(c) };
    let start = c.start;
    for (let i = 0; i < segments; i++) {
      const s = clamp(speedAt((i + 0.5) / segments), 0.05, 32);
      const seg = i === 0 ? c : structuredClone(o.rec);
      if (i > 0) { seg.id = uid('clp'); bakeStatic(seg, (src * (i / segments)) / o.speed); p.clips.push(seg); made.add(seg.id); seg.transitions = { in: null, out: seg.transitions?.out || null }; }
      seg.link = clip.link ? links[i] : null;
      seg.in = o.in + (src * i) / segments; seg.out = o.in + (src * (i + 1)) / segments; seg.speed = s; seg.start = start;
      seg.ext = { ...seg.ext, [ID]: { ramp: rid } };
      if (i < segments - 1 && c.transitions) c.transitions.out = i === 0 ? null : c.transitions.out;
      start = clipEnd(seg);
    }
    newEnds.set(c.trackId, start);
  }
  for (const [tr, oe] of oldEnds) rippleShift(p, new Set([tr]), oe, newEnds.get(tr) - oe, made);
  return rid;
}

/* ---------- Clips composés / groupés ---------- */

export function group(p, clips) {
  const link = uid('lnk');
  for (const c of expand(p, clips)) c.link = link;
  return link;
}
export function ungroup(p, clips) { for (const c of expand(p, clips)) c.link = null; }

/** Enregistre les clips comme modèle réutilisable (clip composé) ; les originaux sont groupés. */
export function createCompound(p, clips, name) {
  if (clips.length < 2) throw new Error('Sélectionnez au moins deux clips.');
  const t0 = Math.min(...clips.map((c) => c.start));
  const t1 = Math.max(...clips.map((c) => clipEnd(c)));
  const comp = {
    id: uid('cmp'), name: name || `Composé ${data(p).compounds.length + 1}`, duration: t1 - t0,
    clips: clips.map((c) => ({ ...structuredClone(c), start: c.start - t0, trackIndex: p.tracks.findIndex((x) => x.id === c.trackId), trackKind: p.tracks.find((x) => x.id === c.trackId)?.kind })),
  };
  data(p).compounds.push(comp);
  group(p, clips);
  return comp.id;
}

export function insertCompound(p, id, at) {
  const comp = data(p).compounds.find((x) => x.id === id);
  if (!comp) throw new Error('Clip composé introuvable.');
  const link = uid('lnk'), ids = [];
  for (const sc of comp.clips) {
    let tr = p.tracks[sc.trackIndex];
    if (!tr || tr.kind !== sc.trackKind || tr.locked) tr = p.tracks.find((x) => x.kind === sc.trackKind && !x.locked);
    if (!tr) continue;
    const c = structuredClone(sc);
    delete c.trackIndex; delete c.trackKind;
    Object.assign(c, { id: uid('clp'), trackId: tr.id, start: at + sc.start, link, name: sc.name });
    clearRange(p, tr.id, c.start, c.start + clipDuration(c));
    p.clips.push(c);
    ids.push(c.id);
  }
  return ids;
}

/* ---------- Copier / coller d'attributs ---------- */
export const ATTR_PARTS = [
  ['transform', 'Transformation'], ['audio', 'Volume'], ['effects', 'Effets vidéo'], ['audioEffects', 'Effets audio'], ['blend', 'Fusion'], ['speed', 'Vitesse'],
];

export function copyAttrs(c) {
  return structuredClone({ transform: c.transform, audio: c.audio, effects: c.effects, audioEffects: c.audioEffects, blend: c.blend, speed: c.speed });
}

export function pasteAttrs(p, clips, attrs, parts = ['transform', 'audio', 'effects', 'audioEffects', 'blend']) {
  for (const c of clips) {
    const a = structuredClone(attrs);
    for (const k of parts) {
      if (k === 'effects' || k === 'audioEffects') c[k] = a[k].map((fx) => ({ ...fx, id: uid('fx') }));
      else if (k === 'speed') c.speed = a.speed;
      else c[k] = a[k];
    }
  }
}

/* ---------- Marqueurs ---------- */
export const MARKER_COLORS = ['#eab308', '#ef4444', '#22c55e', '#3b82f6', '#a855f7', '#f97316'];
export const MARKER_COLOR_NAMES = { '#eab308': 'Jaune', '#ef4444': 'Rouge', '#22c55e': 'Vert', '#3b82f6': 'Bleu', '#a855f7': 'Violet', '#f97316': 'Orange' };

export function addMarker(p, m) {
  const mk = { id: uid('mrk'), time: m.time, duration: m.duration || 0, name: m.name || `Marqueur ${p.markers.length + 1}`, color: m.color || MARKER_COLORS[0], note: m.note || '' };
  p.markers.push(mk);
  p.markers.sort((a, b) => a.time - b.time);
  return mk.id;
}

export { findClip };
