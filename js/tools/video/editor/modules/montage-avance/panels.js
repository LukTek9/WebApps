/**
 * panels.js — Panneaux du module : Montage (outils, marques, magnétisme, pistes, clips, EDL), Marqueurs,
 * Vitesse, Chutiers (médias : recherche, tri, étiquettes, chutiers, points source), Historique, Raccourcis.
 * Toute action passe par une commande (editor.exec) : annulable et testable sans l'interface.
 */
import { h, timecode, shortTime } from '../../core/util.js';
import { clipDuration } from '../../core/project.js';
import { comboOf } from '../../ui/menu.js';
import { ID, data, ATTR_PARTS, MARKER_COLORS, MARKER_COLOR_NAMES } from './ops.js';
import { state } from './state.js';
import { proxyActive } from './proxy.js';

const X = (id) => `${ID}.${id}`;
const btn = (label, onClick, attrs = {}) => { const b = h('button', { type: 'button', class: 'btn btn-secondary ma-btn', ...attrs }, label); b.addEventListener('click', onClick); return b; };
const sec = (title, ...kids) => h('section', { class: 'ma-sec' }, h('h3', { class: 'ma-sec__t' }, title), ...kids);
const row = (...kids) => h('div', { class: 'ma-row' }, ...kids);
const field = (label, input) => h('label', { class: 'ma-field' }, h('span', {}, label), input);
// Couleur venue du projet (fichier importé possible) : seulement #rrggbb dans l'attribut style.
const col = (c) => (/^#[0-9a-f]{6}$/i.test(c || '') ? c : 'transparent');
const live = (ed, render) => [ed.on('change', (e) => { if (e?.reason !== 'live') render(); }), ed.on('selection', render), ed.on('media', render)];

/* ---------- Montage ---------- */
export function mountMontage(el, ed) {
  el.classList.add('ma-panel');
  const frames = h('input', { type: 'number', min: '1', max: '250', value: '1', class: 'ma-num', 'aria-label': 'Pas en images' });
  const n = () => Math.max(1, Number(frames.value) || 1);
  const pair = (label, cmd, keys) => row(h('span', { class: 'ma-lab' }, label),
    btn('←', () => ed.exec(X(cmd), { frames: -n() }), { 'aria-label': `${label} vers la gauche`, title: `${label} ← (${keys}+←)` }),
    btn('→', () => ed.exec(X(cmd), { frames: n() }), { 'aria-label': `${label} vers la droite`, title: `${label} → (${keys}+→)` }));
  const marks = h('p', { class: 'ma-hint', role: 'status' });
  const snap = h('div', { class: 'ma-checks' });
  const tracks = h('ul', { class: 'ma-list', 'aria-label': 'Pistes' });
  const comps = h('ul', { class: 'ma-list', 'aria-label': 'Clips composés' });
  const compName = h('input', { type: 'text', placeholder: 'Nom du composé', 'aria-label': 'Nom du clip composé' });
  const parts = h('div', { class: 'ma-checks' }, ...ATTR_PARTS.map(([k, l]) => h('label', {}, h('input', { type: 'checkbox', value: k, checked: k !== 'speed' }), l)));
  const edlIn = h('input', { type: 'file', accept: '.edl,text/plain', hidden: true });
  edlIn.addEventListener('change', async () => { const f = edlIn.files[0]; edlIn.value = ''; if (f) ed.exec(X('edl-import'), { text: await f.text() }); });

  const toolBtn = (label, cmd, key) => {
    const b = btn(`${label} (${key})`, () => ed.exec(X(cmd)), { 'aria-pressed': 'false', title: `${label} : glisser un clip de la timeline (${key} ; V : sélection)` });
    b.sync = () => b.setAttribute('aria-pressed', String(ed.view.tool === X(cmd.replace('tool-', ''))));
    return b;
  };
  const tools = [toolBtn('Outil slip', 'tool-slip', 'Y'), toolBtn('Outil slide', 'tool-slide', 'U')];
  const syncTools = () => tools.forEach((b) => b.sync());
  syncTools();
  el.append(
    sec('Outils', row(...tools), row(field('Pas (images)', frames)), pair('Glisser contenu', 'slip', 'Ctrl+Alt'), pair('Glisser clip', 'slide', 'Ctrl+Maj'), pair('Raccord', 'roll', 'Alt+Maj')),
    sec('Marques', row(btn('Entrée (I)', () => ed.exec(X('mark-in'))), btn('Sortie (O)', () => ed.exec(X('mark-out'))), btn('Effacer', () => ed.exec(X('mark-clear')))), marks),
    sec('Magnétisme', snap),
    sec('Pistes', tracks, row(btn('+ Vidéo', () => ed.exec(X('track-add'), { kind: 'video' })), btn('+ Audio', () => ed.exec(X('track-add'), { kind: 'audio' })))),
    sec('Clips', row(btn('Grouper', () => ed.exec(X('group')), { title: 'Grouper (Ctrl+G)' }), btn('Dégrouper', () => ed.exec(X('ungroup')), { title: 'Dégrouper (Ctrl+Maj+G)' })),
      row(compName, btn('Créer un composé', () => ed.exec(X('compound-create'), { name: compName.value.trim() }))), comps,
      row(btn('Copier les attributs', () => ed.exec(X('attrs-copy')), { title: 'Ctrl+Alt+C' }), btn('Coller', () => ed.exec(X('attrs-paste'), { parts: [...parts.querySelectorAll('input:checked')].map((i) => i.value) }), { title: 'Ctrl+Alt+V' })), parts),
    sec('Liste de montage', row(btn('Exporter l’EDL', () => ed.exec(X('edl-export'))), btn('Importer une EDL', () => edlIn.click()), edlIn),
      row(btn('Enregistrer le projet', () => ed.exec('core.project-export')), btn('Ouvrir un projet', () => ed.exec('core.project-import')))),
  );

  function render() {
    const p = ed.project, d = data(p), fps = p.settings.fps;
    marks.textContent = `Entrée ${d.marks.in == null ? '—' : timecode(d.marks.in, fps)} · Sortie ${d.marks.out == null ? '—' : timecode(d.marks.out, fps)}`;
    const s = d.snap;
    snap.replaceChildren(
      ...[['on', 'Actif'], ['clips', 'Clips'], ['markers', 'Marqueurs'], ['head', 'Tête de lecture']].map(([k, l]) => {
        const i = h('input', { type: 'checkbox', checked: !!s[k] });
        i.addEventListener('change', () => ed.exec(X('snap-set'), { [k]: i.checked }));
        return h('label', {}, i, l);
      }),
      (() => { const i = h('input', { type: 'number', min: '0', max: '60', value: String(s.tol), class: 'ma-num' }); i.addEventListener('change', () => ed.exec(X('snap-set'), { tol: Number(i.value) || 0 })); return field('Tolérance (images)', i); })(),
    );
    tracks.replaceChildren(...p.tracks.map((t) => {
      const name = h('input', { type: 'text', value: t.name, 'aria-label': `Nom de la piste ${t.name}`, class: 'ma-name' });
      name.addEventListener('change', () => ed.exec(X('track-rename'), { trackId: t.id, name: name.value }));
      const vis = btn(t.kind === 'video' ? (t.hidden ? 'Masquée' : 'Visible') : (t.muted ? 'Muette' : 'Son'), () => ed.exec(X('track-hide'), { trackId: t.id }), { 'aria-pressed': String(t.kind === 'video' ? !t.hidden : !t.muted), 'aria-label': `${t.kind === 'video' ? 'Visibilité' : 'Son'} de ${t.name}` });
      const lock = btn(t.locked ? 'Verrouillée' : 'Libre', () => ed.exec(X('track-lock'), { trackId: t.id }), { 'aria-pressed': String(t.locked), 'aria-label': `Verrou de ${t.name}` });
      const del = btn('Suppr.', () => ed.exec(X('track-delete'), { trackId: t.id }), { 'aria-label': `Supprimer la piste ${t.name}` });
      return h('li', { class: 'ma-item' }, name, vis, lock, del);
    }));
    comps.replaceChildren(...d.compounds.map((c) => h('li', { class: 'ma-item' }, h('span', { class: 'ma-grow' }, `${c.name} · ${shortTime(c.duration)}`),
      btn('Insérer', () => ed.exec(X('compound-insert'), { id: c.id }), { 'aria-label': `Insérer ${c.name} à la tête de lecture` }))));
  }
  render();
  const offs = [...live(ed, render), ed.on('view', syncTools)];
  return () => offs.forEach((f) => f());
}

/* ---------- Marqueurs ---------- */
export function mountMarkers(el, ed) {
  el.classList.add('ma-panel');
  const filter = h('select', { 'aria-label': 'Filtrer par couleur' }, h('option', { value: '' }, 'Toutes les couleurs'), ...MARKER_COLORS.map((c) => h('option', { value: c }, MARKER_COLOR_NAMES[c])));
  const list = h('ul', { class: 'ma-list', 'aria-label': 'Marqueurs' });
  el.append(row(btn('+ Marqueur', () => ed.exec(X('marker-add'))), btn('+ Plage (I→O)', () => ed.exec(X('marker-range')))),
    row(btn('◀ Précédent', () => ed.exec(X('marker-prev')), { title: 'Ctrl+Maj+M' }), btn('Suivant ▶', () => ed.exec(X('marker-next')), { title: 'Maj+M' }), filter), list);
  filter.addEventListener('change', () => render());
  function render() {
    const fps = ed.project.settings.fps;
    const ms = ed.project.markers.filter((m) => !filter.value || m.color === filter.value);
    list.replaceChildren(...ms.map((m) => {
      const edit = (k) => (e) => ed.exec(X('marker-edit'), { id: m.id, [k]: k === 'duration' ? Math.max(0, Number(e.target.value) || 0) : e.target.value });
      const color = h('select', { 'aria-label': `Couleur de ${m.name}`, class: 'ma-color', style: `--mk: ${col(m.color)}` }, ...MARKER_COLORS.map((c) => h('option', { value: c, selected: c === m.color }, MARKER_COLOR_NAMES[c])));
      color.addEventListener('change', edit('color'));
      const name = h('input', { type: 'text', value: m.name, 'aria-label': 'Nom du marqueur', class: 'ma-name' });
      name.addEventListener('change', edit('name'));
      const dur = h('input', { type: 'number', min: '0', step: String(1 / fps), value: String(+(m.duration || 0).toFixed(3)), class: 'ma-num', 'aria-label': 'Durée (s)' });
      dur.addEventListener('change', edit('duration'));
      const note = h('textarea', { rows: '1', 'aria-label': 'Note', placeholder: 'Note', class: 'ma-note' }, m.note || '');
      note.addEventListener('change', edit('note'));
      return h('li', { class: 'ma-item ma-item--wrap', style: `--mk: ${col(m.color)}` },
        h('span', { class: 'ma-dot', 'aria-hidden': 'true' }), btn(timecode(m.time, fps), () => ed.seek(m.time), { 'aria-label': `Aller à ${m.name}` }),
        name, color, field('Durée', dur), note, btn('Suppr.', () => ed.exec(X('marker-remove'), { id: m.id }), { 'aria-label': `Supprimer ${m.name}` }));
    }));
  }
  render();
  const offs = live(ed, render);
  return () => offs.forEach((f) => f());
}

/* ---------- Vitesse ---------- */
export function mountSpeed(el, ed) {
  el.classList.add('ma-panel');
  const cur = h('p', { class: 'ma-hint', role: 'status' });
  const speed = h('input', { type: 'number', min: '0.05', max: '32', step: '0.05', value: '1', class: 'ma-num', 'aria-label': 'Vitesse' });
  const ripple = h('input', { type: 'checkbox', checked: true });
  const fdur = h('input', { type: 'number', min: '0.1', max: '60', step: '0.1', value: '2', class: 'ma-num', 'aria-label': 'Durée de l’image figée (s)' });
  const presets = { up: [{ p: 0, s: 0.5 }, { p: 1, s: 2 }], down: [{ p: 0, s: 2 }, { p: 1, s: 0.5 }], dip: [{ p: 0, s: 1 }, { p: 0.5, s: 0.25 }, { p: 1, s: 1 }], peak: [{ p: 0, s: 1 }, { p: 0.5, s: 3 }, { p: 1, s: 1 }] };
  const preset = h('select', { 'aria-label': 'Forme de rampe' }, h('option', { value: 'up' }, 'Accélérer (×0,5 → ×2)'), h('option', { value: 'down' }, 'Ralentir (×2 → ×0,5)'), h('option', { value: 'dip' }, 'Ralenti au milieu'), h('option', { value: 'peak' }, 'Accéléré au milieu'));
  const segs = h('input', { type: 'number', min: '2', max: '48', value: '12', class: 'ma-num', 'aria-label': 'Segments' });
  const set = (s) => ed.exec(X('speed'), { speed: s, ripple: ripple.checked });
  el.append(cur,
    sec('Vitesse constante', row(field('×', speed), btn('Appliquer', () => set(Number(speed.value)))),
      row(...[0.25, 0.5, 1, 2, 4].map((s) => btn(`×${String(s).replace('.', ',')}`, () => set(s)))), h('label', { class: 'ma-checks' }, ripple, 'Propager sur la piste')),
    sec('Image figée', row(field('Durée (s)', fdur), btn('Figer à la tête', () => ed.exec(X('freeze'), { duration: Number(fdur.value) || 2 }), { title: 'Maj+R' }))),
    sec('Rampe de vitesse', row(preset), row(field('Segments', segs), btn('Appliquer la rampe', () => ed.exec(X('ramp'), { points: presets[preset.value], segments: Number(segs.value) || 12 })))));
  const render = () => {
    const c = ed.selectedClips()[0];
    cur.textContent = c ? `${c.name} · ×${+c.speed.toFixed(3)} · ${shortTime(clipDuration(c))}` : 'Sélectionnez un clip.';
    if (c && document.activeElement !== speed) speed.value = String(+c.speed.toFixed(3));
  };
  render();
  const offs = live(ed, render);
  return () => offs.forEach((f) => f());
}

/* ---------- Chutiers (médias) ---------- */
const LABELS = [['', 'Aucune'], ['#ef4444', 'Rouge'], ['#f97316', 'Orange'], ['#eab308', 'Jaune'], ['#22c55e', 'Vert'], ['#3b82f6', 'Bleu'], ['#a855f7', 'Violet']];
export function mountBins(el, ed) {
  el.classList.add('ma-panel', 'ma-bins');
  const q = h('input', { type: 'search', placeholder: 'Rechercher', 'aria-label': 'Rechercher un média' });
  const sort = h('select', { 'aria-label': 'Trier' }, ...[['order', 'Ordre d’import'], ['name', 'Nom'], ['duration', 'Durée'], ['type', 'Type'], ['label', 'Étiquette']].map(([v, l]) => h('option', { value: v }, l)));
  const bin = h('select', { 'aria-label': 'Chutier affiché' });
  const newBin = h('input', { type: 'text', placeholder: 'Nouveau chutier', 'aria-label': 'Nom du nouveau chutier' });
  const list = h('ul', { class: 'ma-list', 'aria-label': 'Médias' });
  const srcIn = h('input', { type: 'number', min: '0', step: '0.01', class: 'ma-num', 'aria-label': 'Entrée source (s)' });
  const srcOut = h('input', { type: 'number', min: '0', step: '0.01', class: 'ma-num', 'aria-label': 'Sortie source (s)' });
  const curName = h('p', { class: 'ma-hint', role: 'status' });
  el.append(row(q, sort), row(bin, newBin, btn('Créer', () => { if (newBin.value.trim()) { ed.exec(X('bin-add'), { name: newBin.value.trim() }); newBin.value = ''; } })), list,
    sec('Source', curName, row(field('Entrée', srcIn), field('Sortie', srcOut)),
      row(btn('Insérer (F9)', () => ed.exec(X('insert'))), btn('Écraser (F10)', () => ed.exec(X('overwrite'))))));
  const src = (k, inp) => inp.addEventListener('change', () => state.media && ed.exec(X('media-meta'), { mediaId: state.media, [k]: inp.value === '' ? null : Number(inp.value) }));
  src('srcIn', srcIn); src('srcOut', srcOut);
  for (const c of [q, sort, bin]) c.addEventListener(c === q ? 'input' : 'change', () => render());

  function render() {
    const p = ed.project, d = data(p);
    const keepBin = bin.value;
    bin.replaceChildren(h('option', { value: '' }, 'Tous les chutiers'), ...d.bins.map((b) => h('option', { value: b, selected: b === keepBin }, b)));
    const meta = (m) => d.mediaMeta[m.id] || {};
    let ms = p.media.filter((m) => m.name.toLowerCase().includes(q.value.trim().toLowerCase()) && (!bin.value || meta(m).bin === bin.value));
    const by = { name: (a, b) => a.name.localeCompare(b.name, 'fr'), duration: (a, b) => b.duration - a.duration, type: (a, b) => String(a.type).localeCompare(String(b.type)), label: (a, b) => String(meta(a).label || '~').localeCompare(String(meta(b).label || '~')) }[sort.value];
    if (by) ms = [...ms].sort(by);
    list.replaceChildren(...ms.map((m) => {
      const mm = meta(m);
      const pick = h('input', { type: 'checkbox', checked: state.mediaSel.has(m.id), 'aria-label': `Cocher ${m.name}` });
      pick.addEventListener('change', () => { pick.checked ? state.mediaSel.add(m.id) : state.mediaSel.delete(m.id); });
      const label = h('select', { 'aria-label': `Étiquette de ${m.name}`, class: 'ma-color', style: `--mk: ${col(mm.label)}` }, ...LABELS.map(([v, l]) => h('option', { value: v, selected: v === (mm.label || '') }, l)));
      label.addEventListener('change', () => ed.exec(X('media-meta'), { mediaId: m.id, label: label.value }));
      const binSel = h('select', { 'aria-label': `Chutier de ${m.name}` }, h('option', { value: '' }, '—'), ...d.bins.map((b) => h('option', { value: b, selected: b === mm.bin }, b)));
      binSel.addEventListener('change', () => ed.exec(X('media-meta'), { mediaId: m.id, bin: binSel.value }));
      const name = btn(`${m.name}${proxyActive(ed, m.id) ? ' · proxy' : ''}`, () => { state.media = m.id; render(); }, { 'aria-pressed': String(state.media === m.id), class: 'btn btn-secondary ma-btn ma-grow', title: `${m.type || ''} · ${shortTime(m.duration)}` });
      return h('li', { class: 'ma-item', style: `--mk: ${col(mm.label)}` }, pick, mm.label ? h('span', { class: 'ma-dot', 'aria-hidden': 'true' }) : null, name, label, binSel);
    }));
    const m = p.media.find((x) => x.id === state.media);
    curName.textContent = m ? `${m.name} · ${shortTime(m.duration)}` : 'Choisissez un média.';
    const mm = m ? meta(m) : {};
    if (document.activeElement !== srcIn) srcIn.value = mm.srcIn ?? '';
    if (document.activeElement !== srcOut) srcOut.value = mm.srcOut ?? '';
  }
  render();
  const offs = live(ed, render);
  return () => offs.forEach((f) => f());
}

/* ---------- Historique ---------- */
export function mountHistory(el, ed) {
  el.classList.add('ma-panel');
  const list = h('ol', { class: 'ma-list ma-hist', 'aria-label': 'Historique des modifications' });
  el.append(list);
  function render() {
    const H = ed.history, u = H.undoStack, r = [...H.redoStack].reverse();
    const go = (steps) => () => { for (let i = 0; i < Math.abs(steps); i++) steps < 0 ? ed.undo() : ed.redo(); };
    list.replaceChildren(
      h('li', {}, btn('Ouverture du projet', go(-u.length), { 'aria-current': u.length ? null : 'step' })),
      ...u.map((e, i) => h('li', {}, btn(e.label, go(i + 1 - u.length), { 'aria-current': i === u.length - 1 ? 'step' : null }))),
      ...r.map((e, i) => h('li', { class: 'is-redo' }, btn(e.label, go(i + 1), { title: 'Rétablir jusqu’ici' }))),
    );
    list.querySelector('[aria-current]')?.scrollIntoView?.({ block: 'nearest' });
  }
  render();
  const off = ed.on('history', render);
  return off;
}

/* ---------- Raccourcis ---------- */
export function mountShortcuts(el, ed, api) {
  el.classList.add('ma-panel');
  const q = h('input', { type: 'search', placeholder: 'Rechercher une commande', 'aria-label': 'Rechercher une commande' });
  const list = h('ul', { class: 'ma-list', 'aria-label': 'Raccourcis' });
  const status = h('p', { class: 'ma-hint', role: 'status', 'aria-live': 'polite' });
  el.append(row(q, btn('Tout réinitialiser', () => api.reset())), status, list);
  let capture = null;
  q.addEventListener('input', () => render());
  const onKey = (e) => {
    if (!capture) return;
    e.preventDefault(); e.stopPropagation();
    if (e.key === 'Escape') { capture = null; render(); return; }
    if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return;
    const keys = e.key === 'Backspace' && !e.ctrlKey && !e.altKey ? '' : comboOf(e);
    const cmd = capture; capture = null;
    status.textContent = api.set(cmd, keys);
    render();
  };
  document.addEventListener('keydown', onKey, true);
  function render() {
    const reg = ed.registry, term = q.value.trim().toLowerCase();
    const cmds = [...reg.commands.values()].filter((c) => c.label && c.label.toLowerCase().includes(term)).sort((a, b) => a.label.localeCompare(b.label, 'fr'));
    list.replaceChildren(...cmds.map((c) => {
      const keys = reg.shortcuts.filter((s) => s.command === c.id).map((s) => s.keys).join(' · ');
      const b = btn(capture === c.id ? 'Appuyez…' : keys || '—', () => { capture = c.id; status.textContent = `Nouveau raccourci pour « ${c.label} » (Échap : annuler, Retour arrière : aucun).`; render(); }, { class: 'btn btn-secondary ma-btn ma-kbd', 'aria-label': `Raccourci de ${c.label} : ${keys || 'aucun'}` });
      return h('li', { class: 'ma-item' }, h('span', { class: 'ma-grow' }, c.label), b);
    }));
    if (capture) list.querySelector('.ma-kbd[aria-label]') && [...list.querySelectorAll('.ma-kbd')].find((x) => x.textContent === 'Appuyez…')?.focus();
  }
  render();
  return () => document.removeEventListener('keydown', onKey, true);
}

