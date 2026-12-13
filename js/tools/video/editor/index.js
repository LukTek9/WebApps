/**
 * index.js — Outil « Montage vidéo » (100 % client). Contrat de la suite : mount(container, ctx) / unmount().
 *
 * Assemble le cœur (modèle, moteur WebCodecs/WebGL2/WebAudio, sauvegarde) et l'interface en panneaux,
 * puis charge les modules listés dans modules/index.js (voir README.md).
 */
import { h, icon, refreshIcons, downloadBlob, safeName } from './core/util.js';
import { Registry } from './core/registry.js';
import { Editor } from './core/editor.js';
import coreModule from './core/commands.js';
import { Dock } from './ui/dock.js';
import { buildMenubar, bindShortcuts } from './ui/menu.js';
import { createToaster, confirmDialog, progressDialog, settingsDialog, exportDialog, shortcutsDialog } from './ui/dialogs.js';
import { mountMedia, pickFiles } from './ui/panels/media.js';
import { mountPreview } from './ui/panels/preview.js';
import { mountTimeline } from './ui/panels/timeline.js';
import { mountInspector } from './ui/panels/inspector.js';
import { mountEffects } from './ui/panels/effects.js';
import { projectToBlob, projectFromFile } from './storage/persist.js';

let s = null;

/** Charge les modules déclarés ; un module en erreur est ignoré (les autres fonctionnent). */
async function loadModules(registry) {
  const failed = [];
  const { default: names } = await import('./modules/index.js');
  for (const name of [...new Set(names)]) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) { failed.push(name); continue; }
    try {
      const mod = (await import(`./modules/${name}/index.js`)).default;
      if (mod?.id !== name) throw new Error(`l’id du module (« ${mod?.id} ») doit être le nom de son dossier`);
      registry.install(mod);
    } catch (err) {
      console.error(`[montage] module « ${name} » non chargé :`, err);
      failed.push(name);
    }
  }
  return failed;
}

function corePanels(registry) {
  const api = registry.api('core');
  api.panel({ id: 'media', title: 'Médias', icon: 'folder-open', zone: 'left', order: 10, mount: mountMedia });
  api.panel({ id: 'effects', title: 'Effets', icon: 'sparkles', zone: 'left', order: 20, mount: mountEffects });
  api.panel({ id: 'preview', title: 'Aperçu', icon: 'monitor-play', zone: 'center', order: 10, mount: mountPreview });
  api.panel({ id: 'inspector', title: 'Inspecteur', icon: 'sliders-horizontal', zone: 'right', order: 10, mount: mountInspector });
  api.panel({ id: 'timeline', title: 'Timeline', icon: 'gantt-chart', zone: 'bottom', order: 10, mount: mountTimeline });
}

export async function mount(container) {
  const registry = new Registry();
  registry.install(coreModule);
  corePanels(registry);
  const failed = await loadModules(registry);

  const ed = new Editor(registry);
  const root = h('div', { class: 'vedit', tabindex: '-1' });
  container.append(root);
  s = { root, ed, cleanups: [] };
  const toast = createToaster(root);
  const saveState = h('span', { class: 'vedit__save', role: 'status', 'aria-live': 'polite' });
  const title = h('button', { type: 'button', class: 'vedit__title', title: 'Réglages du projet' });
  title.addEventListener('click', () => ed.exec('core.settings'));
  const exportBtn = h('button', { type: 'button', class: 'btn btn-primary vedit__export' }, icon('download'), 'Exporter');
  exportBtn.addEventListener('click', () => ed.exec('core.export'));
  const full = h('button', { type: 'button', class: 've-icon-btn', 'aria-label': 'Plein écran', title: 'Plein écran' }, icon('maximize'));
  full.addEventListener('click', () => (document.fullscreenElement ? document.exitFullscreen() : root.requestFullscreen?.()).catch?.(() => {}));

  ed.ui = {
    toast,
    confirm: (opts) => confirmDialog(root, opts),
    progress: (opts) => progressDialog(root, opts),
    pickFiles: async () => {
      const files = await pickFiles();
      if (!files.length) return;
      ed.emit('import-busy', 'Import en cours…');
      await ed.importFiles(files);
      ed.emit('import-busy', '');
    },
    openSettings: () => settingsDialog(root, ed),
    openExport: () => exportDialog(root, ed),
    showShortcuts: () => shortcutsDialog(root, ed),
    saveProjectFile: () => { downloadBlob(projectToBlob(ed.project), `${safeName(ed.project.name)}.montage.json`); toast('Fichier projet enregistré (les médias restent à côté).'); },
    openProjectFile: async () => {
      const [file] = await pickFiles(false, '.json,application/json');
      if (!file) return;
      try {
        const p = await projectFromFile(file);
        await ed.open(p);
        await ed.save();
        if (ed.missing.size) toast(`${ed.missing.size} média(s) à relier depuis le panneau Médias.`, 'error');
      } catch (err) { toast(err.message, 'error'); }
    },
    resetLayout: () => s.dock.reset(),
  };

  const menubar = buildMenubar(ed, (menu) => (menu === 'Affichage'
    ? [...registry.panels.values()].map((p) => ({ label: p.title, checked: !!s.dock.zoneOf(p.id), run: () => s.dock.toggle(p.id) }))
    : []));
  root.append(h('div', { class: 'vedit__top' }, menubar, title, saveState, full, exportBtn));
  s.dock = new Dock(root, ed);
  refreshIcons(root);

  const syncTitle = () => { title.textContent = ed.project.name; };
  const SAVE = { saved: 'Enregistré', saving: 'Enregistrement…', pending: 'Modifié', error: 'Échec de l’enregistrement' };
  s.cleanups.push(
    bindShortcuts(root, ed),
    ed.on('change', syncTitle),
    ed.on('saved', (st) => { saveState.textContent = SAVE[st] || ''; saveState.classList.toggle('is-error', st === 'error'); }),
  );
  root.addEventListener('pointerdown', (e) => { if (!e.target.closest('input, button, select, textarea, a, [tabindex]')) root.focus({ preventScroll: true }); });

  const restored = await ed.restore();
  syncTitle();
  saveState.textContent = restored ? 'Projet repris' : '';
  for (const fn of registry.setups) { try { const c = fn(ed); if (typeof c === 'function') s.cleanups.push(c); } catch (err) { console.error('[montage] module onMount', err); } }
  if (failed.length) toast(`Module(s) non chargé(s) : ${failed.join(', ')}`, 'error');
  root.editor = ed; // accès pour les tests automatisés et le débogage
  ed.emit('ready');
}

export function unmount() {
  if (!s) return;
  for (const c of s.cleanups) { try { c(); } catch (err) { console.error(err); } }
  s.dock?.destroy();
  s.ed.destroy();
  s.root.remove();
  s = null;
}
