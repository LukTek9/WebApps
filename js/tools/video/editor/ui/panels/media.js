/**
 * media.js — Panneau « Médias » : import (bouton, glisser-déposer), vignettes, ajout à la timeline,
 * suppression, reliaison des médias manquants, état des conversions en arrière-plan (progression, Annuler).
 */
import { h, icon, refreshIcons, shortTime, fmtBytes } from '../../core/util.js';

export const MEDIA_MIME = 'application/x-vedit-media';
export const ACCEPT = 'video/*,audio/*,image/*,.mp4,.m4v,.mov,.webm,.mkv,.mp3,.wav,.ogg,.oga,.flac,.m4a,.aac,.opus';

/** Ouvre le sélecteur de fichiers ; renvoie la liste choisie. */
export function pickFiles(multiple = true, accept = ACCEPT) {
  return new Promise((resolve) => {
    const input = h('input', { type: 'file', accept, multiple, hidden: true });
    input.addEventListener('change', () => { resolve([...input.files]); input.remove(); });
    input.addEventListener('cancel', () => { resolve([]); input.remove(); });
    document.body.append(input);
    input.click();
  });
}

export function mountMedia(el, ed) {
  const list = h('ul', { class: 've-media__list', 'aria-label': 'Médias du projet' });
  const empty = h('p', { class: 've-empty' }, 'Glissez des vidéos, sons ou images ici.');
  const busy = h('p', { class: 've-media__busy', role: 'status', 'aria-live': 'polite' });
  const importBtn = h('button', { type: 'button', class: 'btn btn-primary ve-media__import' }, icon('upload'), 'Importer');
  importBtn.addEventListener('click', () => ed.exec('core.import'));
  el.classList.add('ve-media');
  // Annonces des conversions (paliers de 10 %, fin, annulation) : une seule région polie, invisible.
  const announce = h('p', { class: 've-sr', role: 'status', 'aria-live': 'polite' });
  el.append(h('div', { class: 've-media__bar' }, importBtn), busy, announce, empty, list);

  /** Lignes des conversions affichées (mediaId → nœuds), mises à jour sur place pendant la progression. */
  const conv = new Map();
  const CONV = {
    queued: ['En attente de conversion', 'Annuler'],
    running: ['En cours de conversion', 'Annuler'],
    cancelled: ['Conversion annulée', 'Convertir'],
    error: ['Échec de la conversion', 'Réessayer'],
  };
  const paint = (n, st) => {
    const pct = Math.floor(st.progress * 100);
    const eta = st.state === 'running' ? st.msg.split(' · ').slice(1).join(' · ').replace(/^environ /, '') : ''; // « 10 min restantes » : tient dans un panneau étroit
    n.line.textContent = [CONV[st.state][0], st.state === 'running' ? `${pct} %` : '', eta].filter(Boolean).join(' · ');
    n.line.title = st.msg;
    n.bar.value = st.progress;
    const step = Math.floor(pct / 10);
    if (st.state === 'running' && step !== n.step) { n.step = step; announce.textContent = `${st.name} : conversion ${step * 10} %`; }
  };
  const convRow = (m, st) => {
    const line = h('small', { class: 've-media__conv-line' });
    const bar = h('progress', { max: '1', value: '0', 'aria-label': `Conversion de « ${m.name} »`, class: 've-media__conv-bar' });
    if (st.state === 'cancelled' || st.state === 'error') bar.style.visibility = 'hidden';
    const [, action] = CONV[st.state];
    const btn = h('button', { type: 'button', class: 'btn-secondary ve-media__conv-btn', dataset: { focus: `${m.id}:conv` }, 'aria-label': `${action} la conversion de « ${m.name} »` }, action);
    btn.addEventListener('click', () => (action === 'Annuler' ? st.cancel() : ed.convert(m.id)));
    const n = { line, bar, state: st.state, step: -1 };
    conv.set(m.id, n);
    paint(n, st);
    return h('div', { class: 've-media__conv' }, line, bar, btn);
  };

  const render = () => {
    const focused = list.contains(document.activeElement) ? document.activeElement.dataset.focus : null;
    conv.clear();
    const media = ed.project.media;
    empty.hidden = media.length > 0;
    list.replaceChildren(...media.map((m) => {
      const entry = ed.pool.get(m.id);
      const missing = ed.missing.has(m.id);
      const used = ed.project.clips.filter((c) => c.mediaId === m.id).length;
      const thumb = entry?.thumb ? h('img', { src: entry.thumb, alt: '' }) : h('span', { class: 've-media__ph' }, icon(m.type === 'audio' ? 'audio-lines' : m.type === 'image' ? 'image' : 'film'));
      const meta = [m.type === 'image' ? 'Image' : shortTime(m.duration), m.width ? `${m.width}×${m.height}` : '', entry?.hevc && entry.video ? 'copie légère' : '', fmtBytes(m.size || 0)].filter(Boolean).join(' · ');
      const add = h('button', { type: 'button', class: 've-icon-btn', dataset: { focus: `${m.id}:add` }, 'aria-label': `Ajouter « ${m.name} » à la timeline`, title: 'Ajouter à la tête de lecture' }, icon('plus'));
      add.addEventListener('click', () => ed.addMediaToTimeline(m.id));
      add.disabled = missing;
      const del = h('button', { type: 'button', class: 've-icon-btn', 'aria-label': `Retirer « ${m.name} » du projet`, title: 'Retirer du projet' }, icon('trash-2'));
      del.addEventListener('click', async () => {
        if (used && !(await ed.ui.confirm({ title: `Retirer « ${m.name} » ?`, body: `${used} clip(s) l’utilisent et seront supprimés.`, ok: 'Retirer' }))) return;
        ed.conversions.get(m.id)?.cancel();
        ed.mutate(`Retirer ${m.name}`, (p) => { p.media = p.media.filter((x) => x.id !== m.id); p.clips = p.clips.filter((c) => c.mediaId !== m.id); });
      });
      const relink = missing ? h('button', { type: 'button', class: 'btn-secondary ve-media__relink' }, 'Relier le fichier…') : null;
      relink?.addEventListener('click', async () => {
        const [file] = await pickFiles(false);
        if (file) await ed.relink(m.id, file).catch((err) => ed.ui.toast(`${file.name} : ${err.message}`, 'error'));
      });
      // Copie légère pas encore prête : état de la conversion sous la ligne, sur toute sa largeur (clip posable, sans image).
      const st = !missing && entry?.hevc && !entry.video
        ? ed.conversions.get(m.id) || { name: m.name, state: 'queued', progress: 0, msg: '', cancel: () => ed.conversions.get(m.id)?.cancel() }
        : null;
      const li = h('li', { class: `ve-media__item${missing ? ' is-missing' : ''}${st ? ' is-converting' : ''}`, draggable: missing ? 'false' : 'true', dataset: { media: m.id } },
        h('div', { class: 've-media__thumb' }, thumb),
        h('div', { class: 've-media__info' }, h('strong', { title: m.name }, m.name), h('small', entry?.video && entry.hevc ? { title: 'H.265 : montage sur une copie légère, export depuis l’original' } : {}, missing ? 'Fichier manquant' : meta), relink),
        h('div', { class: 've-media__actions' }, add, del),
        st ? convRow(m, st) : null);
      li.addEventListener('dragstart', (e) => { e.dataTransfer.setData(MEDIA_MIME, m.id); e.dataTransfer.effectAllowed = 'copy'; });
      return li;
    }));
    refreshIcons(list);
    // Focus gardé après un nouveau rendu (bouton Annuler disparu en fin de conversion : bouton Ajouter du même média).
    if (focused) (list.querySelector(`[data-focus="${focused}"]`) || list.querySelector(`[data-focus="${focused.split(':')[0]}:add"]`))?.focus();
  };
  const onConversion = ({ id, state }) => {
    const n = conv.get(id), st = ed.conversions.get(id);
    if (n && st && n.state === state) { paint(n, st); return; }
    const name = st?.name || ed.project.media.find((m) => m.id === id)?.name || '';
    if (state === 'cancelled') announce.textContent = `${name} : conversion annulée`;
    else if (state === 'error') announce.textContent = `${name} : échec de la conversion`;
    else if (state === 'queued') announce.textContent = `${name} : en attente de conversion`;
    render();
  };
  // Fin de conversion (copie prête) : annoncée quand la ligne repasse en mode normal.
  const onMedia = () => {
    for (const [id] of conv) if (ed.pool.get(id)?.video) announce.textContent = `${ed.project.media.find((m) => m.id === id)?.name || ''} : copie légère prête`;
    render();
  };

  const onDrop = async (e) => {
    if (!e.dataTransfer?.files?.length) return;
    e.preventDefault();
    el.classList.remove('is-over');
    busy.textContent = 'Import en cours…';
    await ed.importFiles([...e.dataTransfer.files]);
    busy.textContent = '';
  };
  el.addEventListener('dragover', (e) => { if (e.dataTransfer?.types.includes('Files')) { e.preventDefault(); el.classList.add('is-over'); } });
  el.addEventListener('dragleave', (e) => { if (!el.contains(e.relatedTarget)) el.classList.remove('is-over'); });
  el.addEventListener('drop', onDrop);
  const offs = [ed.on('media', onMedia), ed.on('conversion', onConversion), ed.on('change', (e) => e.reason !== 'live' && render()), ed.on('import-busy', (msg) => { busy.textContent = msg || ''; })];
  render();
  return () => offs.forEach((f) => f());
}
