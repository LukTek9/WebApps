/**
 * panels.js — Panneaux du module : Transitions (bibliothèque + réglages du clip sélectionné),
 * Titres et générateurs (préréglages, polices), Sous-titres (liste éditable, import/export SRT/VTT).
 */
import { h, icon, refreshIcons } from '../../core/util.js';
import { paramControl } from '../../ui/panels/inspector.js';
import { TRANSITION_MIME, prevNeighbor } from './handles.js';
import { TITLE_PRESETS } from './titles.js';
import { GENERATOR_LIST } from './generators.js';
import { parseSubs } from './subtitles.js';

const M = 'transitions-titres';
let seq = 0;
const btn = (label, onclick, ico, cls = 'btn-secondary') => h('button', { type: 'button', class: cls, onclick }, ico ? icon(ico) : null, label);
const sec = (title, ...kids) => h('section', { class: 've-insp__sec' }, h('h3', {}, title), ...kids);
const isVideo = (p, c) => p.tracks.find((t) => t.id === c.trackId)?.kind === 'video';

function pickFile(accept) {
  return new Promise((ok) => {
    const input = h('input', { type: 'file', accept, hidden: true });
    input.addEventListener('change', () => { ok(input.files?.[0] || null); input.remove(); });
    document.body.append(input);
    input.click();
  });
}

function mountTransitions(el, ed) {
  el.classList.add('ve-insp', 'tt-panel');
  let side = 'in';
  let controls = [];
  const reg = ed.registry;
  const mine = [...reg.transitions.values()];
  const sideGroup = h('div', { class: 'tt-seg', role: 'radiogroup', 'aria-label': 'Côté du clip' });
  const sideBtns = [['in', 'Entrée'], ['out', 'Sortie']].map(([v, l]) => {
    const b = h('button', { type: 'button', role: 'radio', class: 'tt-seg__btn' }, l);
    b.addEventListener('click', () => { side = v; sync(); });
    b.sync = () => b.setAttribute('aria-checked', String(side === v));
    sideGroup.append(b);
    return b;
  });
  const lib = h('ul', { class: 'tt-grid' }, ...mine.map((d) => {
    const b = h('button', { type: 'button', class: 'tt-tile', draggable: 'true', title: 'Clic : clips sélectionnés · glisser : sur un bord de clip', dataset: { type: d.id } }, d.name);
    b.addEventListener('click', () => {
      if (!ed.selectedClips().some((c) => isVideo(ed.project, c))) { ed.ui.toast('Sélectionnez un clip vidéo.'); return; }
      ed.exec(`${M}.set-transition`, { side, type: d.id });
    });
    b.addEventListener('dragstart', (e) => { e.dataTransfer.setData(TRANSITION_MIME, d.id); e.dataTransfer.effectAllowed = 'copy'; });
    return h('li', {}, b);
  }));
  const current = h('div', { class: 'tt-current' });
  el.append(sec('Bibliothèque', h('div', { class: 've-param' }, h('span', {}, 'Appliquer à'), sideGroup), lib), current);

  function editor(clip, s) {
    const tr = clip.transitions[s];
    const label = s === 'in' ? 'Entrée' : 'Sortie';
    if (!tr) return h('p', { class: 've-empty' }, `${label} : aucune.`);
    const def = reg.transitions.get(tr.type);
    const id = `tt-dur-${++seq}`;
    const type = h('select', { 'aria-label': `${label} : transition` }, ...mine.map((d) => h('option', { value: d.id }, d.name)));
    type.value = tr.type;
    type.addEventListener('change', () => ed.exec(`${M}.set-transition`, { clipIds: [clip.id], side: s, type: type.value, duration: tr.duration }));
    const dur = h('input', { type: 'number', id, class: 've-num', min: '0.04', max: '30', step: '0.05', value: String(Math.round(tr.duration * 100) / 100) });
    dur.addEventListener('change', () => ed.exec(`${M}.set-transition`, { clipIds: [clip.id], side: s, type: tr.type, duration: Number(dur.value) || tr.duration }));
    const locate = (p) => p.clips.find((c) => c.id === clip.id)?.transitions?.[s];
    const params = (def?.params || []).map((pd) => paramControl(ed, pd, locate, clip.id));
    controls.push(...params);
    // Fondu enchaîné du moteur avec le clip collé avant (centré sur la coupe).
    const cross = s === 'in' && prevNeighbor(ed.project, clip) ? h('input', { type: 'checkbox', id: `tt-cross-${seq}`, checked: !!tr.cross }) : null;
    cross?.addEventListener('change', () => ed.exec(`${M}.set-transition`, { clipIds: [clip.id], side: s, type: tr.type, duration: tr.duration, cross: cross.checked }));
    return h('div', { class: 've-fx' },
      h('div', { class: 've-fx__head' }, h('strong', {}, label),
        h('button', { type: 'button', class: 've-icon-btn', 'aria-label': `Retirer la transition (${label})`, title: 'Retirer', onclick: () => ed.exec(`${M}.set-transition`, { clipIds: [clip.id], side: s, type: null }) }, icon('x'))),
      h('div', { class: 've-param' }, h('span', {}, 'Type'), type),
      h('div', { class: 've-param' }, h('label', { for: id }, 'Durée (s)'), dur),
      cross ? h('div', { class: 've-param ve-param--checkbox' }, h('label', { for: cross.id }, 'Fondu avec le clip précédent'), cross) : null,
      ...params);
  }

  function render() {
    controls = [];
    const clip = ed.selectedClips().find((c) => isVideo(ed.project, c));
    current.replaceChildren(clip
      ? sec(`Clip « ${clip.name} »`, editor(clip, 'in'), editor(clip, 'out'))
      : sec('Clip', h('p', { class: 've-empty' }, 'Sélectionnez un clip vidéo.')));
    refreshIcons(current);
  }
  const sync = () => sideBtns.forEach((b) => b.sync());
  sync();
  render();
  const offs = [
    ed.on('selection', render),
    ed.on('change', (e) => { if (e.reason === 'live') controls.forEach((c) => c.update()); else render(); }),
  ];
  return () => offs.forEach((f) => f());
}

function mountTitles(el, ed) {
  el.classList.add('ve-insp', 'tt-panel');
  const fonts = h('ul', { class: 'tt-fonts' });
  const tiles = (list) => h('ul', { class: 'tt-grid' }, ...list.map(([label, run]) => h('li', {}, h('button', { type: 'button', class: 'tt-tile', onclick: run }, label))));
  el.append(
    sec('Titres', tiles(Object.entries(TITLE_PRESETS).map(([k, v]) => [v.label, () => ed.exec(`${M}.add-title`, { preset: k })]))),
    sec('Habillage', tiles([['Tiers inférieur', () => ed.exec(`${M}.add-lower-third`)], ['Générique défilant', () => ed.exec(`${M}.add-credits`)]])),
    sec('Générateurs', tiles(GENERATOR_LIST.map((g) => [g.name, () => ed.exec(`${M}.add`, { type: g.id })]))),
    sec('Polices importées', fonts, btn('Importer une police…', async () => {
      const file = await pickFile('.ttf,.otf,.woff,.woff2');
      if (!file) return;
      try { const name = await ed.exec(`${M}.font-import`, { file }); ed.ui.toast(`Police « ${name} » disponible dans les titres.`); } catch (err) { ed.ui.toast(err.message, 'error'); }
    }, 'upload')),
  );
  const render = () => {
    const list = ed.project.ext[M]?.fonts || [];
    fonts.replaceChildren(...(list.length ? list.map((n) => h('li', { style: { fontFamily: `"${n}"` } }, n)) : [h('li', { class: 've-empty' }, 'Aucune.')]));
  };
  render();
  refreshIcons(el);
  return ed.on('change', (e) => e.reason !== 'live' && render());
}

function mountSubtitles(el, ed, { subtitleClip }) {
  el.classList.add('ve-insp', 'tt-panel');
  const fmt = (s) => String(Math.round(s * 100) / 100);
  const bar = h('div', { class: 'tt-bar' });
  const ia = h('div', { class: 'tt-ia' });
  const list = h('ol', { class: 'tt-cues' });
  el.append(bar, ia, list);

  /** Pistes produites par le module IA (project.ext.ia.subtitleTracks, temps de timeline). */
  function renderIa() {
    const tracks = ed.project.ext.ia?.subtitleTracks || [];
    ia.replaceChildren(...(tracks.length ? [sec('Sous-titres de l’IA', h('ul', { class: 'tt-ia__list' }, ...tracks.map((t) => {
      const shown = ed.project.clips.some((c) => c.id === t.genClipId && c.generator?.type === `${M}.subtitles`);
      return h('li', {}, h('span', {}, `${t.name} · ${t.cues?.length || 0} réplique(s)`),
        btn(shown ? 'Mettre à jour' : 'Incruster', () => { const id = ed.exec(`${M}.subtitles-from-ia`, { trackId: t.id }); if (id) ed.select([id]); }, shown ? 'refresh-cw' : 'captions'));
    })))] : []));
  }
  const set = (clip, cues, label) => ed.exec(`${M}.subtitles-set`, { clipId: clip.id, cues, label });

  function render() {
    renderIa();
    const clip = subtitleClip(ed);
    bar.replaceChildren(
      btn('Nouvelle piste', () => ed.exec(`${M}.subtitles-add`), 'plus'),
      btn('Importer…', async () => {
        const f = await pickFile('.srt,.vtt,text/vtt');
        if (f) ed.exec(`${M}.subtitles-import`, { text: await f.text() });
      }, 'upload'),
      clip ? btn('SRT', () => ed.exec(`${M}.subtitles-export`, { format: 'srt' }), 'download') : null,
      clip ? btn('VTT', () => ed.exec(`${M}.subtitles-export`, { format: 'vtt' }), 'download') : null,
      clip ? btn('Réplique', () => {
        const cues = parseSubs(clip.generator.params.cues);
        const t = Math.max(0, ed.time - clip.start);
        set(clip, [...cues, { start: t, end: t + 2, text: 'Nouvelle réplique' }], 'Ajouter une réplique');
      }, 'message-square-plus') : null,
    );
    if (!clip) { list.replaceChildren(h('li', { class: 've-empty' }, 'Aucune piste de sous-titres.')); refreshIcons(el); return; }
    const cues = parseSubs(clip.generator.params.cues);
    list.replaceChildren(...cues.map((c, i) => {
      const upd = (patch, label) => set(clip, cues.map((x, j) => (j === i ? { ...x, ...patch } : x)), label);
      const n = ++seq;
      const num = (key, label) => {
        const inp = h('input', { type: 'number', class: 've-num', id: `tt-cue-${key}-${n}`, step: '0.05', min: '0', value: fmt(c[key]) });
        inp.addEventListener('change', () => upd({ [key]: Math.max(0, Number(inp.value) || 0) }, 'Horaire de réplique'));
        return [h('label', { for: inp.id }, label), inp];
      };
      const txt = h('textarea', { rows: '2', 'aria-label': `Texte de la réplique ${i + 1}` });
      txt.value = c.text;
      txt.addEventListener('change', () => upd({ text: txt.value }, 'Texte de réplique'));
      return h('li', { class: 'tt-cue', dataset: { index: String(i) } },
        h('div', { class: 'tt-cue__times' }, ...num('start', 'Début'), ...num('end', 'Fin'),
          h('button', { type: 'button', class: 've-icon-btn', 'aria-label': `Aller à la réplique ${i + 1}`, title: 'Aller', onclick: () => ed.seek(clip.start + c.start) }, icon('locate')),
          h('button', { type: 'button', class: 've-icon-btn', 'aria-label': `Supprimer la réplique ${i + 1}`, title: 'Supprimer', onclick: () => set(clip, cues.filter((_, j) => j !== i), 'Supprimer une réplique') }, icon('trash-2'))),
        txt);
    }));
    if (!cues.length) list.append(h('li', { class: 've-empty' }, 'Aucune réplique.'));
    refreshIcons(el);
  }
  render();
  const offs = [ed.on('selection', render), ed.on('change', (e) => e.reason !== 'live' && render())];
  return () => offs.forEach((f) => f());
}

export function registerPanels(api, helpers) {
  api.panel({ id: 'transitions', title: 'Transitions', icon: 'blend', zone: 'right', order: 60, mount: mountTransitions });
  api.panel({ id: 'titles', title: 'Titres', icon: 'type', zone: 'right', order: 61, mount: mountTitles });
  api.panel({ id: 'subtitles', title: 'Sous-titres', icon: 'captions', zone: 'right', order: 62, mount: (el, ed) => mountSubtitles(el, ed, helpers) });
}
