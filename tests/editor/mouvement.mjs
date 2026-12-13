#!/usr/bin/env node
/**
 * Tests du module « Mouvement » du Montage vidéo — sans dépendance (lanceur commun harness.mjs).
 * Exécute tests/editor/mouvement-page.js dans la page, recharge, vérifie la reprise du projet.
 *
 *   node tests/editor/mouvement.mjs [--port 8786] [--browser <chemin>] [--shots <dossier>] [--headed]
 */
import { main, sleep } from './harness.mjs';

main({ name: 'mouvement', port: 8786 }, async (s) => {
  await s.open('#video-editor');
  console.log('Mouvement : phase 1');
  s.report(await s.cdp.eval(`import('${s.base}tests/editor/mouvement-page.js').then((m) => m.phase1())`, 600000));
  await s.shot('mouvement');
  await s.cdp.send('Page.reload', { ignoreCache: true });
  await sleep(500);
  await s.ready();
  console.log('Mouvement : phase 2 (reprise)');
  s.report(await s.cdp.eval(`import('${s.base}tests/editor/mouvement-page.js').then((m) => m.phase2())`));
});
