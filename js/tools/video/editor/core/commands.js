/**
 * commands.js — Commandes, raccourcis et menus du cœur, déclarés via la même API que les modules
 * (module « core ») : un module peut les appeler par editor.exec('core.split') etc.
 */
import { clipEnd, clipDuration, clipAt, splitClip, trimStartTo, rippleShift, frameDur } from './project.js';
import { uid } from './util.js';
import { Registry } from './registry.js';

const EPS_T = 1e-4;

/** Points de montage (débuts/fins de clips) triés. */
function editPoints(p) {
  const s = new Set([0]);
  for (const c of p.clips) { s.add(+c.start.toFixed(6)); s.add(+clipEnd(c).toFixed(6)); }
  return [...s].sort((a, b) => a - b);
}

/** Clips visés : sélection, sinon clips sous la tête de lecture (pistes non verrouillées). */
function targets(ed) {
  const sel = ed.selectedClips();
  if (sel.length) return sel;
  const p = ed.project;
  return p.tracks.filter((t) => !t.locked).map((t) => clipAt(p, t.id, ed.time)).filter(Boolean);
}

function nudge(ed, frames) {
  const sel = ed.selectedClips();
  if (!sel.length) return;
  const d = frames * frameDur(ed.project);
  const min = Math.min(...sel.map((c) => c.start));
  const dd = Math.max(d, -min);
  ed.mutate('Décaler', (p) => { for (const c of p.clips) if (ed.selection.has(c.id)) c.start += dd; });
}

/** Rognage avec propagation du début (Q) ou de la fin (W) jusqu'à la tête de lecture. */
function rippleTrim(ed, end) {
  const t = ed.time;
  const list = targets(ed).filter((c) => t > c.start + EPS_T && t < clipEnd(c) - EPS_T);
  if (!list.length) return;
  ed.mutate(end ? 'Rogner la fin' : 'Rogner le début', (p) => {
    for (const ref of list) {
      const c = p.clips.find((x) => x.id === ref.id);
      if (end) {
        const old = clipEnd(c);
        c.out = c.in + (t - c.start) * c.speed;
        rippleShift(p, new Set([c.trackId]), old, t - old, new Set([c.id]));
      } else {
        const removed = t - c.start;
        const oldEnd = clipEnd(c);
        trimStartTo(c, t);
        c.start -= removed;
        rippleShift(p, new Set([c.trackId]), oldEnd, -removed, new Set([c.id]));
      }
    }
  });
  if (!end) ed.seek(Math.min(...list.map((c) => c.start)));
}

export default {
  id: 'core',
  name: 'Cœur',
  setup(api) {
    const cmd = (id, label, run, keys, menu, extra) => {
      api.command({ id, label, run, ...extra });
      for (const k of [].concat(keys || [])) api.shortcut({ keys: k, command: id });
      if (menu) api.menu({ menu: menu[0], order: menu[1], label, command: id });
    };
    // Fichier
    cmd('new', 'Nouveau projet', async (ed) => {
      if (await ed.ui.confirm({ title: 'Nouveau projet ?', body: 'Le projet actuel et ses médias locaux seront remplacés.', ok: 'Nouveau projet' })) await ed.newProject();
    }, null, ['Fichier', 10]);
    cmd('import', 'Importer des médias…', (ed) => ed.ui.pickFiles(), 'Ctrl+I', ['Fichier', 20]);
    cmd('project-export', 'Enregistrer le fichier projet…', (ed) => ed.ui.saveProjectFile(), 'Ctrl+S', ['Fichier', 30]);
    cmd('project-import', 'Ouvrir un fichier projet…', (ed) => ed.ui.openProjectFile(), 'Ctrl+O', ['Fichier', 40]);
    cmd('settings', 'Réglages du projet…', (ed) => ed.ui.openSettings(), null, ['Fichier', 50]);
    cmd('export', 'Exporter…', (ed) => ed.ui.openExport(), 'Ctrl+E', ['Fichier', 60]);
    // Édition
    cmd('undo', 'Annuler', (ed) => ed.undo(), 'Ctrl+Z', ['Édition', 10], { enabled: (ed) => ed.history.canUndo });
    cmd('redo', 'Rétablir', (ed) => ed.redo(), ['Ctrl+Shift+Z', 'Ctrl+Y'], ['Édition', 20], { enabled: (ed) => ed.history.canRedo });
    cmd('split', 'Couper à la tête de lecture', (ed) => {
      const list = targets(ed);
      const made = [];
      ed.mutate('Couper', (p) => {
        for (const ref of list) { const r = splitClip(p, p.clips.find((c) => c.id === ref.id), ed.time); if (r) made.push(r); }
        // Les moitiés droites de clips liés restent liées entre elles.
        const byLink = new Map();
        for (const r of made) if (r.link) { if (!byLink.has(r.link)) byLink.set(r.link, uid('lnk')); r.link = byLink.get(r.link); }
      });
    }, ['Ctrl+B', 'S'], ['Édition', 30]);
    cmd('delete', 'Supprimer', (ed) => {
      if (!ed.selection.size) return;
      ed.mutate('Supprimer', (p) => { p.clips = p.clips.filter((c) => !ed.selection.has(c.id)); });
      ed.select([]);
    }, ['Delete', 'Backspace'], ['Édition', 40]);
    cmd('ripple-delete', 'Supprimer et refermer', (ed) => {
      const sel = ed.selectedClips().sort((a, b) => b.start - a.start);
      if (!sel.length) return;
      ed.mutate('Supprimer et refermer', (p) => {
        for (const c of sel) {
          p.clips = p.clips.filter((x) => x.id !== c.id);
          rippleShift(p, new Set([c.trackId]), clipEnd(c), -clipDuration(c));
        }
      });
      ed.select([]);
    }, ['Shift+Delete', 'Shift+Backspace'], ['Édition', 50]);
    cmd('select-all', 'Tout sélectionner', (ed) => ed.select(ed.project.clips.map((c) => c.id)), 'Ctrl+A', ['Édition', 60]);
    cmd('deselect', 'Désélectionner', (ed) => ed.select([]), 'Escape');
    cmd('nudge-left', 'Décaler d’une image à gauche', (ed) => nudge(ed, -1), ',', ['Édition', 70]);
    cmd('nudge-right', 'Décaler d’une image à droite', (ed) => nudge(ed, 1), '.', ['Édition', 71]);
    cmd('nudge-left-10', 'Décaler de 10 images à gauche', (ed) => nudge(ed, -10), 'Alt+,');
    cmd('nudge-right-10', 'Décaler de 10 images à droite', (ed) => nudge(ed, 10), 'Alt+.');
    cmd('trim-start', 'Rogner le début jusqu’à la tête (propagation)', (ed) => rippleTrim(ed, false), 'Q', ['Édition', 80]);
    cmd('trim-end', 'Rogner la fin jusqu’à la tête (propagation)', (ed) => rippleTrim(ed, true), 'W', ['Édition', 81]);
    // Lecture
    cmd('play', 'Lecture / pause', (ed) => ed.player.toggle(), 'Space', ['Lecture', 10]);
    cmd('shuttle-back', 'Lecture arrière (J)', (ed) => ed.player.shuttle(-1), 'J', ['Lecture', 20]);
    cmd('pause', 'Pause (K)', (ed) => ed.player.pause(), 'K', ['Lecture', 21]);
    cmd('shuttle-fwd', 'Lecture avant (L)', (ed) => ed.player.shuttle(1), 'L', ['Lecture', 22]);
    cmd('frame-prev', 'Image précédente', (ed) => ed.step(-1), 'ArrowLeft', ['Lecture', 30]);
    cmd('frame-next', 'Image suivante', (ed) => ed.step(1), 'ArrowRight', ['Lecture', 31]);
    cmd('second-prev', 'Reculer d’une seconde', (ed) => ed.step(-ed.project.settings.fps), 'Shift+ArrowLeft');
    cmd('second-next', 'Avancer d’une seconde', (ed) => ed.step(ed.project.settings.fps), 'Shift+ArrowRight');
    cmd('edit-prev', 'Point de montage précédent', (ed) => { const pts = editPoints(ed.project).filter((x) => x < ed.time - 1e-4); if (pts.length) ed.seek(pts.at(-1)); }, 'ArrowUp', ['Lecture', 40]);
    cmd('edit-next', 'Point de montage suivant', (ed) => { const pts = editPoints(ed.project).filter((x) => x > ed.time + 1e-4); if (pts.length) ed.seek(pts[0]); }, 'ArrowDown', ['Lecture', 41]);
    cmd('home', 'Aller au début', (ed) => ed.seek(0), 'Home', ['Lecture', 50]);
    cmd('end', 'Aller à la fin', (ed) => ed.seek(ed.duration), 'End', ['Lecture', 51]);
    // Timeline
    cmd('marker', 'Ajouter / retirer un marqueur', (ed) => {
      const fd = frameDur(ed.project);
      ed.mutate('Marqueur', (p) => {
        const i = p.markers.findIndex((m) => Math.abs(m.time - ed.time) < fd / 2);
        if (i >= 0) p.markers.splice(i, 1);
        else p.markers.push({ id: uid('mrk'), time: ed.time, name: `Marqueur ${p.markers.length + 1}`, color: '#eab308' });
      });
    }, 'M', ['Timeline', 10]);
    const view = (key, value) => (ed) => { ed.view[key] = typeof value === 'function' ? value(ed.view[key]) : value; ed.emit('view', key); };
    cmd('tool-select', 'Outil sélection', view('tool', 'select'), ['V', 'A'], ['Timeline', 20]);
    cmd('tool-blade', 'Outil lame', view('tool', 'blade'), 'B', ['Timeline', 21]);
    cmd('toggle-snap', 'Magnétisme', view('snap', (v) => !v), 'N', ['Timeline', 30]);
    cmd('toggle-ripple', 'Mode propagation', view('ripple', (v) => !v), 'R', ['Timeline', 31]);
    cmd('zoom-in', 'Zoom avant', view('pps', (v) => Math.min(2000, v * 1.5)), ['=', '+'], ['Timeline', 40]);
    cmd('zoom-out', 'Zoom arrière', view('pps', (v) => Math.max(2, v / 1.5)), '-', ['Timeline', 41]);
    cmd('zoom-fit', 'Ajuster à la fenêtre', (ed) => ed.ui.zoomFit?.(), 'Shift+Z', ['Timeline', 42]);
    const addTrack = (kind) => (ed) => ed.mutate('Ajouter une piste', (p) => {
      const same = p.tracks.filter((t) => t.kind === kind);
      const t = { id: uid('trk'), kind, name: `${kind === 'video' ? 'V' : 'A'}${same.length + 1}`, muted: false, hidden: false, locked: false };
      p.tracks.splice(same.length ? p.tracks.indexOf(same.at(-1)) + 1 : p.tracks.length, 0, t);
    });
    cmd('add-video-track', 'Ajouter une piste vidéo', addTrack('video'), null, ['Timeline', 50]);
    cmd('add-audio-track', 'Ajouter une piste audio', addTrack('audio'), null, ['Timeline', 51]);
    // Effets : args { kind: effect|audioEffect|transition|blend, type, clipIds? (défaut : sélection) }
    cmd('apply-effect', 'Appliquer un effet', (ed, { kind, type, clipIds } = {}) => {
      const reg = ed.registry;
      const def = { effect: reg.effects, audioEffect: reg.audioEffects, transition: reg.transitions, blend: reg.blends }[kind]?.get(type);
      const ids = new Set(clipIds || [...ed.selection]);
      const kindOf = (p, c) => p.tracks.find((t) => t.id === c.trackId)?.kind;
      if (!def) return;
      const visual = kind !== 'audioEffect';
      if (!ed.project.clips.some((c) => ids.has(c.id) && (kindOf(ed.project, c) === 'video') === visual)) {
        ed.ui.toast(visual ? 'Sélectionnez un clip vidéo.' : 'Sélectionnez un clip audio.');
        return;
      }
      ed.mutate(`Ajouter ${def.name}`, (p) => {
        for (const c of p.clips) {
          if (!ids.has(c.id) || (kindOf(p, c) === 'video') !== visual) continue;
          if (kind === 'blend') c.blend = type;
          else if (kind === 'transition') c.transitions[c.transitions.in ? 'out' : 'in'] = { type, duration: def.duration || 1, params: {} };
          else (kind === 'effect' ? c.effects : c.audioEffects).push({ id: uid('fx'), type, enabled: true, params: Registry.defaults(def), keyframes: {} });
        }
      });
    });
    cmd('layout-reset', 'Réinitialiser la disposition', (ed) => ed.ui.resetLayout?.(), null, ['Affichage', 90]);
    cmd('help', 'Raccourcis clavier', (ed) => ed.ui.showShortcuts?.(), '?', ['Affichage', 95]);
    cmd('compare', 'Comparer avant / après', (ed) => { ed.view.compare = ed.view.compare ? null : { position: 0.5 }; ed.emit('view', 'compare'); ed.player.requestRender(); }, null, ['Affichage', 80]);
    // Masques de base (repère du calque, coordonnées 0 à 1 depuis le haut à gauche).
    const shape = [
      { key: 'cx', label: 'Centre X', type: 'range', min: 0, max: 1, step: 0.001, default: 0.5 },
      { key: 'cy', label: 'Centre Y', type: 'range', min: 0, max: 1, step: 0.001, default: 0.5 },
      { key: 'w', label: 'Largeur', type: 'range', min: 0, max: 2, step: 0.001, default: 0.5 },
      { key: 'h', label: 'Hauteur', type: 'range', min: 0, max: 2, step: 0.001, default: 0.5 },
      { key: 'feather', label: 'Adoucissement', type: 'range', min: 0, max: 0.5, step: 0.001, default: 0 },
    ];
    const edge = 'float ve_edge(float e) { return u_feather <= 0.0 ? step(e, 0.0) : 1.0 - smoothstep(-u_feather, u_feather, e); }';
    api.mask({ id: 'rect', name: 'Rectangle', params: shape, glsl: `${edge}
float mask(vec2 uv) { vec2 d = abs(vec2(uv.x, 1.0 - uv.y) - vec2(u_cx, u_cy)) - vec2(u_w, u_h) * 0.5; return ve_edge(max(d.x, d.y)); }` });
    api.mask({ id: 'ellipse', name: 'Ellipse', params: shape, glsl: `${edge}
float mask(vec2 uv) { vec2 q = (vec2(uv.x, 1.0 - uv.y) - vec2(u_cx, u_cy)) / max(vec2(u_w, u_h) * 0.5, vec2(1e-4)); return ve_edge((length(q) - 1.0) * min(u_w, u_h) * 0.5); }` });
  },
};
