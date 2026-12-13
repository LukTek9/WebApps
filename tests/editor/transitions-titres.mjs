#!/usr/bin/env node
/**
 * Tests du module transitions-titres (Edge/Chrome headless, sans dépendance, Node ≥ 22).
 * Même mécanique que run.mjs : serveur statique, protocole DevTools, scénarios dans la page
 * (tests/editor/transitions-titres.page.js), rechargement puis vérification de la reprise.
 *
 *   node tests/editor/transitions-titres.mjs [--port 8783] [--browser <chemin>] [--shots <dossier>] [--headed]
 */
import { createServer } from 'node:http';
import { readFile, mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join, extname, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const arg = (name, def) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : def; };
const PORT = Number(arg('port', 8783));
const SHOTS = arg('shots', '');
const BROWSERS = [
  arg('browser', ''),
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean);
// Police de test : une police système TrueType (aucun téléchargement).
const FONTS = ['C:/Windows/Fonts/arial.ttf', '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', '/Library/Fonts/Arial.ttf', '/System/Library/Fonts/Supplemental/Arial.ttf'];
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json' };

function serve() {
  const server = createServer(async (req, res) => {
    try {
      let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      if (p.endsWith('/')) p += 'index.html';
      const file = resolve(ROOT, `.${p}`);
      if (!file.startsWith(ROOT)) { res.writeHead(403).end(); return; }
      res.writeHead(200, { 'content-type': MIME[extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' }).end(await readFile(file));
    } catch { res.writeHead(404).end('introuvable'); }
  });
  return new Promise((ok, ko) => { server.once('error', ko); server.listen(PORT, '127.0.0.1', () => ok(server)); });
}

class Cdp {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.handlers = []; ws.onmessage = (m) => this.#msg(JSON.parse(m.data)); }
  static async connect(url) { const ws = new WebSocket(url); await new Promise((ok, ko) => { ws.onopen = ok; ws.onerror = ko; }); return new Cdp(ws); }
  #msg(m) {
    if (m.id && this.pending.has(m.id)) { const { ok, ko } = this.pending.get(m.id); this.pending.delete(m.id); m.error ? ko(new Error(m.error.message)) : ok(m.result); }
    else if (m.method) for (const h of this.handlers) h(m);
  }
  send(method, params = {}) { const id = ++this.id; this.ws.send(JSON.stringify({ id, method, params })); return new Promise((ok, ko) => this.pending.set(id, { ok, ko })); }
  on(fn) { this.handlers.push(fn); }
  async eval(expr, timeout = 300000) {
    const r = await Promise.race([
      this.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }),
      new Promise((_, ko) => setTimeout(() => ko(new Error(`délai dépassé : ${expr.slice(0, 60)}`)), timeout)),
    ]);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const exe = BROWSERS.find((b) => existsSync(b));
  if (!exe) throw new Error('Edge/Chrome introuvable (--browser <chemin>).');
  const fontFile = FONTS.find((f) => existsSync(f));
  if (!fontFile) throw new Error('Aucune police TrueType système trouvée pour le test d’import.');
  const fontB64 = (await readFile(fontFile)).toString('base64');
  const server = await serve();
  const profile = await mkdtemp(join(tmpdir(), 'vedit-tt-'));
  const dbgPort = PORT + 1000;
  const browser = spawn(exe, [
    ...(process.argv.includes('--headed') ? [] : ['--headless=new']), `--remote-debugging-port=${dbgPort}`, `--user-data-dir=${profile}`,
    '--window-size=1600,1000', '--no-first-run', '--no-default-browser-check', 'about:blank',
  ], { stdio: 'ignore' });
  const failures = [], errors = [];
  try {
    let target = null;
    for (let i = 0; i < 300 && !target; i++) {
      try { target = (await (await fetch(`http://127.0.0.1:${dbgPort}/json/list`)).json()).find((t) => t.type === 'page'); } catch { /* démarrage */ }
      if (!target) await sleep(150);
    }
    if (!target) throw new Error('Le navigateur ne répond pas au protocole DevTools.');
    const cdp = await Cdp.connect(target.webSocketDebuggerUrl);
    cdp.on((m) => {
      if (m.method === 'Runtime.exceptionThrown') errors.push(`exception : ${m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text}`);
      if (m.method === 'Runtime.consoleAPICalled' && (m.params.type === 'error' || m.params.type === 'warning')) errors.push(`console.${m.params.type} : ${m.params.args.map((a) => a.value ?? a.description).join(' ')}`);
      if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') errors.push(`log : ${m.params.entry.text} ${m.params.entry.url || ''}`);
    });
    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');
    await cdp.send('Page.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false });
    const base = `http://127.0.0.1:${PORT}/`;
    const ready = async () => {
      for (let i = 0; i < 200; i++) { if (await cdp.eval('!!document.querySelector(".vedit")?.editor').catch(() => false)) return; await sleep(100); }
      throw new Error('L’outil ne s’est pas monté.');
    };
    const report = (results) => {
      for (const r of results) {
        console.log(`${r.ok ? '  ok ' : ' ÉCHEC'}  ${r.name}${r.info ? ` — ${r.info}` : ''}`);
        if (!r.ok) failures.push(r.name);
      }
    };
    const page = `import('${base}tests/editor/transitions-titres.page.js')`;
    await cdp.send('Page.navigate', { url: `${base}#video-editor` });
    await ready();
    console.log('Phase 1 : transitions, titres, générateurs, sous-titres, polices');
    report(await cdp.eval(`${page}.then((m) => m.phase1(${JSON.stringify(fontB64)}))`));
    await cdp.send('Page.reload', { ignoreCache: true });
    await sleep(500);
    await ready();
    console.log('Phase 2 : reprise après rechargement');
    report(await cdp.eval(`${page}.then((m) => m.phase2())`));
    if (SHOTS) { // après la reprise : les mises en scène modifient le projet
      await mkdir(SHOTS, { recursive: true });
      await cdp.eval(`window.scrollTo(0, document.querySelector('.vedit').getBoundingClientRect().top + scrollY - 8)`);
      for (const [name, setup] of Object.entries({
        'tt-titre': `${page}.then((m) => m.shot('title'))`,
        'tt-transition': `${page}.then((m) => m.shot('transition'))`,
        'tt-soustitres': `${page}.then((m) => m.shot('subtitles'))`,
      })) {
        await cdp.eval(setup);
        await sleep(400);
        const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
        await writeFile(join(SHOTS, `${name}.png`), Buffer.from(data, 'base64'));
      }
    }
    const filtered = errors.filter((e) => !/favicon|ERR_INTERNET_DISCONNECTED|net::ERR_NAME_NOT_RESOLVED|Annulé :|Rétabli :/.test(e));
    console.log(`${filtered.length ? ' ÉCHEC' : '  ok '}  aucune erreur console${filtered.length ? ` — ${filtered.length} :\n    ${filtered.join('\n    ')}` : ''}`);
    if (filtered.length) failures.push('console');
    cdp.ws.close();
  } finally {
    // Windows : tuer l'arbre de processus (Edge garde des enfants qui tiennent le port de débogage).
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(browser.pid), '/T', '/F'], { stdio: 'ignore' }); else browser.kill();
    server.close();
    await sleep(500);
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }
  console.log(failures.length ? `\n${failures.length} échec(s).` : '\nTous les tests passent.');
  process.exit(failures.length ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(2); });
