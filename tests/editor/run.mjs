#!/usr/bin/env node
/**
 * Tests automatiques du Montage vidéo — sans dépendance (Node ≥ 22 : WebSocket natif).
 * Lance un serveur statique sur la racine du dépôt, ouvre Edge (ou Chrome) en headless via le protocole
 * DevTools (lanceur commun : harness.mjs), exécute tests/editor/page-tests.js dans la page, recharge, vérifie la
 * reprise du projet.
 *
 *   node tests/editor/run.mjs [--port 8780] [--browser <chemin>] [--shots <dossier>] [--headed]
 */
import { main, sleep } from './harness.mjs';

main({ name: 'cœur', port: 8780 }, async (s) => {
  const { cdp, base } = s;
  // Phase 0 : l'accueil ne charge rien de l'éditeur (import dynamique à l'ouverture de l'outil).
  console.log('Phase 0 : chargement paresseux');
  await s.open('');
  for (let i = 0; i < 100 && !(await cdp.eval('document.readyState === "complete" && !!navigator.serviceWorker?.controller').catch(() => false)); i++) await sleep(100);
  await sleep(500);
  const homeEditorFiles = await cdp.eval(`performance.getEntriesByType('resource').filter((r) => /\\/editor\\/|editor\\.css/.test(r.name)).map((r) => r.name)`);
  s.report([{ name: 'accueil sans fichier de l’éditeur (hors editor.css importé par theme.css)', ok: homeEditorFiles.every((n) => n.endsWith('editor.css')), info: homeEditorFiles.join(', ') }]);

  // Phase 1 : ouverture, import, montage, effets, export.
  await s.open('#video-editor');
  s.report([{ name: 'fichiers de l’éditeur mis en cache par le service worker', ok: await cdp.eval(`(async () => { await new Promise((r) => setTimeout(r, 800)); for (const k of await caches.keys()) { const c = await caches.open(k); if (await c.match('${base}js/tools/video/editor/index.js') && await c.match('${base}js/tools/video/editor/modules/simple-title/index.js')) return true; } return false; })()`) }]);
  console.log('Phase 1 : ouverture et montage');
  s.report(await cdp.eval(`import('${base}tests/editor/page-tests.js').then((m) => m.phase1())`));
  await cdp.eval(`window.scrollTo(0, document.querySelector('.vedit').getBoundingClientRect().top + scrollY - 8)`);
  await s.shot('montage');

  // Phase 2 : rechargement → reprise automatique du projet (IndexedDB + OPFS).
  await cdp.send('Page.reload', { ignoreCache: true });
  await sleep(500);
  await s.ready();
  console.log('Phase 2 : reprise après rechargement');
  s.report(await cdp.eval(`import('${base}tests/editor/page-tests.js').then((m) => m.phase2())`));
});
