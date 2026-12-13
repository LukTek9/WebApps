/** ops.js — Opérations du module sur le projet (appelées par les commandes ; toutes annulables via editor.mutate). */
import { clipEnd, clipDuration, paramValue, setKeyframe, splitClip, rippleShift, findTrack } from '../../core/project.js';
import { Registry } from '../../core/registry.js';
import { uid, EPS } from '../../core/util.js';
import { peakOf, detectSilences } from './measure.js';

export const DEFAULT_MIX = () => ({ tracks: {}, buses: [0, 0], master: 0 });
const lin2db = (x) => 20 * Math.log10(x);

/** Clips audio (piste audio, avec média) de la sélection. */
export const audioSel = (ed) => ed.selectedClips().filter((c) => findTrack(ed.project, c.trackId)?.kind === 'audio' && c.mediaId);

/** Trouve ou crée l'effet `type` sur un clip. */
export function ensureFx(ed, c, type) {
  let fx = c.audioEffects.find((f) => f.type === type);
  if (!fx) { fx = { id: uid('fx'), type, enabled: true, params: Registry.defaults(ed.registry.audioEffects.get(type)), keyframes: {} }; c.audioEffects.push(fx); }
  return fx;
}

/** Réglages d'une piste (ext.audio) avec valeurs par défaut. */
export const trackMix = (mix, id) => (mix.tracks[id] ||= { gain: 0, pan: 0, bus: 0, solo: false });

/** Reporte l'état du mixage (faders, pan, sous-groupes, solo, master) sur l'effet « Voie » de chaque clip audio. */
export function applyMix(ed, p) {
  const mix = (p.ext.audio ||= { v: 1, ...DEFAULT_MIX() });
  const anySolo = p.tracks.some((t) => t.kind === 'audio' && mix.tracks[t.id]?.solo);
  for (const c of p.clips) {
    const tr = p.tracks.find((t) => t.id === c.trackId);
    if (tr?.kind !== 'audio') continue;
    const m = trackMix(mix, tr.id), fx = ensureFx(ed, c, 'audio.strip');
    Object.assign(fx.params, { gain: m.gain, pan: m.pan, bus: m.bus ? mix.buses[m.bus - 1] : 0, master: mix.master, silent: anySolo && !m.solo });
  }
}

/** Change l'état du mixage puis le reporte sur les clips : une seule entrée d'historique. */
export function setMix(ed, label, fn) {
  ed.mutate(label, (p) => { p.ext.audio ||= { v: 1, ...DEFAULT_MIX() }; fn(p.ext.audio, p); applyMix(ed, p); });
}

/** Fondu d'entrée / sortie : images clés de volume. */
export function fade(ed, which, d = 0.5) {
  const clips = audioSel(ed);
  if (!clips.length) return ed.ui.toast('Sélectionnez un clip audio.');
  const ids = clips.map((c) => c.id);
  ed.mutate(which === 'in' ? 'Fondu d’entrée' : 'Fondu de sortie', (p) => {
    for (const c of p.clips.filter((x) => ids.includes(x.id))) fadeClip(c, which, d);
  });
}
// Le mixeur du cœur ignore une image clé posée pile à la fin du clip : la dernière est posée 1 ms avant.
const END = 0.001;
function fadeClip(c, which, d) {
  const dur = clipDuration(c), len = Math.min(d, dur - END);
  const base = c.audio.params.volume ?? 1;
  if (which === 'in') { const v = paramValue(c.audio, 'volume', len); setKeyframe(c.audio, 'volume', 0, 0); setKeyframe(c.audio, 'volume', len, v ?? base); }
  else { const v = paramValue(c.audio, 'volume', dur - len); setKeyframe(c.audio, 'volume', dur - len, v ?? base); setKeyframe(c.audio, 'volume', dur - END, 0); }
}

/** Fondu enchaîné entre deux clips audio sélectionnés (durée = chevauchement s'il existe, sinon `d`). */
export function crossfade(ed, d = 0.5) {
  const sel = audioSel(ed).sort((a, b) => a.start - b.start);
  if (sel.length !== 2) return ed.ui.toast('Sélectionnez deux clips audio.');
  const [a, b] = sel, overlap = clipEnd(a) - b.start, len = overlap > EPS ? overlap : d;
  ed.mutate('Fondu enchaîné audio', (p) => {
    fadeClip(p.clips.find((c) => c.id === a.id), 'out', len);
    fadeClip(p.clips.find((c) => c.id === b.id), 'in', len);
  });
}

/** Normalise la crête de chaque clip sélectionné à `target` dBFS (effet « Gain »). */
export function normalize(ed, target = -1) {
  const clips = audioSel(ed);
  if (!clips.length) return ed.ui.toast('Sélectionnez un clip audio.');
  ed.mutate('Normaliser', (p) => {
    for (const s of clips) {
      const buf = ed.pool.get(s.mediaId)?.audio, c = p.clips.find((x) => x.id === s.id);
      if (!buf) continue;
      const pk = peakOf(buf, c.in, c.out) * (c.audio.params.volume ?? 1);
      if (pk <= 0) continue;
      ensureFx(ed, c, 'audio.gain').params.gain = Math.round((target - lin2db(pk)) * 10) / 10;
    }
  });
}

/** Silences d'un clip, en temps timeline. */
export function silencesOf(ed, c, thr, min) {
  const buf = ed.pool.get(c.mediaId)?.audio;
  if (!buf) return [];
  return detectSilences(buf, c.in, c.out, thr, min).map((r) => ({ a: c.start + (r.a - c.in) / c.speed, b: c.start + (r.b - c.in) / c.speed }));
}

/** Supprime les silences des clips sélectionnés (et de leurs clips liés), les suivants remontent. Renvoie le temps gagné. */
export function cutSilences(ed, thr = -40, min = 0.4, pad = 0.05) {
  const sel = audioSel(ed);
  if (!sel.length) { ed.ui.toast('Sélectionnez un clip audio.'); return 0; }
  let gained = 0;
  ed.mutate('Couper les silences', (p) => {
    for (const s of sel) {
      const c = p.clips.find((x) => x.id === s.id);
      if (!c) continue;
      const ranges = silencesOf(ed, c, thr, min).map((r) => ({ a: r.a + pad, b: r.b - pad })).filter((r) => r.b - r.a > 0.05).reverse();
      const group = (cl) => (c.link && cl.link === c.link) || cl.id === c.id;
      for (const { a, b } of ranges) {
        const targets = p.clips.filter((cl) => group(cl) && cl.start <= a + EPS && clipEnd(cl) >= b - EPS);
        for (const cl of targets) { splitClip(p, cl, b); const mid = splitClip(p, cl, a); if (mid) p.clips.splice(p.clips.indexOf(mid), 1); }
        rippleShift(p, new Set(targets.map((t) => t.trackId)), b, -(b - a));
        gained += b - a;
      }
    }
  });
  return gained;
}

/** Décale les clips audio sélectionnés de `ms` (resynchronisation image / son). */
export function syncOffset(ed, ms) {
  const ids = audioSel(ed).map((c) => c.id);
  if (!ids.length) return ed.ui.toast('Sélectionnez un clip audio.');
  ed.mutate('Synchronisation audio', (p) => { for (const c of p.clips) if (ids.includes(c.id)) c.start = Math.max(0, c.start + ms / 1000); });
}

/** Garde la hauteur d'origine malgré la vitesse du clip (étirement temporel : effet Hauteur = −12·log2(vitesse)). */
export function keepPitch(ed) {
  const ids = audioSel(ed).map((c) => c.id);
  if (!ids.length) return ed.ui.toast('Sélectionnez un clip audio.');
  ed.mutate('Conserver la hauteur', (p) => {
    for (const c of p.clips) if (ids.includes(c.id)) ensureFx(ed, c, 'audio.pitch').params.semitones = Math.max(-12, Math.min(12, Math.round(-12 * Math.log2(c.speed) * 100) / 100));
  });
}

/** Enregistre la voix au micro (permission du navigateur) jusqu'à stop(), puis place la prise sur une piste audio libre. */
export async function startRecording(ed, stream) {
  const mic = stream || await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false } });
  const rec = new MediaRecorder(mic), parts = [], t0 = ed.time;
  rec.ondataavailable = (e) => e.data.size && parts.push(e.data);
  rec.start(250);
  return {
    async stop() {
      const done = new Promise((r) => { rec.onstop = r; });
      rec.stop(); await done;
      mic.getTracks().forEach((t) => t.stop());
      const file = new File(parts, `voix-off-${new Date().toISOString().slice(11, 19).replace(/:/g, '')}.webm`, { type: rec.mimeType || 'audio/webm' });
      const [id] = await ed.importFiles([file]);
      if (!id) return null;
      const meta = ed.project.media.find((m) => m.id === id);
      const tracks = ed.project.tracks.filter((t) => t.kind === 'audio');
      const free = tracks.find((t) => !ed.project.clips.some((c) => c.trackId === t.id && c.start < t0 + (meta?.duration || 0) && clipEnd(c) > t0));
      ed.addMediaToTimeline(id, t0, { audioTrack: (free || tracks[tracks.length - 1])?.id });
      return id;
    },
  };
}
