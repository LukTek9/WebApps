/**
 * Module « Montage avancé » : outils de timeline (slip, slide, raccord, trois/quatre points, insertion/écrasement),
 * pistes, magnétisme, marqueurs et plages, vitesse (constante, rampes, image figée), groupes et clips composés,
 * multicam, proxys et qualité de lecture, courbes d'images clés, copier/coller d'attributs, chutiers, historique,
 * raccourcis personnalisables, EDL CMX3600. Tout passe par l'API des modules (README.md).
 */
import { uid, clamp, downloadBlob, safeName } from '../../core/util.js';
import { clipAt, clipEnd, frameDur, findClip, findTrack } from '../../core/project.js';
import * as ops from './ops.js';
import { ID, data } from './ops.js';
import { state, resetState } from './state.js';
import { exportEdl, importEdl } from './edl.js';
import { syncOffset, createMulticam, switchAngle, mountMulticam } from './multicam.js';
import { buildProxy, reconcile, detachAll, wrapExport, applyQuality } from './proxy.js';
import { mountCurves } from './curves.js';
import { mountMontage, mountMarkers, mountSpeed, mountBins, mountHistory, mountShortcuts } from './panels.js';
import { registerOverlays } from './overlays.js';

const KEYS_STORE = 'vedit.montage-avance.keys.v1';

/** Clips visés : sélection, sinon le clip vidéo le plus haut sous la tête de lecture. */
function targets(ed) {
  const sel = ed.selectedClips();
  if (sel.length) return sel;
  const p = ed.project;
  const c = [...p.tracks].reverse().filter((t) => !t.locked).map((t) => clipAt(p, t.id, ed.time)).find(Boolean);
  return c ? [c] : [];
}
const need = (ed, list, msg = 'Sélectionnez un clip.') => { if (!list.length) { ed.ui.toast(msg); return false; } return true; };
const unlocked = (p, clips) => clips.every((c) => !findTrack(p, c.trackId)?.locked);
const live = (p, list) => list.map((c) => findClip(p, c.id)).filter(Boolean);

/* ---------- Raccourcis personnalisables (préférence locale, hors projet) ---------- */
function shortcutsApi(reg) {
  reg.maDefaults ||= reg.shortcuts.map((s) => ({ ...s }));
  const read = () => { try { return JSON.parse(localStorage.getItem(KEYS_STORE) || '{}'); } catch { return {}; } };
  const apply = () => {
    const over = read();
    const used = new Set(Object.values(over).filter(Boolean));
    const list = reg.maDefaults.filter((s) => !(s.command in over) && !used.has(s.keys));
    for (const [command, keys] of Object.entries(over)) if (keys) list.push({ keys, command, module: ID });
    reg.shortcuts.splice(0, reg.shortcuts.length, ...list);
  };
  return {
    apply,
    set(command, keys) {
      const over = read();
      const label = reg.commands.get(command)?.label || command;
      const clash = keys && reg.shortcuts.find((s) => s.keys === keys && s.command !== command);
      if (clash) for (const s of reg.shortcuts.filter((x) => x.keys === keys && x.command !== command)) over[s.command] = (reg.shortcuts.find((x) => x.command === s.command && x.keys !== keys)?.keys) || '';
      over[command] = keys;
      localStorage.setItem(KEYS_STORE, JSON.stringify(over));
      apply();
      return keys ? `« ${label} » : ${keys}${clash ? ` (retiré de « ${reg.commands.get(clash.command)?.label || clash.command} »)` : ''}` : `« ${label} » : aucun raccourci`;
    },
    reset() { localStorage.removeItem(KEYS_STORE); apply(); },
  };
}

export default {
  id: ID,
  name: 'Montage avancé',
  version: 1,
  setup(api) {
    api.schema({ version: 1, defaults: ops.defaults });
    let keysApi = null;
    const cmd = (id, label, run, keys, menu) => {
      api.command({ id, label, run });
      for (const k of [].concat(keys || [])) api.shortcut({ keys: k, command: id });
      if (menu) api.menu({ menu: menu[0], order: menu[1], label, command: id });
    };
    const mutateSel = (ed, label, fn, list = targets(ed)) => {
      if (!need(ed, list)) return;
      if (!unlocked(ed.project, list)) { ed.ui.toast('Piste verrouillée.'); return; }
      let out;
      ed.mutate(label, (p) => { out = fn(p, live(p, list)); });
      return out;
    };

    /* Outils de timeline */
    const tool = (id, label, fn, keys) => cmd(id, label, (ed, { frames = 1, side } = {}) => mutateSel(ed, label, (p, list) => fn(p, list, frames * frameDur(p), side)), keys);
    tool('slip', 'Glisser le contenu (slip)', ops.slip);
    tool('slide', 'Glisser le clip (slide)', ops.slide);
    tool('roll', 'Raccord (roll)', (p, l, d, side) => ops.roll(p, l, d, side || 'end'));
    // Outils souris de la timeline (ed.view.tool, hors projet) : glisser un clip = slip ou slide ; V revient à la sélection.
    const mouseTool = (name, label, keys, order) => cmd(`tool-${name}`, label, (ed) => { ed.view.tool = ed.view.tool === `${ID}.${name}` ? 'select' : `${ID}.${name}`; ed.emit('view', 'tool'); }, keys, ['Timeline', order]);
    mouseTool('slip', 'Outil slip (glisser le contenu)', 'Y', 22);
    mouseTool('slide', 'Outil slide (glisser le clip)', 'U', 23);
    for (const [dir, f] of [['left', -1], ['right', 1]]) {
      const arrow = dir === 'left' ? 'ArrowLeft' : 'ArrowRight';
      const word = dir === 'left' ? 'à gauche' : 'à droite';
      cmd(`slip-${dir}`, `Slip d’une image ${word}`, (ed) => ed.exec(`${ID}.slip`, { frames: f }), `Ctrl+Alt+${arrow}`, ['Timeline', dir === 'left' ? 60 : 61]);
      cmd(`slide-${dir}`, `Slide d’une image ${word}`, (ed) => ed.exec(`${ID}.slide`, { frames: f }), `Ctrl+Shift+${arrow}`, ['Timeline', dir === 'left' ? 62 : 63]);
      cmd(`roll-${dir}`, `Raccord d’une image ${word}`, (ed) => ed.exec(`${ID}.roll`, { frames: f }), `Alt+Shift+${arrow}`, ['Timeline', dir === 'left' ? 64 : 65]);
    }

    /* Marques timeline, trois/quatre points */
    const setMark = (k) => (ed) => ed.mutate(k === 'in' ? 'Marque d’entrée' : 'Marque de sortie', (p) => { data(p).marks[k] = ed.time; });
    cmd('mark-in', 'Marque d’entrée', setMark('in'), 'I', ['Timeline', 70]);
    cmd('mark-out', 'Marque de sortie', setMark('out'), 'O', ['Timeline', 71]);
    cmd('mark-clear', 'Effacer les marques', (ed) => ed.mutate('Effacer les marques', (p) => { data(p).marks = { in: null, out: null }; }), 'Alt+X', ['Timeline', 72]);
    const edit = (mode) => (ed, args = {}) => {
      const p = ed.project, d = data(p);
      const mediaId = args.mediaId || state.media;
      if (!mediaId) { ed.ui.toast('Choisissez un média dans Chutiers.'); return; }
      const mm = d.mediaMeta[mediaId] || {};
      const dstIn = args.dstIn ?? d.marks.in ?? ops.snapTo(p, ed.time);
      const dstOut = args.dstOut ?? (d.marks.out != null && d.marks.out > dstIn ? d.marks.out : undefined);
      let ids = [];
      ed.mutate(mode === 'insert' ? 'Insertion' : 'Écrasement', (pp) => {
        ids = ops.threePoint(pp, { mediaId, srcIn: args.srcIn ?? mm.srcIn ?? undefined, srcOut: args.srcOut ?? mm.srcOut ?? undefined, dstIn, dstOut, mode, videoTrack: args.videoTrack, audioTrack: args.audioTrack });
        data(pp).marks = { in: null, out: null };
      });
      ed.select(ids);
      return ids;
    };
    cmd('insert', 'Insérer le média source', edit('insert'), 'F9', ['Édition', 90]);
    cmd('overwrite', 'Écraser avec le média source', edit('overwrite'), 'F10', ['Édition', 91]);

    /* Pistes */
    const trackCmd = (id, label, fn) => cmd(id, label, (ed, args = {}) => {
      const t = findTrack(ed.project, args.trackId);
      if (!t) return;
      return ed.mutate(label, (p) => fn(p, findTrack(p, t.id), args));
    });
    cmd('track-add', 'Ajouter une piste', (ed, { kind = 'video', name } = {}) => ed.mutate('Ajouter une piste', (p) => {
      const same = p.tracks.filter((t) => t.kind === kind);
      const t = { id: uid('trk'), kind, name: name || `${kind === 'video' ? 'V' : 'A'}${same.length + 1}`, muted: false, hidden: false, locked: false };
      p.tracks.splice(same.length ? p.tracks.indexOf(same.at(-1)) + 1 : p.tracks.length, 0, t);
      return t.id;
    }));
    cmd('track-delete', 'Supprimer une piste', async (ed, { trackId, force } = {}) => {
      const p = ed.project, t = findTrack(p, trackId);
      if (!t) return;
      if (p.tracks.filter((x) => x.kind === t.kind).length < 2) { ed.ui.toast('Il faut garder au moins une piste de ce type.'); return; }
      const n = p.clips.filter((c) => c.trackId === trackId).length;
      if (n && !force && !(await ed.ui.confirm({ title: `Supprimer ${t.name} ?`, body: `${n} clip(s) seront supprimés.`, ok: 'Supprimer' }))) return;
      ed.mutate('Supprimer une piste', (pp) => { pp.tracks = pp.tracks.filter((x) => x.id !== trackId); pp.clips = pp.clips.filter((c) => c.trackId !== trackId); });
    });
    trackCmd('track-rename', 'Renommer une piste', (p, t, { name }) => { if (String(name || '').trim()) t.name = String(name).trim().slice(0, 40); });
    trackCmd('track-lock', 'Verrouiller / déverrouiller une piste', (p, t) => { t.locked = !t.locked; });
    trackCmd('track-hide', 'Masquer / couper une piste', (p, t) => { if (t.kind === 'video') t.hidden = !t.hidden; else t.muted = !t.muted; });
    cmd('snap-set', 'Régler le magnétisme', (ed, args = {}) => ed.mutate('Magnétisme', (p) => {
      const s = data(p).snap;
      for (const k of ['on', 'clips', 'markers', 'head']) if (k in args) s[k] = !!args[k];
      if ('tol' in args) s.tol = clamp(Number(args.tol) || 0, 0, 60);
      if ('on' in args) ed.view.snap = !!args.on;
    }));

    /* Marqueurs */
    cmd('marker-add', 'Ajouter un marqueur', (ed, args = {}) => ed.mutate('Ajouter un marqueur', (p) => ops.addMarker(p, { time: ed.time, ...args })), 'Alt+M', ['Timeline', 80]);
    cmd('marker-range', 'Marqueur de plage (entrée → sortie)', (ed) => {
      const { in: a, out: b } = data(ed.project).marks;
      if (a == null || b == null || b <= a) { ed.ui.toast('Posez une entrée (I) et une sortie (O).'); return; }
      return ed.mutate('Marqueur de plage', (p) => ops.addMarker(p, { time: a, duration: b - a, name: `Plage ${p.markers.length + 1}` }));
    }, 'Ctrl+Alt+M', ['Timeline', 81]);
    cmd('marker-edit', 'Modifier un marqueur', (ed, { id, ...f } = {}) => ed.mutate('Modifier un marqueur', (p) => {
      const m = p.markers.find((x) => x.id === id);
      if (!m) return;
      for (const k of ['name', 'color', 'note', 'duration', 'time']) if (k in f) m[k] = f[k];
      p.markers.sort((a, b) => a.time - b.time);
    }));
    cmd('marker-remove', 'Supprimer un marqueur', (ed, { id } = {}) => ed.mutate('Supprimer un marqueur', (p) => { p.markers = p.markers.filter((m) => m.id !== id); }));
    const nav = (dirn) => (ed) => {
      const ts = ed.project.markers.map((m) => m.time).sort((a, b) => a - b);
      const t = dirn > 0 ? ts.find((x) => x > ed.time + 1e-4) : ts.filter((x) => x < ed.time - 1e-4).at(-1);
      if (t != null) ed.seek(t);
    };
    cmd('marker-next', 'Marqueur suivant', nav(1), 'Shift+M', ['Lecture', 60]);
    cmd('marker-prev', 'Marqueur précédent', nav(-1), 'Ctrl+Shift+M', ['Lecture', 61]);

    /* Vitesse */
    cmd('speed', 'Changer la vitesse', (ed, { speed = 1, ripple = true } = {}) => mutateSel(ed, 'Vitesse', (p, list) => ops.setSpeed(p, list, speed, ripple)), null, ['Timeline', 90]);
    cmd('freeze', 'Image figée', (ed, { duration = 2 } = {}) => {
      const list = targets(ed).filter((c) => findTrack(ed.project, c.trackId)?.kind === 'video' && c.mediaId);
      return mutateSel(ed, 'Image figée', (p, l) => ops.freeze(p, l[0], ed.time, duration), list.slice(0, 1));
    }, 'Shift+R', ['Timeline', 91]);
    cmd('ramp', 'Rampe de vitesse', (ed, { points = [{ p: 0, s: 0.5 }, { p: 1, s: 2 }], segments = 12 } = {}) => mutateSel(ed, 'Rampe de vitesse', (p, l) => ops.ramp(p, l[0], points, clamp(Math.round(segments), 2, 48)), targets(ed).slice(0, 1)), null, ['Timeline', 92]);

    /* Groupes, composés, attributs */
    cmd('group', 'Grouper les clips', (ed) => { const l = ed.selectedClips(); if (l.length < 2) { ed.ui.toast('Sélectionnez au moins deux clips.'); return; } return mutateSel(ed, 'Grouper', ops.group, l); }, 'Ctrl+G', ['Édition', 100]);
    cmd('ungroup', 'Dégrouper', (ed) => mutateSel(ed, 'Dégrouper', ops.ungroup, ed.selectedClips()), 'Ctrl+Shift+G', ['Édition', 101]);
    cmd('compound-create', 'Créer un clip composé', (ed, { name } = {}) => mutateSel(ed, 'Créer un clip composé', (p, l) => ops.createCompound(p, l, name), ed.selectedClips()), 'Alt+G', ['Édition', 102]);
    cmd('compound-insert', 'Insérer un clip composé', (ed, { id, at = ed.time } = {}) => {
      let ids = [];
      ed.mutate('Insérer un clip composé', (p) => { ids = ops.insertCompound(p, id || data(p).compounds.at(-1)?.id, at); });
      ed.select(ids);
      return ids;
    });
    cmd('attrs-copy', 'Copier les attributs', (ed) => { const c = ed.selectedClips()[0]; if (!need(ed, c ? [c] : [])) return; state.attrs = ops.copyAttrs(c); ed.ui.toast('Attributs copiés.'); }, 'Ctrl+Alt+C', ['Édition', 110]);
    cmd('attrs-paste', 'Coller les attributs', (ed, { parts } = {}) => {
      if (!state.attrs) { ed.ui.toast('Copiez d’abord les attributs d’un clip.'); return; }
      return mutateSel(ed, 'Coller les attributs', (p, l) => ops.pasteAttrs(p, l, state.attrs, parts), ed.selectedClips());
    }, 'Ctrl+Alt+V', ['Édition', 111]);

    /* Chutiers */
    cmd('bin-add', 'Créer un chutier', (ed, { name } = {}) => ed.mutate('Créer un chutier', (p) => { const d = data(p); if (name && !d.bins.includes(name)) d.bins.push(name); }));
    cmd('media-meta', 'Étiqueter un média', (ed, { mediaId, ...f } = {}) => ed.mutate('Média : informations', (p) => {
      const mm = (data(p).mediaMeta[mediaId] ||= {});
      for (const k of ['label', 'bin', 'srcIn', 'srcOut']) if (k in f) { if (f[k] === null || f[k] === '') delete mm[k]; else mm[k] = f[k]; }
    }));

    /* Multicam */
    cmd('multicam-create', 'Créer un multicam', (ed, { mediaIds = [...state.mediaSel], sync = 'audio', name, at = ed.time } = {}) => {
      const p = ed.project, d = data(p);
      if (mediaIds.length < 2) { ed.ui.toast('Cochez au moins deux vidéos dans Chutiers.'); return; }
      const offsets = mediaIds.map((id, i) => {
        if (!i || sync === 'none') return 0;
        if (sync === 'marker') return (d.mediaMeta[id]?.srcIn ?? 0) - (d.mediaMeta[mediaIds[0]]?.srcIn ?? 0);
        const a = ed.pool.get(mediaIds[0])?.peaks, b = ed.pool.get(id)?.peaks;
        if (!a || !b) throw new Error('Synchro audio : chaque angle doit avoir du son.');
        return syncOffset(a, b).offset;
      });
      let res;
      ed.mutate('Créer un multicam', (pp) => { res = createMulticam(pp, { mediaIds, offsets, name, at }); });
      ed.select(res.clips);
      return res;
    }, null, ['Timeline', 100]);
    cmd('multicam-angle', 'Basculer d’angle', (ed, { angle = 0, mc } = {}) => {
      const list = data(ed.project).multicams;
      const id = mc || [...list].reverse().find((m) => ed.project.clips.some((c) => c.ext?.[ID]?.mc?.id === m.id && ed.time >= c.start && ed.time < clipEnd(c)))?.id;
      if (!id) { ed.ui.toast('La tête de lecture doit être sur un multicam.'); return; }
      return ed.mutate(`Angle ${angle + 1}`, (p) => switchAngle(p, id, angle, ed.time));
    });
    for (let i = 0; i < 4; i++) cmd(`angle-${i + 1}`, `Angle multicam ${i + 1}`, (ed) => ed.exec(`${ID}.multicam-angle`, { angle: i }), `Alt+${i + 1}`);

    /* Proxys et qualité */
    cmd('proxy-build', 'Créer les proxys', async (ed, { mediaIds = [...state.mediaSel], scale = 0.25 } = {}) => {
      const ids = mediaIds.filter((id) => ed.pool.get(id)?.video);
      if (!ids.length) { ed.ui.toast('Cochez des vidéos dans Chutiers.'); return; }
      const made = {};
      for (const id of ids) { ed.ui.toast(`Proxy : ${ed.project.media.find((m) => m.id === id)?.name}…`); made[id] = await buildProxy(ed, id, scale); }
      ed.mutate('Créer les proxys', (p) => { const d = data(p); Object.assign(d.proxy.items, made); d.proxy.on = true; });
      await reconcile(ed);
      ed.ui.toast(`${ids.length} proxy(s) prêt(s).`);
    }, null, ['Lecture', 70]);
    cmd('proxy-toggle', 'Utiliser les proxys', async (ed, { on } = {}) => {
      ed.mutate('Proxys', (p) => { const d = data(p); d.proxy.on = on ?? !d.proxy.on; });
      await reconcile(ed);
    }, 'Ctrl+Alt+P', ['Lecture', 71]);
    cmd('quality', 'Qualité de lecture', (ed, { value = 1 } = {}) => ed.mutate('Qualité de lecture', (p) => { data(p).quality = [1, 0.5, 0.25].includes(Number(value)) ? Number(value) : 1; }), null);

    /* EDL */
    cmd('edl-export', 'Exporter la liste de montage (EDL)…', (ed, { download = true } = {}) => {
      const text = exportEdl(ed.project);
      if (download) downloadBlob(new Blob([text], { type: 'text/plain' }), `${safeName(ed.project.name)}.edl`);
      return text;
    }, null, ['Fichier', 70]);
    cmd('edl-import', 'Importer une liste de montage (EDL)…', (ed, { text } = {}) => {
      if (!text) { el_pick(ed); return; }
      let res;
      ed.mutate('Importer une EDL', (p) => { res = importEdl(p, text); });
      ed.ui.toast(`EDL : ${res.added.length} clip(s) importé(s)${res.skipped.length ? `, ${res.skipped.length} événement(s) sans média` : ''}.`, res.skipped.length ? 'error' : undefined);
      return res;
    }, null, ['Fichier', 71]);
    function el_pick(ed) {
      const input = Object.assign(document.createElement('input'), { type: 'file', accept: '.edl,text/plain' });
      input.addEventListener('change', async () => { const f = input.files[0]; if (f) ed.exec(`${ID}.edl-import`, { text: await f.text() }); });
      input.click();
    }

    /* Panneaux */
    api.panel({ id: 'bins', title: 'Chutiers', icon: 'folders', zone: 'left', order: 15, mount: mountBins });
    api.panel({ id: 'history', title: 'Historique', icon: 'history', zone: 'left', order: 30, mount: mountHistory });
    api.panel({ id: 'montage', title: 'Montage', icon: 'scissors-line-dashed', zone: 'right', order: 60, mount: mountMontage });
    api.panel({ id: 'speed', title: 'Vitesse', icon: 'gauge', zone: 'right', order: 65, mount: mountSpeed });
    api.panel({ id: 'markers', title: 'Marqueurs', icon: 'bookmark', zone: 'right', order: 70, mount: mountMarkers });
    api.panel({ id: 'multicam', title: 'Multicam', icon: 'cctv', zone: 'right', order: 80, mount: mountMulticam });
    api.panel({ id: 'shortcuts', title: 'Raccourcis', icon: 'keyboard', zone: 'right', order: 90, mount: (el, ed) => mountShortcuts(el, ed, (keysApi ||= shortcutsApi(ed.registry))) });
    api.panel({ id: 'curves', title: 'Courbes', icon: 'spline', zone: 'bottom', order: 20, mount: mountCurves });
    registerOverlays(api);

    api.onMount((ed) => {
      resetState();
      const link = Object.assign(document.createElement('link'), { rel: 'stylesheet', href: new URL('./style.css', import.meta.url) });
      document.head.append(link);
      keysApi ||= shortcutsApi(ed.registry);
      keysApi.apply();
      const sync = () => { applyQuality(ed); reconcile(ed); };
      sync();
      ed.player.requestRender();
      const offs = [ed.on('change', (e) => { if (e?.reason !== 'live') sync(); }), ed.on('media', () => reconcile(ed)), wrapExport(ed)];
      return () => { offs.forEach((f) => f()); detachAll(ed); link.remove(); };
    });
  },
};
