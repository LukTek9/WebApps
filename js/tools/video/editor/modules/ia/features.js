/**
 * features.js — Les six fonctions IA : chacune lit des images/du son d'un clip, appelle un moteur
 * (runtime.js) et écrit son résultat dans le projet (annulable, sauvegardé). Les moteurs sont interchangeables.
 */
import { clipDuration, clipEnd, splitClip } from '../../core/project.js';
import { uid, clamp } from '../../core/util.js';
import { clipFrame, sampleTimes, clipPcm, encodeWav } from './frames.js';
import { saveSeg } from './masks.js';

export const SCHEMA_VERSION = 1;
export const defaultExt = () => ({ subtitleTracks: [] });
const ext = (p) => (p.ext.ia ||= { v: SCHEMA_VERSION, ...defaultExt() });

/* ---------- Choix du clip visé ---------- */

/** Clip visé : sélection (premier clip utile), sinon clip sous la tête de lecture. kind : 'video' | 'audio'. */
export function targetClip(editor, kind) {
  const p = editor.project;
  const usable = (c) => {
    if (!c.mediaId) return false;
    const e = editor.pool.get(c.mediaId);
    return kind === 'audio' ? !!e?.audio : !!(e?.video || e?.image);
  };
  // Son : les clips des pistes audio passent avant les clips vidéo liés (même média).
  const rank = (c) => (kind === 'audio' && p.tracks.find((t) => t.id === c.trackId)?.kind === 'audio' ? 0 : 1);
  const best = (list) => list.filter(usable).sort((a, b) => rank(a) - rank(b))[0] || null;
  const t = editor.time;
  return best(editor.selectedClips()) || best(p.clips.filter((c) => c.enabled && t >= c.start && t < clipEnd(c)));
}
const need = (clip, what) => { if (!clip) throw new Error(`Sélectionnez un clip ${what}.`); return clip; };

/* ---------- Sous-titres (transcription) ---------- */

export async function transcribe(editor, rt, { language = 'fr', clipId } = {}) {
  const clip = need(clipId ? editor.project.clips.find((c) => c.id === clipId) : targetClip(editor, 'audio'), 'avec du son');
  return rt.run('transcribe', 'Sous-titres automatiques', async (job) => {
    const engine = await rt.engine('transcribe', job);
    job.phase('Lecture de l’audio');
    const pcm = await clipPcm(editor, clip, 16000);
    job.throwIfCancelled();
    job.phase('Transcription');
    const raw = await engine.transcribe(pcm, { language, onProgress: job.progress, signal: job.signal });
    job.throwIfCancelled();
    const end = clipEnd(clip);
    const cues = raw
      .map((c) => ({ start: clip.start + c.start / clip.speed, end: clip.start + c.end / clip.speed, text: String(c.text || '').trim() }))
      .filter((c) => c.text && c.end > c.start && c.start < end)
      .map((c) => ({ id: uid('cue'), start: Math.max(clip.start, c.start), end: Math.min(end, c.end), text: c.text }))
      .sort((a, b) => a.start - b.start);
    if (!cues.length) throw new Error('Aucune parole détectée.');
    const n0 = editor.history.undoStack.length;
    editor.mutate('Sous-titres automatiques', (p) => {
      const e = ext(p);
      e.subtitleTracks = e.subtitleTracks.filter((t) => t.clipId !== clip.id);
      e.subtitleTracks.push({ id: uid('sub'), name: `Sous-titres — ${clip.name || 'clip'}`, lang: language, clipId: clip.id, mediaId: clip.mediaId, cues });
    });
    showSubtitles(editor, editor.project.ext.ia.subtitleTracks.at(-1));
    squash(editor, n0, 'Sous-titres automatiques');
    editor.ui.toast(`${cues.length} sous-titre(s) créé(s).`);
    return cues.length;
  });
}

const pad = (n, w = 2) => String(n).padStart(w, '0');
function stamp(sec, comma) {
  const ms = Math.round(sec * 1000);
  return `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}:${pad(Math.floor(ms / 1000) % 60)}${comma ? ',' : '.'}${pad(ms % 1000, 3)}`;
}
/** Texte SRT (ou WebVTT si vtt) d'une piste de sous-titres. */
export function subtitlesToText(track, vtt = false) {
  const body = track.cues.map((c, i) => `${vtt ? '' : `${i + 1}\n`}${stamp(c.start, !vtt)} --> ${stamp(c.end, !vtt)}\n${c.text}\n`).join('\n');
  return vtt ? `WEBVTT\n\n${body}` : body;
}

/**
 * Incruste une piste dans l'image (aperçu + export) via le générateur « Sous-titres » du module
 * transitions-titres, sans le modifier : un clip générateur par piste, retrouvé par track.genClipId.
 * Sans ce module, les sous-titres restent exportables en SRT/VTT.
 */
/** Fusionne les entrées d'historique ajoutées depuis n0 en une seule (un seul « Annuler »). */
export function squash(editor, n0, label) {
  const h = editor.history, added = h.undoStack.splice(n0);
  if (added.length) h.undoStack.push({ label, before: added[0].before, after: added.at(-1).after });
}

export function showSubtitles(editor, track) {
  const M = 'transitions-titres';
  if (!track || !editor.registry.commands.has(`${M}.subtitles-add`)) return null;
  const gen = editor.project.clips.find((c) => c.id === track.genClipId && c.generator?.type === `${M}.subtitles`);
  if (gen) {
    editor.exec(`${M}.subtitles-set`, { clipId: gen.id, cues: track.cues.map((c) => ({ start: c.start - gen.start, end: c.end - gen.start, text: c.text })), label: 'Sous-titres automatiques' });
    return gen.id;
  }
  const id = editor.exec(`${M}.subtitles-add`, { text: subtitlesToText(track) });
  if (id) editor.mutate('Sous-titres automatiques', (p) => { const t = p.ext.ia.subtitleTracks.find((x) => x.id === track.id); if (t) t.genClipId = id; });
  return id;
}

/* ---------- Détourage du sujet (segmentation) ---------- */

/** Boîte (normalisée, haut-gauche) du sujet dans un masque, ou null. */
export function maskBox({ width, height, mask }, threshold = 128, minArea = 0.004) {
  let x0 = width, y0 = height, x1 = -1, y1 = -1, n = 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (mask[y * width + x] >= threshold) {
    n++; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  if (n < width * height * minArea) return null;
  return { x: x0 / width, y: y0 / height, w: (x1 + 1 - x0) / width, h: (y1 + 1 - y0) / height };
}

/** Masque w×h (Uint8Array) ramené à W×H au plus proche (le modèle rend d'ordinaire toujours la même taille). */
function fitMask(r, W, H) {
  if (r.width === W && r.height === H) return r.mask;
  const out = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) out[y * W + x] = r.mask[Math.floor((y * r.height) / H) * r.width + Math.floor((x * r.width) / W)];
  return out;
}

/** Moyenne mobile sur 3 valeurs (lisse le tremblement des mesures image par image). */
const smooth = (a) => a.map((_, i) => { const w = a.slice(Math.max(0, i - 1), i + 2); return w.reduce((s, v) => s + v, 0) / w.length; });

/** Remplit les trous (null) par la dernière valeur connue, puis la première. */
function fill(list) {
  const first = list.find(Boolean);
  let last = first;
  return list.map((v) => (last = v || last));
}

/**
 * Détourage : le modèle segmente CHAQUE image du projet couverte par le clip ; le masque obtenu (masks.js) est rendu
 * par le moteur comme masque de clip (fond transparent) ou masque inversé de l'effet caché « ia.fond » (fond coloré
 * ou assombri). Les anciens projets gardent leur effet « Sujet isolé » (ellipse), toujours rendu.
 * mode : 'transparent' | 'color' | 'dim' ; step : pas en secondes de timeline (défaut : une image du projet).
 */
export async function isolateSubject(editor, rt, { clipId, step, mode = 'transparent', size = 256 } = {}) {
  const clip = need(clipId ? editor.project.clips.find((c) => c.id === clipId) : targetClip(editor, 'video'), 'vidéo');
  return rt.run('segment', 'Détourage du sujet', async (job) => {
    const engine = await rt.engine('segment', job);
    job.phase('Analyse des images');
    const fps = editor.project.settings.fps || 30;
    // Une image du projet par pas (par index : la somme de pas flottants ajouterait une image en trop à la fin).
    const times = step ? sampleTimes(clip, step) : Array.from({ length: Math.max(1, Math.round(clipDuration(clip) * fps)) }, (_, i) => +(i / fps).toFixed(6));
    let W = 0, H = 0, frames = null, found = 0;
    for (let i = 0; i < times.length; i++) {
      job.throwIfCancelled();
      const r = await engine.segment(await clipFrame(editor, clip, times[i], size), { signal: job.signal });
      if (!frames) { W = r.width; H = r.height; frames = new Uint8Array(times.length * W * H); }
      frames.set(fitMask(r, W, H), i * W * H);
      if (maskBox(r)) found++;
      job.progress((i + 1) / times.length);
    }
    if (!found) throw new Error('Aucun sujet détecté dans ce clip.');
    job.phase('Enregistrement du masque');
    const id = uid('seg');
    await saveSeg(id, { w: W, h: H, times: times.map((t) => clip.in + t * clip.speed), frames });
    job.throwIfCancelled();
    const instance = (invert) => ({ id: uid('msk'), type: 'ia.sujet', enabled: true, mode: 'add', invert, params: { seuil: 0.5, douceur: 0.1 }, keyframes: {} });
    editor.mutate('Détourage du sujet', (p) => {
      const c = p.clips.find((x) => x.id === clip.id);
      c.effects = c.effects.filter((f) => f.type !== 'ia.subject' && f.type !== 'ia.fond');
      c.masks = (c.masks || []).filter((m) => m.type !== 'ia.sujet');
      if (mode === 'transparent') c.masks.push(instance(false));
      else c.effects.push({ id: uid('fx'), type: 'ia.fond', enabled: true, params: { mode, bg: '#00ff00', dim: 0.25 }, keyframes: {}, masks: [instance(true)] });
      c.ext ||= {};
      c.ext.ia = { ...(c.ext.ia || {}), seg: { id, n: times.length, w: W, h: H } };
    });
    return times.length;
  });
}

/* ---------- Recadrage intelligent (visages / personnes) ---------- */

export async function smartCrop(editor, rt, { clipId, step = 0.5, tight = 0.5 } = {}) {
  const clip = need(clipId ? editor.project.clips.find((c) => c.id === clipId) : targetClip(editor, 'video'), 'vidéo');
  const meta = editor.project.media.find((m) => m.id === clip.mediaId);
  return rt.run('detect', 'Recadrage intelligent', async (job) => {
    const engine = await rt.engine('detect', job);
    job.phase('Recherche des visages');
    const times = sampleTimes(clip, step);
    const found = [];
    for (let i = 0; i < times.length; i++) {
      job.throwIfCancelled();
      const dets = (await engine.detect(await clipFrame(editor, clip, times[i], 320), { signal: job.signal }))
        .filter((d) => d.score >= 0.5)
        .sort((a, b) => (b.label === 'face') - (a.label === 'face') || b.w * b.h - a.w * a.h);
      found.push(dets[0] || null);
      job.progress((i + 1) / times.length);
    }
    const ok = fill(found);
    if (!ok[0]) throw new Error('Aucun visage ni personne détecté.');
    const { width: W, height: H } = editor.project.settings;
    const sw = meta?.width || W, sh = meta?.height || H;
    const fit = Math.min(W / sw, H / sh), lw = sw * fit, lh = sh * fit;
    const cover = Math.max(W / lw, H / lh);
    const cx = smooth(ok.map((d) => d.x + d.w / 2)), cy = smooth(ok.map((d) => d.y + d.h / 2));
    const sc = smooth(ok.map((d) => clamp((tight * H) / (Math.max(d.h, 0.02) * lh), cover, 3)));
    // Position en pixels projet (y vers le haut), bornée pour ne jamais montrer les bords de l'image.
    const lim = (size, frame) => Math.max(0, (size - frame) / 2);
    const x = cx.map((v, i) => clamp(-(v - 0.5) * lw * sc[i], -lim(lw * sc[i], W), lim(lw * sc[i], W)));
    const y = cy.map((v, i) => clamp((v - 0.5) * lh * sc[i], -lim(lh * sc[i], H), lim(lh * sc[i], H)));
    const kf = (arr) => times.map((t, i) => ({ t, v: +arr[i].toFixed(3) }));
    editor.mutate('Recadrage intelligent', (p) => {
      const c = p.clips.find((z) => z.id === clip.id);
      Object.assign(c.transform.params, { x: x[0], y: y[0], scale: sc[0] });
      Object.assign(c.transform.keyframes, { x: kf(x), y: kf(y), scale: kf(sc) });
    });
    return times.length;
  });
}

/* ---------- Débruitage de la voix ---------- */

function swapMedia(editor, label, fromId, toId, mark) {
  editor.mutate(label, (p) => {
    for (const c of p.clips) {
      if (c.mediaId !== fromId || p.tracks.find((t) => t.id === c.trackId)?.kind !== 'audio') continue;
      c.mediaId = toId;
      c.ext.ia = mark(c.ext.ia);
    }
  });
}

export async function denoise(editor, rt, { clipId, strength = 1 } = {}) {
  const clip = need(clipId ? editor.project.clips.find((c) => c.id === clipId) : targetClip(editor, 'audio'), 'avec du son');
  const fromId = clip.mediaId;
  const entry = editor.pool.get(fromId);
  const name = editor.project.media.find((m) => m.id === fromId)?.name || 'audio';
  return rt.run('denoise', 'Débruitage de la voix', async (job) => {
    const engine = await rt.engine('denoise', job);
    job.phase('Suppression du bruit');
    const buf = entry.audio, out = [];
    for (let ch = 0; ch < buf.numberOfChannels; ch++) {
      const dry = buf.getChannelData(ch);
      const wet = await engine.denoise(dry, buf.sampleRate, { onProgress: (p) => job.progress((ch + p) / buf.numberOfChannels), signal: job.signal });
      out.push(Float32Array.from(dry, (d, i) => d + (wet[i] - d) * strength));
    }
    job.throwIfCancelled();
    job.phase('Enregistrement du son nettoyé');
    const file = new File([encodeWav(out, buf.sampleRate)], `${name.replace(/\.[^.]+$/, '')} (débruité).wav`, { type: 'audio/wav' });
    const [newId] = await editor.importFiles([file]);
    if (!newId) throw new Error('Import du son nettoyé impossible.');
    swapMedia(editor, 'Débruitage de la voix', fromId, newId, () => ({ originalMediaId: fromId }));
    editor.ui.toast('Voix débruitée (annulable).');
    return newId;
  });
}

/** Revient au son d'origine des clips débruités qui utilisent le média du clip choisi. */
export function restoreOriginalAudio(editor, clipId) {
  const clip = (clipId ? editor.project.clips.find((c) => c.id === clipId) : targetClip(editor, 'audio'));
  const orig = clip?.ext?.ia?.originalMediaId;
  if (!orig || !editor.project.media.some((m) => m.id === orig)) return false;
  swapMedia(editor, 'Son d’origine', clip.mediaId, orig, () => undefined);
  return true;
}

/* ---------- Amélioration de la résolution ---------- */

/** Piste vidéo libre sur [t, t + d) au-dessus du clip (créée si besoin) : l'image ajoutée n'écrase rien. */
function freeTrackAbove(editor, clip, t, d) {
  const p = editor.project;
  const video = p.tracks.filter((x) => x.kind === 'video');
  const from = video.findIndex((x) => x.id === clip.trackId) + 1;
  const free = video.slice(from).find((x) => !p.clips.some((c) => c.trackId === x.id && c.start < t + d && clipEnd(c) > t));
  if (free) return free.id;
  const id = uid('trk');
  editor.mutate('Ajouter une piste', (pp) => {
    const last = pp.tracks.filter((x) => x.kind === 'video').at(-1);
    pp.tracks.splice(pp.tracks.indexOf(last) + 1, 0, { id, kind: 'video', name: `V${video.length + 1}`, muted: false, hidden: false, locked: false });
  });
  return id;
}

export async function upscale(editor, rt, { clipId } = {}) {
  const clip = need(clipId ? editor.project.clips.find((c) => c.id === clipId) : targetClip(editor, 'video'), 'vidéo ou une image');
  const local = clamp(editor.time - clip.start, 0, Math.max(0, clipDuration(clip) - 1e-3));
  return rt.run('upscale', 'Amélioration de la résolution', async (job) => {
    const engine = await rt.engine('upscale', job);
    job.phase('Lecture de l’image');
    const src = await clipFrame(editor, clip, local, 1280);
    job.phase('Amélioration de l’image');
    const out = await engine.upscale(src, { signal: job.signal, onProgress: job.progress });
    job.throwIfCancelled();
    const cv = new OffscreenCanvas(out.width, out.height);
    cv.getContext('2d').putImageData(out, 0, 0);
    const blob = await cv.convertToBlob({ type: 'image/png' });
    const file = new File([blob], `${(clip.name || 'image').replace(/\.[^.]+$/, '')} (x${Math.round(out.width / src.width)}).png`, { type: 'image/png' });
    const [id] = await editor.importFiles([file]);
    if (!id) throw new Error('Import de l’image impossible.');
    editor.addMediaToTimeline(id, editor.time, { videoTrack: freeTrackAbove(editor, clip, editor.time, editor.project.media.find((m) => m.id === id)?.duration || 5) });
    return { width: out.width, height: out.height };
  });
}

/* ---------- Détection de scènes (calcul local, sans modèle) ---------- */

/** Histogramme couleur 3×8 classes d'une image, normalisé. */
function histogram(img) {
  const h = new Float32Array(24), d = img.data, n = d.length / 4;
  for (let i = 0; i < d.length; i += 4) { h[d[i] >> 5]++; h[8 + (d[i + 1] >> 5)]++; h[16 + (d[i + 2] >> 5)]++; }
  for (let i = 0; i < 24; i++) h[i] /= n;
  return h;
}
/** Distance entre histogrammes : 0 (identiques) à 1 (totalement différents). */
export const histDistance = (a, b) => { let s = 0; for (let i = 0; i < 24; i++) s += Math.abs(a[i] - b[i]); return s / 6; };

/** Instants (secondes locales au clip) où la scène change. */
export function findCuts(times, hists, sensitivity = 0.4, minGap = 0.5) {
  const cuts = [];
  for (let i = 1; i < hists.length; i++) {
    if (histDistance(hists[i - 1], hists[i]) < sensitivity) continue;
    if (cuts.length && times[i] - cuts.at(-1) < minGap) continue;
    cuts.push(times[i]);
  }
  return cuts;
}

export async function detectScenes(editor, rt, { clipId, sensitivity = 0.4, split = false, step = 0.1 } = {}) {
  const clip = need(clipId ? editor.project.clips.find((c) => c.id === clipId) : targetClip(editor, 'video'), 'vidéo');
  return rt.run('scenes', 'Détection de scènes', async (job) => {
    job.phase('Analyse des images');
    const times = sampleTimes(clip, step), hists = [];
    for (let i = 0; i < times.length; i++) {
      job.throwIfCancelled();
      hists.push(histogram(await clipFrame(editor, clip, times[i], 64)));
      job.progress((i + 1) / times.length);
    }
    const cuts = findCuts(times, hists, sensitivity);
    editor.mutate(split ? 'Couper aux scènes' : 'Marquer les scènes', (p) => {
      p.markers = p.markers.filter((m) => m.source !== `ia.scenes:${clip.id}`);
      cuts.forEach((t, i) => p.markers.push({ id: uid('mrk'), time: clip.start + t, name: `Scène ${i + 2}`, color: '#06b6d4', source: `ia.scenes:${clip.id}` }));
      if (!split) return;
      const link = clip.link;
      const parts = p.clips.filter((c) => c.id === clip.id || (link && c.link === link));
      const made = [];
      for (const t of cuts) for (const part of parts) {
        const cur = p.clips.find((c) => c.trackId === part.trackId && c.start <= clip.start + t + 1e-6 && clipEnd(c) > clip.start + t + 1e-6 && (c.id === part.id || made.includes(c)));
        const r = cur && splitClip(p, cur, clip.start + t);
        if (r) made.push(r);
      }
      // Chaque tranche reste liée à son homologue (vidéo + son), sans lien avec les autres tranches.
      const byStart = new Map();
      for (const r of made.concat(parts.map((x) => p.clips.find((c) => c.id === x.id)))) if (r.link) {
        const key = r.start.toFixed(4);
        if (!byStart.has(key)) byStart.set(key, uid('lnk'));
        r.link = byStart.get(key);
      }
    });
    editor.ui.toast(cuts.length ? `${cuts.length + 1} scène(s) repérée(s).` : 'Une seule scène détectée.');
    return cuts.map((t) => clip.start + t);
  });
}
