#!/usr/bin/env node
/**
 * Tests du module audio du Montage vidéo (sans dépendance) :
 *   node tests/editor/audio.mjs [--port 8784] [--firefox] [--browser <chemin>] [--shots <dossier>] [--headed]
 * Edge/Chrome headless par harness.mjs, Firefox par browser.mjs (WebDriver BiDi). Scénarios dans audio-page.js
 * (exécutés dans la page, analyse des échantillons rendus hors ligne) ; micro factice du navigateur pour la voix off.
 */
import { writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { main, serve, arg, sleep } from './harness.mjs';
import { launch } from './browser.mjs';

const PORT = Number(arg('port', 8784));
const SHOTS = arg('shots', '');

/** Scénarios communs ; page = { eval, reload, screenshot }, report(résultats). */
async function scenarios(page, base, report) {
  const ready = async () => { for (let i = 0; i < 200; i++) { if (await page.eval('!!document.querySelector(".vedit")?.editor').catch(() => false)) return; await sleep(100); } throw new Error('L’outil ne s’est pas monté.'); };
  await ready();
  console.log('Module audio : fonctions');
  report(await page.eval(`import('${base}tests/editor/audio-page.js').then((m) => m.run1())`, 600000));
  if (SHOTS) { await mkdir(SHOTS, { recursive: true }); await writeFile(join(SHOTS, 'audio-mixage.png'), await page.screenshot()); }
  await page.reload();
  await sleep(500); await ready(); await sleep(800);
  console.log('Module audio : reprise après rechargement');
  report(await page.eval(`import('${base}tests/editor/audio-page.js').then((m) => m.run2())`));
}

if (process.argv.includes('--firefox')) {
  const failures = [];
  const report = (rs) => { for (const r of rs) { console.log(`${r.ok ? '  ok ' : ' ÉCHEC'}  ${r.name}${r.info ? ` — ${r.info}` : ''}`); if (!r.ok) failures.push(r.name); } };
  const server = await serve(PORT);
  let page = null, code = 2;
  try {
    page = await launch({ kind: 'firefox', port: PORT + 1000, exe: arg('browser', ''), headed: process.argv.includes('--headed') });
    const base = `http://127.0.0.1:${PORT}/`;
    await page.navigate(`${base}#video-editor`);
    await scenarios(page, base, report);
    const errs = page.errors.filter((e) => !/favicon|ERR_INTERNET_DISCONNECTED|NS_ERROR_UNKNOWN_HOST/.test(e));
    console.log(`${errs.length ? ' ÉCHEC' : '  ok '}  aucune erreur console${errs.length ? ` — ${errs.length} :\n    ${errs.join('\n    ')}` : ''}`);
    if (errs.length) failures.push('console');
    console.log(failures.length ? `\n${failures.length} échec(s) (Firefox).` : '\nTous les tests audio passent (Firefox).');
    code = failures.length ? 1 : 0;
  } catch (err) { console.error(err); } finally { await page?.close(); server.close(); }
  process.exit(code);
} else {
  main({ name: 'audio', port: PORT, browserArgs: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'], finish: { success: 'Tous les tests audio passent.' } }, async (s) => {
    await s.cdp.send('Page.navigate', { url: `${s.base}#video-editor` });
    await scenarios({ eval: (e, t) => s.cdp.eval(e, t), reload: () => s.cdp.send('Page.reload', { ignoreCache: true }), screenshot: async () => Buffer.from((await s.cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64') }, s.base, s.report);
  });
}
