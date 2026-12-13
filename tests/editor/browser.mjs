/**
 * browser.mjs — Pilote de navigateur headless pour les tests, sans dépendance (Node ≥ 22 : WebSocket natif).
 * Edge/Chrome par le protocole DevTools (CDP), Firefox par WebDriver BiDi (Firefox n'expose plus CDP).
 * Interface commune : eval(expr) → valeur JSON, navigate(url), reload(), screenshot() → Buffer, errors[], close().
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const EDGE = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'];
const FIREFOX = ['C:/Program Files/Mozilla Firefox/firefox.exe', 'C:/Program Files (x86)/Mozilla Firefox/firefox.exe', '/usr/bin/firefox', '/Applications/Firefox.app/Contents/MacOS/firefox'];

/** Client JSON sur WebSocket : commandes numérotées (id) + événements. */
class Rpc {
  constructor(ws, isError) { this.ws = ws; this.id = 0; this.pending = new Map(); this.handlers = []; this.isError = isError; ws.onmessage = (m) => this.#msg(JSON.parse(m.data)); }
  static async connect(url, isError) { const ws = new WebSocket(url); await new Promise((ok, ko) => { ws.onopen = ok; ws.onerror = ko; }); return new Rpc(ws, isError); }
  #msg(m) {
    if (m.id && this.pending.has(m.id)) { const { ok, ko } = this.pending.get(m.id); this.pending.delete(m.id); const e = this.isError(m); e ? ko(new Error(e)) : ok(m.result); }
    else if (m.method) for (const h of this.handlers) h(m);
  }
  send(method, params = {}) { const id = ++this.id; this.ws.send(JSON.stringify({ id, method, params })); return new Promise((ok, ko) => this.pending.set(id, { ok, ko })); }
  on(fn) { this.handlers.push(fn); }
}

const race = (p, timeout, what) => Promise.race([p, new Promise((_, ko) => setTimeout(() => ko(new Error(`délai dépassé : ${what.slice(0, 60)}`)), timeout))]);

/** Arrête le navigateur lancé et tous ses processus (Edge et Firefox survivent parfois à leur lanceur sous Windows). */
function killTree(proc, profile, image) {
  if (process.platform !== 'win32') { proc.kill(); return; }
  spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
  spawnSync('powershell', ['-NoProfile', '-Command', `1..3 | % { Get-CimInstance Win32_Process -Filter "Name='${image}'" | ? { $_.CommandLine -like '*${profile.split(/[\\/]/).pop()}*' } | % { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Start-Sleep -Milliseconds 400 }`], { stdio: 'ignore' });
}

async function edge({ exe, port, headed }) {
  const profile = await mkdtemp(join(tmpdir(), 'vedit-edge-'));
  const proc = spawn(exe, [...(headed ? [] : ['--headless=new']), `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
    '--window-size=1600,1000', '--autoplay-policy=no-user-gesture-required', '--no-first-run', '--no-default-browser-check', 'about:blank'], { stdio: 'ignore' });
  let target = null;
  for (let i = 0; i < 400 && !target; i++) {
    try { target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === 'page'); } catch { /* démarrage */ }
    if (!target) await sleep(150);
  }
  if (!target) { killTree(proc, profile, 'msedge.exe'); throw new Error('Le navigateur ne répond pas au protocole DevTools.'); }
  const cdp = await Rpc.connect(target.webSocketDebuggerUrl, (m) => m.error?.message);
  const errors = [];
  cdp.on((m) => {
    if (m.method === 'Runtime.exceptionThrown') errors.push(`exception : ${m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text}`);
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(`console.error : ${m.params.args.map((a) => a.value ?? a.description).join(' ')}`);
    if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') errors.push(`log : ${m.params.entry.text} ${m.params.entry.url || ''}`);
  });
  await cdp.send('Runtime.enable'); await cdp.send('Log.enable'); await cdp.send('Page.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false });
  return {
    name: 'Edge/Chrome', errors,
    async eval(expr, timeout = 180000) {
      const r = await race(cdp.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }), timeout, expr);
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    },
    navigate: (url) => cdp.send('Page.navigate', { url }),
    reload: () => cdp.send('Page.reload', { ignoreCache: true }),
    screenshot: async () => Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'),
    async close() { cdp.ws.close(); killTree(proc, profile, 'msedge.exe'); await sleep(500); await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(() => {}); },
  };
}

/** Préférences du profil Firefox de test : pas d'écran d'accueil, lecture automatique, pas de télémétrie. */
const FIREFOX_PREFS = {
  'browser.shell.checkDefaultBrowser': false, 'browser.startup.homepage_override.mstone': 'ignore', 'browser.aboutwelcome.enabled': false,
  'datareporting.policy.dataSubmissionEnabled': false, 'toolkit.telemetry.reportingpolicy.firstRun': false, 'app.update.disabledForTesting': true,
  'media.autoplay.default': 0, 'media.autoplay.blocking_policy': 0, 'browser.tabs.warnOnClose': false, 'remote.prefs.recommended': true,
  // Micro factice sans invite (équivalent de --use-fake-device-for-media-stream / --use-fake-ui-for-media-stream).
  'media.navigator.streams.fake': true, 'media.navigator.permission.disabled': true,
};

async function firefox({ exe, port, headed }) {
  const profile = await mkdtemp(join(tmpdir(), 'vedit-firefox-'));
  await writeFile(join(profile, 'user.js'), Object.entries(FIREFOX_PREFS).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`).join('\n'));
  const proc = spawn(exe, [...(headed ? [] : ['-headless']), '-no-remote', '-profile', profile, '--remote-debugging-port', String(port), '-width', '1600', '-height', '1000', 'about:blank'], { stdio: 'ignore' });
  let bidi = null;
  for (let i = 0; i < 200 && !bidi; i++) {
    try { bidi = await Rpc.connect(`ws://127.0.0.1:${port}/session`, (m) => (m.type === 'error' ? `${m.error} : ${m.message}` : '')); } catch { await sleep(150); }
  }
  if (!bidi) { killTree(proc, profile, 'firefox.exe'); throw new Error('Firefox ne répond pas à WebDriver BiDi.'); }
  await bidi.send('session.new', { capabilities: {} });
  const context = (await bidi.send('browsingContext.getTree', {})).contexts[0].context;
  const errors = [];
  bidi.on((m) => {
    if (m.method !== 'log.entryAdded' || m.params.level !== 'error') return;
    const p = m.params;
    errors.push(`${p.type === 'javascript' ? 'exception' : 'console.error'} : ${p.text ?? (p.args || []).map((a) => a.value ?? a.type).join(' ')}${p.stackTrace?.callFrames?.[0] ? ` (${p.stackTrace.callFrames[0].url}:${p.stackTrace.callFrames[0].lineNumber})` : ''}`);
  });
  await bidi.send('session.subscribe', { events: ['log.entryAdded'] });
  await bidi.send('browsingContext.setViewport', { context, viewport: { width: 1600, height: 1000 } });
  return {
    name: 'Firefox', errors,
    async eval(expr, timeout = 180000) {
      // Valeur rendue en JSON côté page : BiDi sérialise sinon les objets dans son propre format.
      const r = await race(bidi.send('script.evaluate', { expression: `(async () => JSON.stringify(await (${expr})))()`, target: { context }, awaitPromise: true, resultOwnership: 'none' }), timeout, expr);
      if (r.type === 'exception') throw new Error(`${r.exceptionDetails.text}\n${(r.exceptionDetails.stackTrace?.callFrames || []).map((f) => `  at ${f.functionName} (${f.url}:${f.lineNumber})`).join('\n')}`);
      return r.result.value === undefined ? undefined : JSON.parse(r.result.value);
    },
    navigate: (url) => bidi.send('browsingContext.navigate', { context, url, wait: 'complete' }),
    reload: () => bidi.send('browsingContext.reload', { context, wait: 'complete' }), // ignoreCache non pris en charge (le serveur de test répond no-store)
    screenshot: async () => Buffer.from((await bidi.send('browsingContext.captureScreenshot', { context })).data, 'base64'),
    async close() {
      await race(bidi.send('session.end', {}), 3000, 'session.end').catch(() => {});
      bidi.ws.close(); killTree(proc, profile, 'firefox.exe'); await sleep(800); await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(() => {});
    },
  };
}

/**
 * Lance le navigateur demandé : kind 'edge' (Edge ou Chrome) ou 'firefox'.
 * @param opts { kind, port (débogage), exe?, headed? }
 */
export async function launch({ kind = 'edge', port, exe = '', headed = false }) {
  const found = [exe, ...(kind === 'firefox' ? FIREFOX : EDGE)].filter(Boolean).find((b) => existsSync(b));
  if (!found) throw new Error(`${kind === 'firefox' ? 'Firefox' : 'Edge/Chrome'} introuvable (--browser <chemin>).`);
  return (kind === 'firefox' ? firefox : edge)({ exe: found, port, headed });
}
