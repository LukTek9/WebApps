/**
 * handles.js — Poignées du module, posées par les points d'extension du cœur (aucune surveillance du DOM) :
 * - timeline (api.timelineOverlay) : une bande par transition ; fondu enchaîné centré sur la coupe. Glisser
 *   son bord règle la durée ; flèches gauche/droite au clavier (± 1 image, Maj : ± 10) ;
 * - clips (api.clipDecoration) : dépôt d'une transition du panneau → posée sur le côté le plus proche ;
 * - aperçu (api.previewOverlay) : position des titres et formes, taille des formes (souris ou flèches).
 */
import { clipDuration, clipEnd, paramValue, setKeyframe } from '../../core/project.js';

export const TRANSITION_MIME = 'application/x-vedit-tt-transition';

/** Clip voisin qui finit pile au début de c (même règle que le compositeur). */
export const prevNeighbor = (p, c) => p.clips.find((x) => x.trackId === c.trackId && x !== c && x.enabled && Math.abs(clipEnd(x) - c.start) < 1e-3);
const nextCross = (p, c) => p.clips.some((x) => x.trackId === c.trackId && x !== c && x.enabled && x.transitions?.in?.cross && Math.abs(x.start - clipEnd(c)) < 1e-3);

function timelineHandles(api) {
  api.timelineOverlay({
    id: 'handles',
    mount(layer, ctx) {
      const ed = ctx.editor;
      const box = Object.assign(document.createElement('div'), { className: 'tt-handles' });
      layer.append(box);
      let refocus = null;

      const setDuration = (clipId, side, d) => {
        const c = ed.project.clips.find((x) => x.id === clipId);
        const tr = c?.transitions?.[side];
        if (tr) tr.duration = Math.max(1 / ed.project.settings.fps, Math.min(clipDuration(c), d));
      };

      function handle(clip, side, tr, cross, row) {
        const def = ed.registry.transitions.get(tr.type);
        const t0 = cross ? clip.start - tr.duration / 2 : side === 'in' ? clip.start : clipEnd(clip) - tr.duration;
        const key = `${clip.id}:${side}`;
        const el = document.createElement('div');
        el.className = `tt-handle tt-handle--${side}${cross ? ' tt-handle--cross' : ''}`;
        Object.assign(el.style, { left: `${ctx.xOf(t0)}px`, top: `${row.top + 3}px`, height: `${row.height - 6}px`, width: `${Math.max(6, tr.duration * ed.view.pps)}px` });
        el.tabIndex = 0;
        el.dataset.veHandle = '';
        el.dataset.key = key;
        el.setAttribute('role', 'slider');
        const what = cross ? 'du fondu enchaîné' : side === 'in' ? 'de la transition d’entrée' : 'de la transition de sortie';
        el.setAttribute('aria-label', `Durée ${what} : ${def?.name || tr.type} (${clip.name})`);
        el.setAttribute('aria-valuemin', '0');
        el.setAttribute('aria-valuemax', String(Math.round(clipDuration(clip) * 100) / 100));
        el.setAttribute('aria-valuenow', String(Math.round(tr.duration * 100) / 100));
        el.setAttribute('aria-valuetext', `${tr.duration.toFixed(2)} s`);
        el.title = `${def?.name || tr.type} · ${tr.duration.toFixed(2)} s`;
        el.append(Object.assign(document.createElement('span'), { className: 'tt-handle__grip' }));
        // Bord tiré : intérieur du clip ; fondu centré : bord droit, la durée croît des deux côtés.
        const k = (cross ? 2 : 1) * (side === 'in' ? 1 : -1);
        el.addEventListener('pointerdown', (e) => {
          if (e.button !== 0) return;
          e.stopPropagation();
          e.preventDefault();
          const x0 = e.clientX, d0 = tr.duration, id = clip.id;
          ed.begin();
          const move = (ev) => { setDuration(id, side, d0 + ((ev.clientX - x0) / ed.view.pps) * k); ed.touch(); };
          const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); ed.commit('Durée de la transition'); };
          window.addEventListener('pointermove', move);
          window.addEventListener('pointerup', up);
        });
        el.addEventListener('keydown', (e) => {
          if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
          e.preventDefault();
          e.stopPropagation();
          const step = (e.shiftKey ? 10 : 1) / ed.project.settings.fps;
          const grow = (e.key === 'ArrowRight') === (side === 'in');
          refocus = key;
          ed.mutate('Durée de la transition', () => setDuration(clip.id, side, tr.duration + (grow ? step : -step)));
        });
        return el;
      }

      function draw() {
        const p = ed.project;
        const rows = new Map(ctx.rows().map((r) => [r.track.id, r]));
        const els = [];
        for (const c of p.clips) {
          const row = rows.get(c.trackId);
          if (row?.track.kind !== 'video' || !c.transitions) continue;
          const tin = c.transitions.in, tout = c.transitions.out;
          if (tin) els.push(handle(c, 'in', tin, !!(tin.cross && prevNeighbor(p, c)), row));
          if (tout && !nextCross(p, c)) els.push(handle(c, 'out', tout, false, row)); // ignorée par le moteur sinon
        }
        box.replaceChildren(...els);
        if (refocus) { box.querySelector(`[data-key="${CSS.escape(refocus)}"]`)?.focus({ preventScroll: true }); refocus = null; }
      }
      const off = ctx.onRender(draw);
      draw();
      return () => { off(); box.remove(); };
    },
  });

  // Dépôt d'une transition de notre panneau sur un clip vidéo : côté le plus proche du point de dépôt.
  api.clipDecoration({
    id: 'drop',
    render(clip, el, ed, track) {
      if (track.kind !== 'video') return;
      el.addEventListener('dragover', (e) => { if (e.dataTransfer?.types.includes(TRANSITION_MIME)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
      el.addEventListener('drop', (e) => {
        if (!e.dataTransfer?.types.includes(TRANSITION_MIME)) return;
        e.preventDefault();
        e.stopPropagation();
        const r = el.getBoundingClientRect();
        const side = e.clientX - r.left < r.width / 2 ? 'in' : 'out';
        ed.exec('transitions-titres.set-transition', { clipIds: [clip.id], side, type: e.dataTransfer.getData(TRANSITION_MIME) });
      });
    },
  });
}

/** Valeur d'un paramètre de générateur : image clé à l'instant courant si le paramètre est animé. */
function setGenParam(ed, clipId, key, v) {
  const c = ed.project.clips.find((x) => x.id === clipId);
  const g = c?.generator;
  if (!g) return;
  if (g.keyframes?.[key]?.length) setKeyframe(g, key, Math.max(0, Math.min(clipDuration(c), ed.time - c.start)), v);
  else g.params[key] = v;
}

function previewHandles(api) {
  api.previewOverlay({
    id: 'position',
    mount(layer, ctx) {
      const ed = ctx.editor;
      const mk = (cls, label) => {
        const b = Object.assign(document.createElement('button'), { type: 'button', className: `tt-pos ${cls}`, hidden: true });
        b.setAttribute('aria-label', label);
        b.style.pointerEvents = 'auto';
        layer.append(b);
        return b;
      };
      const pos = mk('tt-pos--move', 'Position (glisser, ou flèches ; Maj : pas de 10 %)');
      const size = mk('tt-pos--size', 'Taille de la forme (glisser, ou flèches ; Maj : pas de 50 px)');
      let cur = null; // { clip, def, box, local }

      /** Clip généré sélectionné, positionnable (paramètres x, y en %), visible à la tête de lecture. */
      const target = () => {
        const c = ed.selectedClips()[0];
        const def = c?.generator && ed.registry.generators.get(c.generator.type);
        if (!def?.id.startsWith('transitions-titres.') || !['x', 'y'].every((k) => def.params.some((q) => q.key === k))) return null;
        const box = ctx.clipBox(c.id);
        if (!box || ed.time < c.start || ed.time >= clipEnd(c)) return null;
        return { clip: c, def, box, local: ed.time - c.start };
      };
      const val = (k) => Number(paramValue(cur.clip.generator, k, cur.local));
      const W = () => ed.project.settings.width, H = () => ed.project.settings.height;
      const place = (el, u, v) => { const q = ctx.layerToProject(cur.box, u, v), s = ctx.toScreen(q.x, q.y); el.style.transform = `translate(${s.left}px, ${s.top}px)`; };
      // Coin bas-droit de la forme (rotation de la forme comprise), en uv du calque.
      const corner = () => {
        const a = (val('rotation') || 0) * Math.PI / 180, hw = val('w') / 2, hh = val('h') / 2;
        return [(val('x') / 100) + (hw * Math.cos(a) - hh * Math.sin(a)) / W(), (val('y') / 100) + (hw * Math.sin(a) + hh * Math.cos(a)) / H()];
      };
      function sync() {
        cur = target();
        pos.hidden = !cur;
        size.hidden = !cur || cur.def.id !== 'transitions-titres.shape' || ['line', 'arrow'].includes(cur.clip.generator.params.shape);
        if (!cur) return;
        place(pos, val('x') / 100, val('y') / 100);
        if (!size.hidden) place(size, ...corner());
      }
      const clampP = (v) => Math.round(Math.max(0, Math.min(100, v)) * 2) / 2;
      const layerPoint = (e) => { const q = ctx.fromScreen(e.clientX, e.clientY); return ctx.projectToLayer(cur.box, q.x, q.y); };
      function apply(kind, u, v) {
        const id = cur.clip.id;
        if (kind === 'move') { setGenParam(ed, id, 'x', clampP(u * 100)); setGenParam(ed, id, 'y', clampP(v * 100)); return; }
        // Taille : écart au centre ramené dans le repère de la forme.
        const a = -(val('rotation') || 0) * Math.PI / 180, dx = (u - val('x') / 100) * W(), dy = (v - val('y') / 100) * H();
        setGenParam(ed, id, 'w', Math.max(1, Math.round(2 * Math.abs(dx * Math.cos(a) - dy * Math.sin(a)))));
        setGenParam(ed, id, 'h', Math.max(1, Math.round(2 * Math.abs(dx * Math.sin(a) + dy * Math.cos(a)))));
      }
      for (const [el, kind] of [[pos, 'move'], [size, 'size']]) {
        el.addEventListener('pointerdown', (e) => {
          if (e.button !== 0 || !cur) return;
          e.preventDefault();
          e.stopPropagation();
          try { el.setPointerCapture(e.pointerId); } catch { /* pointeur synthétique */ }
          ed.begin();
          const move = (ev) => { if (!cur) return; const { u, v } = layerPoint(ev); apply(kind, u, v); ed.touch(); };
          const up = () => { el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up); el.removeEventListener('pointercancel', up); ed.commit(kind === 'move' ? 'Position' : 'Taille de la forme'); };
          el.addEventListener('pointermove', move);
          el.addEventListener('pointerup', up);
          el.addEventListener('pointercancel', up);
        });
        el.addEventListener('keydown', (e) => {
          const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
          if (!d || !cur) return;
          e.preventDefault();
          e.stopPropagation();
          const id = cur.clip.id;
          if (kind === 'move') {
            const s = e.shiftKey ? 10 : 0.5;
            ed.mutate('Position', () => { setGenParam(ed, id, 'x', clampP(val('x') + d[0] * s)); setGenParam(ed, id, 'y', clampP(val('y') + d[1] * s)); });
          } else {
            const s = e.shiftKey ? 50 : 5;
            ed.mutate('Taille de la forme', () => { setGenParam(ed, id, 'w', Math.max(1, val('w') + d[0] * s)); setGenParam(ed, id, 'h', Math.max(1, val('h') + d[1] * s)); });
          }
        });
      }
      const offs = [ctx.onRender(sync), ed.on('selection', sync), ed.on('time', sync)];
      sync();
      return () => { offs.forEach((f) => f()); pos.remove(); size.remove(); };
    },
  });
}

export function registerHandles(api) {
  timelineHandles(api);
  previewHandles(api);
}
