/**
 * overlays.js — Ce que le module pose sur la timeline et l'aperçu, par les points d'extension du cœur :
 * - calque de timeline : plages de marqueurs et marques d'entrée/sortie sur la règle ; outils souris
 *   Alt + glisser le corps d'un clip = slip (contenu), Alt + Maj + glisser = slide (clip entre ses voisins) ;
 * - décoration des clips : image figée, segment de rampe, angle de multicam ;
 * - calque d'aperçu : trajectoire des images clés de position du clip sélectionné, points déplaçables.
 */
import { clamp } from '../../core/util.js';
import { clipDuration, clipEnd, findClip, findTrack, frameDur, paramValue } from '../../core/project.js';
import { ID, data, slip, slide } from './ops.js';
import { setKey } from './curves.js';

const EDGE = 10; // px : les bords restent au cœur (rognage, raccord Alt)
const NS = 'http://www.w3.org/2000/svg';

function timelineOverlay(api) {
  api.timelineOverlay({
    id: 'ranges',
    mount(layer, ctx) {
      const ed = ctx.editor;
      const box = Object.assign(document.createElement('div'), { className: 'ma-tl' });
      box.setAttribute('aria-hidden', 'true'); // les marqueurs restent accessibles par le panneau Marqueurs
      layer.append(box);
      const band = (cls, t0, t1, h, color, title) => {
        const el = Object.assign(document.createElement('div'), { className: cls, title: title || '' });
        Object.assign(el.style, { left: `${ctx.xOf(t0)}px`, width: `${Math.max(2, ctx.xOf(t1) - ctx.xOf(t0))}px`, height: `${h}px` });
        if (color) el.style.setProperty('--ma-mk', color);
        return el;
      };
      const draw = () => {
        const p = ed.project, rulerH = ctx.rows()[0]?.top || 24, { marks } = data(p);
        const els = p.markers.filter((m) => m.duration > 0).map((m) => band('ma-tl__range', m.time, m.time + m.duration, rulerH, m.color, m.name));
        if (marks.in != null || marks.out != null) {
          const a = marks.in ?? 0, b = marks.out ?? Math.max(a, ed.duration);
          els.push(band('ma-tl__io', Math.min(a, b), Math.max(a, b), rulerH, null, 'Marques d’entrée / de sortie'));
        }
        box.replaceChildren(...els);
      };
      const off = ctx.onRender(draw);
      draw();
      return () => { off(); box.remove(); };
    },
    pointerdown(e, hit, ctx) {
      const ed = ctx.editor;
      if (!e.altKey || e.ctrlKey || e.metaKey || !hit.clip || hit.track?.locked) return false;
      const node = ctx.clipNode(hit.clip.id);
      const r = node?.getBoundingClientRect();
      if (!r || e.clientX - r.left < EDGE || r.right - e.clientX < EDGE) return false;
      const mode = e.shiftKey ? 'slide' : 'slip';
      const id = hit.clip.id, x0 = e.clientX;
      const orig = new Map(ed.project.clips.map((c) => [c.id, { start: c.start, in: c.in, out: c.out }]));
      ed.select([id]);
      ed.begin();
      const move = (ev) => {
        const p = ed.project, fd = frameDur(p);
        for (const c of p.clips) { const o = orig.get(c.id); if (o) Object.assign(c, o); }
        const d = Math.round((ev.clientX - x0) / ed.view.pps / fd) * fd;
        // Slip : le contenu suit la souris (glisser à droite montre des images plus anciennes).
        if (mode === 'slip') slip(p, [findClip(p, id)], -d); else slide(p, [findClip(p, id)], d);
        ed.touch();
      };
      const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); ed.commit(mode === 'slip' ? 'Glisser le contenu (slip)' : 'Glisser le clip (slide)'); };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
      return true;
    },
  });
}

function clipBadges(api) {
  api.clipDecoration({
    id: 'badges',
    render(clip, el, ed) {
      const x = clip.ext?.[ID];
      if (!x) return;
      const label = x.freeze ? 'Figée' : x.ramp ? 'Rampe' : x.mc && !x.mc.audio ? `Angle ${x.mc.angle + 1}` : '';
      if (label) el.append(Object.assign(document.createElement('span'), { className: 've-clip__fx ma-badge', textContent: label }));
    },
  });
}

/** Trajectoire des positions animées (transform x, y) du clip sélectionné, sur l'aperçu. */
function motionPath(api) {
  api.previewOverlay({
    id: 'motion',
    mount(layer, ctx) {
      const ed = ctx.editor;
      const svg = document.createElementNS(NS, 'svg');
      svg.setAttribute('class', 'ma-path');
      svg.setAttribute('aria-hidden', 'true');
      const line = document.createElementNS(NS, 'polyline');
      svg.append(line);
      const dots = Object.assign(document.createElement('div'), { className: 'ma-path__dots' });
      layer.append(svg, dots);
      let refocus = null, dragging = false;
      const fps = () => ed.project.settings.fps;
      const center = (rec, t) => ({ x: ed.project.settings.width / 2 + (Number(paramValue(rec, 'x', t)) || 0), y: ed.project.settings.height / 2 + (Number(paramValue(rec, 'y', t)) || 0) });
      const keyTimes = (rec) => [...new Set(['x', 'y'].flatMap((k) => (rec.keyframes?.[k] || []).filter((q) => !q.b).map((q) => +q.t.toFixed(4))))].sort((a, b) => a - b);
      /** Déplace le point de l'instant t (clés logiques, interpolation conservée et recuite). */
      const moveKey = (clipId, t, x, y) => {
        const rec = findClip(ed.project, clipId).transform;
        setKey(rec, 'x', t, Math.round(x - ed.project.settings.width / 2), null, fps());
        setKey(rec, 'y', t, Math.round(y - ed.project.settings.height / 2), null, fps());
      };

      function sync() {
        if (dragging) return; // le point tiré garde sa capture du pointeur
        const c = ed.selectedClips()[0];
        const rec = c && findTrack(ed.project, c.trackId)?.kind === 'video' ? c.transform : null;
        const times = rec ? keyTimes(rec) : [];
        const show = times.length > 1 && !!ctx.clipBox(c.id);
        svg.style.display = show ? '' : 'none';
        if (!show) { dots.replaceChildren(); return; }
        // Chaque rendu reconstruit les points : le point focalisé le reste.
        const keep = dots.contains(document.activeElement) ? document.activeElement.dataset.t : refocus;
        const dur = clipDuration(c), n = clamp(Math.ceil(dur * fps()), 2, 400);
        const pts = [];
        for (let i = 0; i <= n; i++) { const q = center(rec, (i / n) * dur), s = ctx.toScreen(q.x, q.y); pts.push(`${s.left.toFixed(1)},${s.top.toFixed(1)}`); }
        line.setAttribute('points', pts.join(' '));
        dots.replaceChildren(...times.map((t) => {
          const q = center(rec, t), s = ctx.toScreen(q.x, q.y);
          const b = Object.assign(document.createElement('button'), { type: 'button', className: 'ma-path__dot' });
          b.style.transform = `translate(${s.left}px, ${s.top}px)`;
          b.style.pointerEvents = 'auto';
          b.dataset.t = String(t);
          b.setAttribute('aria-label', `Position à ${t.toFixed(2)} s : ${Math.round(q.x)}, ${Math.round(q.y)} px (flèches pour déplacer, Maj : 10 px, Entrée : aller à cet instant)`);
          b.addEventListener('pointerdown', (e) => {
            if (e.button !== 0) return;
            e.preventDefault();
            e.stopPropagation();
            try { b.setPointerCapture(e.pointerId); } catch { /* pointeur synthétique */ }
            const id = c.id;
            ed.begin();
            dragging = true;
            const mv = (ev) => {
              const p = ctx.fromScreen(ev.clientX, ev.clientY), sc = ctx.toScreen(p.x, p.y);
              b.style.transform = `translate(${sc.left}px, ${sc.top}px)`;
              moveKey(id, t, p.x, p.y);
              ed.touch();
            };
            const up = () => { dragging = false; b.removeEventListener('pointermove', mv); b.removeEventListener('pointerup', up); b.removeEventListener('pointercancel', up); ed.commit('Trajectoire'); sync(); };
            b.addEventListener('pointermove', mv);
            b.addEventListener('pointerup', up);
            b.addEventListener('pointercancel', up);
          });
          b.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') { e.preventDefault(); ed.seek(Math.min(c.start + t, clipEnd(c) - 1e-3)); return; }
            const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
            if (!d) return;
            e.preventDefault();
            e.stopPropagation();
            const k = e.shiftKey ? 10 : 1;
            refocus = String(t);
            ed.mutate('Trajectoire', () => moveKey(c.id, t, q.x + d[0] * k, q.y + d[1] * k));
          });
          return b;
        }));
        if (keep != null) dots.querySelector(`[data-t="${keep}"]`)?.focus({ preventScroll: true });
        refocus = null;
      }
      const offs = [ctx.onRender(sync), ed.on('selection', sync), ed.on('change', sync)];
      sync();
      return () => { offs.forEach((f) => f()); svg.remove(); dots.remove(); };
    },
  });
}

export function registerOverlays(api) {
  timelineOverlay(api);
  clipBadges(api);
  motionPath(api);
}
