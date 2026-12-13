#!/usr/bin/env node
/**
 * Tests automatiques du Montage vidéo — sans dépendance (Node ≥ 22 : WebSocket natif).
 * Lance un serveur statique sur la racine du dépôt, ouvre Edge (ou Chrome) en headless via le protocole
 * DevTools (ou Firefox par WebDriver BiDi avec --firefox), exécute tests/editor/page-tests.js dans la page, recharge, vérifie la reprise du projet.
 *
 *   node tests/editor/run.mjs [--port 8780] [--firefox] [--browser <chemin>] [--shots <dossier>] [--headed]
 */
import { createServer } from 'node:http';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join, extname, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch } from './browser.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const arg = (name, def) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : def; };
const PORT = Number(arg('port', 8780));
const SHOTS = arg('shots', '');
const FIREFOX = process.argv.includes('--firefox');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json' };

function serve() {
  const server = createServer(async (req, res) => {
    try {
      let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      if (p.endsWith('/')) p += 'index.html';
      const file = resolve(ROOT, `.${p}`);
      if (!file.startsWith(ROOT)) { res.writeHead(403).end(); return; }
      const body = await readFile(file);
      res.writeHead(200, { 'content-type': MIME[extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' }).end(body);
    } catch { res.writeHead(404).end('introuvable'); }
  });
  return new Promise((ok, ko) => { server.once('error', ko); server.listen(PORT, '127.0.0.1', () => ok(server)); });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const server = await serve();
  const failures = [];
  const page = await launch({ kind: FIREFOX ? 'firefox' : 'edge', port: PORT + 1000, exe: arg('browser', ''), headed: process.argv.includes('--headed') }).catch((e) => { server.close(); throw e; });
  const errors = page.errors;
  console.log(`Navigateur : ${page.name}`);
  try {
    const base = `http://127.0.0.1:${PORT}/`;
    const ready = async () => {
      for (let i = 0; i < 200; i++) { if (await page.eval('!!document.querySelector(".vedit")?.editor').catch(() => false)) return; await sleep(100); }
      throw new Error('L’outil ne s’est pas monté.');
    };
    const shot = async (name) => {
      if (!SHOTS) return;
      await mkdir(SHOTS, { recursive: true });
      await writeFile(join(SHOTS, `${name}.png`), await page.screenshot());
    };
    const report = (results) => {
      for (const r of results) {
        console.log(`${r.ok ? '  ok ' : ' ÉCHEC'}  ${r.name}${r.info ? ` — ${r.info}` : ''}`);
        if (!r.ok) failures.push(r.name);
      }
    };

    // Phase 0 : l'accueil ne charge rien de l'éditeur (import dynamique à l'ouverture de l'outil).
    console.log('Phase 0 : chargement paresseux');
    await page.navigate(base);
    for (let i = 0; i < 100 && !(await page.eval('document.readyState === "complete" && !!navigator.serviceWorker?.controller').catch(() => false)); i++) await sleep(100);
    await sleep(500);
    const homeEditorFiles = await page.eval(`performance.getEntriesByType('resource').filter((r) => /\\/editor\\/|editor\\.css/.test(r.name)).map((r) => r.name)`);
    report([{ name: 'accueil sans fichier de l’éditeur (hors editor.css importé par theme.css)', ok: homeEditorFiles.every((n) => n.endsWith('editor.css')), info: homeEditorFiles.join(', ') }]);

    // Phase 1 : ouverture, import, montage, effets, export.
    await page.navigate(`${base}#video-editor`);
    await ready();
    report([{ name: 'fichiers de l’éditeur mis en cache par le service worker', ok: await page.eval(`(async () => { await new Promise((r) => setTimeout(r, 800)); for (const k of await caches.keys()) { const c = await caches.open(k); if (await c.match('${base}js/tools/video/editor/index.js') && await c.match('${base}js/tools/video/editor/modules/simple-title/index.js')) return true; } return false; })()`) }]);
    console.log('Phase 1 : ouverture et montage');
    report(await page.eval(`import('${base}tests/editor/page-tests.js').then((m) => m.phase1())`));
    await page.eval(`window.scrollTo(0, document.querySelector('.vedit').getBoundingClientRect().top + scrollY - 8)`);
    await shot('montage');

    // Phase 2 : rechargement → reprise automatique du projet (IndexedDB + OPFS).
    await page.reload();
    await sleep(500);
    await ready();
    console.log('Phase 2 : reprise après rechargement');
    report(await page.eval(`import('${base}tests/editor/page-tests.js').then((m) => m.phase2())`));

    const filtered = errors.filter((e) => !/favicon|ERR_INTERNET_DISCONNECTED|net::ERR_NAME_NOT_RESOLVED/.test(e));
    console.log(`${filtered.length ? ' ÉCHEC' : '  ok '}  aucune erreur console${filtered.length ? ` — ${filtered.length} :\n    ${filtered.join('\n    ')}` : ''}`);
    if (filtered.length) failures.push('console');
  } finally {
    await page.close();
    server.close();
  }
  console.log(failures.length ? `\n${failures.length} échec(s).` : '\nTous les tests passent.');
  process.exit(failures.length ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(2); });
