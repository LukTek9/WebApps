/**
 * file-transfer.js — Outil « Transfert de fichiers par code » (WebRTC pair à pair).
 * Contrat : export mount(container, ctx) / unmount().
 *
 * Flux :
 *  - Envoyer : fichiers déposés → « Créer le code » : code de 6 caractères (identifiant PeerJS `wat-file-<CODE>`) + lien.
 *    Chaque destinataire qui se connecte reçoit la liste ; l'envoi démarre quand il accepte.
 *    Dossiers : déposés ou choisis (« Choisir un dossier ») ; chaque fichier garde son chemin relatif (« dossier/sous/fichier »).
 *    Nombre de destinataires (1 par défaut) : total sur la durée du partage, au-delà connexion refusée (message `full`).
 *    L'expéditeur voit la réception réelle (octets/fichiers reçus, `progress`/`done`) et ce que le destinataire a enregistré (`saved`).
 *  - Recevoir : saisie du code (ou lien `?transfer=CODE#file-transfer`) → liste → « Recevoir » → fichiers à enregistrer.
 *    Le destinataire choisit : ZIP (avec arborescence s'il y a des dossiers), « Enregistrer dans un dossier » (showDirectoryPicker), ou fichiers un par un.
 *    La connexion reste ouverte après « done » pour remonter les enregistrements ; fermée à la prochaine connexion, à l'arrêt ou au démontage.
 *  - Aperçu (envoi et réception) : image, vidéo, audio, PDF, texte, dans une fenêtre modale (.file-preview).
 *  - Protocole (DataConnection `raw`) : messages texte JSON (list par lots, accept, file, end, done) + morceaux binaires (ArrayBuffer).
 *    Contrôle de flux sur `bufferedAmount` du canal (évite de saturer la mémoire de l'expéditeur).
 *  - Signalisation : serveur public PeerJS (mise en relation uniquement) ; les fichiers circulent directement entre navigateurs.
 *  - Nettoyage (arrêt / unmount) : Peer détruit, connexions fermées, URL d'objets révoquées, écouteurs retirés.
 */
import { bindDropzone, createDropzone, createSecurityUI, escapeHtml } from '../shared/security-tool-ui.js';

/* ---------- Constantes ---------- */
const PEERJS_URL = 'https://cdn.jsdelivr.net/npm/peerjs@1.5.4/dist/peerjs.min.js';
const ID_PREFIX = 'wat-file-';
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // sans 0/O, 1/I/L
const CODE_LEN = 6;
const CONNECT_TIMEOUT_MS = 20000;
const CHUNK = 64 * 1024;            // taille d'un morceau (plafonnée par maxMessageSize du canal)
const BUFFER_HIGH = 8 * 1024 * 1024; // pause de lecture au-delà
const BUFFER_LOW = 1024 * 1024;      // reprise sous ce seuil
const UI_MS = 250;
const LIST_BATCH = 400;             // fichiers par message « list » (reste sous maxMessageSize)
const TEXT_PREVIEW_MAX = 256 * 1024;
const JSZIP_URL = 'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js';
/** Extension → type MIME imposé à l'aperçu (jamais le type annoncé par l'expéditeur pour un <iframe>). */
const PREVIEW_MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp', svg: 'image/svg+xml', ico: 'image/x-icon',
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', ogv: 'video/ogg', mkv: 'video/x-matroska',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac', opus: 'audio/ogg',
  pdf: 'application/pdf',
};
const TEXT_EXT = new Set(['txt', 'md', 'csv', 'tsv', 'json', 'xml', 'html', 'htm', 'css', 'js', 'mjs', 'ts', 'jsx', 'tsx', 'py', 'java', 'c', 'cpp', 'h', 'cs', 'go', 'rs', 'php', 'rb', 'sh', 'ps1', 'bat', 'yml', 'yaml', 'toml', 'ini', 'cfg', 'log', 'sql', 'srt', 'vtt', 'gd', 'tscn', 'svelte', 'vue']);

/* ---------- État du module (null quand démonté) ---------- */
let ui = null;
let s = null;

/* ==========================================================================
   Utilitaires
   ========================================================================== */
const q = (sel) => ui?.query(sel);
const icons = () => { try { window.lucide?.createIcons?.(); } catch { /* ignoré */ } };

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} o`;
  const units = ['Ko', 'Mo', 'Go', 'To'];
  let value = bytes;
  let unit = -1;
  do { value /= 1024; unit += 1; } while (value >= 1024 && unit < units.length - 1);
  return `${value.toLocaleString('fr-FR', { maximumFractionDigits: 1 })} ${units[unit]}`;
}
const formatRate = (bps) => `${formatBytes(Math.max(0, Math.round(bps)))}/s`;

function newCode() {
  const r = crypto.getRandomValues(new Uint32Array(CODE_LEN));
  return Array.from(r, (n) => CODE_ALPHABET[n % CODE_ALPHABET.length]).join('');
}
const cleanCode = (v) => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, CODE_LEN);
const safeName = (n) => String(n || 'fichier').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-').slice(0, 200) || 'fichier';

/** Chemin relatif d'un fichier choisi (dossier déposé, <input webkitdirectory>) ou son nom seul. */
const pathOf = (f) => String(f.relativePath || f.webkitRelativePath || f.name).replace(/^\/+/, '');

/** « a/b/c.txt » → { name: 'c.txt', dir: 'a/b' } ; segments vides, « . » et « .. » retirés, caractères interdits remplacés. */
function splitPath(p) {
  const segs = String(p || '').split(/[\\/]+/).filter((x) => x && x !== '.' && x !== '..').map(safeName);
  const name = segs.pop() || 'fichier';
  return { name, dir: segs.join('/') };
}

let jszipLoad = null;
function loadJSZip() {
  if (window.JSZip) return Promise.resolve(window.JSZip);
  jszipLoad ??= new Promise((resolve, reject) => {
    const sc = Object.assign(document.createElement('script'), { src: JSZIP_URL, async: true });
    sc.onload = () => (window.JSZip ? resolve(window.JSZip) : reject(new Error('JSZip introuvable')));
    sc.onerror = () => { jszipLoad = null; sc.remove(); reject(new Error('chargement de JSZip impossible (connexion internet ?)')); };
    document.head.append(sc);
  });
  return jszipLoad;
}

/** Charge PeerJS (UMD → window.Peer) une seule fois. */
let peerLoad = null;
function loadPeer() {
  if (window.Peer) return Promise.resolve(window.Peer);
  if (!peerLoad) {
    peerLoad = new Promise((resolve, reject) => {
      const sc = Object.assign(document.createElement('script'), { src: PEERJS_URL, async: true, crossOrigin: 'anonymous' });
      sc.onload = () => (window.Peer ? resolve(window.Peer) : reject(new Error('PeerJS introuvable')));
      sc.onerror = () => { peerLoad = null; sc.remove(); reject(new Error('chargement de PeerJS impossible (connexion internet ?)')); };
      document.head.append(sc);
    });
  }
  return peerLoad;
}

function openPeer(Peer, id) {
  return new Promise((resolve, reject) => {
    const peer = new Peer(id, { debug: 0 });
    const t = setTimeout(() => { peer.destroy(); reject({ type: 'network' }); }, CONNECT_TIMEOUT_MS);
    peer.once('open', () => { clearTimeout(t); resolve(peer); });
    peer.once('error', (e) => { clearTimeout(t); peer.destroy(); reject(e); });
  });
}

function peerErrorMessage(e, role) {
  switch (e?.type) {
    case 'peer-unavailable': return 'Code introuvable : le partage est terminé ou le code est faux.';
    case 'network': case 'server-error': case 'socket-error': case 'socket-closed':
      return 'Serveur de connexion injoignable. Vérifiez votre connexion internet puis réessayez.';
    case 'browser-incompatible': return 'Ce navigateur ne prend pas en charge WebRTC.';
    case 'webrtc': return 'Échec de la connexion (réseau ou pare-feu).';
    default: return `${role === 'send' ? 'Partage' : 'Connexion'} impossible : ${e?.message || e?.type || 'erreur inconnue'}.`;
  }
}

const sendJson = (conn, obj) => { try { conn.send(JSON.stringify(obj)); return true; } catch { return false; } };
const parseJson = (d) => { try { return JSON.parse(d); } catch { return null; } };

/** Attend que le tampon du canal redescende sous BUFFER_LOW (ou la fermeture du canal). */
function drain(dc) {
  if (!dc || dc.bufferedAmount <= BUFFER_HIGH) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => { dc.removeEventListener('bufferedamountlow', done); dc.removeEventListener('close', done); clearInterval(t); resolve(); };
    const t = setInterval(() => { if (dc.readyState !== 'open' || dc.bufferedAmount <= BUFFER_LOW) done(); }, 200);
    dc.bufferedAmountLowThreshold = BUFFER_LOW;
    dc.addEventListener('bufferedamountlow', done);
    dc.addEventListener('close', done);
  });
}

/* ==========================================================================
   Envoi
   ========================================================================== */
function addFiles(list) {
  if (!s || s.sendState !== 'idle') return;
  const key = (f) => `${pathOf(f)}|${f.size}|${f.lastModified}`;
  const known = new Set(s.files.map(key));
  for (const f of list) if (!known.has(key(f))) { known.add(key(f)); s.files.push(f); }
  renderSendFiles();
  updateControls();
  ui.setStatus(`${s.files.length} fichier(s) prêt(s) · ${formatBytes(totalSize(s.files))}. Créez le code pour partager.`);
}
const totalSize = (files) => files.reduce((n, f) => n + f.size, 0);

async function startSharing() {
  if (!s || s.sendState !== 'idle' || !s.files.length) return;
  s.sendState = 'starting'; updateControls();
  ui.setStatus('Création du code de partage…');
  try {
    const Peer = await loadPeer();
    if (!s) return;
    let peer = null;
    for (let i = 0; i < 4 && !peer; i++) {
      const code = newCode();
      try { peer = await openPeer(Peer, ID_PREFIX + code); s.code = code; }
      catch (e) { if (e?.type !== 'unavailable-id') throw e; }
    }
    if (!peer) throw { type: 'unavailable-id', message: 'aucun code libre' };
    if (!s) { peer.destroy(); return; }
    s.peer = peer;
    s.refused = 0;
    peer.on('connection', onReceiverConnect);
    peer.on('disconnected', () => { if (s?.peer === peer && s.sendState === 'sharing') { try { peer.reconnect(); } catch { /* ignoré */ } } });
    peer.on('error', (e) => { if (s?.peer === peer && e?.type !== 'peer-unavailable') ui.setStatus(peerErrorMessage(e, 'send'), 'error'); });
    s.sendState = 'sharing';
    const url = new URL(location.href);
    url.search = ''; url.hash = '';
    url.searchParams.set('transfer', s.code);
    url.hash = s.ctx?.tool?.id || 'file-transfer';
    s.link = url.toString();
    q('[data-code]').textContent = s.code;
    q('[data-link]').value = s.link;
    renderReceivers();
    updateControls();
    ui.setStatus('Code prêt. Gardez cet onglet ouvert pendant le transfert.', 'success');
  } catch (e) {
    if (!s) return;
    stopSharing(true);
    ui.setStatus(e?.type ? peerErrorMessage(e, 'send') : (e?.message || String(e)), 'error');
  }
}

/** Nombre maximal de destinataires choisi (1 à 50). */
const maxReceivers = () => Math.max(1, Math.min(50, Math.floor(Number(q('[data-max-recv]')?.value) || 1)));

/**
 * Places prises : tout destinataire connecté ou ayant reçu, sur toute la durée du partage.
 * Une place n'est rendue que si le destinataire part avant d'avoir accepté l'envoi.
 */
const usedSlots = () => s.receivers.size;

function onReceiverConnect(conn) {
  if (!s || s.sendState !== 'sharing') { conn.close(); return; }
  if (usedSlots() >= maxReceivers()) {
    // Limite atteinte : prévient le destinataire puis ferme (le message doit partir avant la fermeture).
    conn.on('open', () => { sendJson(conn, { t: 'full' }); setTimeout(() => { try { conn.close(); } catch { /* ignoré */ } }, 800); });
    s.refused += 1;
    renderReceivers();
    return;
  }
  const r = { id: conn.peer, conn, sent: 0, recv: 0, recvFiles: 0, saved: 0, nFiles: s.files.length, total: totalSize(s.files), state: 'waiting', rate: 0, lastRecv: 0, lastT: 0 };
  s.receivers.set(conn.peer, r);
  const drop = () => {
    if (!s?.receivers.has(conn.peer)) return;
    if (r.state === 'waiting') s.receivers.delete(conn.peer); // parti sans rien recevoir : place rendue
    else if (r.state !== 'done') r.state = 'closed';
    r.closed = true;
    renderReceivers();
  };
  conn.on('open', () => {
    if (!s || s.sendState !== 'sharing') { conn.close(); return; }
    const meta = s.files.map((f) => ({ name: pathOf(f), size: f.size, type: f.type }));
    for (let i = 0; i < meta.length; i += LIST_BATCH) {
      sendJson(conn, { t: 'list', files: meta.slice(i, i + LIST_BATCH), more: i + LIST_BATCH < meta.length });
    }
    renderReceivers();
  });
  conn.on('data', (d) => {
    if (typeof d !== 'string') return;
    const m = parseJson(d);
    if (m?.t === 'accept' && r.state === 'waiting') sendAll(r);
    else if (m?.t === 'progress') { r.recv = Math.min(r.total, Math.max(r.recv, Number(m.got) || 0)); r.recvFiles = Math.min(r.nFiles, Number(m.files) || 0); renderReceivers(); }
    else if (m?.t === 'saved') { r.saved = Math.min(r.nFiles, Number(m.n) || 0); renderReceivers(); }
    else if (m?.t === 'done') { r.state = 'done'; r.recv = r.total; r.recvFiles = r.nFiles; renderReceivers(); }
  });
  conn.on('close', drop);
  conn.on('error', drop);
}

async function sendAll(r) {
  const st = s;
  r.state = 'sending'; r.lastT = performance.now();
  renderReceivers();
  const dc = r.conn.dataChannel;
  const max = Number(r.conn.peerConnection?.sctp?.maxMessageSize) || 0;
  const chunk = max > 1024 ? Math.min(CHUNK, max - 64) : 16 * 1024;
  try {
    for (let i = 0; i < st.files.length; i++) {
      const f = st.files[i];
      if (!sendJson(r.conn, { t: 'file', i, name: f.name, size: f.size, type: f.type })) throw new Error('canal fermé');
      for (let off = 0; off < f.size; off += chunk) {
        if (s !== st || r.closed || dc?.readyState !== 'open') throw new Error('canal fermé');
        await drain(dc);
        const buf = await f.slice(off, off + chunk).arrayBuffer();
        if (s !== st || r.closed || dc.readyState !== 'open') throw new Error('canal fermé');
        r.conn.send(buf);
        r.sent += buf.byteLength;
      }
      if (!sendJson(r.conn, { t: 'end', i })) throw new Error('canal fermé');
    }
    r.state = 'sent';
  } catch {
    if (s === st && r.state !== 'done') r.state = 'closed';
  }
  if (s === st) renderReceivers();
}

function stopSharing(silent) {
  if (!s) return;
  for (const r of s.receivers.values()) { r.closed = true; try { r.conn.close(); } catch { /* ignoré */ } }
  s.receivers.clear();
  try { s.peer?.destroy(); } catch { /* ignoré */ }
  s.peer = null; s.code = ''; s.link = ''; s.refused = 0;
  s.sendState = 'idle';
  renderReceivers();
  updateControls();
  if (!silent) ui.setStatus('Partage arrêté. Le code ne fonctionne plus.');
}

/* ==========================================================================
   Réception
   ========================================================================== */
async function connect() {
  if (!s || (s.recvState !== 'idle' && s.recvState !== 'done')) return;
  const code = cleanCode(q('[data-join]').value);
  q('[data-join]').value = code;
  if (code.length !== CODE_LEN) { ui.setStatus(`Saisissez un code de ${CODE_LEN} caractères.`, 'error'); return; }
  if (s.rpeer) closeReceive(true); // transfert précédent terminé : libère sa connexion
  clearIncoming();
  s.recvState = 'connecting'; updateControls();
  ui.setStatus('Connexion à l\'expéditeur…');
  try {
    const Peer = await loadPeer();
    if (!s) return;
    const peer = await openPeer(Peer, undefined);
    if (!s) { peer.destroy(); return; }
    s.rpeer = peer;
    const fail = (msg) => { if (s?.rpeer !== peer) return; closeReceive(); ui.setStatus(msg, 'error'); };
    const timer = setTimeout(() => { if (s?.recvState === 'connecting') fail('Aucune réponse de l\'expéditeur. Vérifiez le code.'); }, CONNECT_TIMEOUT_MS);
    peer.on('error', (e) => { clearTimeout(timer); if (s?.rpeer === peer && s.recvState !== 'done') fail(peerErrorMessage(e, 'recv')); });
    const conn = peer.connect(ID_PREFIX + code, { reliable: true, serialization: 'raw' });
    s.rconn = conn;
    conn.on('open', () => { clearTimeout(timer); });
    conn.on('data', (d) => { if (s?.rpeer === peer) onIncoming(d); });
    conn.on('close', () => {
      if (s?.rpeer !== peer) return;
      if (s.recvState === 'done') { closeReceive(true); return; }
      fail(s.recvState === 'receiving' ? 'Transfert interrompu : l\'expéditeur a fermé le partage.' : 'Le partage est terminé.');
    });
  } catch (e) {
    if (!s) return;
    closeReceive();
    ui.setStatus(e?.type ? peerErrorMessage(e, 'recv') : (e?.message || String(e)), 'error');
  }
}

function onIncoming(d) {
  if (typeof d === 'string') {
    const m = parseJson(d);
    if (!m) return;
    if (m.t === 'full' && s.recvState === 'connecting') {
      closeReceive();
      ui.setStatus('Ce partage a atteint son nombre maximal de destinataires : connexion refusée par l\'expéditeur.', 'error');
      return;
    }
    if (m.t === 'list' && s.recvState === 'connecting') {
      for (const f of (Array.isArray(m.files) ? m.files : [])) {
        s.pending.push({ ...splitPath(f?.name), size: Math.max(0, Number(f?.size) || 0), type: String(f?.type || ''), parts: [], got: 0, url: '', blob: null });
      }
      if (m.more) return;
      s.incoming = s.pending; s.pending = [];
      s.recvTotal = totalSize(s.incoming);
      s.recvState = 'offered';
      renderIncoming(); updateControls();
      ui.setStatus(`${s.incoming.length} fichier(s) proposé(s) · ${formatBytes(s.recvTotal)}. Cliquez sur « Recevoir ».`, 'success');
    } else if (m.t === 'file' && s.recvState === 'receiving') {
      s.cur = s.incoming[Number(m.i)] || null;
    } else if (m.t === 'end' && s.recvState === 'receiving') {
      const f = s.incoming[Number(m.i)];
      if (f && !f.url) {
        const blob = new Blob(f.parts, { type: f.type || 'application/octet-stream' });
        f.parts = [];
        f.blob = blob;
        f.url = URL.createObjectURL(blob);
        f.ok = blob.size === f.size;
      }
      s.cur = null;
      reportProgress(true);
      if (s.incoming.every((x) => x.url)) finishReceive();
      else scheduleRender();
    }
    return;
  }
  if (s.recvState !== 'receiving' || !s.cur) return;
  const add = (buf) => { if (!s?.cur) return; s.cur.parts.push(buf); s.cur.got += buf.byteLength; s.recvGot += buf.byteLength; scheduleRender(); reportProgress(); };
  if (d instanceof ArrayBuffer) add(d);
  else if (ArrayBuffer.isView(d)) add(d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength));
  else if (d instanceof Blob) { s.cur.parts.push(d); s.cur.got += d.size; s.recvGot += d.size; scheduleRender(); reportProgress(); }
}

/** Remonte à l'expéditeur ce qui est réellement reçu (au plus ~2 fois par seconde, sauf `force`). */
function reportProgress(force) {
  const t = performance.now();
  if (!force && t - s.lastReport < 500) return;
  s.lastReport = t;
  sendJson(s.rconn, { t: 'progress', got: s.recvGot, files: s.incoming.filter((f) => f.url).length });
}

/** Remonte le nombre de fichiers enregistrés par le destinataire. */
function markSaved(files) {
  if (!s) return;
  files.forEach((f) => s.saved.add(f));
  sendJson(s.rconn, { t: 'saved', n: s.saved.size });
}

function accept() {
  if (!s || s.recvState !== 'offered' || !s.rconn) return;
  s.recvState = 'receiving';
  s.recvGot = 0; s.lastGot = 0; s.lastT = performance.now(); s.rate = 0; s.lastReport = 0;
  s.saved.clear();
  sendJson(s.rconn, { t: 'accept' });
  updateControls(); renderIncoming();
  ui.setStatus('Réception en cours… Gardez cet onglet ouvert.');
}

function finishReceive() {
  s.recvState = 'done';
  sendJson(s.rconn, { t: 'done' });
  renderIncoming(); updateControls();
  // Connexion gardée ouverte : l'expéditeur y reçoit les enregistrements (`saved`).
  const bad = s.incoming.filter((f) => !f.ok).length;
  ui.setStatus(bad ? `${bad} fichier(s) incomplet(s) : relancez le transfert.` : `Transfert terminé : ${s.incoming.length} fichier(s) à enregistrer.`, bad ? 'error' : 'success');
}

function scheduleRender() {
  if (s.renderTimer) return;
  s.renderTimer = setTimeout(() => { if (!s) return; s.renderTimer = 0; renderIncoming(); }, UI_MS);
}

function saveFile(i) {
  const f = s?.incoming[i];
  if (!f?.url) return;
  const a = Object.assign(document.createElement('a'), { href: f.url, download: f.name });
  document.body.append(a); a.click(); a.remove();
  markSaved([f]);
}

/** Tout enregistrer en fichiers individuels (téléchargements successifs, à plat). */
async function saveAll() {
  if (!s) return;
  const st = s;
  try {
    for (let i = 0; i < st.incoming.length; i++) {
      if (s !== st) return;
      if (!st.incoming[i].blob) continue;
      saveFile(i);
      await new Promise((r) => setTimeout(r, 400)); // laisse le navigateur traiter chaque téléchargement
    }
  } catch (e) {
    if (s === st) ui.setStatus(`Enregistrement impossible : ${e?.message || e}.`, 'error');
  }
}

async function saveToFolder(files) {
  const st = s;
  let root;
  try { root = await window.showDirectoryPicker({ id: 'wat-file-transfer', mode: 'readwrite' }); }
  catch (e) { if (e?.name === 'AbortError') { ui.setStatus('Enregistrement annulé.'); return; } throw e; }
  if (s !== st) return;
  ui.setStatus('Enregistrement dans le dossier choisi…');
  const dirs = new Map([['', root]]);
  const getDir = async (path) => {
    if (dirs.has(path)) return dirs.get(path);
    const cut = path.lastIndexOf('/');
    const parent = await getDir(cut < 0 ? '' : path.slice(0, cut));
    const handle = await parent.getDirectoryHandle(path.slice(cut + 1), { create: true });
    dirs.set(path, handle);
    return handle;
  };
  let n = 0;
  for (const f of files) {
    if (s !== st) return;
    const fh = await (await getDir(f.dir)).getFileHandle(f.name, { create: true });
    const w = await fh.createWritable();
    await w.write(f.blob);
    await w.close();
    n += 1;
  }
  markSaved(files);
  if (s === st) ui.setStatus(`${n} fichier(s) enregistré(s) dans « ${root.name} », arborescence conservée.`, 'success');
}

async function saveZip(files) {
  const st = s;
  ui.setStatus('Création de l\'archive ZIP…');
  const JSZip = await loadJSZip();
  if (s !== st) return;
  const zip = new JSZip();
  files.forEach((f) => zip.file(f.dir ? `${f.dir}/${f.name}` : f.name, f.blob, { binary: true }));
  const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
  if (s !== st) return;
  const tops = new Set(files.map((f) => f.dir.split('/')[0]));
  const top = tops.size === 1 ? [...tops][0] : '';
  ui.download(blob, `${top || 'transfert'}.zip`, 'application/zip');
  markSaved(files);
}

/* ==========================================================================
   Aperçu (fenêtre modale .file-preview)
   ========================================================================== */
/** [genre, MIME imposé] : image / video / audio / pdf / text, ou [''] si aucun aperçu. */
function previewKind(name, type) {
  const ext = (String(name).match(/\.([^./]+)$/)?.[1] || '').toLowerCase();
  const mime = PREVIEW_MIME[ext];
  if (mime) return [mime === 'application/pdf' ? 'pdf' : mime.split('/')[0], mime];
  if (TEXT_EXT.has(ext)) return ['text', ''];
  const t = String(type || '').toLowerCase();
  if (/^(image|video|audio)\//.test(t)) return [t.split('/')[0], t];
  if (t === 'application/pdf') return ['pdf', t];
  if (t.startsWith('text/') || /json|xml|javascript/.test(t)) return ['text', ''];
  return [''];
}

function closePreviewMedia() {
  if (!s) return;
  s.previewToken += 1;
  const body = q('[data-preview-body]');
  body?.querySelectorAll('video, audio').forEach((m) => { try { m.pause(); } catch { /* ignoré */ } });
  body?.replaceChildren();
  if (s.previewUrl) { URL.revokeObjectURL(s.previewUrl); s.previewUrl = ''; }
}

async function openPreview(blob, name, meta) {
  const dlg = q('[data-preview-dialog]');
  if (!dlg || !blob) return;
  closePreviewMedia();
  const token = s.previewToken;
  q('[data-preview-name]').textContent = name;
  q('[data-preview-meta]').textContent = meta;
  const body = q('[data-preview-body]');
  const note = (text) => {
    const p = document.createElement('p'); p.className = 'file-preview__empty'; p.textContent = text;
    body.replaceChildren(p);
  };
  if (!dlg.open) dlg.showModal();
  const [kind, mime] = previewKind(name, blob.type);
  if (!blob.size) { note('Fichier vide.'); return; }
  if (!kind) { note('Aperçu indisponible pour ce format. Enregistrez le fichier pour l\'ouvrir.'); return; }
  if (kind === 'text') {
    const text = await blob.slice(0, TEXT_PREVIEW_MAX).text();
    if (!s || s.previewToken !== token) return;
    const pre = document.createElement('pre');
    pre.textContent = text + (blob.size > TEXT_PREVIEW_MAX ? `\n\n… (aperçu limité aux ${formatBytes(TEXT_PREVIEW_MAX)} premiers)` : '');
    body.replaceChildren(pre);
    return;
  }
  s.previewUrl = URL.createObjectURL(new Blob([blob], { type: mime }));
  const el = document.createElement({ image: 'img', video: 'video', audio: 'audio', pdf: 'iframe' }[kind]);
  if (kind === 'image') el.alt = name;
  if (kind === 'video' || kind === 'audio') { el.controls = true; el.preload = 'metadata'; el.playsInline = true; }
  if (kind === 'pdf') el.title = `Aperçu de ${name}`;
  el.addEventListener('error', () => { if (s?.previewToken === token) note('Format non lisible par ce navigateur. Enregistrez le fichier pour l\'ouvrir.'); });
  el.src = s.previewUrl;
  body.replaceChildren(el);
}

function previewButton(where, i, name) {
  return `<button class="btn-secondary" type="button" data-preview="${where}:${i}" title="Aperçu" aria-label="Aperçu de ${escapeHtml(name)}"><i data-lucide="eye"></i></button>`;
}

function closeReceive(keepFiles) {
  if (!s) return;
  clearTimeout(s.renderTimer); s.renderTimer = 0;
  try { s.rconn?.close(); } catch { /* ignoré */ }
  try { s.rpeer?.destroy(); } catch { /* ignoré */ }
  s.rconn = null; s.rpeer = null; s.cur = null;
  if (!keepFiles) {
    // Fichiers déjà complets conservés ; les morceaux d'un transfert interrompu sont libérés.
    s.incoming = s.incoming.filter((f) => f.url);
    s.incoming.forEach((f) => { f.parts = []; });
  }
  s.recvState = s.incoming.length ? 'done' : 'idle';
  renderIncoming(); updateControls();
}

function clearIncoming() {
  if (!s) return;
  s.incoming.forEach((f) => { if (f.url) URL.revokeObjectURL(f.url); f.parts = []; f.blob = null; });
  s.incoming = []; s.pending = []; s.saved.clear();
  s.recvTotal = 0; s.recvGot = 0;
  renderIncoming();
}

/* ==========================================================================
   Rendu
   ========================================================================== */
function progress(pct) {
  return `<div class="fcmp-progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(pct)}"><div style="width:${pct.toFixed(1)}%"></div></div>`;
}

function renderSendFiles() {
  const list = q('[data-send-files]');
  if (!list) return;
  const locked = s.sendState !== 'idle';
  list.innerHTML = s.files.length
    ? s.files.map((f, i) => {
      const { name, dir } = splitPath(pathOf(f));
      const remove = locked ? '' : `<button class="btn-secondary" type="button" data-remove="${i}" title="Retirer" aria-label="Retirer ${escapeHtml(name)}"><i data-lucide="x"></i></button>`;
      return `<article class="data-tools__part ftx-file"><div><strong>${escapeHtml(name)}</strong><span>${dir ? `${escapeHtml(dir)} · ` : ''}${formatBytes(f.size)}</span></div><div class="ftx-file__actions">${previewButton('send', i, name)}${remove}</div></article>`;
    }).join('')
    : '<p class="security-tools__hint">Aucun fichier sélectionné.</p>';
  const folders = new Set(s.files.map((f) => splitPath(pathOf(f)).dir.split('/')[0]).filter(Boolean)).size;
  q('[data-send-summary]').textContent = s.files.length ? `${s.files.length} fichier(s)${folders ? ` dans ${folders} dossier(s)` : ''} · ${formatBytes(totalSize(s.files))}` : '';
  icons();
}

/** Ligne d'état d'un destinataire : réception réelle (rapportée par lui) puis enregistrement. */
function receiverDetail(r, pct) {
  if (r.state === 'waiting') return 'Connecté · en attente d\'acceptation';
  const got = `${Math.floor(pct)} % reçu · ${formatBytes(r.recv)} / ${formatBytes(r.total)} · ${r.recvFiles}/${r.nFiles} fichier(s)`;
  const saved = r.saved ? ` · enregistré : ${r.saved >= r.nFiles ? 'tout' : `${r.saved}/${r.nFiles} fichier(s)`}` : '';
  if (r.state === 'done') return `Tout reçu (${r.nFiles} fichier(s) · ${formatBytes(r.total)})${saved || ' · rien enregistré pour l\'instant'}`;
  if (r.state === 'closed') return `Déconnecté · ${got}${saved}`;
  return `${r.state === 'sent' ? 'Envoi terminé · ' : ''}${got}${r.state === 'sending' || r.state === 'sent' ? ` · ${formatRate(r.rate)}` : ''}${saved}`;
}

function renderReceivers() {
  const box = q('[data-receivers]');
  if (!box) return;
  const now = performance.now();
  const rows = [...s.receivers.values()];
  for (const r of rows) {
    if ((r.state === 'sending' || r.state === 'sent') && now - r.lastT >= 900) { r.rate = ((r.recv - r.lastRecv) * 1000) / (now - r.lastT); r.lastRecv = r.recv; r.lastT = now; }
  }
  box.innerHTML = rows.length
    ? rows.map((r, n) => {
      const pct = r.total ? (r.recv / r.total) * 100 : 100;
      return `<article class="data-tools__part ftx-file"><div><strong>Destinataire ${n + 1}</strong><span>${receiverDetail(r, pct)}</span></div>${progress(r.state === 'done' ? 100 : pct)}</article>`;
    }).join('')
    : (s.sendState === 'sharing' ? '<p class="security-tools__hint">En attente d\'un destinataire…</p>' : '');
  const lim = q('[data-recv-limit]');
  if (lim) {
    const max = maxReceivers(), used = usedSlots();
    const refused = s.refused ? ` · ${s.refused} connexion(s) refusée(s)` : '';
    lim.textContent = used >= max
      ? `Destinataires : ${used} / ${max} · limite atteinte, les nouvelles connexions sont refusées${refused}.`
      : `Destinataires : ${used} / ${max}${refused}.`;
  }
}

function renderIncoming() {
  const list = q('[data-recv-files]');
  if (!list) return;
  const now = performance.now();
  if (s.recvState === 'receiving' && now - s.lastT >= 900) { s.rate = ((s.recvGot - s.lastGot) * 1000) / (now - s.lastT); s.lastGot = s.recvGot; s.lastT = now; }
  list.innerHTML = s.incoming.map((f, i) => {
    const pct = f.size ? (f.got / f.size) * 100 : (f.url ? 100 : 0);
    const state = f.url ? (f.ok ? 'Prêt' : 'Incomplet') : s.recvState === 'receiving' ? `${Math.floor(pct)} %` : 'En attente';
    const btn = f.url ? `<div class="ftx-file__actions">${previewButton('recv', i, f.name)}<button class="btn-secondary" type="button" data-save="${i}"><i data-lucide="download"></i> Enregistrer</button></div>` : '';
    return `<article class="data-tools__part ftx-file"><div><strong>${escapeHtml(f.name)}</strong><span>${f.dir ? `${escapeHtml(f.dir)} · ` : ''}${formatBytes(f.size)} · ${state}</span></div>${btn}${s.recvState === 'receiving' || f.url ? progress(f.url ? 100 : pct) : ''}</article>`;
  }).join('');
  const sum = q('[data-recv-summary]');
  if (s.incoming.length) {
    const pct = s.recvTotal ? Math.min(100, (s.recvGot / s.recvTotal) * 100) : 100;
    sum.textContent = s.recvState === 'receiving'
      ? `${formatBytes(s.recvGot)} / ${formatBytes(s.recvTotal)} · ${Math.floor(pct)} % · ${formatRate(s.rate)}`
      : `${s.incoming.length} fichier(s) · ${formatBytes(s.recvTotal)}`;
  } else sum.textContent = '';
  icons();
}

function updateControls() {
  if (!s) return;
  const ss = s.sendState, rs = s.recvState;
  const sharing = ss === 'sharing';
  s.zone.setDisabled(!s.ready || ss !== 'idle');
  q('[data-action="pick-folder"]').disabled = !s.ready || ss !== 'idle';
  q('[data-max-recv]').disabled = !s.ready;
  q('[data-share]').hidden = !sharing;
  const start = q('[data-action="start"]');
  start.disabled = !s.ready || ss !== 'idle' || !s.files.length;
  start.title = !s.ready ? s.unsupportedMsg : ss !== 'idle' ? 'Partage déjà en cours.' : !s.files.length ? 'Ajoutez au moins un fichier.' : '';
  q('[data-action="stop"]').disabled = ss === 'idle';
  q('[data-action="clear"]').disabled = ss !== 'idle' || !s.files.length;
  renderSendFiles();

  const join = q('[data-join]');
  join.disabled = !s.ready || (rs !== 'idle' && rs !== 'done');
  q('[data-action="connect"]').disabled = !s.ready || (rs !== 'idle' && rs !== 'done');
  q('[data-action="accept"]').hidden = rs !== 'offered';
  q('[data-action="cancel"]').hidden = !['connecting', 'offered', 'receiving'].includes(rs);
  const ready = s.incoming.filter((f) => f.blob);
  const tree = ready.some((f) => f.dir);
  const picker = typeof window.showDirectoryPicker === 'function';
  const done = rs === 'done';
  // Le destinataire choisit : ZIP (arborescence si dossiers), dossier (Chrome / Edge), ou fichiers un par un.
  q('[data-action="save-all"]').hidden = !done || ready.length < 2;
  const zipBtn = q('[data-action="zip"]');
  zipBtn.hidden = !done || (!tree && ready.length < 2);
  zipBtn.lastChild.textContent = tree ? ' Télécharger en ZIP (arborescence)' : ' Télécharger en ZIP';
  q('[data-action="save-folder"]').hidden = !done || !tree || !picker;
}

/* ==========================================================================
   Gabarit
   ========================================================================== */
const CONTENT = `
  <div class="security-tools__layout ftx">
    <section class="security-tools__panel">
      <div class="security-tools__panel-heading"><div><h3>Envoyer</h3><p>Déposez les fichiers puis partagez le code avec le destinataire.</p></div></div>
      ${createDropzone({ id: 'send', title: 'Glissez-déposez vos fichiers ou dossiers ici', hint: 'ou cliquez pour choisir des fichiers · tous formats', label: 'Choisir les fichiers à envoyer', multiple: true })}
      <div class="security-tools__actions">
        <button class="btn-secondary" type="button" data-action="pick-folder"><i data-lucide="folder-up"></i> Choisir un dossier</button>
        <input type="file" data-folder-input webkitdirectory multiple hidden>
      </div>
      <div class="data-tools__parts" data-send-files></div>
      <p class="security-tools__hint" data-send-summary></p>
      <div class="security-tools__controls">
        <label class="security-tools__field">Nombre de destinataires
          <input type="number" data-max-recv min="1" max="50" step="1" value="1" inputmode="numeric">
        </label>
      </div>
      <p class="security-tools__hint">Le nombre de destinataires compte toutes les personnes servies pendant le partage, même celles qui ont fini : au-delà, les connexions sont refusées. Modifiable pendant le partage.</p>
      <div class="security-tools__actions">
        <button class="btn-primary" type="button" data-action="start" disabled><i data-lucide="send"></i> Créer le code</button>
        <button class="btn-secondary" type="button" data-action="stop" disabled><i data-lucide="square"></i> Arrêter le partage</button>
        <button class="btn-secondary" type="button" data-action="clear" disabled><i data-lucide="trash-2"></i> Vider la liste</button>
      </div>
      <div class="ftx-share" data-share hidden>
        <span class="security-tools__hint">Code à donner au destinataire</span>
        <div class="ftx-row">
          <output class="ftx-code" data-code aria-label="Code de partage"></output>
          <button class="btn-secondary" type="button" data-action="copy-code"><i data-lucide="copy"></i> Copier le code</button>
        </div>
        <div class="ftx-row security-tools__field">
          <input type="text" data-link readonly aria-label="Lien de partage">
          <button class="btn-secondary" type="button" data-action="copy-link"><i data-lucide="link"></i> Copier le lien</button>
        </div>
        <p class="security-tools__hint" data-recv-limit></p>
        <div class="data-tools__parts" data-receivers></div>
      </div>
    </section>
    <section class="security-tools__panel">
      <div class="security-tools__panel-heading"><div><h3>Recevoir</h3><p>Saisissez le code reçu de l'expéditeur.</p></div></div>
      <div class="ftx-row security-tools__field">
        <input type="text" class="ftx-code-input" data-join maxlength="${CODE_LEN}" autocomplete="off" spellcheck="false" placeholder="ABC123" aria-label="Code de transfert">
        <button class="btn-primary" type="button" data-action="connect"><i data-lucide="plug"></i> Se connecter</button>
      </div>
      <div class="security-tools__actions">
        <button class="btn-primary" type="button" data-action="accept" hidden><i data-lucide="download"></i> Recevoir</button>
        <button class="btn-secondary" type="button" data-action="save-all" hidden><i data-lucide="download"></i><span> Tout enregistrer (fichiers séparés)</span></button>
        <button class="btn-secondary" type="button" data-action="zip" hidden><i data-lucide="file-archive"></i><span> Télécharger en ZIP</span></button>
        <button class="btn-secondary" type="button" data-action="save-folder" hidden title="Recrée l'arborescence dans un dossier de votre choix."><i data-lucide="folder-down"></i> Enregistrer dans un dossier</button>
        <button class="btn-secondary" type="button" data-action="cancel" hidden><i data-lucide="x"></i> Annuler</button>
      </div>
      <p class="security-tools__hint" data-recv-summary></p>
      <div class="data-tools__parts" data-recv-files></div>
    </section>
  </div>
  <dialog class="file-preview" data-preview-dialog aria-labelledby="ftx-preview-name">
    <header class="file-preview__head">
      <div><strong id="ftx-preview-name" data-preview-name></strong><span data-preview-meta></span></div>
      <button class="btn-secondary" type="button" data-action="close-preview" title="Fermer" aria-label="Fermer l'aperçu"><i data-lucide="x"></i></button>
    </header>
    <div class="file-preview__body" data-preview-body></div>
  </dialog>
  <p class="security-tools__hint">Pair à pair (WebRTC) : les fichiers vont directement d'un navigateur à l'autre, chiffrés, sans limite de taille imposée. Seule la mise en relation passe par le serveur public PeerJS (connexion internet requise). Les fichiers reçus restent en mémoire jusqu'à leur enregistrement.</p>`;

/* ==========================================================================
   API publique du module
   ========================================================================== */
export function mount(container, ctx) {
  unmount();
  let unsupportedMsg = '';
  if (!window.isSecureContext) unsupportedMsg = 'Transfert indisponible : la page doit être servie en HTTPS (ou localhost).';
  else if (!window.RTCPeerConnection) unsupportedMsg = 'Transfert indisponible : WebRTC non pris en charge par ce navigateur.';

  ui = createSecurityUI(container, { content: CONTENT });
  s = {
    ctx, ready: !unsupportedMsg, unsupportedMsg,
    files: [], sendState: 'idle', peer: null, code: '', link: '', receivers: new Map(),
    recvState: 'idle', rpeer: null, rconn: null, incoming: [], pending: [], cur: null,
    previewUrl: '', previewToken: 0,
    refused: 0, saved: new Set(), lastReport: 0,
    recvTotal: 0, recvGot: 0, lastGot: 0, lastT: 0, rate: 0, renderTimer: 0, statsTimer: 0,
    zone: null,
  };
  s.zone = bindDropzone(ui, { id: 'send', multiple: true, folders: true, onFiles: addFiles });

  const dlg = q('[data-preview-dialog]');
  // Événement « close » asynchrone : ne vide rien si un autre aperçu a été rouvert entre-temps.
  dlg.addEventListener('close', () => { if (!dlg.open) closePreviewMedia(); }, { signal: ui.signal });
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); }, { signal: ui.signal }); // clic sur le fond

  ui.on('click', async (e) => {
    const pv = e.target.closest('[data-preview]');
    if (pv) {
      const [where, idx] = pv.dataset.preview.split(':');
      if (where === 'send') {
        const f = s.files[Number(idx)];
        const { name, dir } = splitPath(pathOf(f || {}));
        if (f) openPreview(f, name, `${dir ? `${dir} · ` : ''}${formatBytes(f.size)}`);
      } else {
        const f = s.incoming[Number(idx)];
        if (f?.blob) openPreview(f.blob, f.name, `${f.dir ? `${f.dir} · ` : ''}${formatBytes(f.size)}`);
      }
      return;
    }
    const rm = e.target.closest('[data-remove]');
    if (rm && s.sendState === 'idle') { s.files.splice(Number(rm.dataset.remove), 1); updateControls(); return; }
    const sv = e.target.closest('[data-save]');
    if (sv) { saveFile(Number(sv.dataset.save)); return; }
    switch (e.target.closest('[data-action]')?.dataset.action) {
      case 'start': startSharing(); break;
      case 'stop': stopSharing(); break;
      case 'clear': s.files = []; updateControls(); ui.setStatus('Liste vidée.'); break;
      case 'copy-code': await ui.copy(s.code, 'Code copié.'); break;
      case 'copy-link': await ui.copy(s.link, 'Lien copié.'); break;
      case 'connect': connect(); break;
      case 'accept': accept(); break;
      case 'save-all': saveAll(); break;
      case 'save-folder': saveToFolder(s.incoming.filter((f) => f.blob)).catch((err) => ui.setStatus(`Enregistrement impossible : ${err?.message || err}.`, 'error')); break;
      case 'zip': saveZip(s.incoming.filter((f) => f.blob)).catch((err) => ui.setStatus(`Archive impossible : ${err?.message || err}.`, 'error')); break;
      case 'pick-folder': q('[data-folder-input]').click(); break;
      case 'close-preview': q('[data-preview-dialog]').close(); break;
      case 'cancel': closeReceive(); ui.setStatus('Réception annulée.'); break;
      default: break;
    }
  });
  ui.on('input', (e) => {
    if (e.target.matches('[data-join]')) e.target.value = cleanCode(e.target.value);
    else if (e.target.matches('[data-max-recv]') && s.sendState === 'sharing') renderReceivers();
  });
  ui.on('change', (e) => {
    if (e.target.matches('[data-max-recv]')) { e.target.value = String(maxReceivers()); if (s.sendState === 'sharing') renderReceivers(); return; }
    if (!e.target.matches('[data-folder-input]')) return;
    const files = [...e.target.files];
    e.target.value = '';
    if (files.length) addFiles(files);
    else ui.setStatus('Dossier vide : aucun fichier à envoyer.', 'error');
  });
  ui.on('keydown', (e) => { if (e.key === 'Enter' && e.target.matches('[data-join]')) connect(); });
  ui.on('focusin', (e) => { if (e.target.matches('[data-link]')) e.target.select(); });

  // Rafraîchit débit et progression côté expéditeur.
  s.statsTimer = ui.setInterval(() => { if (s?.sendState === 'sharing' && s.receivers.size) renderReceivers(); }, 1000);

  const joinCode = cleanCode(new URLSearchParams(location.search).get('transfer'));
  if (joinCode) q('[data-join]').value = joinCode;
  updateControls();
  icons();
  if (!s.ready) ui.setStatus(unsupportedMsg, 'error');
  else if (joinCode) ui.setStatus('Code détecté dans le lien : cliquez sur « Se connecter ».');
  else ui.setStatus('Envoyez des fichiers à gauche, ou saisissez un code à droite pour en recevoir.');
}

export function unmount() {
  if (!s) return;
  try { q('[data-preview-dialog]')?.close(); } catch { /* ignoré */ }
  closePreviewMedia();
  stopSharing(true);
  closeReceive(true);
  clearIncoming();
  s = null;
  ui?.destroy();
  ui = null;
}
