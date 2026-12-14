/** ops.js — Opérations du module sur le projet (appelées par les commandes ; toutes annulables via editor.mutate). */
import { clipEnd, clipDuration, paramValue, setKeyframe, splitClip, rippleShift, findTrack } from '../../core/project.js';
import { Registry } from '../../core/registry.js';
import { uid, EPS } from '../../core/util.js';
import { peakOf, detectSilences } from './measure.js';

const lin2db = (x) => 20 * Math.log10(x);

/** Clips audio (piste audio, avec média) de la sélection. */
export const audioSel = (ed) => ed.selectedClips().filter((c) => findTrack(ed.project, c.trackId)?.kind === 'audio' && c.mediaId);

/** Trouve ou crée l'effet `type` sur un clip. */
export function ensureFx(ed, c, type) {
  let fx = c.audioEffects.find((f) => f.type === type);
  if (!fx) { fx = { id: uid('fx'), type, enabled: true, params: Registry.defaults(ed.registry.audioEffects.get(type)), keyframes: {} }; c.audioEffects.push(fx); }
  return fx;
}

/* ---------- Mixage par piste du moteur (track.mix, track.solo / muted / bus, project.mix) ---------- */
export const BUSES = [{ id: 'bus1', name: 'Bus 1' }, { id: 'bus2', name: 'Bus 2' }];
/** Fader en dB (−60 = silence) ↔ volume linéaire du moteur. */
export const dbToVol = (db) => (db <= -60 ? 0 : 10 ** (db / 20));
export const volToDb = (v) => (v > 0 ? Math.max(-60, Math.round(lin2db(v) * 10) / 10) : -60);

/** Fixe rec.params[key] de l'enregistrement animable holder[field] (créé au besoin). */
export function setParam(holder, field, key, value) {
  const r = (holder[field] ||= {});
  (r.params ||= {})[key] = value;
  r.keyframes ||= {};
}
/** Sous-groupe `id` du projet (créé au besoin, volume neutre). */
export function busOf(p, id) {
  const list = ((p.mix ||= {}).buses ||= []);
  let b = list.find((x) => x.id === id);
  if (!b) list.push((b = { id, name: BUSES.find((x) => x.id === id)?.name || id, mix: { params: { volume: 1 }, keyframes: {} } }));
  return b;
}

/**
 * Projets de la version 1 du module : réglages dans ext.audio (dB) recopiés sur un effet « audio.strip » par clip.
 * Ils passent sur le mixage par piste du moteur ; les effets de voie des clips sont retirés.
 */
export function convertLegacy(p) {
  const old = p.ext.audio?.legacy;
  if (!old) return;
  for (const t of p.tracks) {
    const m = old.tracks?.[t.id];
    if (t.kind !== 'audio' || !m) continue;
    if (m.gain) setParam(t, 'mix', 'volume', dbToVol(m.gain));
    if (m.pan) setParam(t, 'mix', 'pan', m.pan);
    if (m.solo) t.solo = true;
    if (m.bus) t.bus = busOf(p, `bus${m.bus}`).id;
  }
  (old.buses || []).forEach((g, i) => { if (g) setParam(busOf(p, `bus${i + 1}`), 'mix', 'volume', dbToVol(g)); });
  if (old.master) setParam(p.mix ||= {}, 'master', 'volume', dbToVol(old.master));
  for (const c of p.clips) c.audioEffects = c.audioEffects.filter((f) => f.type !== 'audio.strip');
  delete p.ext.audio.legacy;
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
function fadeClip(c, which, d) {
  const dur = clipDuration(c), len = Math.min(d, dur);
  const base = c.audio.params.volume ?? 1;
  if (which === 'in') { const v = paramValue(c.audio, 'volume', len); setKeyframe(c.audio, 'volume', 0, 0); setKeyframe(c.audio, 'volume', len, v ?? base); }
  else { const v = paramValue(c.audio, 'volume', dur - len); setKeyframe(c.audio, 'volume', dur - len, v ?? base); setKeyframe(c.audio, 'volume', dur, 0); }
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
