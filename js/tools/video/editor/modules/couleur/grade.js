/**
 * grade.js — Fonctions communes de l'étalonnage : clip courant, effets couleur d'un clip,
 * écriture d'un paramètre (images clés respectées), balance des blancs, copie d'étalonnage.
 */
import { setKeyframe } from '../../core/project.js';
import { uid } from '../../core/util.js';
import { Registry } from '../../core/registry.js';

export const PREFIX = 'couleur.';
export const isGrade = (fx) => fx.type.startsWith(PREFIX);

export const trackKind = (p, c) => p.tracks.find((t) => t.id === c.trackId)?.kind;
/** Clips vidéo sélectionnés. */
export const videoClips = (ed) => ed.selectedClips().filter((c) => trackKind(ed.project, c) === 'video');
export const firstVideoClip = (ed) => videoClips(ed)[0] || null;
/** n-ième effet `couleur.<key>` d'un clip. */
export const findFx = (clip, key, n = 0) => clip?.effects.filter((f) => f.type === PREFIX + key)[n] || null;

/** Écrit un paramètre d'effet dans le projet courant (à appeler entre begin/touch ou dans mutate). */
export function setParam(ed, clipId, fxId, key, v, project = ed.project) {
  const clip = project.clips.find((c) => c.id === clipId);
  const rec = clip?.effects.find((f) => f.id === fxId);
  if (!rec) return;
  if (rec.keyframes?.[key]?.length) setKeyframe(rec, key, ed.time - clip.start, v);
  else rec.params[key] = v;
}

export const newFx = (ed, type) => ({ id: uid('fx'), type, enabled: true, params: Registry.defaults(ed.registry.effects.get(type)), keyframes: {} });

/** Solution température/teinte qui neutralise le pixel gris cible (px : RVB 0-255 de l'image étalonnée). */
export function wbSolve(px, temp, tint) {
  const avg = (px[0] + px[1] + px[2]) / 3;
  const k = px.slice(0, 3).map((v) => avg / Math.max(1, v));
  const m = [(1 + 0.4 * temp) * k[0], (1 - 0.4 * tint) * k[1], (1 - 0.4 * temp) * k[2]];
  const rho = m[0] / m[2];
  const T = (rho - 1) / (0.4 * (rho + 1));
  const s = (m[0] + m[2]) / 2;
  const t = (1 - m[1] / s) / 0.4;
  const c = (v) => Math.max(-1, Math.min(1, v));
  return { temp: c(T), tint: c(t) };
}

/** Copie : effets couleur du clip → mémoire du module (renvoie le nombre d'effets copiés). */
let clipboard = null;
export function copyGrade(ed) {
  const clip = firstVideoClip(ed);
  const list = clip?.effects.filter(isGrade).map((f) => structuredClone(f)) || [];
  if (!list.length) { ed.ui.toast('Aucun étalonnage à copier sur ce clip.'); return 0; }
  clipboard = list;
  ed.ui.toast(`Étalonnage copié (${list.length} effet${list.length > 1 ? 's' : ''}).`);
  return list.length;
}
export function pasteGrade(ed) {
  const ids = new Set(videoClips(ed).map((c) => c.id));
  if (!clipboard || !ids.size) { ed.ui.toast(clipboard ? 'Sélectionnez un clip vidéo.' : 'Rien à coller : copiez d’abord un étalonnage.'); return; }
  ed.mutate('Coller l’étalonnage', (p) => {
    for (const c of p.clips) {
      if (!ids.has(c.id)) continue;
      c.effects = c.effects.filter((f) => !isGrade(f)).concat(clipboard.map((f) => ({ ...structuredClone(f), id: uid('fx') })));
    }
  });
}
export const hasClipboard = () => !!clipboard;

/** Remet à zéro tous les effets couleur des clips sélectionnés. */
export function resetGrade(ed) {
  const ids = new Set(videoClips(ed).map((c) => c.id));
  ed.mutate('Réinitialiser l’étalonnage', (p) => {
    for (const c of p.clips) if (ids.has(c.id)) for (const f of c.effects.filter(isGrade)) {
      f.params = Registry.defaults(ed.registry.effects.get(f.type));
      f.keyframes = {};
    }
  });
}

/** Comparaison avant | après : position du trait sur tous les effets couleur du clip courant (0 = désactivé). */
export function setSplit(ed, value) {
  const id = firstVideoClip(ed)?.id;
  if (!id) return;
  ed.mutate('Comparer avant/après', (p) => { for (const f of p.clips.find((c) => c.id === id).effects.filter(isGrade)) f.params.split = value; });
}
export const splitValue = (clip) => Math.max(0, ...(clip?.effects.filter(isGrade).map((f) => Number(f.params.split) || 0) || []));

/** Un clic dans l'aperçu : renvoie la couleur RVB (0-255) de l'image affichée, ou null si annulé (Échap). */
export function pickPixel(ed) {
  const canvas = ed.compositor?.canvas;
  if (!canvas) return Promise.resolve(null);
  return new Promise((ok) => {
    const done = (v) => {
      canvas.removeEventListener('click', onClick, true);
      document.removeEventListener('keydown', onKey, true);
      canvas.style.cursor = '';
      ok(v);
    };
    const onClick = (e) => {
      e.preventDefault(); e.stopPropagation();
      const r = canvas.getBoundingClientRect();
      done(ed.compositor.sample((e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height).slice(0, 3));
    };
    const onKey = (e) => { if (e.key === 'Escape') done(null); };
    canvas.style.cursor = 'crosshair';
    canvas.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKey, true);
  });
}
