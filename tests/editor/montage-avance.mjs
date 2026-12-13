#!/usr/bin/env node
/**
 * Tests automatiques du module « montage-avance » (Edge/Chrome headless, aucune dépendance, Node ≥ 22).
 * Phase 1 : chaque fonction (montage-avance.page.js), phase 2 : reprise après rechargement, puis console propre.
 *
 *   node tests/editor/montage-avance.mjs [--port 8785] [--browser <chemin>] [--shots <dossier>] [--headed]
 */
import { createServer } from 'node:http';
import { readFile, mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { join, extname, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const arg = (name, def) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : def; };
const PORT = Number(arg('port', 8785));
const SHOTS = arg('shots', '');
const BROWSERS = [arg('browser', ''), 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/usr/bin/chromium'].filter(Boolean);
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const serve = () => new Promise((ok, ko) => {
  const server = createServer(async (req, res) => {
    try {
      let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      if (p.endsWith('/')) p += 'index.html';
      const file = resolve(ROOT, `.${p}`);
      if (!file.startsWith(ROOT)) { res.writeHead(403).end(); return; }
      res.writeHead(200, { 'content-type': MIME[extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' }).end(await readFile(file));
    } catch { res.writeHead(404).end('introuvable'); }
  });
  server.once('error', ko);
  server.listen(PORT, '127.0.0.1', () => ok(server));
});

class Cdp {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.handlers = []; ws.onmessage = (m) => this.#msg(JSON.parse(m.data)); }
  static async connect(url) { const ws = new WebSocket(url); await new Promise((ok, ko) => { ws.onopen = ok; ws.onerror = ko; }); return new Cdp(ws); }
  #msg(m) {
    if (m.id && this.pending.has(m.id)) { const { ok, ko } = this.pending.get(m.id); this.pending.delete(m.id); m.error ? ko(new Error(m.error.message)) : ok(m.result); }
    else if (m.method) for (const h of this.handlers) h(m);
  }
  send(method, params = {}) { const id = ++this.id; this.ws.send(JSON.stringify({ id, method, params })); return new Promise((ok, ko) => this.pending.set(id, { ok, ko })); }
  on(fn) { this.handlers.push(fn); }
  async eval(expr, timeout = 240000) {
    const r = await Promise.race([this.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }),
      new Promise((_, ko) => setTimeout(() => ko(new Error(`délai dépassé : ${expr.slice(0, 60)}`)), timeout))]);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }
}

async function main() {
  const exe = BROWSERS.find((b) => existsSync(b));
  if (!exe) throw new Error('Edge/Chrome introuvable (--browser <chemin>).');
  const server = await serve();
  const profile = await mkdtemp(join(tmpdir(), 'vedit-ma-'));
  const browser = spawn(exe, [...(process.argv.includes('--headed') ? [] : ['--headless=new']), `--remote-debugging-port=${PORT + 1000}`, `--user-data-dir=${profile}`,
    '--window-size=1600,1000', '--autoplay-policy=no-user-gesture-required', '--no-first-run', '--no-default-browser-check', 'about:blank'], { stdio: 'ignore' });
  const failures = [], errors = [];
  try {
    let target = null;
    for (let i = 0; i < 400 && !target; i++) {
      try { target = (await (await fetch(`http://127.0.0.1:${PORT + 1000}/json/list`)).json()).find((t) => t.type === 'page'); } catch { /* démarrage */ }
      if (!target) await sleep(150);
    }
    if (!target) throw new Error('Le navigateur ne répond pas au protocole DevTools.');
    const cdp = await Cdp.connect(target.webSocketDebuggerUrl);
    cdp.on((m) => {
      if (m.method === 'Runtime.exceptionThrown') errors.push(`exception : ${m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text}`);
      if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(`console.error : ${m.params.args.map((a) => a.value ?? a.description).join(' ')}`);
      if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') errors.push(`log : ${m.params.entry.text} ${m.params.entry.url || ''}`);
    });
    await cdp.send('Runtime.enable'); await cdp.send('Log.enable'); await cdp.send('Page.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false });
    const base = `http://127.0.0.1:${PORT}/`;
    const ready = async () => {
      for (let i = 0; i < 200; i++) { if (await cdp.eval('!!document.querySelector(".vedit")?.editor').catch(() => false)) return; await sleep(100); }
      throw new Error('L’outil ne s’est pas monté.');
    };
    const shot = async (name, prep) => {
      if (!SHOTS) return;
      if (prep) await cdp.eval(prep);
      await sleep(400);
      await mkdir(SHOTS, { recursive: true });
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
      await writeFile(join(SHOTS, `${name}.png`), Buffer.from(data, 'base64'));
    };
    const report = (results) => {
      for (const r of results) { console.log(`${r.ok ? '  ok ' : ' ÉCHEC'}  ${r.name}${r.info ? ` — ${r.info}` : ''}`); if (!r.ok) failures.push(r.name); }
    };
    const page = `import('${base}tests/editor/montage-avance.page.js')`;
    await cdp.send('Page.navigate', { url: `${base}#video-editor` });
    await ready();
    console.log('Phase 1 : fonctions du module');
    report(await cdp.eval(`${page}.then((m) => m.phase1())`));
    await cdp.eval(`window.scrollTo(0, document.querySelector('.vedit').getBoundingClientRect().top + scrollY - 8)`);
    await shot('montage-avance-timeline', `${page}.then((m) => m.showcase('montage'))`);
    await shot('montage-avance-multicam', `${page}.then((m) => m.showcase('multicam'))`);
    await shot('montage-avance-courbes', `${page}.then((m) => m.showcase('curves'))`);
    await cdp.eval(`${page}.then((m) => m.prepareReload())`);

    await cdp.send('Page.reload', { ignoreCache: true });
    await sleep(500);
    await ready();
    console.log('Phase 2 : reprise après rechargement');
    report(await cdp.eval(`${page}.then((m) => m.phase2())`));

    const filtered = errors.filter((e) => !/favicon|ERR_INTERNET_DISCONNECTED|net::ERR_NAME_NOT_RESOLVED/.test(e));
    console.log(`${filtered.length ? ' ÉCHEC' : '  ok '}  aucune erreur console${filtered.length ? ` — ${filtered.length} :\n    ${filtered.join('\n    ')}` : ''}`);
    if (filtered.length) failures.push('console');
    cdp.ws.close();
  } finally {
    browser.kill();
    // Sous Windows, Edge survit à son lanceur : on arrête tous les processus de CE profil (port DevTools libéré).
    if (process.platform === 'win32') spawnSync('powershell', ['-NoProfile', '-Command', `1..3 | % { Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | ? { $_.CommandLine -like '*${profile.split(/[\\/]/).pop()}*' } | % { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Start-Sleep -Milliseconds 400 }`], { stdio: 'ignore' });
    server.close();
    await sleep(500);
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }
  console.log(failures.length ? `\n${failures.length} échec(s).` : '\nTous les tests passent.');
  process.exit(failures.length ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(2); });
