#!/usr/bin/env node
/**
 * Tests du module transitions-titres (Edge/Chrome headless, sans dépendance, Node ≥ 22), lanceur commun harness.mjs :
 * scénarios dans la page (tests/editor/transitions-titres.page.js), rechargement puis vérification de la reprise.
 *
 *   node tests/editor/transitions-titres.mjs [--port 8783] [--browser <chemin>] [--shots <dossier>] [--headed]
 */
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { main, sleep, arg } from './harness.mjs';

// Police de test : une police système TrueType (aucun téléchargement).
const FONTS = ['C:/Windows/Fonts/arial.ttf', '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', '/Library/Fonts/Arial.ttf', '/System/Library/Fonts/Supplemental/Arial.ttf'];

main({ name: 'transitions-titres', port: 8783, finish: { ignore: /favicon|ERR_INTERNET_DISCONNECTED|net::ERR_NAME_NOT_RESOLVED|Annulé :|Rétabli :/ } }, async (s) => {
  const fontFile = FONTS.find((f) => existsSync(f));
  if (!fontFile) throw new Error('Aucune police TrueType système trouvée pour le test d’import.');
  const fontB64 = (await readFile(fontFile)).toString('base64');
  const page = `import('${s.base}tests/editor/transitions-titres.page.js')`;
  await s.open('#video-editor');
  console.log('Phase 1 : transitions, fondu enchaîné, poignées, titres, générateurs, sous-titres, polices');
  s.report(await s.cdp.eval(`${page}.then((m) => m.phase1(${JSON.stringify(fontB64)}))`));
  await s.cdp.send('Page.reload', { ignoreCache: true });
  await sleep(500);
  await s.ready();
  console.log('Phase 2 : reprise après rechargement');
  s.report(await s.cdp.eval(`${page}.then((m) => m.phase2())`));
  // Captures après la reprise : les mises en scène modifient le projet.
  if (!arg('shots', '')) return;
  await s.cdp.eval(`window.scrollTo(0, document.querySelector('.vedit').getBoundingClientRect().top + scrollY - 8)`);
  for (const kind of ['title', 'transition', 'cross', 'subtitles']) {
    await s.cdp.eval(`${page}.then((m) => m.shot('${kind}'))`);
    await sleep(400);
    await s.shot(`tt-${kind}`);
  }
});
