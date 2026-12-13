/**
 * dialogs.js — Notifications, confirmation, export, réglages du projet, aide des raccourcis (<dialog> natifs).
 */
import { h, fmtBytes, timecode, downloadBlob, safeName, isAbort } from '../core/util.js';
import { timelineDuration } from '../core/project.js';
import { shortcutLabel } from './menu.js';

/** Zone de notifications (aria-live) ; renvoie toast(message, kind). */
export function createToaster(root) {
  const zone = h('div', { class: 've-toasts', role: 'status', 'aria-live': 'polite' });
  root.append(zone);
  return (msg, kind = 'info') => {
    const t = h('p', { class: `ve-toast ve-toast--${kind}` }, msg);
    zone.append(t);
    while (zone.children.length > 3) zone.firstElementChild.remove();
    setTimeout(() => t.remove(), kind === 'error' ? 7000 : 3000);
  };
}

function dialog(root, title, ...content) {
  const d = h('dialog', { class: 've-dialog', 'aria-label': title }, h('h3', { class: 've-dialog__title' }, title), ...content);
  root.append(d);
  d.addEventListener('close', () => setTimeout(() => d.remove(), 0));
  d.showModal();
  return d;
}

const field = (label, control) => h('label', { class: 've-field' }, h('span', {}, label), control);
const actions = (...btns) => h('div', { class: 've-dialog__actions' }, ...btns);
const btn = (label, cls, onclick, attrs = {}) => h('button', { type: 'button', class: cls, onclick, ...attrs }, label);

export function confirmDialog(root, { title, body, ok = 'Confirmer', cancel = 'Annuler' }) {
  return new Promise((resolve) => {
    let result = false;
    const d = dialog(root, title, body ? h('p', { class: 've-dialog__text' }, body) : null,
      actions(btn(cancel, 'btn-secondary', () => d.close()), btn(ok, 'btn btn-primary', () => { result = true; d.close(); })));
    d.addEventListener('close', () => resolve(result));
  });
}

/** Tâche longue : barre de progression + Annuler (ou Échap). Renvoie { signal, update(p, msg), close() }. */
export function progressDialog(root, { title, body }) {
  const ctrl = new AbortController();
  const bar = h('progress', { max: '1', value: '0', 'aria-label': title });
  const status = h('p', { class: 've-dialog__note', role: 'status', 'aria-live': 'polite' }, 'Préparation…');
  const d = dialog(root, title, body ? h('p', { class: 've-dialog__text' }, body) : null, bar, status,
    actions(btn('Annuler', 'btn-secondary', () => ctrl.abort())));
  d.addEventListener('cancel', (e) => { e.preventDefault(); ctrl.abort(); });
  ctrl.signal.addEventListener('abort', () => { status.textContent = 'Annulation…'; });
  return {
    signal: ctrl.signal,
    update: (p, msg) => { bar.value = p; if (msg && !ctrl.signal.aborted) status.textContent = msg; },
    close: () => d.close(),
  };
}

const PRESETS = [
  ['1920×1080 (16:9)', 1920, 1080], ['3840×2160 (4K)', 3840, 2160], ['1280×720', 1280, 720],
  ['1080×1920 (vertical)', 1080, 1920], ['1080×1080 (carré)', 1080, 1080],
];

export function settingsDialog(root, editor) {
  const s = editor.project.settings;
  const name = h('input', { type: 'text', value: editor.project.name, maxlength: '100' });
  const preset = h('select', {}, h('option', { value: '' }, 'Personnalisée'), ...PRESETS.map(([l, w, hh]) => h('option', { value: `${w}x${hh}`, selected: s.width === w && s.height === hh }, l)));
  const w = h('input', { type: 'number', min: '16', max: '8192', step: '2', value: String(s.width) });
  const hgt = h('input', { type: 'number', min: '16', max: '8192', step: '2', value: String(s.height) });
  const fps = h('input', { type: 'number', min: '1', max: '240', step: '0.001', value: String(s.fps), list: 've-fps-list' });
  const fpsList = h('datalist', { id: 've-fps-list' }, ...[23.976, 24, 25, 29.97, 30, 50, 59.94, 60, 120].map((v) => h('option', { value: String(v) })));
  const bg = h('input', { type: 'color', value: s.background });
  preset.addEventListener('change', () => { if (preset.value) { const [a, b] = preset.value.split('x'); w.value = a; hgt.value = b; } });
  const d = dialog(root, 'Réglages du projet',
    h('div', { class: 've-grid' }, field('Nom', name), field('Format', preset), field('Largeur', w), field('Hauteur', hgt), field('Images/s', fps), fpsList, field('Fond', bg)),
    actions(btn('Annuler', 'btn-secondary', () => d.close()), btn('Appliquer', 'btn btn-primary', () => {
      editor.mutate('Réglages du projet', (p) => {
        p.name = name.value.trim() || 'Sans titre';
        p.settings.width = Math.max(16, Math.min(8192, Math.round((Number(w.value) || 1920) / 2) * 2));
        p.settings.height = Math.max(16, Math.min(8192, Math.round((Number(hgt.value) || 1080) / 2) * 2));
        p.settings.fps = Math.max(1, Math.min(240, Number(fps.value) || 30));
        p.settings.background = bg.value;
      });
      d.close();
    })));
}

export function shortcutsDialog(root, editor) {
  const reg = editor.registry;
  const rows = [...reg.commands.values()].map((c) => [c.label, shortcutLabel(reg, c.id)]).filter(([, k]) => k);
  const d = dialog(root, 'Raccourcis clavier',
    h('dl', { class: 've-keys' }, ...rows.flatMap(([l, k]) => [h('dt', {}, h('kbd', {}, k)), h('dd', {}, l)])),
    actions(btn('Fermer', 'btn btn-primary', () => d.close())));
}

export async function exportDialog(root, editor) {
  const { FORMATS, capabilities, exportTimeline } = await import('../export/exporter.js');
  const caps = await capabilities();
  const s = editor.project.settings;
  const duration = timelineDuration(editor.project);
  const format = h('select', {}, ...Object.entries(FORMATS).map(([k, f]) => h('option', { value: k, disabled: !caps[k] }, caps[k] ? f.label : `${f.label} — non pris en charge ici`)));
  format.value = Object.keys(FORMATS).find((k) => caps[k]) || 'wav';
  const scale = h('select', {}, ...[[2, '200 %'], [1, '100 %'], [0.5, '50 %'], [0.25, '25 %']].map(([v, l]) => h('option', { value: String(v), selected: v === 1 }, `${l} — ${Math.round(s.width * v / 2) * 2}×${Math.round(s.height * v / 2) * 2}`)));
  const fps = h('input', { type: 'number', min: '1', max: '240', step: '0.001', value: String(s.fps) });
  const quality = h('select', {}, h('option', { value: 'high' }, 'Haute'), h('option', { value: 'medium', selected: true }, 'Moyenne'), h('option', { value: 'low' }, 'Légère'));
  const note = h('p', { class: 've-dialog__note' });
  const bar = h('progress', { max: '1', value: '0', hidden: true });
  const status = h('p', { class: 've-dialog__note', role: 'status', 'aria-live': 'polite' });
  const result = h('div', { class: 've-dialog__result' });
  const go = btn('Exporter', 'btn btn-primary', null);
  const cancel = btn('Fermer', 'btn-secondary', null);
  const refresh = () => {
    const kind = FORMATS[format.value].kind;
    for (const el of [scale, fps, quality]) el.closest('label').hidden = kind === 'audio';
    quality.closest('label').hidden = kind !== 'video';
    const f = Number(fps.value) || s.fps;
    note.textContent = kind === 'audio' ? `Durée : ${timecode(duration, s.fps)}` : `${Math.round(duration * f)} images · durée ${timecode(duration, s.fps)}`
      + (f > (editor.screenHz || 60) ? ` · l’aperçu est limité à ${editor.screenHz || 60} i/s, l’export respecte ${f} i/s` : '')
      + (kind === 'gif' && s.width * Number(scale.value) > 960 ? ' · GIF : préférez 25 % ou 50 % (fichier lourd)' : '');
  };
  format.addEventListener('change', refresh);
  fps.addEventListener('input', refresh);
  scale.addEventListener('change', refresh);
  let ctrl = null;
  const d = dialog(root, 'Exporter',
    h('div', { class: 've-grid' }, field('Format', format), field('Taille', scale), field('Images/s', fps), field('Qualité', quality)),
    note, bar, status, result, actions(cancel, go));
  refresh();
  if (!duration) { go.disabled = true; status.textContent = 'La timeline est vide.'; }
  cancel.addEventListener('click', () => { if (ctrl) ctrl.abort(); else d.close(); });
  d.addEventListener('cancel', (e) => { if (ctrl) { e.preventDefault(); ctrl.abort(); } });
  go.addEventListener('click', async () => {
    ctrl = new AbortController();
    go.disabled = true; cancel.textContent = 'Annuler'; bar.hidden = false; bar.value = 0; result.replaceChildren();
    editor.player.pause();
    try {
      const out = await exportTimeline({ project: editor.project, pool: editor.pool, registry: editor.registry, confirm: editor.ui.confirm },
        { format: format.value, scale: Number(scale.value), fps: Number(fps.value), quality: quality.value },
        (p, msg) => { bar.value = p; status.textContent = msg; }, ctrl.signal);
      const name = `${safeName(editor.project.name)}.${out.ext}`;
      status.textContent = `Terminé : ${name} (${fmtBytes(out.blob.size)})${out.warnings.length ? ' — ' + out.warnings.join(' ') : ''}`;
      result.append(btn(`Télécharger ${name}`, 'btn btn-primary', () => downloadBlob(out.blob, name)));
      editor.lastExport = out;
      downloadBlob(out.blob, name);
    } catch (err) {
      status.textContent = isAbort(err) ? 'Export annulé.' : `Échec de l’export : ${err.message || err}`;
      if (!isAbort(err)) console.error('[montage] export', err);
    } finally {
      ctrl = null; go.disabled = false; cancel.textContent = 'Fermer'; bar.hidden = true;
      editor.player.requestRender();
    }
  });
  return d;
}
