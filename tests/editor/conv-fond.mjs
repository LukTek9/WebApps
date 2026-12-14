#!/usr/bin/env node
/**
 * Tests du message de lenteur (hauteur stable de l'aperçu) et des conversions H.265 en arrière-plan
 * (file d'attente, annulation, fin, reprise après rechargement) — lanceur commun harness.mjs.
 * Télécharge le vrai décodeur H.265 (jsDelivr, figé + SHA-256) la première fois.
 *
 *   node tests/editor/conv-fond.mjs [--port 8794] [--browser <chemin>] [--shots <dossier>] [--headed]
 */
import { main, sleep } from './harness.mjs';

main({ name: 'conversions en arrière-plan', port: 8794 }, async (s) => {
  const page = `import('${s.base}tests/editor/conv-fond-page.js')`;
  await s.open('#video-editor');
  console.log('Message « La machine ne suit pas »');
  for (const [w, h] of [[800, 700], [1000, 800], [1280, 900], [1600, 1000], [1920, 1080]]) {
    await s.cdp.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
    await sleep(400);
    s.report(await s.cdp.eval(`${page}.then((m) => m.slowMessage())`));
  }
  await s.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false });
  console.log('Conversions H.265 en arrière-plan');
  s.report(await s.cdp.eval(`${page}.then((m) => m.background())`, 600000));
  await s.shot('conv-fond');
  await s.cdp.send('Page.reload', { ignoreCache: true });
  await sleep(500);
  await s.ready();
  console.log('Reprise après rechargement pendant une conversion');
  s.report(await s.cdp.eval(`${page}.then((m) => m.resume())`, 600000));
});
