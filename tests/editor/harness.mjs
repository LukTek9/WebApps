/**
 * harness.mjs — Lanceur de tests commun du Montage vidéo (sans dépendance, Node ≥ 22 : WebSocket et fetch natifs).
 *
 * Serveur statique sur la racine du dépôt + Edge (ou Chrome) headless piloté par le protocole DevTools.
 * À la fin, ferme TOUT le navigateur lancé (Windows : arbre de processus puis processus restants de son profil)
 * et vérifie que le port de débogage est libéré : un lancement suivant sur le même port ne retombe pas sur un
 * vieil Edge.
 *
 *   import { suite } from './harness.mjs';
 *   const s = await suite({ name: 'mon module', port: 8790 });   // --port, --browser, --shots, --headed, --angle
 *   await s.open('#video-editor');
 *   s.report(await s.cdp.eval(`import('${s.base}tests/editor/ma-page.js').then((m) => m.run())`));
 *   await s.finish();                                            // erreurs console, fermeture, code de sortie
 */
import { createServer } from 'node:http';
import { readFile, mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { join, extname, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const arg = (name, def) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : def; };
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BROWSERS = [
  arg('browser', ''),
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean);
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json', '.wasm': 'application/wasm', '.mp4': 'video/mp4' };

export function serve(port) {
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
  return new Promise((ok, ko) => { server.once('error', ko); server.listen(port, '127.0.0.1', () => ok(server)); });
}

/** Client CDP minimal. */
export class Cdp {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.handlers = []; ws.onmessage = (m) => this.#msg(JSON.parse(m.data)); }
  static async connect(url) { const ws = new WebSocket(url); await new Promise((ok, ko) => { ws.onopen = ok; ws.onerror = ko; }); return new Cdp(ws); }
  #msg(m) {
    if (m.id && this.pending.has(m.id)) { const { ok, ko } = this.pending.get(m.id); this.pending.delete(m.id); m.error ? ko(new Error(m.error.message)) : ok(m.result); }
    else if (m.method) for (const h of this.handlers) h(m);
  }
  send(method, params = {}) { const id = ++this.id; this.ws.send(JSON.stringify({ id, method, params })); return new Promise((ok, ko) => this.pending.set(id, { ok, ko })); }
  on(fn) { this.handlers.push(fn); }
  async eval(expr, timeout = 180000) {
    let timer;
    const r = await Promise.race([
      this.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }),
      new Promise((_, ko) => { timer = setTimeout(() => ko(new Error(`délai dépassé : ${expr.slice(0, 60)}`)), timeout); }),
    ]).finally(() => clearTimeout(timer));
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }
}

/** Vrai si quelque chose répond en HTTP sur ce port local. */
async function answers(port) {
  try { await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(800) }); return true; } catch { return false; }
}

/** Ferme le navigateur lancé et tous ses processus (Windows : Edge survit à son lanceur), puis attend le port libre. */
export async function stopBrowser(browser, profile, dbgPort) {
  if (process.platform === 'win32') {
    if (browser.pid) spawnSync('taskkill', ['/pid', String(browser.pid), '/T', '/F'], { stdio: 'ignore' });
    const tag = profile.split(/[\\/]/).pop();
    spawnSync('powershell', ['-NoProfile', '-Command', `1..3 | % { Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe'" | ? { $_.CommandLine -like '*${tag}*' } | % { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Start-Sleep -Milliseconds 300 }`], { stdio: 'ignore' });
  } else browser.kill('SIGKILL');
  for (let i = 0; i < 50; i++) { if (!(await answers(dbgPort))) return true; await sleep(100); }
  return false;
}

/**
 * Prépare une suite : serveur + navigateur + onglet. Options : name, port (défaut), browserArgs[].
 * Ligne de commande : --port, --browser <chemin>, --shots <dossier>, --headed, --angle <d3d11|gl|swiftshader…>.
 */
export async function suite({ name = 'tests', port = 8780, browserArgs = [] } = {}) {
  const PORT = Number(arg('port', port));
  const dbgPort = PORT + 1000;
  const SHOTS = arg('shots', '');
  const exe = BROWSERS.find((b) => existsSync(b));
  if (!exe) throw new Error('Edge/Chrome introuvable (--browser <chemin>).');
  for (const p of [PORT, dbgPort]) if (await answers(p)) throw new Error(`Port ${p} déjà occupé : choisissez --port.`);
  const server = await serve(PORT);
  const profile = await mkdtemp(join(tmpdir(), 'vedit-test-'));
  const angle = arg('angle', '');
  const browser = spawn(exe, [
    ...(process.argv.includes('--headed') ? [] : ['--headless=new']), `--remote-debugging-port=${dbgPort}`, `--user-data-dir=${profile}`,
    '--window-size=1600,1000', '--autoplay-policy=no-user-gesture-required', '--no-first-run', '--no-default-browser-check',
    ...(angle ? [`--use-angle=${angle}`] : []), ...browserArgs, 'about:blank',
  ], { stdio: 'ignore' });
  const failures = [], errors = [];
  const s = { name, PORT, base: `http://127.0.0.1:${PORT}/`, failures, errors, browser, profile, t0: performance.now() };
  let closed = false;
  s.close = async () => {
    if (closed) return;
    closed = true;
    try { s.cdp?.ws.close(); } catch { /* déjà fermé */ }
    const freed = await stopBrowser(browser, profile, dbgPort);
    server.close();
    await sleep(300);
    await rm(profile, { recursive: true, force: true }).catch(() => {});
    if (!freed) { console.log(` ÉCHEC  port de débogage ${dbgPort} libéré`); failures.push('port'); }
  };
  try {
    let target = null;
    for (let i = 0; i < 100 && !target; i++) {
      try { target = (await (await fetch(`http://127.0.0.1:${dbgPort}/json/list`)).json()).find((t) => t.type === 'page'); } catch { /* démarrage */ }
      if (!target) await sleep(150);
    }
    if (!target) throw new Error('Le navigateur ne répond pas au protocole DevTools.');
    const cdp = s.cdp = await Cdp.connect(target.webSocketDebuggerUrl);
    cdp.on((m) => {
      if (m.method === 'Runtime.exceptionThrown') errors.push(`exception : ${m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text}`);
      if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(`console.error : ${m.params.args.map((a) => a.value ?? a.description).join(' ')}`);
      if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') errors.push(`log : ${m.params.entry.text} ${m.params.entry.url || ''}`);
    });
    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');
    await cdp.send('Page.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false });
  } catch (err) { await s.close(); throw err; }

  /** Attend que l'éditeur soit monté. */
  s.ready = async () => {
    for (let i = 0; i < 200; i++) { if (await s.cdp.eval('!!document.querySelector(".vedit")?.editor').catch(() => false)) return; await sleep(100); }
    throw new Error('L’outil ne s’est pas monté.');
  };
  /** Ouvre une page du site (chemin ou #ancre) et attend l'éditeur si l'ancre est #video-editor. */
  s.open = async (path = '#video-editor') => {
    await s.cdp.send('Page.navigate', { url: `${s.base}${path}` });
    if (path.includes('video-editor')) await s.ready();
  };
  s.shot = async (file) => {
    if (!SHOTS) return;
    await mkdir(SHOTS, { recursive: true });
    const { data } = await s.cdp.send('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(SHOTS, `${file}.png`), Buffer.from(data, 'base64'));
  };
  s.report = (results) => {
    for (const r of results) {
      console.log(`${r.ok ? '  ok ' : ' ÉCHEC'}  ${r.name}${r.info ? ` — ${r.info}` : ''}`);
      if (!r.ok) failures.push(r.name);
    }
  };
  /** Vérifie la console, ferme tout, affiche le bilan et quitte (code 1 si échec). */
  s.finish = async ({ ignore = /favicon|ERR_INTERNET_DISCONNECTED|net::ERR_NAME_NOT_RESOLVED/, success = 'Tous les tests passent.' } = {}) => {
    const filtered = errors.filter((e) => !ignore.test(e));
    console.log(`${filtered.length ? ' ÉCHEC' : '  ok '}  aucune erreur console${filtered.length ? ` — ${filtered.length} :\n    ${filtered.join('\n    ')}` : ''}`);
    if (filtered.length) failures.push('console');
    await s.close();
    console.log(`Durée : ${((performance.now() - s.t0) / 1000).toFixed(1)} s (indicatif, machine de test).`);
    console.log(failures.length ? `\n${failures.length} échec(s).` : `\n${success}`);
    process.exit(failures.length ? 1 : 0);
  };
  return s;
}

/** Point d'entrée : exécute fn(s) puis finish ; ferme le navigateur même en cas d'erreur. */
export async function main(opts, fn) {
  let s = null;
  try {
    s = await suite(opts);
    await fn(s);
    await s.finish(opts.finish);
  } catch (err) {
    console.error(err);
    await s?.close();
    process.exit(2);
  }
}
