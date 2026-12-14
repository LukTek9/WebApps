/**
 * timeline.js — Panneau « Timeline » : pistes, règle, tête de lecture, marqueurs, clips.
 * Souris : déplacer (multi-sélection, changement de piste, aimantation), rogner par les bords,
 * raccord (Alt + bord entre deux clips), lame, sélection au lasso, Ctrl + molette = zoom.
 * Clavier : chaque clip est focalisable (Entrée = sélection) ; les commandes (S, Suppr, Q, W, «,» «.») agissent
 * sur la sélection.
 * Modules : décorations de clips (api.clipDecoration), calques au-dessus des pistes (api.timelineOverlay) avec
 * interception des clics ; un élément marqué data-ve-handle n'est jamais pris par la timeline (poignées).
 */
import { h, icon, refreshIcons, shortTime, timecode, clamp } from '../../core/util.js';
import {
  clipEnd, clipDuration, clearRange, snapPoints, sourceDuration, frameDur, splitClip, findMedia, snapFrame,
} from '../../core/project.js';
import { MEDIA_MIME } from './media.js';

export const EFFECT_MIME = 'application/x-vedit-effect';
const HEAD_W = 132;
const RULER_H = 28;
const ROW_H = { video: 60, audio: 48 };
const EDGE = 8;
const SNAP_PX = 8;

export function mountTimeline(el, ed) {
  const v = ed.view;
  el.classList.add('ve-tl');
  const toggle = (ico, label, key, command, pressed) => {
    const b = h('button', { type: 'button', class: 've-icon-btn', 'aria-pressed': String(pressed()), 'aria-label': label, title: `${label} (${key})` }, icon(ico));
    b.addEventListener('click', () => ed.exec(command));
    b.sync = () => b.setAttribute('aria-pressed', String(pressed()));
    return b;
  };
  const tools = [
    toggle('mouse-pointer-2', 'Outil sélection', 'V', 'core.tool-select', () => v.tool === 'select'),
    toggle('scissors', 'Outil lame', 'B', 'core.tool-blade', () => v.tool === 'blade'),
    toggle('magnet', 'Magnétisme', 'N', 'core.toggle-snap', () => v.snap),
    toggle('arrow-left-right', 'Propagation', 'R', 'core.toggle-ripple', () => v.ripple),
  ];
  const zoom = h('input', { type: 'range', min: '0', max: '1000', class: 've-tl__zoom', 'aria-label': 'Zoom de la timeline' });
  const ppsToZ = (pps) => Math.round((Math.log(pps / 2) / Math.log(1000)) * 1000);
  zoom.addEventListener('input', () => { v.pps = 2 * Math.pow(1000, Number(zoom.value) / 1000); ed.emit('view', 'pps'); });
  const act = (ico, label, command) => { const b = h('button', { type: 'button', class: 've-icon-btn', 'aria-label': label, title: label }, icon(ico)); b.addEventListener('click', () => ed.exec(command)); return b; };
  const bar = h('div', { class: 've-tl__bar' },
    h('div', { class: 've-tl__group', role: 'group', 'aria-label': 'Outils' }, ...tools),
    h('div', { class: 've-tl__group', role: 'group', 'aria-label': 'Zoom' }, act('zoom-out', 'Zoom arrière (-)', 'core.zoom-out'), zoom, act('zoom-in', 'Zoom avant (+)', 'core.zoom-in'), act('scan', 'Ajuster (Maj+Z)', 'core.zoom-fit')),
    h('div', { class: 've-tl__group', role: 'group', 'aria-label': 'Pistes' }, act('square-plus', 'Ajouter une piste vidéo', 'core.add-video-track'), act('audio-lines', 'Ajouter une piste audio', 'core.add-audio-track')));
  const grid = h('div', { class: 've-tl__grid' });
  const scroll = h('div', { class: 've-tl__scroll' }, grid);
  el.append(bar, scroll);
  refreshIcons(bar);

  const playhead = h('div', { class: 've-tl__playhead', 'aria-hidden': 'true' });
  const overlay = h('div', { class: 've-tl__overlay' });
  let decoCleanups = [];
  const renderHooks = new Set();
  const marquee = h('div', { class: 've-tl__marquee', hidden: true });
  let ruler = null, rows = []; // rows : [{ track, lane, top, height }]

  const xOf = (t) => t * v.pps;
  const tOf = (clientX) => Math.max(0, (clientX - grid.getBoundingClientRect().left - HEAD_W) / v.pps);
  const displayTracks = () => {
    const p = ed.project;
    return [...p.tracks.filter((t) => t.kind === 'video').reverse(), ...p.tracks.filter((t) => t.kind === 'audio')];
  };

  /* ---------- Rendu ---------- */
  function drawRuler() {
    if (!ruler) return;
    const fps = ed.project.settings.fps;
    const steps = [1 / fps, 2 / fps, 5 / fps, 10 / fps, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600];
    const step = steps.find((s) => s * v.pps >= 80) || 3600;
    const x0 = Math.max(0, scroll.scrollLeft - HEAD_W), x1 = x0 + scroll.clientWidth;
    const frag = [];
    for (let t = Math.floor(x0 / v.pps / step) * step; xOf(t) <= x1; t += step) {
      frag.push(h('span', { class: 've-tl__tick', style: { left: `${xOf(t)}px` } }, step < 1 ? timecode(t, fps).slice(3) : shortTime(t)));
    }
    for (const m of ed.project.markers) {
      const mk = h('button', { type: 'button', class: 've-tl__marker', style: { left: `${xOf(m.time)}px`, '--mk': m.color }, 'aria-label': `${m.name} à ${timecode(m.time, fps)}`, title: m.name });
      mk.addEventListener('click', (e) => { e.stopPropagation(); ed.seek(m.time); });
      frag.push(mk);
    }
    ruler.replaceChildren(...frag);
  }

  function clipEl(c, track) {
    const media = c.mediaId ? findMedia(ed.project, c.mediaId) : null;
    const entry = c.mediaId ? ed.pool.get(c.mediaId) : null;
    const sel = ed.selection.has(c.id);
    const fps = ed.project.settings.fps;
    const fx = c.effects.length ? h('span', { class: 've-clip__fx', title: `${c.effects.length} effet(s)` }, 'fx') : null;
    // Copie légère H.265 en cours de conversion : clip posé, sans image d'aperçu jusqu'à la fin.
    const converting = track.kind === 'video' && !!entry?.hevc && !entry.video;
    const node = h('div', {
      class: `ve-clip ve-clip--${track.kind}${c.generator ? ' ve-clip--gen' : ''}${sel ? ' is-selected' : ''}${!c.enabled ? ' is-off' : ''}${ed.missing.has(c.mediaId) ? ' is-missing' : ''}${converting ? ' is-converting' : ''}`,
      tabindex: '0', role: 'button', 'aria-pressed': String(sel), dataset: { clip: c.id },
      'aria-label': `${c.name}, piste ${track.name}, début ${timecode(c.start, fps)}, durée ${timecode(clipDuration(c), fps)}${c.speed !== 1 ? `, vitesse ×${c.speed}` : ''}${converting ? ', en cours de conversion' : ''}`,
      title: converting ? 'En cours de conversion : image visible à la fin' : undefined,
      style: { left: `${xOf(c.start)}px`, width: `${Math.max(2, xOf(clipDuration(c)))}px` },
    }, h('span', { class: 've-clip__name' }, c.name), fx, c.speed !== 1 ? h('span', { class: 've-clip__fx' }, `×${c.speed}`) : null);
    if (track.kind === 'video' && entry?.thumb) node.style.setProperty('--thumb', `url("${entry.thumb}")`);
    if (track.kind === 'audio' && entry?.peaks) {
      const w = Math.min(4000, Math.max(2, Math.round(xOf(clipDuration(c))))), hh = ROW_H.audio - 18;
      const cv = h('canvas', { class: 've-clip__wave', width: String(w), height: String(hh), 'aria-hidden': 'true' });
      const g = cv.getContext('2d');
      g.fillStyle = getComputedStyle(el).getPropertyValue('--ve-wave').trim() || '#1b5e6e';
      const pk = entry.peaks;
      for (let x = 0; x < w; x++) {
        const t = c.in + (x / w) * (c.out - c.in);
        const a = pk[Math.min(pk.length - 1, Math.floor(t * 100))] || 0;
        const bh = Math.max(1, a * hh * (c.audio?.params?.volume ?? 1));
        g.fillRect(x, (hh - bh) / 2, 1, Math.min(hh, bh));
      }
      node.append(cv);
    }
    if (media && media.type === 'image') node.classList.add('ve-clip--image');
    for (const d of ed.registry.clipDecorations || []) {
      try { const off = d.render(c, node, ed, track); if (typeof off === 'function') decoCleanups.push(off); } catch (err) { console.error(`[montage] décoration ${d.id}`, err); }
    }
    node.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); ed.select([c.id], e.ctrlKey || e.shiftKey ? 'toggle' : 'set', { linked: !e.altKey }); }
    });
    node.addEventListener('focus', () => { if (!ed.selection.size) ed.select([c.id]); });
    return node;
  }

  function render() {
    decoCleanups.forEach((f) => { try { f(); } catch { /* module */ } });
    decoCleanups = [];
    const focused = document.activeElement?.dataset?.clip;
    const p = ed.project;
    const width = Math.max(scroll.clientWidth - HEAD_W, xOf(ed.duration + 30));
    grid.style.setProperty('--lane-w', `${width}px`);
    grid.style.setProperty('--head-w', `${HEAD_W}px`);
    ruler = h('div', { class: 've-tl__ruler', 'aria-label': 'Règle temporelle (cliquer pour placer la tête de lecture)' });
    const children = [h('div', { class: 've-tl__corner' }, h('span', { class: 've-tl__tc' }, timecode(ed.time, p.settings.fps))), ruler];
    rows = [];
    let top = RULER_H;
    for (const tr of displayTracks()) {
      const hgt = ROW_H[tr.kind];
      const vis = tr.kind === 'video'
        ? h('button', { type: 'button', class: 've-icon-btn', 'aria-pressed': String(!tr.hidden), 'aria-label': `${tr.hidden ? 'Afficher' : 'Masquer'} la piste ${tr.name}`, title: tr.hidden ? 'Afficher' : 'Masquer' }, icon(tr.hidden ? 'eye-off' : 'eye'))
        : h('button', { type: 'button', class: 've-icon-btn', 'aria-pressed': String(!tr.muted), 'aria-label': `${tr.muted ? 'Activer' : 'Couper'} le son de ${tr.name}`, title: tr.muted ? 'Activer le son' : 'Couper le son' }, icon(tr.muted ? 'volume-x' : 'volume-2'));
      vis.addEventListener('click', () => ed.mutate(tr.kind === 'video' ? 'Visibilité de piste' : 'Son de piste', (pp) => { const t = pp.tracks.find((x) => x.id === tr.id); if (t.kind === 'video') t.hidden = !t.hidden; else t.muted = !t.muted; }));
      const lock = h('button', { type: 'button', class: 've-icon-btn', 'aria-pressed': String(tr.locked), 'aria-label': `${tr.locked ? 'Déverrouiller' : 'Verrouiller'} la piste ${tr.name}`, title: tr.locked ? 'Déverrouiller' : 'Verrouiller' }, icon(tr.locked ? 'lock' : 'lock-open'));
      lock.addEventListener('click', () => ed.mutate('Verrou de piste', (pp) => { const t = pp.tracks.find((x) => x.id === tr.id); t.locked = !t.locked; }));
      const head = h('div', { class: `ve-tl__head ve-tl__head--${tr.kind}`, style: { height: `${hgt}px` } }, h('strong', {}, tr.name), vis, lock);
      const lane = h('div', { class: `ve-tl__lane ve-tl__lane--${tr.kind}${tr.locked ? ' is-locked' : ''}`, style: { height: `${hgt}px` }, dataset: { track: tr.id } });
      for (const c of p.clips) if (c.trackId === tr.id) lane.append(clipEl(c, tr));
      rows.push({ track: tr, lane, top, height: hgt });
      top += hgt;
      children.push(head, lane);
    }
    grid.replaceChildren(...children, playhead, marquee, overlay);
    grid.style.height = `${top}px`;
    refreshIcons(grid);
    drawRuler();
    movePlayhead();
    tools.forEach((b) => b.sync());
    zoom.value = String(ppsToZ(v.pps));
    el.dataset.tool = v.tool;
    if (focused) grid.querySelector(`[data-clip="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
    for (const fn of renderHooks) { try { fn(); } catch (err) { console.error('[montage] calque de timeline', err); } }
  }

  function movePlayhead(follow) {
    playhead.style.transform = `translateX(${HEAD_W + xOf(ed.time)}px)`;
    const tc = grid.querySelector('.ve-tl__tc');
    if (tc) tc.textContent = timecode(ed.time, ed.project.settings.fps);
    if (follow) {
      const x = HEAD_W + xOf(ed.time);
      if (x > scroll.scrollLeft + scroll.clientWidth - 40 || x < scroll.scrollLeft + HEAD_W) scroll.scrollLeft = x - HEAD_W - 40;
    }
  }

  /* ---------- Aimantation ---------- */
  function snap(t, exclude) {
    if (!v.snap) return snapFrame(ed.project, t);
    let best = null, bd = SNAP_PX / v.pps;
    for (const s of snapPoints(ed.project, exclude, [ed.time])) { const d = Math.abs(s - t); if (d < bd) { bd = d; best = s; } }
    return best ?? snapFrame(ed.project, t);
  }

  /* ---------- Interactions souris ---------- */
  let drag = null;
  grid.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('[data-ve-handle]')) return;
    const p = ed.project;
    if (ed.registry.timelineOverlays?.length) {
      const lane0 = e.target.closest('.ve-tl__lane'), node0 = e.target.closest('.ve-clip');
      const hit = { t: tOf(e.clientX), track: lane0 && p.tracks.find((x) => x.id === lane0.dataset.track), clip: node0 && p.clips.find((c) => c.id === node0.dataset.clip), ruler: !!e.target.closest('.ve-tl__ruler') };
      for (const o of ed.registry.timelineOverlays) if (o.pointerdown?.(e, hit, octx) === true) { e.preventDefault(); return; }
    }
    if (e.target.closest('.ve-tl__ruler')) {
      drag = { mode: 'scrub' };
      ed.seek(tOf(e.clientX));
    } else {
      const lane = e.target.closest('.ve-tl__lane');
      if (!lane) return;
      const track = p.tracks.find((t) => t.id === lane.dataset.track);
      const node = e.target.closest('.ve-clip');
      const clip = node && p.clips.find((c) => c.id === node.dataset.clip);
      if (track.locked) return;
      if (clip && v.tool === 'blade') {
        const t = snap(tOf(e.clientX), new Set());
        ed.mutate('Couper', (pp) => {
          for (const c of pp.clips.filter((x) => x.id === clip.id || (clip.link && x.link === clip.link))) splitClip(pp, c, t);
        });
        return;
      }
      if (clip) {
        if (e.ctrlKey || e.metaKey || e.shiftKey) { ed.select([clip.id], 'toggle', { linked: !e.altKey }); return; }
        if (!ed.selection.has(clip.id)) ed.select([clip.id], 'set', { linked: !e.altKey });
        const r = node.getBoundingClientRect();
        const atL = e.clientX - r.left < EDGE && r.width > EDGE * 2.5, atR = r.right - e.clientX < EDGE && r.width > EDGE * 2.5;
        let mode = atL ? 'trim-l' : atR ? 'trim-r' : 'move';
        let partner = null;
        if (e.altKey && (atL || atR)) {
          const fd = frameDur(p) / 2;
          partner = p.clips.find((o) => o.trackId === clip.trackId && o.id !== clip.id && (atR ? Math.abs(o.start - clipEnd(clip)) < fd : Math.abs(clipEnd(o) - clip.start) < fd));
          if (partner) mode = 'roll';
        }
        drag = {
          mode, x0: e.clientX, y0: e.clientY, clip: clip.id, partner: partner?.id,
          orig: new Map(p.clips.map((c) => [c.id, { start: c.start, in: c.in, out: c.out, trackId: c.trackId }])),
          row0: rows.findIndex((rw) => rw.track.id === track.id),
        };
        ed.begin();
      } else {
        if (!(e.ctrlKey || e.shiftKey)) ed.select([]);
        drag = { mode: 'marquee', x0: e.clientX, y0: e.clientY, base: new Set(ed.selection) };
      }
    }
    grid.setPointerCapture(e.pointerId);
    e.preventDefault();
  });

  grid.addEventListener('pointermove', (e) => {
    if (drag) { onDrag(e); return; }
    // Curseur de redimensionnement sur les bords des clips.
    const node = e.target.closest?.('.ve-clip');
    if (!node || v.tool !== 'select') { grid.style.cursor = ''; return; }
    const r = node.getBoundingClientRect();
    grid.style.cursor = (e.clientX - r.left < EDGE || r.right - e.clientX < EDGE) && r.width > EDGE * 2.5 ? 'ew-resize' : '';
  });

  function onDrag(e) {
    const p = ed.project;
    if (drag.mode === 'scrub') { ed.seek(tOf(e.clientX)); return; }
    if (drag.mode === 'marquee') {
      const g = grid.getBoundingClientRect();
      const x = Math.min(e.clientX, drag.x0), y = Math.min(e.clientY, drag.y0), w = Math.abs(e.clientX - drag.x0), hh = Math.abs(e.clientY - drag.y0);
      if (w + hh < 4) return;
      Object.assign(marquee.style, { left: `${x - g.left}px`, top: `${y - g.top}px`, width: `${w}px`, height: `${hh}px` });
      marquee.hidden = false;
      const ids = [...grid.querySelectorAll('.ve-clip')].filter((n) => {
        const r = n.getBoundingClientRect();
        return r.right > x && r.left < x + w && r.bottom > y && r.top < y + hh;
      }).map((n) => n.dataset.clip);
      ed.select([...drag.base, ...ids], 'set', { linked: false });
      return;
    }
    // Repart de l'état d'origine à chaque mouvement (pas de dérive).
    for (const c of p.clips) Object.assign(c, drag.orig.get(c.id) || {});
    const dt = (e.clientX - drag.x0) / v.pps;
    const fd = frameDur(p);
    const clip = p.clips.find((c) => c.id === drag.clip);
    const o = drag.orig.get(clip.id);
    drag.moved = drag.moved || Math.abs(e.clientX - drag.x0) > 2 || Math.abs(e.clientY - drag.y0) > 4;
    if (!drag.moved) return;
    const sameTrackOthers = (c, exclude) => p.clips.filter((x) => x.trackId === c.trackId && !exclude.has(x.id));
    if (drag.mode === 'move') {
      const sel = p.clips.filter((c) => ed.selection.has(c.id));
      const ex = new Set(sel.map((c) => c.id));
      const minStart = Math.min(...sel.map((c) => c.start));
      const maxEnd = Math.max(...sel.map((c) => clipEnd(c)));
      let d = dt;
      const sL = snap(minStart + d, ex) - minStart, sR = snap(maxEnd + d, ex) - maxEnd;
      d = Math.abs(sL - dt) <= Math.abs(sR - dt) ? sL : sR;
      d = Math.max(d, -minStart);
      // Changement de piste : même décalage de rangée pour tous, si les types de pistes concordent.
      const g = grid.getBoundingClientRect();
      const yRow = rows.findIndex((rw) => e.clientY - g.top >= rw.top && e.clientY - g.top < rw.top + rw.height);
      let off = yRow >= 0 ? yRow - drag.row0 : 0;
      const rowOf = (id) => rows.findIndex((rw) => rw.track.id === id);
      if (off && !sel.every((c) => { const r = rows[rowOf(c.trackId) + off]; return r && r.track.kind === rows[rowOf(c.trackId)].track.kind && !r.track.locked; })) off = 0;
      for (const c of sel) { c.start += d; if (off) c.trackId = rows[rowOf(c.trackId) + off].track.id; }
    } else if (drag.mode === 'trim-l') {
      const group = p.clips.filter((c) => c.id === clip.id || (clip.link && c.link === clip.link && Math.abs(c.start - o.start) < 1e-6));
      const ex = new Set(group.map((c) => c.id));
      let ns = snap(o.start + dt, ex);
      ns = Math.min(ns, clipEnd(clip) - fd);
      for (const c of group) {
        const oc = drag.orig.get(c.id);
        if (Number.isFinite(sourceDuration(p, c))) ns = Math.max(ns, oc.start - oc.in / c.speed);
        if (!v.ripple) for (const x of sameTrackOthers(c, ex)) if (clipEnd(x) <= oc.start + 1e-6) ns = Math.max(ns, clipEnd(x));
      }
      ns = Math.max(0, ns);
      const delta = ns - o.start;
      for (const c of group) {
        const oc = drag.orig.get(c.id);
        c.in = oc.in + delta * c.speed;
        if (v.ripple) {
          const oldEnd = clipEnd({ ...oc, speed: c.speed });
          for (const x of sameTrackOthers(c, ex)) if (drag.orig.get(x.id).start >= oldEnd - 1e-6) x.start = drag.orig.get(x.id).start - delta;
        } else c.start = oc.start + delta;
      }
    } else if (drag.mode === 'trim-r') {
      const oEnd = clipEnd({ ...o, speed: clip.speed });
      const group = p.clips.filter((c) => c.id === clip.id || (clip.link && c.link === clip.link && Math.abs(clipEnd(c) - oEnd) < 1e-6));
      const ex = new Set(group.map((c) => c.id));
      let ne = Math.max(snap(oEnd + dt, ex), o.start + fd);
      for (const c of group) {
        const oc = drag.orig.get(c.id);
        const srcMax = sourceDuration(p, c);
        if (Number.isFinite(srcMax)) ne = Math.min(ne, oc.start + (srcMax - oc.in) / c.speed);
        if (!v.ripple) for (const x of sameTrackOthers(c, ex)) if (x.start >= oEnd - 1e-6) ne = Math.min(ne, x.start);
      }
      for (const c of group) {
        const oc = drag.orig.get(c.id);
        c.out = oc.in + (ne - oc.start) * c.speed;
        if (v.ripple) for (const x of sameTrackOthers(c, ex)) if (drag.orig.get(x.id).start >= oEnd - 1e-6) x.start = drag.orig.get(x.id).start + (ne - oEnd);
      }
    } else if (drag.mode === 'roll') {
      const partner = p.clips.find((c) => c.id === drag.partner);
      const L = clipEnd(clip) <= partner.start + 1e-6 ? clip : partner, R = L === clip ? partner : clip;
      const oL = drag.orig.get(L.id), oR = drag.orig.get(R.id);
      const b0 = oR.start;
      let b = snap(b0 + dt, new Set([L.id, R.id]));
      b = clamp(b, oL.start + fd, oR.start + (oR.out - oR.in) / R.speed - fd);
      const lMax = sourceDuration(p, L), rMin = Number.isFinite(sourceDuration(p, R)) ? oR.start - oR.in / R.speed : -Infinity;
      if (Number.isFinite(lMax)) b = Math.min(b, oL.start + (lMax - oL.in) / L.speed);
      b = Math.max(b, rMin);
      L.out = oL.in + (b - oL.start) * L.speed;
      R.in = oR.in + (b - oR.start) * R.speed;
      R.start = b;
    }
    ed.touch();
  }

  const endDrag = () => {
    if (!drag) return;
    const d = drag;
    drag = null;
    marquee.hidden = true;
    if (d.mode === 'scrub' || d.mode === 'marquee') return;
    if (!d.moved) { ed.cancel(); return; }
    const p = ed.project;
    if (d.mode === 'move') {
      // Écrasement : les clips déplacés remplacent ce qu'ils recouvrent.
      const sel = p.clips.filter((c) => ed.selection.has(c.id));
      const ex = new Set(sel.map((c) => c.id));
      for (const c of sel) clearRange(p, c.trackId, c.start, clipEnd(c), ex);
      ed.commit('Déplacer');
    } else ed.commit(d.mode === 'roll' ? 'Raccord' : 'Rogner');
  };
  grid.addEventListener('pointerup', endDrag);
  grid.addEventListener('pointercancel', () => { if (drag && drag.mode !== 'scrub' && drag.mode !== 'marquee') ed.cancel(); drag = null; marquee.hidden = true; });

  scroll.addEventListener('wheel', (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    const t = tOf(e.clientX);
    const before = e.clientX - scroll.getBoundingClientRect().left;
    v.pps = clamp(v.pps * (e.deltaY < 0 ? 1.2 : 1 / 1.2), 2, 2000);
    render();
    scroll.scrollLeft = HEAD_W + xOf(t) - before;
  }, { passive: false });
  scroll.addEventListener('scroll', () => requestAnimationFrame(drawRuler), { passive: true });

  /* ---------- Glisser-déposer : médias, effets, fichiers ---------- */
  scroll.addEventListener('dragover', (e) => {
    const types = e.dataTransfer?.types || [];
    if (types.includes(MEDIA_MIME) || types.includes(EFFECT_MIME) || types.includes('Files')) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; }
  });
  scroll.addEventListener('drop', async (e) => {
    const dt = e.dataTransfer;
    const lane = e.target.closest?.('.ve-tl__lane');
    const t = snap(tOf(e.clientX), new Set());
    const track = lane && ed.project.tracks.find((x) => x.id === lane.dataset.track);
    const place = (id) => ed.addMediaToTimeline(id, t, track ? { [track.kind === 'video' ? 'videoTrack' : 'audioTrack']: track.id } : {});
    if (dt.types.includes(MEDIA_MIME)) { e.preventDefault(); place(dt.getData(MEDIA_MIME)); return; }
    if (dt.types.includes(EFFECT_MIME)) {
      e.preventDefault();
      const { kind, type } = JSON.parse(dt.getData(EFFECT_MIME));
      const node = e.target.closest('.ve-clip');
      if (kind === 'generator') ed.addGenerator(type, t);
      else if (node) ed.exec('core.apply-effect', { kind, type, clipIds: [node.dataset.clip] });
      return;
    }
    if (dt.files?.length) {
      e.preventDefault();
      const ids = await ed.importFiles([...dt.files]);
      let at = t;
      for (const id of ids) { const added = ed.addMediaToTimeline(id, at); at = Math.max(at, ...added.map((cid) => clipEnd(ed.project.clips.find((c) => c.id === cid)))); }
    }
  });

  const zoomFit = () => {
    const d = ed.duration || 10;
    v.pps = clamp((scroll.clientWidth - HEAD_W - 24) / d, 2, 2000);
    scroll.scrollLeft = 0;
    ed.emit('view', 'pps');
  };
  ed.ui.zoomFit = zoomFit;

  /** Contexte des calques de modules : coordonnées (px dans la grille), rangées, notification de rendu. */
  const octx = {
    editor: ed, layer: overlay, headWidth: HEAD_W,
    xOf: (t) => HEAD_W + xOf(t), tOf,
    rows: () => rows.map(({ track, top, height }) => ({ track, top, height })),
    clipNode: (id) => grid.querySelector(`.ve-clip[data-clip="${CSS.escape(id)}"]`),
    onRender: (fn) => { renderHooks.add(fn); return () => renderHooks.delete(fn); },
  };
  const mountOverlay = (o) => { try { return o.mount?.(overlay, octx); } catch (err) { console.error(`[montage] calque ${o.id}`, err); return null; } };
  const overlayCleanups = (ed.registry.timelineOverlays || []).map(mountOverlay);

  const ro = new ResizeObserver(() => drawRuler());
  ro.observe(scroll);
  const offs = [
    ed.on('change', render),
    ed.on('media', render),
    ed.on('view', render),
    // Module chargé après le montage : son calque se monte, ses décorations apparaissent.
    ed.on('registry', ({ kind, id }) => {
      if (kind === 'timelineOverlays') { overlayCleanups.push(mountOverlay(ed.registry.timelineOverlays.find((o) => o.id === id))); render(); }
      else if (kind === 'clipDecorations') render();
    }),
    ed.on('selection', () => {
      for (const n of grid.querySelectorAll('.ve-clip')) { const s = ed.selection.has(n.dataset.clip); n.classList.toggle('is-selected', s); n.setAttribute('aria-pressed', String(s)); }
    }),
    ed.on('time', ({ fromPlayer }) => movePlayhead(fromPlayer)),
  ];
  render();
  return () => {
    offs.forEach((f) => f()); ro.disconnect();
    for (const f of [...decoCleanups, ...overlayCleanups]) if (typeof f === 'function') try { f(); } catch { /* module */ }
  };
}
