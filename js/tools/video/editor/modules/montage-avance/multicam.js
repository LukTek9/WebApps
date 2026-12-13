/**
 * multicam.js — Multicam : synchro (audio ou point source), programme sur la timeline, commutation d'angle,
 * visionneuse d'angles. Les angles sont des médias du projet ; le « programme » est une suite de clips normaux
 * (marqués clip.ext['montage-avance'].mc) : aucune dépendance au moteur, tout reste annulable et exportable.
 */
import { h, uid, EPS } from '../../core/util.js';
import { clipEnd, splitClip, findMedia, makeClip, clearRange } from '../../core/project.js';
import { ID, data } from './ops.js';
import { proxyActive } from './proxy.js';

const PER_SEC = 100;

/** Enveloppe d'énergie « filtrée passe-haut » : met en avant les attaques (claps, voix) plutôt que le niveau moyen. */
function envelope(peaks, seconds) {
  const n = Math.min(peaks.length, Math.round(seconds * PER_SEC));
  const out = new Float32Array(n), win = 50;
  let acc = 0;
  for (let i = 0; i < n; i++) { acc += peaks[i]; if (i >= win) acc -= peaks[i - win]; out[i] = peaks[i] - acc / Math.min(i + 1, win); }
  return out;
}

/**
 * Décalage (s) tel que temps_média_autre = temps_média_réf + décalage. Corrélation croisée sur les `seconds`
 * premières secondes, décalage maximal ±maxLag secondes. Renvoie { offset, score } (score ∈ [0, 1]).
 */
export function syncOffset(refPeaks, otherPeaks, { seconds = 90, maxLag = 30 } = {}) {
  const a = envelope(refPeaks, seconds), b = envelope(otherPeaks, seconds + maxLag);
  const lagMax = Math.round(maxLag * PER_SEC);
  let best = -Infinity, bestLag = 0, energyA = 0;
  for (let i = 0; i < a.length; i++) energyA += a[i] * a[i];
  for (let L = -lagMax; L <= lagMax; L++) {
    let s = 0, e = 0, n = 0;
    for (let i = Math.max(0, -L), end = Math.min(a.length, b.length - L); i < end; i++) { const y = b[i + L]; s += a[i] * y; e += y * y; n++; }
    if (n < 100) continue;
    const score = s / Math.sqrt((energyA * e) || 1);
    if (score > best) { best = score; bestLag = L; }
  }
  return { offset: bestLag / PER_SEC, score: Math.max(0, best) };
}

/** Programme multicam. spec : { name, mediaIds, offsets[], at, videoTrack?, audioTrack?, audioAngle? }. */
export function createMulticam(p, spec) {
  const { mediaIds, offsets } = spec;
  if (mediaIds.length < 2) throw new Error('Un multicam demande au moins deux angles.');
  const medias = mediaIds.map((id) => findMedia(p, id));
  if (medias.some((m) => !m || !m.hasVideo)) throw new Error('Chaque angle doit être une vidéo.');
  const m0 = Math.max(0, ...offsets.map((o) => -o));
  const m1 = Math.min(...medias.map((m, i) => m.duration - offsets[i]));
  if (m1 - m0 < 0.1) throw new Error('Les angles ne se recouvrent pas assez.');
  const mc = {
    id: uid('mcm'), name: spec.name || `Multicam ${data(p).multicams.length + 1}`, m0, m1, at: spec.at,
    angles: medias.map((m, i) => ({ mediaId: m.id, name: m.name, offset: offsets[i] })),
  };
  data(p).multicams.push(mc);
  const link = uid('lnk'), ids = [];
  const vt = p.tracks.find((t) => t.id === spec.videoTrack && t.kind === 'video') || p.tracks.find((t) => t.kind === 'video' && !t.locked);
  const aAngle = spec.audioAngle ?? 0;
  const place = (track, angle, audio) => {
    const m = medias[angle], off = offsets[angle];
    const c = makeClip(track.id, spec.at, { mediaId: m.id, name: audio ? `${mc.name} (son)` : `${mc.name} · ${m.name}`, in: m0 + off, out: m1 + off, link });
    c.ext = { [ID]: { mc: { id: mc.id, angle, audio } } };
    clearRange(p, track.id, c.start, c.start + (m1 - m0));
    p.clips.push(c);
    ids.push(c.id);
  };
  place(vt, 0, false);
  const at = p.tracks.find((t) => t.id === spec.audioTrack && t.kind === 'audio') || p.tracks.find((t) => t.kind === 'audio' && !t.locked);
  if (at && medias[aAngle].hasAudio) place(at, aAngle, true);
  return { id: mc.id, clips: ids };
}

const progClip = (p, mcId, t) => p.clips.find((c) => c.ext?.[ID]?.mc?.id === mcId && !c.ext[ID].mc.audio && t >= c.start - EPS && t < clipEnd(c) - EPS);

/** Bascule le programme sur l'angle `angle` à partir de t (jusqu'au prochain changement d'angle). */
export function switchAngle(p, mcId, angle, t) {
  const mc = data(p).multicams.find((x) => x.id === mcId);
  if (!mc) throw new Error('Multicam introuvable.');
  const a = mc.angles[angle];
  if (!a) throw new Error('Angle inexistant.');
  const c = progClip(p, mcId, t);
  if (!c) throw new Error('La tête de lecture doit être sur le programme multicam.');
  const old = c.ext[ID].mc.angle;
  if (old === angle) return c.id;
  const target = Math.abs(t - c.start) < EPS ? c : splitClip(p, c, t);
  if (!target) throw new Error('Coupe impossible ici.');
  const m = target.in - mc.angles[old].offset;
  const len = target.out - target.in;
  const media = findMedia(p, a.mediaId);
  target.mediaId = a.mediaId;
  target.in = m + a.offset;
  target.out = Math.min(media.duration, target.in + len);
  target.name = `${mc.name} · ${a.name}`;
  target.ext = { ...target.ext, [ID]: { mc: { id: mcId, angle } } };
  return target.id;
}

/** Temps « multicam » (temps du média de référence) à l'instant timeline t, ou null hors programme. */
export function mcTime(p, mc, t) {
  const c = progClip(p, mc.id, t);
  return c ? c.in + (t - c.start) * c.speed - mc.angles[c.ext[ID].mc.angle].offset : null;
}

/* ---------- Panneau ---------- */
export function mountMulticam(el, ed) {
  el.classList.add('ma-panel');
  const sel = h('select', { 'aria-label': 'Multicam' });
  const syncSel = h('select', { 'aria-label': 'Méthode de synchronisation' },
    h('option', { value: 'audio' }, 'Synchro par l’audio'), h('option', { value: 'marker' }, 'Synchro par point source'), h('option', { value: 'none' }, 'Sans synchro'));
  const make = h('button', { type: 'button', class: 'btn btn-primary ma-btn' }, 'Créer depuis les médias cochés');
  const angles = h('div', { class: 'ma-angles', role: 'group', 'aria-label': 'Angles' });
  const info = h('p', { class: 'ma-hint', role: 'status' });
  const quality = h('select', { 'aria-label': 'Qualité de lecture' }, h('option', { value: '1' }, 'Lecture : pleine'), h('option', { value: '0.5' }, 'Lecture : 1/2'), h('option', { value: '0.25' }, 'Lecture : 1/4'));
  const useProxy = h('input', { type: 'checkbox' });
  const build = h('button', { type: 'button', class: 'btn btn-secondary ma-btn' }, 'Créer les proxys (cochés)');
  const pinfo = h('p', { class: 'ma-hint', role: 'status' });
  quality.addEventListener('change', () => ed.exec('montage-avance.quality', { value: Number(quality.value) }));
  useProxy.addEventListener('change', () => ed.exec('montage-avance.proxy-toggle', { on: useProxy.checked }));
  build.addEventListener('click', () => ed.exec('montage-avance.proxy-build'));
  el.append(h('div', { class: 'ma-row' }, syncSel, make), info, h('div', { class: 'ma-row' }, sel), angles,
    h('section', { class: 'ma-sec' }, h('h3', { class: 'ma-sec__t' }, 'Lecture'), h('div', { class: 'ma-row' }, quality, build), h('label', { class: 'ma-checks' }, useProxy, 'Utiliser les proxys'), pinfo));
  make.addEventListener('click', () => ed.exec('montage-avance.multicam-create', { sync: syncSel.value }));
  const cur = () => data(ed.project).multicams.find((m) => m.id === sel.value) || data(ed.project).multicams[0];
  let tiles = [], pending = false, last = 0;
  let lastAt = null; // multicam sous la tête : suivi quand il change (un choix manuel reste tant qu'on n'en change pas)

  async function paint() {
    const mc = cur();
    if (!mc || !tiles.length) return;
    const m = mcTime(ed.project, mc, ed.time);
    await Promise.all(tiles.map(async ({ cv, a }) => {
      const g = cv.getContext('2d');
      const src = ed.pool.get(a.mediaId)?.video;
      g.fillStyle = '#000'; g.fillRect(0, 0, cv.width, cv.height);
      if (!src || m == null) return;
      const f = await src.getFrame(m + a.offset + src.startTime).catch(() => null);
      try { if (f) g.drawImage(f, 0, 0, cv.width, cv.height); } finally { f?.close(); }
    }));
  }
  const schedule = () => {
    // La visionneuse suit le multicam sous la tête de lecture.
    const at = [...data(ed.project).multicams].reverse().find((m) => mcTime(ed.project, m, ed.time) != null);
    if (at && at.id !== lastAt) { lastAt = at.id; if (at.id !== sel.value) { render(at.id); return; } }
    if (pending) return;
    pending = true;
    setTimeout(() => { pending = false; last = performance.now(); paint(); }, Math.max(0, 120 - (performance.now() - last)));
  };

  function render(keep = sel.value) {
    const d = data(ed.project);
    quality.value = String(d.quality || 1);
    useProxy.checked = !!d.proxy.on;
    const n = Object.keys(d.proxy.items).length;
    pinfo.textContent = n ? `${n} proxy(s) · ${[...ed.pool.keys()].filter((id) => proxyActive(ed, id)).length} actif(s)` : '';
    const list = d.multicams;
    sel.replaceChildren(...list.map((m) => h('option', { value: m.id, selected: m.id === keep }, m.name)));
    const mc = cur();
    angles.replaceChildren();
    tiles = [];
    info.textContent = list.length ? '' : 'Cochez deux vidéos ou plus dans Chutiers, puis créez le multicam.';
    if (!mc) return;
    mc.angles.forEach((a, i) => {
      const cv = h('canvas', { width: '160', height: '90', 'aria-hidden': 'true' });
      const b = h('button', { type: 'button', class: 'ma-angle', title: `Basculer sur l’angle ${i + 1} (Alt+${i + 1})` }, cv, h('span', {}, `${i + 1}. ${a.name}`));
      b.addEventListener('click', () => ed.exec('montage-avance.multicam-angle', { angle: i, mc: mc.id }));
      angles.append(b);
      tiles.push({ cv, a });
    });
    schedule();
  }
  sel.addEventListener('change', () => render());
  render();
  const offs = [ed.on('change', (e) => { if (e?.reason !== 'live') render(); }), ed.on('time', schedule), ed.on('media', schedule), ed.on('montage-avance:proxy', render)];
  return () => offs.forEach((f) => f());
}

