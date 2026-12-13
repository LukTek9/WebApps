/**
 * preview.js — Panneau « Aperçu » : canvas WebGL du compositeur + transport (J/K/L, image par image).
 */
import { h, icon, refreshIcons, timecode } from '../../core/util.js';
import { Compositor } from '../../engine/compositor.js';

export function mountPreview(el, ed) {
  const canvas = h('canvas', { class: 've-preview__canvas', role: 'img', 'aria-label': 'Aperçu du montage' });
  const stage = h('div', { class: 've-preview__stage' }, canvas);
  const tc = h('output', { class: 've-preview__tc', 'aria-label': 'Position' }, '00:00:00:00');
  const dur = h('span', { class: 've-preview__dur' }, '00:00:00:00');
  const warn = h('p', { class: 've-preview__warn', role: 'status', hidden: true });
  const b = (ico, label, command, key) => {
    const x = h('button', { type: 'button', class: 've-icon-btn', 'aria-label': label, title: key ? `${label} (${key})` : label }, icon(ico));
    x.addEventListener('click', () => ed.exec(command));
    return x;
  };
  const playBtn = b('play', 'Lecture', 'core.play', 'Espace');
  el.classList.add('ve-preview');
  el.append(stage, h('div', { class: 've-preview__bar' },
    h('div', { class: 've-preview__time' }, tc, h('span', { 'aria-hidden': 'true' }, ' / '), dur),
    h('div', { class: 've-preview__ctrls' }, b('skip-back', 'Début', 'core.home', 'Début'), b('rewind', 'Lecture arrière', 'core.shuttle-back', 'J'),
      b('step-back', 'Image précédente', 'core.frame-prev', '←'), playBtn, b('step-forward', 'Image suivante', 'core.frame-next', '→'),
      b('fast-forward', 'Lecture avant', 'core.shuttle-fwd', 'L'), b('skip-forward', 'Fin', 'core.end', 'Fin')),
    warn));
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
  };
  const ro = new ResizeObserver(layout);
  ro.observe(stage);
  const update = () => {
    tc.textContent = timecode(ed.time, ed.project.settings.fps);
    dur.textContent = timecode(ed.duration, ed.project.settings.fps);
  };
  const offs = [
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
  return () => { offs.forEach((f) => f()); ro.disconnect(); ed.compositor?.dispose(); ed.compositor = null; };
}
