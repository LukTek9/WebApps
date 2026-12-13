/**
 * handles.js — Poignées de transition sur la timeline (sans toucher au panneau du cœur) : une bande sur
 * le bord d'entrée / de sortie de chaque clip qui en a une ; glisser son bord intérieur règle la durée,
 * flèches gauche/droite au clavier (± 1 image, Maj : ± 10). Dépôt d'une transition près d'un bord de clip
 * → posée sur ce côté.
 */
import { clipDuration } from '../../core/project.js';

export const TRANSITION_MIME = 'application/x-vedit-tt-transition';

export function mountHandles(ed) {
  const root = document.querySelector('.vedit');
  if (!root) return () => {};
  let raf = 0;
  const mo = new MutationObserver(() => schedule());
  const observe = () => mo.observe(root, { childList: true, subtree: true });
  const schedule = () => { if (!raf) raf = requestAnimationFrame(sync); };

  const setDuration = (clipId, side, d) => {
    const c = ed.project.clips.find((x) => x.id === clipId);
    const tr = c?.transitions?.[side];
    if (tr) tr.duration = Math.max(1 / ed.project.settings.fps, Math.min(clipDuration(c), d));
  };

  function handle(node, clip, side) {
    const tr = clip.transitions[side];
    const def = ed.registry.transitions.get(tr.type);
    const pps = ed.view.pps;
    const el = document.createElement('div');
    el.className = `tt-handle tt-handle--${side}`;
    el.style.width = `${Math.max(6, tr.duration * pps)}px`;
    el.tabIndex = 0;
    el.setAttribute('role', 'slider');
    el.setAttribute('aria-label', `Durée de la transition ${side === 'in' ? 'd’entrée' : 'de sortie'} : ${def?.name || tr.type}`);
    el.setAttribute('aria-valuemin', '0');
    el.setAttribute('aria-valuemax', String(Math.round(clipDuration(clip) * 100) / 100));
    el.setAttribute('aria-valuenow', String(Math.round(tr.duration * 100) / 100));
    el.setAttribute('aria-valuetext', `${tr.duration.toFixed(2)} s`);
    el.title = `${def?.name || tr.type} · ${tr.duration.toFixed(2)} s`;
    el.dataset.side = side;
    const grip = document.createElement('span');
    grip.className = 'tt-handle__grip';
    el.append(grip);
    el.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      e.preventDefault();
      const x0 = e.clientX, d0 = tr.duration, id = clip.id;
      ed.begin();
      const move = (ev) => { setDuration(id, side, d0 + ((ev.clientX - x0) / ed.view.pps) * (side === 'in' ? 1 : -1)); ed.touch(); schedule(); };
      const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); ed.commit('Durée de la transition'); };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
    });
    el.addEventListener('mousedown', (e) => e.stopPropagation());
    el.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      e.stopPropagation();
      const step = (e.shiftKey ? 10 : 1) / ed.project.settings.fps;
      const grow = (e.key === 'ArrowRight') === (side === 'in');
      ed.mutate('Durée de la transition', () => setDuration(clip.id, side, tr.duration + (grow ? step : -step)));
    });
    node.append(el);
  }

  function sync() {
    raf = 0;
    mo.disconnect();
    for (const node of root.querySelectorAll('.ve-tl .ve-clip[data-clip]')) {
      node.querySelectorAll('.tt-handle').forEach((x) => x.remove());
      const clip = ed.project.clips.find((c) => c.id === node.dataset.clip);
      if (!clip?.transitions) continue;
      for (const side of ['in', 'out']) if (clip.transitions[side]) handle(node, clip, side);
    }
    observe();
  }

  // Dépôt d'une transition de notre panneau : côté le plus proche du point de dépôt.
  const over = (e) => { if (e.dataTransfer?.types.includes(TRANSITION_MIME) && e.target.closest?.('.ve-tl')) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } };
  const drop = (e) => {
    if (!e.dataTransfer?.types.includes(TRANSITION_MIME)) return;
    const node = e.target.closest?.('.ve-tl .ve-clip[data-clip]');
    if (!node) return;
    e.preventDefault();
    e.stopPropagation();
    const r = node.getBoundingClientRect();
    const side = e.clientX - r.left < r.width / 2 ? 'in' : 'out';
    ed.exec('transitions-titres.set-transition', { clipIds: [node.dataset.clip], side, type: e.dataTransfer.getData(TRANSITION_MIME) });
  };
  root.addEventListener('dragover', over, true);
  root.addEventListener('drop', drop, true);
  const offs = [ed.on('change', schedule), ed.on('view', schedule)];
  observe();
  schedule();
  return () => { mo.disconnect(); cancelAnimationFrame(raf); root.removeEventListener('dragover', over, true); root.removeEventListener('drop', drop, true); offs.forEach((f) => f()); root.querySelectorAll('.tt-handle').forEach((x) => x.remove()); };
}
