#!/usr/bin/env node
/**
 * Tests du module Étalonnage couleur (Montage vidéo) : lanceur commun harness.mjs (serveur statique + Edge/Chrome
 * headless) ; scénarios dans tests/editor/couleur-page.js, puis rechargement pour vérifier la reprise du projet.
 * Sous Windows, Edge est lancé avec ANGLE Direct3D 11 (--angle pour changer) : les LUT 3D y sont vérifiées.
 *
 *   node tests/editor/couleur.mjs [--port 8781] [--browser <chemin>] [--shots <dossier>] [--headed]
 */
import { main, arg, sleep } from './harness.mjs';

const angle = arg('angle', process.platform === 'win32' ? 'd3d11' : '');
main({ name: 'couleur', port: 8781, browserArgs: angle && !process.argv.includes('--angle') ? [`--use-angle=${angle}`] : [], finish: { success: 'Tous les tests de l’étalonnage passent.' } }, async (s) => {
  const page = (fn) => s.cdp.eval(`import('${s.base}tests/editor/couleur-page.js').then((m) => m.${fn}())`, 300000);
  await s.open('#video-editor');
  console.log('Étalonnage : fonctions');
  s.report(await page('phase1'));
  if (arg('shots', '')) {
    await s.cdp.eval(`window.scrollTo(0, document.querySelector('.vedit').getBoundingClientRect().top + scrollY - 8)`);
    for (const name of await page('shotNames')) { await s.cdp.eval(`import('${s.base}tests/editor/couleur-page.js').then((m) => m.prepareShot('${name}'))`); await sleep(400); await s.shot(`couleur-${name}`); }
  }
  await page('beforeReload');
  await s.cdp.send('Page.reload', { ignoreCache: true });
  await sleep(500);
  await s.ready();
  console.log('Étalonnage : reprise après rechargement');
  s.report(await page('phase2'));
});
