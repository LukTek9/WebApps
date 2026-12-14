/**
 * preview.js — Panneau « Aperçu » : canvas WebGL du compositeur + transport (J/K/L, image par image),
 * comparaison avant/après (hors projet) et calques des modules (api.previewOverlay : poignées, points, coins).
 */
import { h, icon, refreshIcons, timecode } from '../../core/util.js';
import { Compositor, layerToProject, projectToLayer } from '../../engine/compositor.js';

export function mountPreview(el, ed) {
  const canvas = h('canvas', { class: 've-preview__canvas', role: 'img', 'aria-label': 'Aperçu du montage' });
  const overlay = h('div', { class: 've-preview__overlay' });
  const stage = h('div', { class: 've-preview__stage' }, canvas, overlay);
  const tc = h('output', { class: 've-preview__tc', 'aria-label': 'Position' }, '00:00:00:00');
  const dur = h('span', { class: 've-preview__dur' }, '00:00:00:00');
  // Superposé à la scène (pas dans la barre) : son apparition ne change ni la hauteur de l'aperçu ni la taille de l'image.
  const warn = h('p', { class: 've-preview__warn', role: 'status', hidden: true });
  stage.append(warn);
  const b = (ico, label, command, key) => {
    const x = h('button', { type: 'button', class: 've-icon-btn', 'aria-label': label, title: key ? `${label} (${key})` : label }, icon(ico));
    x.addEventListener('click', () => ed.exec(command));
    return x;
  };
  const playBtn = b('play', 'Lecture', 'core.play', 'Espace');
  const compareBtn = b('columns-2', 'Comparer avant / après', 'core.compare');
  compareBtn.setAttribute('aria-pressed', 'false');
  el.classList.add('ve-preview');
  el.append(stage, h('div', { class: 've-preview__bar' },
    h('div', { class: 've-preview__time' }, tc, h('span', { 'aria-hidden': 'true' }, ' / '), dur),
    h('div', { class: 've-preview__ctrls' }, b('skip-back', 'Début', 'core.home', 'Début'), b('rewind', 'Lecture arrière', 'core.shuttle-back', 'J'),
      b('step-back', 'Image précédente', 'core.frame-prev', '←'), playBtn, b('step-forward', 'Image suivante', 'core.frame-next', '→'),
      b('fast-forward', 'Lecture avant', 'core.shuttle-fwd', 'L'), b('skip-forward', 'Fin', 'core.end', 'Fin'), compareBtn)));
  refreshIcons(el);

  try {
    ed.compositor = new Compositor(canvas, ed);
  } catch (err) {
    stage.replaceChildren(h('p', { class: 'vd-error' }, err.message));
  }
  const fitScale = () => { ed.previewScale = Math.min(1, 1920 / Math.max(ed.project.settings.width, ed.project.settings.height)); };
  // Le canvas garde les proportions du projet dans la scène (contain).
  const layout = () => {
    const { width: W, height: H } = ed.project.settings;
    const r = stage.getBoundingClientRect();
    const s = Math.min(r.width / W, r.height / H) || 0;
    canvas.style.width = `${Math.floor(W * s)}px`;
    canvas.style.height = `${Math.floor(H * s)}px`;
    Object.assign(overlay.style, { left: `${(r.width - Math.floor(W * s)) / 2}px`, top: `${(r.height - Math.floor(H * s)) / 2}px`, width: canvas.style.width, height: canvas.style.height });
    for (const fn of hooks) { try { fn(); } catch (err) { console.error('[montage] calque d’aperçu', err); } }
  };
  /** Contexte des calques de modules : conversions projet ↔ calque d'aperçu ↔ calque d'un clip. */
  const hooks = new Set();
  const octx = {
    editor: ed, layer: overlay, canvas,
    /** Point du projet (px, depuis le haut à gauche) → px dans le calque d'aperçu. */
    toScreen: (x, y) => { const k = overlay.clientWidth / ed.project.settings.width; return { left: x * k, top: y * k }; },
    /** Point écran (clientX/Y) → px projet. */
    fromScreen: (cx, cy) => { const r = overlay.getBoundingClientRect(), k = ed.project.settings.width / (r.width || 1); return { x: (cx - r.left) * k, y: (cy - r.top) * k }; },
    /** Géométrie du clip au dernier rendu (voir compositor.js) ou null. */
    clipBox: (id) => ed.compositor?.boxes?.get(id) || null,
    layerToProject, projectToLayer,
    /** Rappel après chaque rendu de l'aperçu et chaque redimensionnement. */
    onRender: (fn) => { hooks.add(fn); return () => hooks.delete(fn); },
  };
  const ro = new ResizeObserver(layout);
  ro.observe(stage);
  const update = () => {
    tc.textContent = timecode(ed.time, ed.project.settings.fps);
    dur.textContent = timecode(ed.duration, ed.project.settings.fps);
  };
  const mountOverlay = (o) => { try { return o.mount?.(overlay, octx); } catch (err) { console.error(`[montage] calque ${o.id}`, err); return null; } };
  const overlayCleanups = (ed.registry.previewOverlays || []).map(mountOverlay);
  const offs = [
    ed.on('rendered', () => { for (const fn of hooks) { try { fn(); } catch (err) { console.error('[montage] calque d’aperçu', err); } } }),
    ed.on('registry', ({ kind, id }) => { if (kind === 'previewOverlays') overlayCleanups.push(mountOverlay(ed.registry.previewOverlays.find((o) => o.id === id))); }),
    ed.on('view', () => compareBtn.setAttribute('aria-pressed', String(!!ed.view.compare))),
    ed.on('time', update),
    ed.on('change', () => { fitScale(); layout(); update(); }),
    ed.on('play', ({ playing, rate }) => {
      playBtn.replaceChildren(icon(playing ? 'pause' : 'play'));
      playBtn.setAttribute('aria-label', playing ? 'Pause' : 'Lecture');
      playBtn.title = `${playing ? 'Pause' : 'Lecture'} (Espace)`;
      refreshIcons(playBtn);
      if (!playing) warn.hidden = true;
      else if (Math.abs(rate) !== 1) { warn.hidden = false; warn.textContent = `Vitesse ×${rate}`; }
    }),
    ed.on('perf', ({ fps, slow }) => {
      if (!ed.player.playing) return;
      warn.hidden = !slow && Math.abs(ed.player.rate) === 1;
      warn.textContent = slow ? `La machine ne suit pas : ${Math.round(fps)} i/s affichées` : `Vitesse ×${ed.player.rate}`;
      warn.classList.toggle('is-slow', slow);
    }),
  ];
  fitScale();
  update();
  ed.player.requestRender();
  return () => {
    offs.forEach((f) => f()); ro.disconnect();
    for (const f of overlayCleanups) if (typeof f === 'function') try { f(); } catch { /* module */ }
    ed.compositor?.dispose(); ed.compositor = null;
  };
}
