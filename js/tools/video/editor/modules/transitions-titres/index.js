/**
 * Module « Transitions, titres et générateurs » : bibliothèque de transitions GLSL réglables (durée,
 * accélération, direction), titres animés, tiers inférieurs, génériques, sous-titres SRT/VTT, générateurs
 * graphiques, polices importées. Complète le module témoin simple-title sans le modifier.
 */
import { downloadBlob, safeName } from '../../core/util.js';
import { clipEnd, clipDuration } from '../../core/project.js';
import { Registry } from '../../core/registry.js';
import { registerTransitions } from './transitions.js';
import { registerTitles, TITLE_PRESETS } from './titles.js';
import { registerGenerators } from './generators.js';
import { registerSubtitles, parseSubs, toSrt, toVtt, SUB_TYPE } from './subtitles.js';
import { importFont, restoreFonts, isLoaded } from './fonts.js';
import { registerPanels } from './panels.js';
import { registerHandles, prevNeighbor } from './handles.js';

export const MOD = 'transitions-titres';
export const full = (t) => (String(t).includes('.') ? t : `${MOD}.${t}`);

/**
 * Pose ou retire une transition sur un côté de clips. Entrée d'un clip collé à un voisin de la même piste :
 * fondu enchaîné du moteur (cross, centré sur la coupe) sauf `cross: false` ; un réglage existant est gardé.
 */
function setTransition(ed, { clipIds, side = 'in', type, duration, params, cross } = {}) {
  const ids = new Set(clipIds || [...ed.selection]);
  const def = type ? ed.registry.transitions.get(full(type)) : null;
  if (type && !def) return;
  ed.mutate(type ? `Transition : ${def.name}` : 'Retirer la transition', (p) => {
    for (const c of p.clips) {
      if (!ids.has(c.id) || p.tracks.find((t) => t.id === c.trackId)?.kind !== 'video') continue;
      if (!type) { c.transitions[side] = null; continue; }
      const cur = c.transitions[side];
      const d = Number(duration ?? (cur?.type === def.id ? cur.duration : def.duration)) || 1;
      const x = side === 'in' && (cross ?? (cur ? !!cur.cross : !!prevNeighbor(p, c)));
      c.transitions[side] = {
        type: def.id,
        duration: Math.max(0.04, Math.min(d, clipDuration(c))),
        params: { ...Registry.defaults(def), ...(cur?.type === def.id ? cur.params : {}), ...(params || {}) },
        ...(x ? { cross: true } : {}),
      };
    }
  });
}

/** Clip de sous-titres visé : argument, sinon sélection, sinon le premier du projet. */
export function subtitleClip(ed, clipId) {
  const p = ed.project;
  return p.clips.find((c) => c.id === clipId && c.generator?.type === SUB_TYPE)
    || p.clips.find((c) => ed.selection.has(c.id) && c.generator?.type === SUB_TYPE)
    || p.clips.find((c) => c.generator?.type === SUB_TYPE) || null;
}

function writeCues(ed, clipId, cues, label) {
  const sorted = [...cues].filter((c) => c.end > c.start).sort((a, b) => a.start - b.start);
  ed.mutate(label, (p) => {
    const c = p.clips.find((x) => x.id === clipId);
    c.generator.params.cues = toSrt(sorted);
    delete c.generator.keyframes?.cues;
    const need = sorted.length ? sorted.at(-1).end : 0;
    if (clipDuration(c) < need) c.out = c.in + need * c.speed;
  });
}

export default {
  id: MOD,
  name: 'Transitions, titres et générateurs',
  version: 1,
  setup(api) {
    registerTransitions(api);
    registerTitles(api);
    registerGenerators(api);
    registerSubtitles(api);
    api.schema({ version: 1, defaults: () => ({ fonts: [] }) });

    api.command({ id: 'set-transition', label: 'Poser une transition', run: setTransition });
    api.command({
      id: 'junction',
      label: 'Transition sur la jonction',
      /**
       * { leftId, rightId, type, duration } : clips collés sur la même piste → fondu enchaîné du moteur (entrée
       * `cross` du second, centrée sur la coupe) ; même piste avec un trou → sortie + entrée ; pistes différentes
       * → entrée du clip du dessus.
       */
      run(ed, { leftId, rightId, type = 'fade', duration } = {}) {
        const p = ed.project;
        const a = p.clips.find((c) => c.id === leftId), b = p.clips.find((c) => c.id === rightId);
        if (!a || !b) return;
        const def = ed.registry.transitions.get(full(type));
        if (!def) return;
        const d = Number(duration) || def.duration || 1;
        if (a.trackId === b.trackId && Math.abs(clipEnd(a) - b.start) < 1e-3) {
          ed.mutate(`Fondu enchaîné : ${def.name}`, (pp) => {
            pp.clips.find((x) => x.id === a.id).transitions.out = null;
            const c = pp.clips.find((x) => x.id === b.id);
            c.transitions.in = { type: def.id, duration: Math.max(0.04, Math.min(d, clipDuration(c))), params: Registry.defaults(def), cross: true };
          });
        } else if (a.trackId === b.trackId) {
          ed.mutate(`Jonction : ${def.name}`, (pp) => {
            for (const [id, side] of [[a.id, 'out'], [b.id, 'in']]) {
              const c = pp.clips.find((x) => x.id === id);
              c.transitions[side] = { type: def.id, duration: Math.min(d / 2, clipDuration(c)), params: Registry.defaults(def) };
            }
          });
        } else {
          const ti = (c) => p.tracks.findIndex((t) => t.id === c.trackId);
          const upper = ti(a) > ti(b) ? a : b;
          const lower = upper === a ? b : a;
          const overlap = Math.max(0.04, Math.min(clipEnd(lower), clipEnd(upper)) - Math.max(lower.start, upper.start));
          setTransition(ed, { clipIds: [upper.id], side: upper.start >= lower.start ? 'in' : 'out', type, duration: duration ?? overlap });
        }
      },
    });

    api.command({
      id: 'add-title',
      label: 'Ajouter un titre animé',
      run(ed, { preset = 'classique', text, t } = {}) {
        const id = ed.addGenerator(`${MOD}.title`, t ?? ed.time);
        const extra = { ...(TITLE_PRESETS[preset]?.params || {}), ...(text != null ? { text } : {}) };
        if (id && Object.keys(extra).length) ed.mutate('Préréglage du titre', (p) => { Object.assign(p.clips.find((c) => c.id === id).generator.params, extra); });
        return id;
      },
    });
    api.command({ id: 'add', label: 'Ajouter un générateur', run: (ed, { type, t } = {}) => ed.addGenerator(full(type), t ?? ed.time) });
    api.command({ id: 'add-lower-third', label: 'Ajouter un tiers inférieur', run: (ed, { t } = {}) => ed.addGenerator(`${MOD}.lower-third`, t ?? ed.time) });
    api.command({ id: 'add-credits', label: 'Ajouter un générique défilant', run: (ed, { t } = {}) => ed.addGenerator(`${MOD}.credits`, t ?? ed.time) });

    api.command({
      id: 'subtitles-add',
      label: 'Nouvelle piste de sous-titres',
      run(ed, { text } = {}) {
        const cues = text != null ? parseSubs(text) : null;
        const id = ed.addGenerator(SUB_TYPE, 0);
        if (!id) return null;
        const len = Math.max(5, ed.duration, cues?.length ? cues.at(-1).end : 0);
        ed.mutate('Durée des sous-titres', (p) => {
          const c = p.clips.find((x) => x.id === id);
          c.out = len;
          if (cues) c.generator.params.cues = toSrt(cues);
        });
        return id;
      },
    });
    api.command({
      id: 'subtitles-import',
      label: 'Importer des sous-titres (SRT, VTT)',
      run(ed, { text, clipId } = {}) {
        const cues = parseSubs(text);
        if (!cues.length) { ed.ui.toast('Aucune réplique reconnue (SRT ou VTT attendu).', 'error'); return null; }
        const clip = subtitleClip(ed, clipId);
        if (!clip) return ed.exec(`${MOD}.subtitles-add`, { text });
        writeCues(ed, clip.id, cues, 'Importer des sous-titres');
        return clip.id;
      },
    });
    api.command({
      id: 'subtitles-set',
      label: 'Modifier les répliques',
      run(ed, { clipId, cues, label = 'Modifier les répliques' } = {}) {
        const clip = subtitleClip(ed, clipId);
        if (clip) writeCues(ed, clip.id, cues, label);
      },
    });
    api.command({
      id: 'subtitles-export',
      label: 'Exporter les sous-titres',
      /** { clipId?, format: 'srt'|'vtt', download? } → texte (téléchargé sauf download: false). */
      run(ed, { clipId, format = 'srt', download = true } = {}) {
        const clip = subtitleClip(ed, clipId);
        if (!clip) { ed.ui.toast('Aucun clip de sous-titres.'); return null; }
        const cues = parseSubs(clip.generator.params.cues);
        const text = format === 'vtt' ? toVtt(cues) : toSrt(cues);
        if (download) downloadBlob(new Blob([text], { type: format === 'vtt' ? 'text/vtt' : 'application/x-subrip' }), `${safeName(ed.project.name)}.${format}`);
        return text;
      },
    });
    api.command({
      id: 'subtitles-from-ia',
      label: 'Incruster des sous-titres de l’IA',
      /**
       * { trackId } : copie une piste de project.ext.ia.subtitleTracks (temps de timeline) dans un clip
       * « Sous-titres » : celui de la piste (genClipId) s'il existe, sinon un nouveau clip à 0 s.
       */
      run(ed, { trackId } = {}) {
        const track = (ed.project.ext.ia?.subtitleTracks || []).find((t) => t.id === trackId);
        if (!track?.cues?.length) { ed.ui.toast('Piste de sous-titres introuvable ou vide.', 'error'); return null; }
        const gen = ed.project.clips.find((c) => c.id === track.genClipId && c.generator?.type === SUB_TYPE);
        const off = gen?.start || 0;
        const cues = track.cues.map((c) => ({ start: c.start - off, end: c.end - off, text: c.text }));
        if (gen) { writeCues(ed, gen.id, cues, 'Sous-titres de l’IA'); return gen.id; }
        const id = ed.exec(`${MOD}.subtitles-add`, { text: toSrt(cues) });
        // Même lien que le module ia : une nouvelle transcription met ce clip à jour au lieu d'en créer un autre.
        if (id) ed.mutate('Sous-titres de l’IA', (p) => { const t = p.ext.ia?.subtitleTracks?.find((x) => x.id === trackId); if (t) t.genClipId = id; });
        return id;
      },
    });
    api.command({
      id: 'font-import',
      label: 'Importer une police',
      async run(ed, { file } = {}) {
        const name = await importFont(file);
        ed.mutate(`Police ${name}`, (p) => { const f = p.ext[MOD].fonts ||= []; if (!f.includes(name)) f.push(name); });
        return name;
      },
    });

    api.shortcut({ keys: 'Alt+Shift+T', command: 'add-title' });
    api.menu({ menu: 'Effets', label: 'Ajouter un titre animé', command: 'add-title', order: 11 });
    api.menu({ menu: 'Effets', label: 'Ajouter un tiers inférieur', command: 'add-lower-third', order: 12 });
    api.menu({ menu: 'Effets', label: 'Ajouter un générique défilant', command: 'add-credits', order: 13 });
    api.menu({ menu: 'Effets', label: 'Nouvelle piste de sous-titres', command: 'subtitles-add', order: 14 });

    registerPanels(api, { full, subtitleClip });
    registerHandles(api);

    api.onMount((ed) => {
      const link = Object.assign(document.createElement('link'), { rel: 'stylesheet', href: new URL('./style.css', import.meta.url) });
      document.head.append(link);
      // Ne relance un rendu que si une police vient d'arriver : un rendu en plus à chaque annulation
      // écraserait l'image que l'appelant vient de demander (course avec renderPreview).
      const loadFonts = () => {
        const names = (ed.project.ext[MOD]?.fonts || []).filter((n) => !isLoaded(n));
        if (names.length) restoreFonts(names).then((added) => { if (added) ed.player.requestRender(); }).catch(() => {});
      };
      loadFonts();
      const off = ed.on('change', (e) => { if (e.reason === 'open' || e.reason === 'history') loadFonts(); });
      return () => { link.remove(); off(); };
    });
  },
};
