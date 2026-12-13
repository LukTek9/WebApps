#!/usr/bin/env node
/**
 * Tests du module IA du Montage vidéo — sans dépendance (Node ≥ 22 : WebSocket natif).
 * Lance un serveur statique sur la racine du dépôt, ouvre Edge (ou Chrome) en headless via le protocole
 * DevTools, exécute tests/editor/ia-page.js dans la page, recharge, vérifie la reprise du projet.
 *
 *   node tests/editor/ia.mjs [--port 8780] [--browser <chemin>] [--shots <dossier>] [--headed] [--real <dossier>]
 *
 * --real <dossier> : en plus, VRAIS modèles (téléchargés depuis les CDN dans le profil temporaire du navigateur,
 * supprimé à la fin ; ~200 Mo) sur parole.wav (parole, 48 kHz) et portrait.jpg (une personne de face) de <dossier>,
 * servis sous /__assets/. Mesure aussi les vitesses. Aucun fichier de test n'est versionné.
 */
import { createServer } from 'node:http';
import { readFile, mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join, extname, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { stopBrowser } from './harness.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const arg = (name, def) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : def; };
const PORT = Number(arg('port', 8787));
const SHOTS = arg('shots', '');
const REAL = arg('real', '');
const NETLOG = arg('netlog', ''); // --real : journal réseau complet (JSON)
const BROWSERS = [
  arg('browser', ''),
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean);

const MIME = { '.wav': 'audio/wav', '.jpg': 'image/jpeg', '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json' };

function serve() {
  const server = createServer(async (req, res) => {
    try {
      let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      if (p.endsWith('/')) p += 'index.html';
      const base = REAL && p.startsWith('/__assets/') ? resolve(REAL) : ROOT;
      const file = resolve(base, `.${base === ROOT ? p : p.slice('/__assets'.length)}`);
      if (!file.startsWith(base)) { res.writeHead(403).end(); return; }
      const body = await readFile(file);
      res.writeHead(200, { 'content-type': MIME[extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' }).end(body);
    } catch { res.writeHead(404).end('introuvable'); }
  });
  return new Promise((ok, ko) => { server.once('error', ko); server.listen(PORT, '127.0.0.1', () => ok(server)); });
}

/** Client CDP minimal. */
class Cdp {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map(); this.handlers = []; this.closed = false;
    ws.onmessage = (m) => this.#msg(JSON.parse(m.data));
    // Navigateur fermé ou planté : toutes les attentes échouent tout de suite (sinon le lanceur attend sans fin).
    ws.onclose = () => { this.closed = true; for (const { ko } of this.pending.values()) ko(new Error('navigateur fermé ou planté (connexion DevTools perdue)')); this.pending.clear(); };
  }
  static async connect(url) { const ws = new WebSocket(url); await new Promise((ok, ko) => { ws.onopen = ok; ws.onerror = ko; }); return new Cdp(ws); }
  #msg(m) {
    if (m.id && this.pending.has(m.id)) { const { ok, ko } = this.pending.get(m.id); this.pending.delete(m.id); m.error ? ko(new Error(m.error.message)) : ok(m.result); }
    else if (m.method) for (const h of this.handlers) h(m);
  }
  send(method, params = {}, sessionId) { if (this.closed) return Promise.reject(new Error('navigateur fermé ou planté (connexion DevTools perdue)')); const id = ++this.id; this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); return new Promise((ok, ko) => this.pending.set(id, { ok, ko })); }
  on(fn) { this.handlers.push(fn); }
  async eval(expr, timeout = 180000) {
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
  const server = await serve();
  const profile = await mkdtemp(join(tmpdir(), 'vedit-test-'));
  const dbgPort = PORT + 1000;
  const browser = spawn(exe, [
    ...(process.argv.includes('--headed') ? [] : ['--headless=new']), `--remote-debugging-port=${dbgPort}`, `--user-data-dir=${profile}`,
    '--window-size=1600,1000', '--autoplay-policy=no-user-gesture-required', '--no-first-run', '--no-default-browser-check', 'about:blank',
  ], { stdio: 'ignore' });
  let closing = false;
  browser.on('exit', (code, sig) => { if (!closing) console.log(` ÉCHEC  le navigateur s’est arrêté pendant les tests (code ${code}, signal ${sig})`); });
  const failures = [];
  const errors = [];
  try {
    let target = null;
    for (let i = 0; i < 100 && !target; i++) {
      try { target = (await (await fetch(`http://127.0.0.1:${dbgPort}/json/list`)).json()).find((t) => t.type === 'page'); } catch { /* démarrage */ }
      if (!target) await sleep(150);
    }
    if (!target) throw new Error('Le navigateur ne répond pas au protocole DevTools.');
    const cdp = await Cdp.connect(target.webSocketDebuggerUrl);
    cdp.on((m) => {
      if (m.method === 'Runtime.exceptionThrown') errors.push(`exception : ${m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text}`);
      if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(`console.error : ${m.params.args.map((a) => a.value ?? a.description).join(' ')}`);
      if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') errors.push(`log : ${m.params.entry.text} ${m.params.entry.url || ''}`);
      if (m.method === 'Inspector.targetCrashed') console.log(' ÉCHEC  la page a planté (processus de rendu arrêté, souvent faute de mémoire)');
    });
    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');
    await cdp.send('Inspector.enable');
    await cdp.send('Page.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false });
    const base = `http://127.0.0.1:${PORT}/`;
    const ready = async () => {
      for (let i = 0; i < 200; i++) { if (await cdp.eval('!!document.querySelector(".vedit")?.editor').catch(() => false)) return; await sleep(100); }
      throw new Error('L’outil ne s’est pas monté.');
    };
    const shot = async (name) => {
      if (!SHOTS) return;
      await mkdir(SHOTS, { recursive: true });
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
      await writeFile(join(SHOTS, `${name}.png`), Buffer.from(data, 'base64'));
    };
    const report = (results) => {
      for (const r of results) {
        console.log(`${r.ok ? '  ok ' : ' ÉCHEC'}  ${r.name}${r.info ? ` — ${r.info}` : ''}`);
        if (!r.ok) failures.push(r.name);
      }
    };

    await cdp.send('Page.navigate', { url: `${base}#video-editor` });
    await ready();
    console.log('Module IA : scénarios (moteurs factices, aucun téléchargement réel)');
    report(await cdp.eval(`import('${base}tests/editor/ia-page.js').then((m) => m.phase1())`));
    await cdp.eval(`window.scrollTo(0, document.querySelector('.vedit').getBoundingClientRect().top + scrollY - 8); document.querySelector('.ia')?.scrollTo(0, 0)`);
    await shot('ia');
    await cdp.send('Page.reload', { ignoreCache: true });
    await sleep(500);
    await ready();
    console.log('Module IA : reprise après rechargement');
    report(await cdp.eval(`import('${base}tests/editor/ia-page.js').then((m) => m.phase2())`));
    // Vraie boîte de confirmation (modèle factice non encore en cache) : capture, puis refus.
    await cdp.eval(`import('${base}tests/editor/ia-page.js').then((m) => { window.__iaAsk = m.askDemo(); })`);
    await sleep(300);
    report([{ name: 'boîte de confirmation affichée (nom, taille, Télécharger / Annuler)', ok: await cdp.eval(`(() => { const d = document.querySelector('dialog.ve-dialog[open]'); return !!d && /Agrandissement/.test(d.textContent) && /4,0 Mo|4.0 Mo/.test(d.textContent) && /Télécharger/.test(d.textContent); })()`) }]);
    await shot('ia-confirmation');
    await cdp.eval(`[...document.querySelectorAll('dialog.ve-dialog[open] button')].find((b) => b.textContent === 'Annuler').click()`);
    report([{ name: 'refus dans la vraie boîte : aucun téléchargement', ok: await cdp.eval('window.__iaAsk') }]);

    if (REAL) {
      // Audit réseau : toutes les requêtes de la page ET des Workers (auto-attachement CDP), par phase de test.
      const net = { phase: 'démarrage', log: [], sockets: [] };
      const speeds = [], phaseList = [];
      const sessions = new Set([undefined]);
      let offline = false;
      const cond = () => ({ offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
      cdp.on(async (m) => {
        const p = m.params || {};
        if (m.method === 'Target.attachedToTarget') {
          sessions.add(p.sessionId);
          await cdp.send('Network.enable', {}, p.sessionId).catch(() => {});
          await cdp.send('Network.emulateNetworkConditions', cond(), p.sessionId).catch(() => {});
          await cdp.send('Runtime.runIfWaitingForDebugger', {}, p.sessionId).catch(() => {});
        } else if (m.method === 'Target.detachedFromTarget') sessions.delete(p.sessionId);
        else if (m.method === 'Network.requestWillBeSent') {
          net.log.push({ phase: net.phase, from: m.sessionId ? 'worker' : 'page', id: p.requestId, method: p.request.method, url: p.request.url, body: !!p.request.hasPostData || !!p.request.postData, type: p.type, redirectFrom: p.redirectResponse ? p.redirectResponse.url : '' });
        } else if (m.method === 'Network.webSocketCreated' || m.method === 'Network.webTransportCreated' || m.method === 'Network.eventSourceMessageReceived') {
          net.sockets.push({ phase: net.phase, kind: m.method, url: p.url || '' });
        } else if (m.method === 'Runtime.consoleAPICalled' && !m.sessionId && p.type === 'info' && /^\[ia-(ok|speed)\] /.test(p.args[0]?.value || '')) {
          // Résultats au fil de l'eau : ils restent même si le navigateur s'arrête ensuite.
          const [, kind] = p.args[0].value.match(/^\[ia-(ok|speed)\]/);
          const r = JSON.parse(p.args[0].value.slice(kind.length + 6));
          if (kind === 'ok') report([r]); else { speeds.push(r); console.log(`       ${r.name} : ${r.ms.toFixed(0)} ms${r.info ? `  (${r.info})` : ''}`); }
        } else if (m.method === 'Runtime.bindingCalled' && p.name === '__iaPhase') {
          const { name, offline: off, seq } = JSON.parse(p.payload);
          net.phase = name; offline = !!off;
          if (!phaseList.some((x) => x.name === name)) phaseList.push({ name, offline: !!off });
          for (const s of sessions) await cdp.send('Network.emulateNetworkConditions', cond(), s).catch(() => {});
          await cdp.send('Runtime.evaluate', { expression: `window.__iaAck = ${seq}` }).catch(() => {});
        }
      });
      await cdp.send('Network.enable');
      await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
      await cdp.send('Runtime.addBinding', { name: '__iaPhase' });
      // WebRTC : compte toute création de connexion pair à pair (aucune attendue).
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: 'window.__rtc = 0; if (window.RTCPeerConnection) { const R = window.RTCPeerConnection; window.RTCPeerConnection = new Proxy(R, { construct(t, a) { window.__rtc++; return new t(...a); } }); } const sb = navigator.sendBeacon?.bind(navigator); window.__beacons = 0; if (sb) navigator.sendBeacon = (...a) => { window.__beacons++; return sb(...a); };' });
      await cdp.send('Page.reload', { ignoreCache: true });
      await sleep(500);
      await ready();
      console.log('Module IA : VRAIS modèles (téléchargement depuis les CDN, calcul local)');
      const packUrls = await cdp.eval(`import('${base}js/tools/video/editor/modules/ia/assets.js').then((m) => Object.values(m.PACKS).flatMap((p) => p.files.map((x) => x.url)))`);
      // Chaque fonction a son propre délai maximal dans la page ; celui-ci n'est qu'un filet de sécurité global.
      try {
        await cdp.eval(`import('${base}tests/editor/ia-modeles-page.js').then((m) => m.real('${base}__assets/'))`, 4 * 3600000);
      } catch (err) {
        report([{ name: 'vrais modèles : suite interrompue (résultats partiels ci-dessus)', ok: false, info: err.message }]);
      }
      console.log('\nVitesses mesurées (calcul seul, modèle déjà chargé) :');
      for (const s of speeds) console.log(`  ${s.name.padEnd(52)} ${s.ms.toFixed(0).padStart(7)} ms${s.info ? `  (${s.info})` : ''}`);

      // Confidentialité : analyse des requêtes observées, phase par phase (même si la suite a été interrompue).
      const out = { phases: phaseList };
      const PACK_URLS = new Set(packUrls);
      const REDIRECT_HOSTS = /(^|\.)hf\.co$|(^|\.)huggingface\.co$|xethub|cdn-lfs/;
      const USER = /parole|portrait|test-ia|\.mp4|\.wav|\.jpg|\.png|blob%3A/i;
      const external = (r) => /^https?:/.test(r.url) && !r.url.startsWith(base);
      const rtc = await cdp.eval('[window.__rtc, window.__beacons]').catch(() => [NaN, NaN]);
      const phases = [...new Set(net.log.map((r) => r.phase).concat(out.phases.map((p) => p.name)))];
      console.log('\nConfidentialité des fichiers : requêtes observées (page + Workers) par phase');
      for (const name of phases) {
        const reqs = net.log.filter((r) => r.phase === name);
        const ext = reqs.filter(external);
        const off = out.phases.find((p) => p.name === name)?.offline;
        const local = reqs.filter((r) => !external(r) && /^https?:/.test(r.url));
        console.log(`  [${name}]${off ? ' (hors ligne)' : ''} : ${ext.length} requête(s) externe(s), ${local.length} locale(s) (serveur de test), ${reqs.length - ext.length - local.length} blob:/data:`);
        for (const r of ext) console.log(`      ${r.from.padEnd(6)} ${r.method} ${r.redirectFrom ? '(redirection) ' : ''}${r.url.length > 150 ? `${r.url.slice(0, 150)}…` : r.url}`);
        const bad = [];
        if (reqs.some((r) => r.method !== 'GET' || r.body)) bad.push('requête non GET ou avec corps');
        if (reqs.some((r) => /Ping|EventSource|WebSocket/.test(r.type))) bad.push('beacon/EventSource/WebSocket');
        if (net.sockets.some((s) => s.phase === name)) bad.push('socket ouvert');
        // « démarrage » = chargement du site lui-même (bibliothèques d'interface), avant toute fonction IA.
        if (name !== 'démarrage' && ext.some((r) => !PACK_URLS.has(r.url) && !(r.redirectFrom && REDIRECT_HOSTS.test(new URL(r.url).host)))) bad.push('URL externe hors liste figée');
        if (ext.some((r) => USER.test(r.url))) bad.push('URL contenant un nom de fichier de l’utilisateur');
        if (off && reqs.some((r) => /^https?:/.test(r.url))) bad.push('requête réseau pendant le traitement hors ligne');
        report([{ name: name === 'démarrage' ? 'réseau [démarrage du site, hors IA] : GET uniquement' : `réseau [${name}] : GET de fichiers de modèles figés uniquement${off ? ', aucune requête (rejoué hors ligne)' : ''}`, ok: !bad.length, info: bad.join(', ') }]);
      }
      report([{ name: 'aucune connexion WebRTC ni sendBeacon dans la page', ok: rtc[0] === 0 && rtc[1] === 0, info: `${rtc[0]} RTCPeerConnection, ${rtc[1]} beacon` }]);
      if (NETLOG) await writeFile(NETLOG, JSON.stringify({ phases: out.phases, requests: net.log, sockets: net.sockets, rtc }, null, 1));
      await shot('ia-reel').catch(() => {});
    }
    const filtered = errors.filter((e) => !/favicon|ERR_INTERNET_DISCONNECTED|net::ERR_NAME_NOT_RESOLVED|TensorFlow Lite XNNPACK delegate/.test(e));
    console.log(`${filtered.length ? ' ÉCHEC' : '  ok '}  aucune erreur console${filtered.length ? ` — ${filtered.length} :\n    ${filtered.join('\n    ')}` : ''}`);
    if (filtered.length) failures.push('console');
    cdp.ws.close();
  } finally {
    closing = true;
    // Edge survit à son lanceur sous Windows : arbre de processus + processus de son profil, port libéré.
    await stopBrowser(browser, profile, dbgPort);
    server.close();
    await sleep(300);
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }
  console.log(failures.length ? `\n${failures.length} échec(s).` : '\nTous les tests passent.');
  process.exit(failures.length ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(2); });
