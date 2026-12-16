/**
 * tests/browser.mjs — harnais sans dépendance : serveur statique Node + Edge/Chrome headless piloté en CDP.
 * Navigateur : variable BROWSER, sinon Edge puis Chrome aux emplacements usuels.
 * Port du serveur : variable PORT, sinon 8766.
 */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, normalize, resolve } from 'node:path';

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.xml': 'application/xml', '.txt': 'text/plain', '.wasm': 'application/wasm' };
const BROWSERS = [process.env.BROWSER, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', '/usr/bin/google-chrome', '/usr/bin/chromium'].filter(Boolean);
export const browserPath = BROWSERS.find((p) => existsSync(p));

/** Sert `root` en HTTP sur 127.0.0.1:port ; renvoie { base, server }. */
export async function serve(root, port = Number(process.env.PORT) || 8766) {
  root = resolve(root);
  const server = createServer((req, res) => {
    const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^([/\\])+/, '');
    let file = join(root, path || 'index.html');
    if (!file.startsWith(root) || !existsSync(file)) { res.writeHead(404).end('404'); return; }
    if (statSync(file).isDirectory()) file = join(file, 'index.html');
    if (!existsSync(file)) { res.writeHead(404).end('404'); return; }
    res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' }).end(readFileSync(file));
  });
  await new Promise((ok, ko) => { server.once('error', (e) => ko(new Error(`Port ${port} indisponible (${e.code}) : libérez-le ou définissez PORT.`))); server.listen(port, '127.0.0.1', ok); });
  return { base: `http://127.0.0.1:${port}/`, server };
}

/** Lance le navigateur headless et ouvre un onglet ; renvoie { cdp, on, evaluate, waitFor, close }. */
export async function launch({ width = 1280, height = 900 } = {}) {
  if (!browserPath) throw new Error('Aucun navigateur Edge/Chrome trouvé (définir BROWSER).');
  const profile = mkdtempSync(join(tmpdir(), 'webapps-test-'));
  const proc = spawn(browserPath, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--disable-gpu', '--mute-audio', '--hide-scrollbars', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const wsUrl = await new Promise((ok, ko) => {
    let buf = '';
    const t = setTimeout(() => ko(new Error('Navigateur : pas de port de débogage')), 20000);
    proc.stderr.on('data', (d) => { buf += d; const m = buf.match(/ws:\/\/[^\s]+/); if (m) { clearTimeout(t); ok(m[0]); } });
  });
  const ws = new WebSocket(wsUrl);
  await new Promise((ok, ko) => { ws.onopen = ok; ws.onerror = () => ko(new Error('WebSocket CDP')); });
  let seq = 0;
  const pending = new Map();
  const listeners = [];
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (m.id && pending.has(m.id)) { const { ok, ko } = pending.get(m.id); pending.delete(m.id); m.error ? ko(new Error(m.error.message)) : ok(m.result); }
    else listeners.forEach((fn) => fn(m));
  };
  const send = (method, params = {}, sessionId) => new Promise((ok, ko) => { const id = ++seq; pending.set(id, { ok, ko }); ws.send(JSON.stringify({ id, method, params, sessionId })); });
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const cdp = (method, params) => send(method, params, sessionId);
  await cdp('Runtime.enable'); await cdp('Page.enable'); await cdp('Log.enable');
  await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  const on = (fn) => listeners.push((m) => m.sessionId === sessionId && fn(m));
  const evaluate = async (expression) => {
    const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  const waitFor = async (expr, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await evaluate(expr).catch(() => false)) return true; await sleep(100); } return false; };
  const close = async () => {
    try { ws.close(); } catch {}
    try { proc.kill(); } catch {}
    await new Promise((ok) => { if (proc.exitCode !== null) ok(); else { proc.once('exit', ok); setTimeout(ok, 3000); } });
    await sleep(500);
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch {}
  };
  return { cdp, on, evaluate, waitFor, close };
}

export const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
