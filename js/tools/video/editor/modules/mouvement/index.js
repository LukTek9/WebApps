/**
 * Module « Mouvement, suivi et restauration » : suivi de points/zones, stabilisation, rolling shutter,
 * objectif, repérage de plans, ralenti fluide par flux optique, débruitage, désentrelacement,
 * mise à l'échelle et recadrage intelligent. Algorithmes maison (algos.js), calculs lourds en Worker.
 *
 * Données projet : project.ext.mouvement = { motion: cache des analyses, tracks: suivis, shots: coupes par média }.
 */
import { uid } from '../../core/util.js';
import { splitClip, paramValues, clipDuration, clearRange, clipEnd } from '../../core/project.js';
import * as A from './algos.js';
import { registerEffects, ASPECTS } from './effects.js';
import { MOD, compute, runTask, cancelTask, videoClip, sourceOf, workSize, readFrames, localTime, motionAnalysis, cacheMotion, motionObjects } from './analysis.js';
import { bakeSlowMotion, bakeDenoise, bakeUpscale } from './bake.js';
import { bindEditor } from './live.js';
import { mountPanel, mountOverlay } from './ui.js';

const r4 = (v) => Math.round(v * 1e4) / 1e4;
const FX = (id) => `${MOD}.${id}`;

/**
 * Effets qui lisent la source brute (pixels d'origine, images voisines « sans les effets ») : en tête de liste et dans
 * cet ordre, sinon ils ne correspondraient plus à l'image reçue des effets précédents.
 */
const LEAD = ['echelle', 'ralenti', 'debruitage-temporel'].map(FX);
/** Index d'insertion d'un effet après les effets de tête qui le précèdent (après tous pour un effet ordinaire). */
function leadAt(c, type) {
  const rank = LEAD.includes(type) ? LEAD.indexOf(type) : LEAD.length;
  let i = 0;
  while (i < c.effects.length && LEAD.includes(c.effects[i].type) && LEAD.indexOf(c.effects[i].type) < rank) i++;
  return i;
}

/** Ajoute (ou remplace) un effet du module sur un clip ; `at` : 'start' | 'end' | index. */
function upsertEffect(c, type, params, keyframes = {}, at = 'end') {
  let fx = c.effects.find((f) => f.type === type);
  if (!fx) {
    fx = { id: uid('fx'), type, enabled: true, params: {}, keyframes: {} };
    if (at === 'end') c.effects.push(fx); else c.effects.splice(at === 'start' ? 0 : at, 0, fx);
  }
  fx.params = { ...params };
  fx.keyframes = keyframes;
  return fx;
}

/** Images clés simplifiées d'une série par image source (k0 + i). */
const keysOf = (clip, k0, fps, values, tol) => A.simplifyKeys(values.map((v, i) => ({ t: r4(localTime(clip, k0 + i, fps)), v: r4(v) })), tol);

/* ---------- Stabilisation et rolling shutter ---------- */

async function stabilize(editor, { clipId, smooth = 0.6, mode = 'rotation', crop = true } = {}) {
  const clip = videoClip(editor, clipId);
  return runTask(editor, 'Stabilisation', async (task) => {
    const an = await motionAnalysis(editor, clip, task);
    const plan = A.planStabilization(motionObjects(an), { w: an.w, h: an.h, fps: an.fps, smooth, mode, crop });
    editor.mutate('Stabiliser', (p) => {
      cacheMotion(p, an);
      const c = p.clips.find((x) => x.id === clip.id);
      const kf = {
        dx: keysOf(c, an.k0, an.fps, plan.map((f) => f.dx), 0.01),
        dy: keysOf(c, an.k0, an.fps, plan.map((f) => f.dy), 0.01),
        rot: keysOf(c, an.k0, an.fps, plan.map((f) => f.rot), 0.005),
        zoom: keysOf(c, an.k0, an.fps, plan.map((f) => f.zoom), 0.0005),
      };
      const after = Math.max(leadAt(c), c.effects.findIndex((f) => f.type === FX('obturateur')) + 1);
      upsertEffect(c, FX('stabilisation'), { dx: 0, dy: 0, rot: 0, zoom: plan[0]?.zoom ?? 1 }, kf, after);
      c.ext[MOD] = { ...(c.ext[MOD] || {}), stab: { smooth, mode, crop } };
    });
    return plan;
  });
}

async function rollingShutter(editor, { clipId, readout = 0.6 } = {}) {
  const clip = videoClip(editor, clipId);
  return runTask(editor, 'Rolling shutter', async (task) => {
    const an = await motionAnalysis(editor, clip, task);
    const m = an.motions;
    // Vitesse par image (moyenne des mouvements entrant et sortant), en % de la largeur / hauteur.
    const v = (j) => m.map((_, k) => ((m[Math.max(1, k)]?.[j] ?? 0) + (m[Math.min(m.length - 1, k + 1)]?.[j] ?? 0)) / 2);
    const vx = A.smoothSeries(v(0), 1).map((d) => (d / an.w) * 100), vy = A.smoothSeries(v(1), 1).map((d) => (d / an.h) * 100);
    editor.mutate('Corriger le rolling shutter', (p) => {
      cacheMotion(p, an);
      const c = p.clips.find((x) => x.id === clip.id);
      upsertEffect(c, FX('obturateur'), { vx: 0, vy: 0, readout }, { vx: keysOf(c, an.k0, an.fps, vx, 0.01), vy: keysOf(c, an.k0, an.fps, vy, 0.01) }, leadAt(c));
    });
  });
}

/* ---------- Suivi ---------- */

async function track(editor, { clipId, x = null, y = null, size = 0.05, mode = 'point', from = editor.time, name } = {}) {
  const clip = videoClip(editor, clipId);
  return runTask(editor, 'Suivi de mouvement', async (task) => {
    const { meta, fps, k0, k1 } = sourceOf(editor, clip);
    const { w, h } = workSize(meta, 320);
    const mt = clip.in + Math.max(0, from - clip.start) * clip.speed;
    const ks = A.clamp(Math.round(mt * fps), k0, k1);
    const half = A.clamp(size * w, 5, 16);
    let px = x == null ? null : x * w, py = y == null ? null : y * h;
    let st = null, prev = null, vel = [0, 0], lost = 0;
    const samples = [];
    await readFrames(editor, clip, {
      w, h, from: ks, to: k1, task,
      onFrame: async (k, rgba, i, n) => {
        const g = A.toGray(rgba, w, h);
        if (!prev) {
          if (px == null) ({ x: px, y: py } = A.bestFeature(g, w, h));
          if (mode === 'zone') st = A.createZoneTracker(px, py, Math.max(8, size * w));
        } else if (st) {
          const ns = await compute('stepZoneTracker', st, prev, g, w, h, { guess: vel });
          if (ns.ok) { vel = [ns.cx - st.cx, ns.cy - st.cy]; st = ns; } else lost++;
          px = st.cx; py = st.cy;
        } else {
          const r = await compute('trackPoint', prev, g, w, h, px, py, { r: Math.round(half), R: 12, guess: vel });
          if (r.ok) { vel = [r.x - px, r.y - py]; px = r.x; py = r.y; } else lost++;
        }
        samples.push([r4(k / fps), r4(px / w), r4(py / h), st ? r4((st.rot * 180) / Math.PI) : 0, st ? r4(st.scale) : 1]);
        prev = g;
        task.progress((i + 1) / n, `Suivi : image ${i + 1} / ${n}`);
      },
    });
    let out = null;
    editor.mutate('Suivi de mouvement', (p) => {
      const ext = p.ext[MOD];
      out = { id: uid('suivi'), name: name || `Suivi ${ext.tracks.length + 1}`, clipId: clip.id, mediaId: clip.mediaId, fps, mode, lost, samples };
      ext.tracks = [...ext.tracks, out].slice(-20);
    });
    return out;
  });
}

/** Position (pixels projet, depuis le centre) d'un point source normalisé, selon la transformation du clip suivi. */
function trackPoints(p, trk, src, fromStart, dur) {
  const meta = p.media.find((m) => m.id === trk.mediaId);
  const { width: W, height: H } = p.settings;
  const fit = Math.min(W / meta.width, H / meta.height);
  const lw = meta.width * fit, lh = meta.height * fit;
  const pts = [];
  for (const [mt, nx, ny, rot, sc] of trk.samples) {
    const T = src.start + (mt - src.in) / src.speed, local = T - fromStart;
    if (local < -1e-6 || local > dur + 1e-6) continue;
    const tr = paramValues(src.transform, T - src.start);
    const s = Number(tr.scale ?? 1), a = ((Number(tr.rotation) || 0) * Math.PI) / 180;
    const lx = (nx - 0.5) * lw * s, ly = (ny - 0.5) * lh * s;
    pts.push({ t: r4(local), nx, ny, x: (Number(tr.x) || 0) + Math.cos(a) * lx - Math.sin(a) * ly, y: (Number(tr.y) || 0) + Math.sin(a) * lx + Math.cos(a) * ly, rot, sc });
  }
  return pts;
}

function applyTrack(editor, { trackId, targetId, position = true, scale = true, rotation = true, relative = true } = {}) {
  const p0 = editor.project;
  const trk = p0.ext[MOD]?.tracks.find((t) => t.id === trackId);
  if (!trk) throw new Error('Suivi introuvable.');
  const src = p0.clips.find((c) => c.id === trk.clipId);
  if (!src) throw new Error('Le clip suivi n’existe plus.');
  const target = p0.clips.find((c) => c.id === targetId);
  if (!target || p0.tracks.find((t) => t.id === target.trackId)?.kind !== 'video') throw new Error('Choisissez un clip vidéo ou un titre cible.');
  const pts = trackPoints(p0, trk, src, target.start, clipDuration(target));
  if (pts.length < 2) throw new Error('Le suivi ne recouvre pas le clip cible.');
  editor.mutate('Appliquer le suivi', (p) => {
    const rec = p.clips.find((c) => c.id === targetId).transform;
    rec.keyframes ||= {};
    const base = paramValues(rec, pts[0].t), q0 = pts[0];
    const set = (key, fn, tol) => { rec.keyframes[key] = A.simplifyKeys(pts.map((q) => ({ t: q.t, v: r4(fn(q)) })), tol); };
    if (position) {
      set('x', (q) => (relative ? Number(base.x) + q.x - q0.x : q.x), 0.25);
      set('y', (q) => (relative ? Number(base.y) + q.y - q0.y : q.y), 0.25);
    }
    if (scale && trk.mode === 'zone') set('scale', (q) => Number(base.scale ?? 1) * (q.sc / q0.sc), 0.001);
    if (rotation && trk.mode === 'zone') set('rotation', (q) => Number(base.rotation || 0) + q.rot - q0.rot, 0.05);
  });
}

/* ---------- Plans ---------- */

async function detectShots(editor, { clipId, sensitivity = 0.5, split = true } = {}) {
  const clip = videoClip(editor, clipId);
  return runTask(editor, 'Repérage des plans', async (task) => {
    const { meta, fps, k0, k1 } = sourceOf(editor, clip);
    const { w, h } = workSize(meta, 64);
    const diffs = [0];
    let prev = null;
    await readFrames(editor, clip, {
      w, h, from: k0, to: k1, task,
      onFrame: (k, rgba, i, n) => { if (prev) diffs.push(A.frameDifference(prev, rgba, w, h)); prev = rgba; task.progress((i + 1) / n, `Plans : image ${i + 1} / ${n}`); },
    });
    const times = A.detectCuts(diffs, { sensitivity, minGap: Math.max(2, Math.round(fps * 0.3)) }).map((i) => r4((k0 + i) / fps));
    editor.mutate(split && times.length ? 'Découper en plans' : 'Repérer les plans', (p) => {
      p.ext[MOD].shots[clip.mediaId] = times;
      if (!split) return;
      const c = p.clips.find((x) => x.id === clip.id);
      const group = c.link ? p.clips.filter((o) => o.link === c.link) : [c];
      for (const mt of [...times].sort((a, b) => b - a)) {
        const T = c.start + (mt - c.in) / c.speed;
        const rights = group.map((o) => splitClip(p, o, T)).filter(Boolean);
        if (c.link) { const l = uid('lnk'); for (const r of rights) r.link = l; }
      }
    });
    return times;
  });
}

/* ---------- Restauration en direct (aperçu et export) ; `bake: true` : recalcul en fichier comme avant ---------- */

/** Ralenti fluide : vitesse du clip ÷ factor + effet « Ralenti fluide » (images intermédiaires par flux optique). */
function slowMotion(editor, { clipId, factor = 2 } = {}) {
  const clip = videoClip(editor, clipId);
  editor.mutate('Ralenti fluide', (p) => {
    const c = p.clips.find((x) => x.id === clip.id);
    c.speed /= Math.max(1, factor);
    c.link = null; // le son lié n'est pas ralenti : on le délie
    clearRange(p, c.trackId, c.start, clipEnd(c), new Set([c.id]));
    upsertEffect(c, FX('ralenti'), {}, {}, leadAt(c, FX('ralenti')));
  });
}

function liveDenoise(editor, { clipId, strength = 0.6 } = {}) {
  const clip = videoClip(editor, clipId);
  editor.mutate('Réduction du bruit temporelle', (p) => {
    const c = p.clips.find((x) => x.id === clip.id);
    upsertEffect(c, FX('debruitage-temporel'), { strength, range: '2', search: 2 }, {}, leadAt(c, FX('debruitage-temporel')));
  });
}

function liveUpscale(editor, { clipId, kernel = 'lanczos' } = {}) {
  const clip = videoClip(editor, clipId);
  editor.mutate('Mise à l’échelle', (p) => {
    const c = p.clips.find((x) => x.id === clip.id);
    upsertEffect(c, FX('echelle'), { kernel }, {}, leadAt(c, FX('echelle')));
  });
}

/* ---------- Recadrage intelligent ---------- */

function reframe(editor, { clipId, aspect = '9:16', trackId = null, adaptProject = true, smooth = 0.5, zoom = 1 } = {}) {
  const clip = videoClip(editor, clipId);
  const asp = (ASPECTS.find((a) => a.value === aspect) || ASPECTS[0]).ratio;
  const p0 = editor.project;
  const meta = p0.media.find((m) => m.id === clip.mediaId);
  const trk = trackId ? p0.ext[MOD].tracks.find((t) => t.id === trackId) : null;
  if (trackId && (!trk || trk.mediaId !== clip.mediaId)) throw new Error('Ce suivi ne porte pas sur ce clip.');
  editor.mutate('Recadrage intelligent', (p) => {
    const s = p.settings;
    if (adaptProject) {
      const short = Math.min(s.width, s.height);
      const even = (n) => Math.round(n / 2) * 2;
      if (asp < 1) { s.width = even(short); s.height = even(short / asp); } else { s.height = even(short); s.width = even(short * asp); }
    }
    const c = p.clips.find((x) => x.id === clip.id);
    const kf = {};
    if (trk) {
      const ow = Math.min(1, asp / (meta.width / meta.height));
      const pts = trackPoints(p, trk, c, c.start, clipDuration(c)).map((q) => ({ t: q.t, x: q.nx, y: q.ny }));
      const path = A.reframePath(pts, { fps: trk.fps, smooth, halfW: ow / zoom / 2, halfH: 0.5 / zoom });
      kf.cx = A.simplifyKeys(path.map((q) => ({ t: q.t, v: r4(q.x) })), 0.002);
      kf.cy = A.simplifyKeys(path.map((q) => ({ t: q.t, v: r4(q.y) })), 0.002);
    }
    upsertEffect(c, FX('recadrage'), { aspect, cx: 0.5, cy: 0.5, zoom }, kf, 'end');
    // Échelle du clip pour que la fenêtre remplisse le cadre du projet.
    const lh = meta.height * Math.min(s.width / meta.width, s.height / meta.height);
    c.transform.params.scale = r4(Math.min(s.width / (asp * lh), s.height / lh));
    delete c.transform.keyframes?.scale;
  });
}

/* ---------- Module ---------- */

export default {
  id: 'mouvement',
  name: 'Mouvement, suivi et restauration',
  version: 1,
  setup(api) {
    registerEffects(api);
    api.schema({ version: 1, defaults: () => ({ motion: {}, tracks: [], shots: {} }) });

    // En direct par défaut ; { bake: true } recalcule un fichier (export lourd, ou machine qui ne suit pas en lecture).
    const bake = (label, fn, live) => (editor, args = {}) => {
      if (!args.bake) return live(editor, args);
      const clip = videoClip(editor, args.clipId);
      return runTask(editor, label, (task) => fn(editor, clip, task, args));
    };
    const commands = [
      ['suivre', 'Suivre un point…', track],
      ['appliquer-suivi', 'Appliquer un suivi', applyTrack],
      ['stabiliser', 'Stabiliser le clip', stabilize],
      ['obturateur', 'Corriger le rolling shutter', rollingShutter],
      ['plans', 'Repérer et découper les plans', detectShots],
      ['ralenti', 'Ralenti fluide (flux optique)', bake('Ralenti fluide', bakeSlowMotion, slowMotion)],
      ['debruitage-temporel', 'Réduction du bruit temporelle', bake('Réduction du bruit', bakeDenoise, liveDenoise)],
      ['echelle', 'Mise à l’échelle de qualité', bake('Mise à l’échelle', bakeUpscale, liveUpscale)],
      ['recadrer', 'Recadrage intelligent', reframe],
    ];
    for (const [id, label, run] of commands) api.command({ id, label, run });
    api.command({ id: 'annuler', label: 'Annuler l’analyse en cours', run: (editor) => cancelTask(editor) });
    for (const [i, id] of ['stabiliser', 'obturateur', 'plans', 'ralenti', 'debruitage-temporel', 'echelle', 'recadrer'].entries()) {
      api.menu({ menu: 'Mouvement', label: commands.find((c) => c[0] === id)[1], command: id, order: 10 + i });
    }
    api.menu({ menu: 'Mouvement', label: 'Annuler l’analyse en cours', command: 'annuler', order: 90 });

    api.panel({ id: 'panel', title: 'Mouvement', icon: 'move', zone: 'right', order: 60, mount: mountPanel });
    api.previewOverlay({ id: 'point', mount: mountOverlay });

    api.onMount((editor) => {
      const unbind = bindEditor(editor);
      const link = Object.assign(document.createElement('link'), { rel: 'stylesheet', href: new URL('./style.css', import.meta.url) });
      document.head.append(link);
      return () => { link.remove(); unbind(); };
    });
  },
};
