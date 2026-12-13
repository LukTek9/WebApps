#!/usr/bin/env node
/**
 * Tests du module « effets-video » (Montage vidéo) : lanceur commun harness.mjs ; scénarios dans
 * tests/editor/effets-video-page.js (application, rendu, annuler/rétablir, masques du moteur, débordement,
 * effets temporels comparés à une référence), puis rechargement pour vérifier la reprise du projet.
 *
 *   node tests/editor/effets-video.mjs [--port 8795] [--browser <chemin>] [--shots <dossier>] [--headed]
 */
import { main, arg, sleep } from './harness.mjs';

const angle = arg('angle', process.platform === 'win32' ? 'd3d11' : '');
main({ name: 'effets-video', port: 8795, browserArgs: angle && !process.argv.includes('--angle') ? [`--use-angle=${angle}`] : [] }, async (s) => {
  const page = (fn) => s.cdp.eval(`import('${s.base}tests/editor/effets-video-page.js').then((m) => m.${fn}())`, 600000);
  await s.open('#video-editor');
  console.log('Effets vidéo — masques du moteur, débordement, effets temporels');
  s.report(await page('adoption'));
  console.log('Effets vidéo — phase 1 : application, rendu, annuler/rétablir');
  s.report(await page('phase1'));
  await s.cdp.eval(`window.scrollTo(0, document.querySelector('.vedit').getBoundingClientRect().top + scrollY - 8)`);
  await s.shot('effets-video');
  await s.cdp.send('Page.reload', { ignoreCache: true });
  await sleep(500);
  await s.ready();
  console.log('Effets vidéo — phase 2 : reprise après rechargement');
  s.report(await page('phase2'));
});
