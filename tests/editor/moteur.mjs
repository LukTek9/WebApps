#!/usr/bin/env node
/**
 * Tests des extensions du moteur (textures, images voisines, masques, débordement, audio par piste, transitions
 * entre clips voisins, points d'extension de l'interface, sélecteur H.264). Page : moteur-page.js.
 * Sous Windows, Edge est lancé avec ANGLE Direct3D 11 (--angle pour changer) : les LUT 33³ doivent y compiler.
 *
 *   node tests/editor/moteur.mjs [--port 8930] [--only textures,audio] [--angle d3d11] [--browser <chemin>] [--shots <dossier>] [--headed]
 */
import { main, arg } from './harness.mjs';

const angle = arg('angle', process.platform === 'win32' ? 'd3d11' : '');
main({ name: 'moteur', port: 8930, browserArgs: angle && !process.argv.includes('--angle') ? [`--use-angle=${angle}`] : [] }, async (s) => {
  await s.open('#video-editor');
  const run = (phase) => s.cdp.eval(`import('${s.base}tests/editor/moteur-page.js').then((m) => m.${phase}())`, 300000);
  for (const [phase, title] of [['textures', 'Textures'], ['voisines', 'Images voisines'], ['masques', 'Masques'], ['debordement', 'Débordement'],
    ['transitions', 'Transition entre clips voisins'], ['audio', 'Audio : automation, mixage par piste, latence'], ['interface', 'Points d’extension, inspecteur, comparaison'], ['divers', 'Divers']].filter(([p]) => !arg('only', '') || arg('only', '').split(',').includes(p))) {
    console.log(title);
    const t0 = performance.now();
    s.report(await run(phase));
    console.log(`  (${((performance.now() - t0) / 1000).toFixed(1)} s)`);
  }
  await s.shot('moteur');
});
