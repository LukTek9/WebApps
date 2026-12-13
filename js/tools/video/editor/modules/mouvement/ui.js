/**
 * ui.js — Panneau « Mouvement » : point à suivre (clic ou flèches sur l'image), réglages et lancement des analyses,
 * progression et annulation.
 */
import { h, debounce } from '../../core/util.js';
import { MOD, currentTask, cancelTask, sourceOf } from './analysis.js';
import { ASPECTS } from './effects.js';

let seq = 0;
const opt = (value, label) => h('option', { value }, label);

export function mountPanel(el, editor) {
  el.classList.add('ve-insp', 'mouvement');
  const uidOf = (s) => `mouvement-${s}-${++seq}`;
  const field = (label, ctl) => { ctl.id ||= uidOf('f'); return h('div', { class: `ve-param${ctl.type === 'checkbox' ? ' ve-param--checkbox' : ''}` }, h('label', { for: ctl.id }, label), ctl); };
  const range = (min, max, step, value) => h('input', { type: 'range', min: String(min), max: String(max), step: String(step), value: String(value) });
  const select = (options) => h('select', {}, ...options.map(([v, l]) => opt(v, l)));
  const check = (on) => h('input', { type: 'checkbox', checked: on });
  const buttons = [];
  const button = (label, fn, primary = false) => {
    const b = h('button', { type: 'button', class: `btn ${primary ? 'btn-primary' : 'btn-secondary'} mouvement-btn` }, label);
    b.addEventListener('click', fn);
    buttons.push(b);
    return b;
  };
  const section = (title, ...children) => h('section', { class: 've-insp__sec mouvement-sec' }, h('h3', {}, title), ...children);
  const clipNow = () => {
    const p = editor.project;
    return editor.selectedClips().find((c) => c.mediaId && editor.pool.get(c.mediaId)?.video && p.tracks.find((t) => t.id === c.trackId)?.kind === 'video') || null;
  };
  const run = (id, args, done) => {
    const clip = clipNow();
    Promise.resolve(editor.exec(`${MOD}.${id}`, { clipId: clip?.id, ...args })).then((r) => done?.(r)).catch(() => {});
  };

  /* Progression */
  const bar = h('progress', { max: '1', value: '0', class: 'mouvement-bar' });
  const taskLabel = h('span', { class: 'mouvement-task__label' });
  const cancel = h('button', { type: 'button', class: 'btn btn-secondary mouvement-btn' }, 'Annuler');
  cancel.addEventListener('click', () => cancelTask(editor));
  const taskBox = h('div', { class: 'mouvement-task', role: 'status', 'aria-live': 'polite', hidden: true }, taskLabel, bar, cancel);
  const clipInfo = h('p', { class: 've-insp__meta' });

  /* Suivi */
  const point = { x: 0.5, y: 0.5 };
  const snap = h('canvas', { class: 'mouvement-snap', width: '320', height: '180', tabindex: '0', role: 'img', 'aria-label': 'Point à suivre : cliquez sur l’image ou utilisez les flèches' });
  const mode = select([['point', 'Point'], ['zone', 'Zone (échelle, rotation)']]);
  const size = range(0.02, 0.15, 0.005, 0.05);
  const trackSel = h('select', {});
  const targetSel = h('select', {});
  const relative = check(true);
  let frameBmp = null;

  function drawSnap() {
    const g = snap.getContext('2d');
    g.fillStyle = '#111'; g.fillRect(0, 0, snap.width, snap.height);
    if (frameBmp) g.drawImage(frameBmp, 0, 0, snap.width, snap.height);
    const trk = editor.project.ext[MOD]?.tracks.find((t) => t.id === trackSel.value);
    if (trk && trk.mediaId === clipNow()?.mediaId) {
      g.strokeStyle = '#22d3ee'; g.lineWidth = 2; g.beginPath();
      trk.samples.forEach(([, x, y], i) => g[i ? 'lineTo' : 'moveTo'](x * snap.width, y * snap.height));
      g.stroke();
    }
    const s = Number(size.value) * snap.width, x = point.x * snap.width, y = point.y * snap.height;
    g.lineWidth = 2;
    for (const [col, off] of [['#000', 1], ['#fde047', 0]]) {
      g.strokeStyle = col;
      g.strokeRect(x - s + off, y - s + off, 2 * s, 2 * s);
      g.beginPath(); g.moveTo(x - 6 + off, y + off); g.lineTo(x + 6 + off, y + off); g.moveTo(x + off, y - 6 + off); g.lineTo(x + off, y + 6 + off); g.stroke();
    }
  }
  const refreshSnap = debounce(async () => {
    const clip = clipNow();
    if (!clip || editor.player.playing) { if (!clip) { frameBmp = null; drawSnap(); } return; }
    const { meta, entry } = sourceOf(editor, clip);
    snap.width = 320; snap.height = Math.max(90, Math.round((320 * meta.height) / meta.width));
    const t = clip.in + Math.max(0, editor.time - clip.start) * clip.speed;
    const f = await entry.video.getFrame(Math.min(t, clip.out - 1e-3) + entry.video.startTime).catch(() => null);
    if (f) { frameBmp?.close?.(); frameBmp = await createImageBitmap(f); f.close(); }
    drawSnap();
  }, 150);
  const setPoint = (x, y) => { point.x = Math.min(1, Math.max(0, x)); point.y = Math.min(1, Math.max(0, y)); drawSnap(); };
  snap.addEventListener('click', (e) => { const r = snap.getBoundingClientRect(); setPoint((e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height); });
  snap.addEventListener('keydown', (e) => {
    const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (!d) return;
    e.preventDefault(); e.stopPropagation(); // les flèches ne déplacent pas la tête de lecture ici
    const k = e.shiftKey ? 0.05 : 0.01;
    setPoint(point.x + d[0] * k, point.y + d[1] * k);
  });
  size.addEventListener('input', drawSnap);
  trackSel.addEventListener('change', drawSnap);

  /* Stabilisation */
  const smooth = range(0.1, 3, 0.1, 0.6);
  const stabMode = select([['translation', 'Translation'], ['rotation', 'Translation + rotation'], ['complet', 'Translation + rotation + zoom']]);
  stabMode.value = 'rotation';
  const crop = check(true);
  const readout = range(0, 1, 0.05, 0.6);
  /* Plans */
  const sens = range(0, 1, 0.05, 0.5);
  /* Restauration */
  const slow = select([['2', '×2'], ['3', '×3'], ['4', '×4']]);
  const denoise = range(0.1, 0.95, 0.05, 0.6);
  const upTarget = select([['2x', '×2'], ['1080p', '1080p'], ['1440p', '1440p'], ['4k', '4K']]);
  const kernel = select([['lanczos', 'Lanczos'], ['bicubique', 'Bicubique']]);
  /* Recadrage */
  const aspect = select(ASPECTS.map((a) => [a.value, a.label]));
  const followSel = h('select', {});
  const adapt = check(true);

  const addFx = (type) => () => { const c = clipNow(); if (c) editor.exec('core.apply-effect', { kind: 'effect', type: `${MOD}.${type}`, clipIds: [c.id] }); };

  el.replaceChildren(
    taskBox, clipInfo,
    section('Suivi', snap, field('Mode', mode), field('Taille', size),
      button('Suivre depuis la tête de lecture', () => run('suivre', { x: point.x, y: point.y, size: Number(size.value), mode: mode.value }, (t) => { if (t) { trackSel.value = t.id; editor.ui.toast(`${t.name} : ${t.samples.length} images suivies.`); } }), true),
      field('Suivi', trackSel), field('Appliquer à', targetSel), field('Relatif', relative),
      button('Appliquer le suivi', () => run('appliquer-suivi', { trackId: trackSel.value, targetId: targetSel.value, relative: relative.checked }))),
    section('Stabilisation', field('Lissage (s)', smooth), field('Mode', stabMode), field('Recadrage auto', crop),
      button('Stabiliser', () => run('stabiliser', { smooth: Number(smooth.value), mode: stabMode.value, crop: crop.checked }), true),
      field('Lecture capteur', readout),
      button('Corriger le rolling shutter', () => run('obturateur', { readout: Number(readout.value) }))),
    section('Plans', field('Sensibilité', sens),
      button('Repérer et découper', () => run('plans', { sensitivity: Number(sens.value) }, (t) => t && editor.ui.toast(t.length ? `${t.length + 1} plans repérés.` : 'Aucune coupe trouvée.')))),
    section('Restauration', field('Ralenti', slow),
      button('Créer le ralenti fluide', () => run('ralenti', { factor: Number(slow.value) })),
      field('Bruit (temporel)', denoise),
      button('Réduire le bruit', () => run('debruitage-temporel', { strength: Number(denoise.value) })),
      field('Taille', upTarget), field('Filtre', kernel),
      button('Agrandir', () => run('echelle', { target: upTarget.value, kernel: kernel.value })),
      h('div', { class: 'mouvement-row' },
        button('Objectif', addFx('objectif')), button('Bruit (spatial)', addFx('debruitage')), button('Désentrelacer', addFx('desentrelacement')))),
    section('Recadrage', field('Format', aspect), field('Suivre', followSel), field('Adapter le projet', adapt),
      button('Recadrer', () => run('recadrer', { aspect: aspect.value, trackId: followSel.value || null, adaptProject: adapt.checked }))),
  );

  function sync() {
    const clip = clipNow();
    const busy = !!currentTask(editor);
    clipInfo.textContent = clip ? `Clip : ${clip.name}` : 'Sélectionnez un clip vidéo.';
    for (const b of buttons) b.disabled = busy || !clip;
    const p = editor.project;
    const tracks = p.ext[MOD]?.tracks || [];
    const keep = (sel, items) => { const v = sel.value; sel.replaceChildren(...items.map(([a, b]) => opt(a, b))); if (items.some(([a]) => a === v)) sel.value = v; };
    keep(trackSel, tracks.map((t) => [t.id, t.name]).reverse());
    keep(followSel, [['', 'Centre fixe'], ...tracks.filter((t) => t.mediaId === clip?.mediaId).map((t) => [t.id, t.name]).reverse()]);
    const videoTracks = new Set(p.tracks.filter((t) => t.kind === 'video').map((t) => t.id));
    keep(targetSel, p.clips.filter((c) => videoTracks.has(c.trackId) && c.id !== clip?.id).map((c) => [c.id, c.name]));
  }
  function showTask(st) {
    taskBox.hidden = !st;
    if (st) { taskLabel.textContent = st.msg || st.label; bar.value = st.progress; }
    sync();
  }

  const offs = [
    editor.on('selection', () => { sync(); refreshSnap(); }),
    editor.on('change', (e) => { if (e.reason !== 'live') sync(); }),
    editor.on('time', () => refreshSnap()),
    editor.on('media', () => refreshSnap()),
    editor.on('mouvement-task', showTask),
  ];
  sync();
  showTask(currentTask(editor));
  refreshSnap();
  return () => { offs.forEach((f) => f()); refreshSnap.cancel(); frameBmp?.close?.(); };
}
