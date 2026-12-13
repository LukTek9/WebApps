/**
 * media.js — Panneau « Médias » : import (bouton, glisser-déposer), vignettes, ajout à la timeline,
 * suppression, reliaison des médias manquants.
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
  el.append(h('div', { class: 've-media__bar' }, importBtn), busy, empty, list);

  const render = () => {
    const media = ed.project.media;
    empty.hidden = media.length > 0;
    list.replaceChildren(...media.map((m) => {
      const entry = ed.pool.get(m.id);
      const missing = ed.missing.has(m.id);
      const used = ed.project.clips.filter((c) => c.mediaId === m.id).length;
      const thumb = entry?.thumb ? h('img', { src: entry.thumb, alt: '' }) : h('span', { class: 've-media__ph' }, icon(m.type === 'audio' ? 'audio-lines' : m.type === 'image' ? 'image' : 'film'));
      const meta = [m.type === 'image' ? 'Image' : shortTime(m.duration), m.width ? `${m.width}×${m.height}` : '', entry?.hevc ? 'copie légère' : '', fmtBytes(m.size || 0)].filter(Boolean).join(' · ');
      const add = h('button', { type: 'button', class: 've-icon-btn', 'aria-label': `Ajouter « ${m.name} » à la timeline`, title: 'Ajouter à la tête de lecture' }, icon('plus'));
      add.addEventListener('click', () => ed.addMediaToTimeline(m.id));
      add.disabled = missing;
      const del = h('button', { type: 'button', class: 've-icon-btn', 'aria-label': `Retirer « ${m.name} » du projet`, title: 'Retirer du projet' }, icon('trash-2'));
      del.addEventListener('click', async () => {
        if (used && !(await ed.ui.confirm({ title: `Retirer « ${m.name} » ?`, body: `${used} clip(s) l’utilisent et seront supprimés.`, ok: 'Retirer' }))) return;
        ed.mutate(`Retirer ${m.name}`, (p) => { p.media = p.media.filter((x) => x.id !== m.id); p.clips = p.clips.filter((c) => c.mediaId !== m.id); });
      });
      const relink = missing ? h('button', { type: 'button', class: 'btn-secondary ve-media__relink' }, 'Relier le fichier…') : null;
      relink?.addEventListener('click', async () => {
        const [file] = await pickFiles(false);
        if (file) await ed.relink(m.id, file).catch((err) => ed.ui.toast(`${file.name} : ${err.message}`, 'error'));
      });
      const li = h('li', { class: `ve-media__item${missing ? ' is-missing' : ''}`, draggable: missing ? 'false' : 'true', dataset: { media: m.id } },
        h('div', { class: 've-media__thumb' }, thumb),
        h('div', { class: 've-media__info' }, h('strong', { title: m.name }, m.name), h('small', entry?.hevc ? { title: 'H.265 : montage sur une copie légère, export depuis l’original' } : {}, missing ? 'Fichier manquant' : meta), relink),
        h('div', { class: 've-media__actions' }, add, del));
      li.addEventListener('dragstart', (e) => { e.dataTransfer.setData(MEDIA_MIME, m.id); e.dataTransfer.effectAllowed = 'copy'; });
      return li;
    }));
    refreshIcons(list);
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
  const offs = [ed.on('media', render), ed.on('change', (e) => e.reason !== 'live' && render()), ed.on('import-busy', (msg) => { busy.textContent = msg || ''; })];
  render();
  return () => offs.forEach((f) => f());
}
