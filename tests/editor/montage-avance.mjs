#!/usr/bin/env node
/**
 * Tests automatiques du module « montage-avance » (Edge/Chrome headless, aucune dépendance, Node ≥ 22), lanceur
 * commun harness.mjs. Phase 1 : chaque fonction (montage-avance.page.js), phase 2 : reprise après rechargement,
 * puis console propre.
 *
 *   node tests/editor/montage-avance.mjs [--port 8785] [--browser <chemin>] [--shots <dossier>] [--headed]
 */
import { main, sleep, arg } from './harness.mjs';

main({ name: 'montage-avance', port: 8785 }, async (s) => {
  const page = `import('${s.base}tests/editor/montage-avance.page.js')`;
  const shot = async (name, prep) => { if (!arg('shots', '')) return; await s.cdp.eval(prep); await sleep(400); await s.shot(name); };
  await s.open('#video-editor');
  console.log('Phase 1 : fonctions du module');
  s.report(await s.cdp.eval(`${page}.then((m) => m.phase1())`));
  await s.cdp.eval(`window.scrollTo(0, document.querySelector('.vedit').getBoundingClientRect().top + scrollY - 8)`);
  await shot('montage-avance-timeline', `${page}.then((m) => m.showcase('montage'))`);
  await shot('montage-avance-multicam', `${page}.then((m) => m.showcase('multicam'))`);
  await shot('montage-avance-courbes', `${page}.then((m) => m.showcase('curves'))`);
  await s.cdp.eval(`${page}.then((m) => m.prepareReload())`);
  await s.cdp.send('Page.reload', { ignoreCache: true });
  await sleep(500);
  await s.ready();
  console.log('Phase 2 : reprise après rechargement');
  s.report(await s.cdp.eval(`${page}.then((m) => m.phase2())`));
});
