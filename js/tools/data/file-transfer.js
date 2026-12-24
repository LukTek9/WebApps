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
 *    « Recevoir dans un dossier » : dossier choisi avant, chaque fichier y est écrit pendant le transfert et compte comme enregistré.
 *    ZIP et fichier seul : « Enregistrer sous » (showSaveFilePicker). Sans ces API (Firefox, Safari), téléchargement classique.
 *    Un fichier déjà présent n'est jamais écrasé dans un dossier choisi (« nom (1).ext ») ; seul un fichier partiel de ce transfert est supprimé.
 *    La connexion reste ouverte après « done » pour remonter les enregistrements ; fermée à la prochaine connexion, à l'arrêt ou au démontage.
 *  - Aperçu (envoi et réception) : image, vidéo, audio, PDF, texte, dans une fenêtre modale (.file-preview).
 *  - Protocole (DataConnection `raw`) : messages texte JSON (list par lots, accept, file, end, done) + morceaux binaires (ArrayBuffer).
 *    Contrôle de flux : `bufferedAmount` du canal (mémoire de l'expéditeur) et, si le destinataire l'annonce
 *    (`accept.flow`), au plus FLOW_WINDOW octets envoyés mais pas encore écrits chez lui (`progress.got`).
 *    Champ ignoré par une ancienne page : les deux versions restent compatibles dans les deux sens.
 *  - Longues listes : ROWS lignes affichées, les suivantes ajoutées au défilement ; à la réception, seules les lignes modifiées sont refaites.
 *  - Réception sur disque (OPFS, dossier `wat-transfer-<id>` gardé par un verrou navigator.locks) : morceaux écrits dans l'ordre par une file
 *    d'opérations, plusieurs fichiers reçus par segment (créer un fichier OPFS coûte ~50 ms sous Firefox) ; repli en mémoire si indisponible. Dossier supprimé à la réception suivante et au démontage ; restes d'onglets fermés supprimés au montage.
 *  - Anti-veille : écran gardé allumé (navigator.wakeLock) tant que l'outil est ouvert et la page visible.
 *  - Signalisation : serveur public PeerJS (mise en relation uniquement) ; les fichiers circulent directement entre navigateurs.
 *  - Nettoyage (arrêt / unmount) : Peer détruit, connexions fermées, URL d'objets révoquées, écouteurs retirés.
 */
import { bindDropzone, createDropzone, createSecurityUI, escapeHtml } from '../shared/security-tool-ui.js';
import { ZipWriter } from '../video/editor/export/formats.js';

/* ---------- Constantes ---------- */
const PEERJS_URL = 'https://cdn.jsdelivr.net/npm/peerjs@1.5.4/dist/peerjs.min.js';
const ID_PREFIX = 'wat-file-';
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // sans 0/O, 1/I/L
const CODE_LEN = 6;
const CONNECT_TIMEOUT_MS = 20000;
const CHUNK = 64 * 1024;            // taille d'un morceau (plafonnée par maxMessageSize du canal)
const READ_BLOCK = 4 * 1024 * 1024; // lecture des fichiers à envoyer : par gros blocs, chaque lecture pouvant être lente sur un téléphone
const READ_AHEAD = 4;               // blocs lus d'avance, en parallèle
const BUFFER_HIGH = 8 * 1024 * 1024; // pause de lecture au-delà
const BUFFER_LOW = 1024 * 1024;      // reprise sous ce seuil
const UI_MS = 250;
const LIST_BATCH = 400;             // fichiers par message « list » (reste sous maxMessageSize)
const TEXT_PREVIEW_MAX = 256 * 1024;
const ROWS = 50;                    // lignes ajoutées à la fois dans les listes
const DISK_PREFIX = 'wat-transfer-';
const WRITE_BATCH = 1024 * 1024;    // octets regroupés par écriture disque
const SEGMENT = 16 * 1024 * 1024;   // un segment est fermé (ses fichiers deviennent prêts) au-delà de cette taille
const FLOW_WINDOW = 32 * 1024 * 1024; // octets envoyés en avance sur l'écriture du destinataire
const FLOW_STEP = 8 * 1024 * 1024;  // écriture signalée au moins tous les FLOW_STEP (doit rester < FLOW_WINDOW)
const MEMORY_MAX = 1024 ** 3;       // en dessous, réception en mémoire si le disque manque de place ; au-delà, toujours sur disque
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
/** Icônes des nouvelles lignes ; sans data-lucide ensuite, sinon Lucide refait celles de toute la liste à chaque appel. */
function rowIcons(list) {
  if (!list.querySelector('i[data-lucide]')) return;
  icons();
  list.querySelectorAll('svg[data-lucide]').forEach((el) => el.removeAttribute('data-lucide'));
}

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
  const r = { id: conn.peer, conn, sent: 0, recv: 0, recvFiles: 0, saved: 0, nFiles: s.files.length, total: totalSize(s.files), state: 'waiting', rate: 0, lastRecv: 0, lastT: 0, flow: false, wake: null };
  s.receivers.set(conn.peer, r);
  const drop = () => {
    if (!s?.receivers.has(conn.peer)) return;
    if (r.state === 'waiting') s.receivers.delete(conn.peer); // parti sans rien recevoir : place rendue
    else if (r.state !== 'done') r.state = 'closed';
    r.closed = true; r.wake?.();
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
    if (m?.t === 'accept' && r.state === 'waiting') { r.flow = Boolean(m.flow); sendAll(r); }
    else if (m?.t === 'progress') { r.recv = Math.min(r.total, Math.max(r.recv, Number(m.got) || 0)); r.recvFiles = Math.min(r.nFiles, Number(m.files) || 0); r.wake?.(); renderReceivers(); }
    else if (m?.t === 'saved') { r.saved = Math.min(r.nFiles, Number(m.n) || 0); renderReceivers(); }
    else if (m?.t === 'done') { r.state = 'done'; r.recv = r.total; r.recvFiles = r.nFiles; renderReceivers(); }
  });
  conn.on('close', drop);
  conn.on('error', drop);
}

/** Découpe les fichiers en blocs ; la lecture d'un bloc démarre quand il est demandé (fichier vide : un bloc vide). */
function* readBlocks(files) {
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    let off = 0;
    do {
      const end = Math.min(off + READ_BLOCK, f.size);
      const read = f.slice(off, end).arrayBuffer();
      read.catch(() => { /* erreur traitée par sendAll, si ce bloc est atteint */ });
      yield { f, i, read, first: !off, last: end >= f.size };
      off = end;
    } while (off < f.size);
  }
}

async function sendAll(r) {
  const st = s;
  r.state = 'sending'; r.lastT = performance.now();
  renderReceivers();
  const dc = r.conn.dataChannel;
  const max = Number(r.conn.peerConnection?.sctp?.maxMessageSize) || 0;
  const chunk = max > 1024 ? Math.min(CHUNK, max - 64) : 16 * 1024;
  try {
    const blocks = readBlocks(st.files), ahead = [];
    for (;;) {
      while (ahead.length < READ_AHEAD) { const next = blocks.next(); if (next.done) break; ahead.push(next.value); }
      if (!ahead.length) break;
      const { f, i, read, first, last } = ahead.shift();
      const buf = await read;
      if (first && !sendJson(r.conn, { t: 'file', i, name: f.name, size: f.size, type: f.type })) throw new Error('canal fermé');
      for (let off = 0; off < buf.byteLength; off += chunk) {
        if (s !== st || r.closed || dc?.readyState !== 'open') throw new Error('canal fermé');
        await drain(dc);
        while (r.flow && !r.closed && r.sent - r.recv > FLOW_WINDOW) await new Promise((resolve) => { r.wake = resolve; });
        if (s !== st || r.closed || dc.readyState !== 'open') throw new Error('canal fermé');
        const part = new Uint8Array(buf, off, Math.min(chunk, buf.byteLength - off));
        r.conn.send(part);
        r.sent += part.byteLength;
      }
      if (last && !sendJson(r.conn, { t: 'end', i })) throw new Error('canal fermé');
    }
    r.state = 'sent';
  } catch {
    if (s === st && r.state !== 'done') r.state = 'closed';
  }
  if (s === st) renderReceivers();
}

function stopSharing(silent) {
  if (!s) return;
  for (const r of s.receivers.values()) { r.closed = true; r.wake?.(); try { r.conn.close(); } catch { /* ignoré */ } }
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
    const fail = async (msg) => {
      if (s?.rpeer !== peer) return;
      if (s.disk) { onDisk(closeSegment); await s.disk.queue; } // garde tout ce qui est déjà arrivé en entier
      if (s?.rpeer !== peer) return;
      if (s.recvState === 'done') { closeReceive(true); return; }
      closeReceive(); ui.setStatus(msg, 'error');
    };
    const timer = setTimeout(() => { if (s?.recvState === 'connecting') fail('Aucune réponse de l\'expéditeur. Vérifiez le code.'); }, CONNECT_TIMEOUT_MS);
    peer.on('error', (e) => { clearTimeout(timer); if (s?.rpeer === peer && s.recvState !== 'done') fail(peerErrorMessage(e, 'recv')); });
    const conn = peer.connect(ID_PREFIX + code, { reliable: true, serialization: 'raw' });
    s.rconn = conn;
    conn.on('open', () => { clearTimeout(timer); });
    conn.on('data', (d) => { if (s?.rpeer === peer) onIncoming(d); });
    conn.on('close', () => {
      if (s?.rpeer !== peer) return;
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
        const { name, dir } = splitPath(f?.name);
        s.pending.push({ i: s.pending.length, name: uniqueName(name, dir), dir, size: Math.max(0, Number(f?.size) || 0), type: String(f?.type || ''), parts: [], held: 0, got: 0, ended: false, at: 0, stored: 0, url: '', blob: null });
      }
      if (m.more) return;
      s.incoming = s.pending; s.pending = []; s.names.clear();
      s.recvTotal = totalSize(s.incoming);
      s.recvState = 'offered';
      renderIncoming(); updateControls();
      ui.setStatus(`${s.incoming.length} fichier(s) proposé(s) · ${formatBytes(s.recvTotal)}. Cliquez sur « Recevoir ».`, 'success');
    } else if (m.t === 'file' && s.recvState === 'receiving') {
      s.cur = s.incoming[Number(m.i)] || null;
    } else if (m.t === 'end' && s.recvState === 'receiving') {
      const f = s.incoming[Number(m.i)];
      s.cur = null;
      if (f && !f.ended) endFile(f);
    }
    return;
  }
  const f = s.cur;
  if (s.recvState !== 'receiving' || !f || f.ended || !(d instanceof ArrayBuffer)) return;
  f.parts.push(d); f.held += d.byteLength; f.got += d.byteLength; s.recvGot += d.byteLength;
  touchRow(f);
  if (!s.disk) { s.recvStored += d.byteLength; reportProgress(); }
  else if (f.held >= WRITE_BATCH) flushFile(f);
}

/** numbered('photo.jpg', 1) → « photo (1).jpg » ; 0 → nom inchangé. */
const numbered = (name, n) => (n ? name.replace(/^([^]+?)(\.[^.]*)?$/, (_, base, ext = '') => `${base} (${n})${ext}`) : name);

/** Nom libre dans ce dossier de la liste (sinon un fichier écraserait l'autre à l'enregistrement). */
function uniqueName(name, dir) {
  const key = (n) => `${dir}/${numbered(name, n)}`.toLowerCase();
  let n = 0;
  while (s.names.has(key(n))) n += 1;
  s.names.add(key(n));
  return numbered(name, n);
}

/** Fichier entièrement reçu : prêt tout de suite en mémoire, ou une fois écrit et fermé sur le disque. */
function endFile(f) {
  f.ended = true;
  s.recvEnded += 1;
  const last = s.recvEnded === s.incoming.length;
  if (!s.disk) { readyFile(f, new Blob(f.parts)); return; }
  if (f.held || !f.got) flushFile(f);
  onDisk(async (disk) => {
    disk.seg.files.push(f);
    if (last || disk.seg.size >= disk.segment) await closeSegment(disk);
  });
}

function readyFile(f, data) {
  f.parts = [];
  f.blob = new Blob([data], { type: f.type || 'application/octet-stream' });
  f.url = URL.createObjectURL(f.blob);
  f.ok = f.blob.size === f.size;
  s.recvFiles += 1;
  if (s.disk?.folder && f.ok) s.saved.add(f);
  touchRow(f);
  reportProgress();
  if (s.recvFiles === s.incoming.length) finishReceive();
}

/** Remonte à l'expéditeur ce qui est réellement reçu et écrit (~2 fois par seconde, et au moins tous les FLOW_STEP). */
function reportProgress() {
  const t = performance.now();
  if (t - s.lastReport < 500 && s.recvStored - s.reported < FLOW_STEP) return;
  s.lastReport = t; s.reported = s.recvStored;
  sendJson(s.rconn, { t: 'progress', got: s.recvStored, files: s.recvFiles });
  if (s.disk?.folder) reportSaved();
}
const reportSaved = () => sendJson(s.rconn, { t: 'saved', n: s.saved.size });

/* ---------- Écriture sur l'appareil : stockage temporaire (OPFS) ou dossier choisi ---------- */

/**
 * Destination d'une réception. open(f) crée un fichier { handle, writer, dir? } ; `segment` : taille à partir de laquelle il est fermé (0 = un par fichier reçu) ;
 * remove() : supprime le stockage temporaire (absent pour un dossier de l'utilisateur, jamais supprimé) ; `folder` : dossier choisi, sinon null.
 */
const newDisk = (props) => ({ folder: null, segment: 0, queue: Promise.resolve(), closed: false, seg: null, savings: [], busyUntil: 0, ...props });

/** Dossier temporaire de cette réception, verrouillé tant que l'onglet vit ; null si le navigateur ne le permet pas. */
async function openDisk() {
  if (!window.FileSystemFileHandle?.prototype.createWritable || !navigator.locks) return null;
  const name = DISK_PREFIX + crypto.randomUUID();
  let unlock;
  try {
    const root = await navigator.storage.getDirectory(); // refusé en navigation privée (Firefox)
    await new Promise((resolve, reject) => {
      navigator.locks.request(name, () => new Promise((release) => { unlock = release; resolve(); })).catch(reject);
    });
    const dir = await root.getDirectoryHandle(name, { create: true });
    let n = 0;
    return newDisk({
      segment: SEGMENT,
      open: async () => {
        const handle = await dir.getFileHandle(String(n++), { create: true });
        return { handle, writer: await handle.createWritable() };
      },
      remove: () => root.removeEntry(name, { recursive: true }).catch(() => { /* repris par sweepDisks */ }).then(unlock),
    });
  } catch { unlock?.(); return null; }
}

/** Crée les fichiers reçus sous `root`, arborescence conservée, sans jamais toucher à un fichier déjà présent. */
function folderWriter(root) {
  const dirs = new Map([['', root]]);
  const getDir = async (path) => {
    if (dirs.has(path)) return dirs.get(path);
    const cut = path.lastIndexOf('/');
    const parent = await getDir(cut < 0 ? '' : path.slice(0, cut));
    const handle = await parent.getDirectoryHandle(path.slice(cut + 1), { create: true });
    dirs.set(path, handle);
    return handle;
  };
  return async (f) => {
    const dir = await getDir(f.dir);
    let base = f.name;
    for (let n = 0; ; n++) {
      const name = numbered(base, n);
      try { await dir.getFileHandle(name); } catch (e) {
        if (e?.name === 'TypeMismatchError') continue; // un dossier porte ce nom
        if (e?.name === 'TypeError' && base === f.name) { base = `_${base}_`; n = -1; continue; } // nom refusé par le navigateur (.lnk, CON…)
        if (e?.name !== 'NotFoundError') throw e;
        const handle = await dir.getFileHandle(name, { create: true });
        try { return { handle, dir, writer: await handle.createWritable() }; } catch (err) { await dir.removeEntry(name).catch(() => {}); throw err; }
      }
    }
  };
}

/** Abandonne un fichier en cours d'écriture ; dans un dossier de l'utilisateur, le fichier partiel est retiré. */
async function discard({ handle, writer, dir }) {
  await writer.abort().catch(() => {});
  await dir?.removeEntry(handle.name).catch(() => {});
}

const diskError = (e) => {
  if (e?.name === 'QuotaExceededError') return 'espace de stockage plein, libérez de la place';
  if (e?.name === 'NotAllowedError') return 'accès refusé, autorisez l\'écriture ou choisissez un autre emplacement';
  return e?.message || String(e);
};

/** Enchaîne une opération disque ; la première erreur arrête la réception (fichiers déjà prêts conservés). */
function onDisk(op) {
  const { disk } = s;
  disk.queue = disk.queue.then(() => (disk.closed ? undefined : op(disk))).catch((e) => {
    if (disk.closed) return;
    closeReceive();
    ui.setStatus(`Réception arrêtée : ${diskError(e)}. Relancez ensuite le transfert.`, 'error');
  });
}

/** Écrit à la suite les morceaux en attente du fichier. */
function flushFile(f) {
  const { parts, held } = f;
  f.parts = []; f.held = 0;
  onDisk(async (disk) => {
    disk.seg ??= { ...(await disk.open(f)), size: 0, files: [] };
    if (!f.stored) f.at = disk.seg.size;
    const data = new Uint8Array(held);
    let at = 0;
    for (const p of parts) { data.set(new Uint8Array(p), at); at += p.byteLength; }
    await disk.seg.writer.write(data);
    disk.seg.size += held; f.stored += held;
    if (disk.closed) return;
    s.recvStored += held;
    reportProgress();
  });
}

/** Ferme le segment en cours : ses fichiers complets deviennent prêts (aucun : segment abandonné). */
async function closeSegment(disk) {
  const { seg } = disk;
  if (!seg) return;
  disk.seg = null;
  if (!seg.files.length) { await discard(seg); return; }
  try { await seg.writer.close(); } catch (e) { await discard(seg); throw e; }
  const file = await seg.handle.getFile();
  if (disk.closed) return;
  for (const f of seg.files) readyFile(f, file.slice(f.at, f.at + f.got));
}

/** Arrête les écritures ; les fichiers déjà complets restent lisibles. */
function stopDisk() {
  const { disk } = s;
  if (!disk || disk.closed) return;
  disk.closed = true;
  disk.queue = disk.queue.then(() => disk.seg && discard(disk.seg));
}

/** Oublie la destination ; un stockage temporaire est supprimé, une fois finis les enregistrements qui le lisent. */
async function dropDisk() {
  if (!s.disk) return;
  stopDisk();
  const { disk } = s;
  s.disk = null;
  await Promise.allSettled([disk.queue, ...disk.savings]);
  // shortcut: fin d'un téléchargement classique invisible pour la page, délai estimé (20 Mo/s + 30 s) ; à revoir si le navigateur l'expose un jour.
  setTimeout(() => disk.remove?.(), disk.busyUntil ? Math.max(0, disk.busyUntil - Date.now()) + 30000 : 0);
}

/** Supprime les dossiers laissés par des onglets fermés (verrou libre) ; ceux des onglets actifs sont intacts. */
async function sweepDisks() {
  try {
    const root = await navigator.storage.getDirectory();
    const names = [];
    for await (const name of root.keys()) if (name.startsWith(DISK_PREFIX)) names.push(name);
    for (const name of names) {
      await navigator.locks.request(name, { ifAvailable: true }, (lock) => lock && root.removeEntry(name, { recursive: true })).catch(() => {});
    }
  } catch { /* OPFS indisponible */ }
}

/** Remonte le nombre de fichiers enregistrés par le destinataire. */
function markSaved(files) {
  const current = files.filter((f) => f.blob); // vide si une autre réception a commencé entre-temps
  if (!s || !current.length) return;
  current.forEach((f) => s.saved.add(f));
  reportSaved();
}

/** Espace annoncé par le navigateur, indicatif : Chrome n'annonce jamais plus de 10 Go, même s'il en reste davantage. */
async function freeSpace() {
  try { const e = await navigator.storage.estimate(); return e.quota - e.usage; } catch { return Infinity; }
}

/** Démarre la réception, dans le dossier `root` s'il est donné. */
async function accept(root) {
  if (!s || s.recvState !== 'offered' || !s.rconn) return;
  const conn = s.rconn;
  s.recvState = 'receiving';
  s.recvGot = 0; s.recvStored = 0; s.reported = 0; s.recvFiles = 0; s.recvEnded = 0; s.lastGot = 0; s.lastT = performance.now(); s.rate = 0; s.lastReport = 0;
  s.saved.clear();
  updateControls();
  let disk = root ? newDisk({ folder: root, open: folderWriter(root) }) : await openDisk();
  let free = disk && !root ? await freeSpace() : Infinity;
  if (free < s?.recvTotal && s.recvTotal > MEMORY_MAX) {
    // Firefox plafonne un site à 10 Go, sauf stockage persistant (accord demandé à l'utilisateur).
    ui.setStatus('Gros transfert : si le navigateur le demande, autorisez le stockage persistant pour lever sa limite d\'espace.');
    await navigator.storage.persist?.().catch(() => { /* refusé : on reçoit quand même */ });
    free = await freeSpace();
  }
  const stale = s?.rconn !== conn || s.recvState !== 'receiving';
  if (disk && (stale || (free < s.recvTotal && s.recvTotal <= MEMORY_MAX))) {
    disk.remove?.();
    disk = null;
  }
  if (stale) return;
  s.disk = disk;
  sendJson(conn, { t: 'accept', flow: true });
  renderIncoming();
  ui.setStatus(`Réception ${root ? `dans « ${root.name} »` : 'en cours'}… Gardez cet onglet ouvert.${disk && free < s.recvTotal ? ` Le navigateur annonce ${formatBytes(Math.max(0, free))} libres : si la place manque, la réception s'arrêtera et les fichiers déjà complets seront gardés.` : ''}`);
}

async function acceptInFolder() {
  const root = await pick('showDirectoryPicker', { mode: 'readwrite' });
  if (root) accept(root);
  else if (s?.recvState === 'offered') ui.setStatus('Aucun dossier choisi. Les fichiers attendent toujours votre accord.');
}

function finishReceive() {
  s.recvState = 'done';
  sendJson(s.rconn, { t: 'done' });
  const folder = s.disk?.folder;
  if (folder) reportSaved();
  updateRows(); updateControls();
  // Connexion gardée ouverte : l'expéditeur y reçoit les enregistrements (`saved`).
  const bad = s.incoming.filter((f) => !f.ok).length;
  ui.setStatus(bad ? `${bad} fichier(s) incomplet(s) : relancez le transfert.` : `Transfert terminé : ${s.incoming.length} fichier(s) ${folder ? `enregistré(s) dans « ${folder.name} »` : 'à enregistrer'}.`, bad ? 'error' : 'success');
}

/** Ligne à rafraîchir (au plus toutes les UI_MS). */
function touchRow(f) {
  s.touched.add(f);
  s.renderTimer ||= setTimeout(updateRows, UI_MS);
}

/* ---------- Enregistrement ---------- */

/** Sélecteur natif, à ouvrir dès le clic (geste exigé) ; null si l'utilisateur annule. */
async function pick(picker, options) {
  try { return await window[picker]({ id: 'wat-file-transfer', ...options }); }
  catch (e) { if (e?.name === 'AbortError') return null; throw e; }
}
const canPick = (picker) => typeof window[picker] === 'function';

/** Suit un enregistrement : ses données temporaires sont gardées jusqu'à la fin, ses erreurs affichées. */
function saving(promise) {
  s.disk?.savings.push(promise);
  promise.catch((e) => ui?.setStatus(`Enregistrement impossible : ${diskError(e)}.`, 'error'));
}

/** Téléchargement classique lancé : garde ses données temporaires le temps estimé. */
function downloading(disk, bytes) {
  if (disk) disk.busyUntil = Math.max(Date.now(), disk.busyUntil) + bytes / 20000;
}

/** « Enregistrer sous » : emplacement demandé d'abord, contenu préparé ensuite ; false si annulé. */
async function saveAs(suggestedName, getBlob) {
  const handle = await pick('showSaveFilePicker', { suggestedName });
  if (!handle) { ui?.setStatus('Enregistrement annulé.'); return false; }
  const blob = await getBlob();
  ui?.setStatus(`Enregistrement de « ${handle.name} »…`);
  const writer = await handle.createWritable();
  try { await writer.write(blob); await writer.close(); } catch (e) { await discard({ writer }); throw e; }
  ui?.setStatus(`« ${handle.name} » enregistré.`, 'success');
  return true;
}

function downloadFile(f) {
  const a = Object.assign(document.createElement('a'), { href: f.url, download: f.name });
  document.body.append(a); a.click(); a.remove();
  downloading(s.disk, f.blob.size);
  markSaved([f]);
}

async function saveFile(f) {
  if (!f?.url) return;
  const { blob } = f;
  if (!canPick('showSaveFilePicker')) downloadFile(f);
  else if (await saveAs(f.name, () => blob)) markSaved([f]);
}

/** Tout enregistrer en fichiers individuels (téléchargements successifs, à plat, sans fenêtre par fichier). */
async function saveAll() {
  const st = s;
  for (const f of st.incoming.filter((x) => x.blob)) {
    if (s !== st || !f.blob) return;
    downloadFile(f);
    await new Promise((r) => setTimeout(r, 400)); // laisse le navigateur traiter chaque téléchargement
  }
}

async function saveToFolder(files) {
  const items = files.map((f) => [f, f.blob]);
  const root = await pick('showDirectoryPicker', { mode: 'readwrite' });
  if (!root) { ui?.setStatus('Enregistrement annulé.'); return; }
  ui?.setStatus('Enregistrement dans le dossier choisi…');
  const open = folderWriter(root);
  for (const [f, blob] of items) {
    const out = await open(f);
    try { await out.writer.write(blob); await out.writer.close(); } catch (e) { await discard(out); throw e; }
  }
  markSaved(files);
  ui?.setStatus(`${items.length} fichier(s) enregistré(s) dans « ${root.name} »${files.some((f) => f.dir) ? ', arborescence conservée' : ''}.`, 'success');
}

async function saveZip(files) {
  const st = s, { disk } = s;
  const entries = files.map((f) => [f.dir ? `${f.dir}/${f.name}` : f.name, f.blob]);
  const tops = new Set(files.map((f) => f.dir.split('/')[0]));
  const name = `${(tops.size === 1 && [...tops][0]) || 'transfert'}.zip`;
  const build = async () => {
    ui?.setStatus('Création de l\'archive ZIP…');
    const zip = new ZipWriter();
    for (const [path, blob] of entries) await zip.add(path, blob);
    return zip.finish();
  };
  if (canPick('showSaveFilePicker')) { if (await saveAs(name, build)) markSaved(files); return; }
  const blob = await build();
  if (s !== st) return;
  ui.download(blob, name, 'application/zip');
  downloading(disk, blob.size);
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

function previewButton(where, name) {
  return `<button class="btn-secondary" type="button" data-preview="${where}" title="Aperçu" aria-label="Aperçu de ${escapeHtml(name)}"><i data-lucide="eye"></i></button>`;
}

function closeReceive(keepFiles) {
  if (!s) return;
  clearTimeout(s.renderTimer); s.renderTimer = 0; s.touched.clear();
  stopDisk();
  try { s.rconn?.close(); } catch { /* ignoré */ }
  try { s.rpeer?.destroy(); } catch { /* ignoré */ }
  s.rconn = null; s.rpeer = null; s.cur = null;
  if (!keepFiles) {
    // Fichiers déjà complets conservés ; les morceaux d'un transfert interrompu sont libérés.
    s.incoming = s.incoming.filter((f) => f.url);
    s.incoming.forEach((f) => { f.parts = []; });
    if (!s.incoming.length) dropDisk();
  }
  s.recvState = s.incoming.length ? 'done' : 'idle';
  if (keepFiles) renderIncomingSummary(); else renderIncoming();
  updateControls();
}

function clearIncoming() {
  if (!s) return;
  s.incoming.forEach((f) => { if (f.url) URL.revokeObjectURL(f.url); f.parts = []; f.blob = null; });
  dropDisk();
  s.incoming = []; s.pending = []; s.names.clear(); s.saved.clear();
  s.recvTotal = 0; s.recvGot = 0;
  renderIncoming();
}

/* ==========================================================================
   Rendu
   ========================================================================== */
function progress(pct) {
  return `<div class="fcmp-progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(pct)}"><div style="width:${pct.toFixed(1)}%"></div></div>`;
}

function sendRow(f) {
  const { name, dir } = splitPath(pathOf(f));
  return `<article class="data-tools__part ftx-file"><div><strong>${escapeHtml(name)}</strong><span>${dir ? `${escapeHtml(dir)} · ` : ''}${formatBytes(f.size)}</span></div><div class="ftx-file__actions">${previewButton('send', name)}<button class="btn-secondary" type="button" data-remove title="Retirer" aria-label="Retirer ${escapeHtml(name)}"><i data-lucide="x"></i></button></div></article>`;
}

function recvRow(f) {
  const pct = f.size ? Math.min(100, (f.got / f.size) * 100) : (f.url ? 100 : 0);
  const saved = s.disk?.folder; // déjà écrit dans le dossier choisi
  const state = f.url ? (f.ok ? (saved ? 'Enregistré' : 'Prêt') : 'Incomplet') : s.recvState === 'receiving' ? `${Math.floor(pct)} %` : 'En attente';
  const btn = f.url ? `<div class="ftx-file__actions">${previewButton('recv', f.name)}${saved ? '' : '<button class="btn-secondary" type="button" data-save><i data-lucide="download"></i> Enregistrer</button>'}</div>` : '';
  return `<article class="data-tools__part ftx-file"><div><strong>${escapeHtml(f.name)}</strong><span>${f.dir ? `${escapeHtml(f.dir)} · ` : ''}${formatBytes(f.size)} · ${state}</span></div>${btn}${s.recvState === 'receiving' || f.url ? progress(f.url ? 100 : pct) : ''}</article>`;
}

/** Complète la liste (`send` ou `recv`) jusqu'à `count` lignes ; la ligne n de la liste est toujours le fichier n. */
function showRows(where, count) {
  const list = q(`[data-${where}-files]`);
  const [files, row] = where === 'send' ? [s.files, sendRow] : [s.incoming, recvRow];
  const from = s.shown[where];
  if (from >= Math.min(count, files.length)) return;
  if (!from) list.replaceChildren();
  list.insertAdjacentHTML('beforeend', files.slice(from, count).map(row).join(''));
  s.shown[where] = Math.min(count, files.length);
  rowIcons(list);
}

/** Position dans la liste de la ligne qui contient `el`. */
function rowIndex(el) {
  const row = el.closest('.ftx-file');
  return [...row.parentElement.children].indexOf(row);
}

function removeFile(btn) {
  const i = rowIndex(btn);
  s.files.splice(i, 1);
  btn.closest('.ftx-file').remove();
  s.shown.send -= 1;
  renderSendFiles(); updateControls();
}

/** Affiche les fichiers ajoutés à la suite des lignes déjà présentes. */
function renderSendFiles() {
  if (s.files.length) showRows('send', Math.max(ROWS, s.shown.send));
  else {
    s.shown.send = 0;
    q('[data-send-files]').innerHTML = '<p class="security-tools__hint">Aucun fichier sélectionné.</p>';
  }
  const folders = new Set(s.files.map((f) => splitPath(pathOf(f)).dir.split('/')[0]).filter(Boolean)).size;
  q('[data-send-summary]').textContent = s.files.length ? `${s.files.length} fichier(s)${folders ? ` dans ${folders} dossier(s)` : ''} · ${formatBytes(totalSize(s.files))}` : '';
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

/** Refait la liste (mêmes lignes visibles, même défilement) : nouvelle liste ou changement d'état. */
function renderIncoming() {
  const list = q('[data-recv-files]');
  const top = list.scrollTop, count = Math.max(ROWS, s.shown.recv);
  list.replaceChildren();
  s.shown.recv = 0;
  showRows('recv', count);
  list.scrollTop = top;
  renderIncomingSummary();
}

/** Pendant la réception : refait seulement les lignes affichées qui ont changé. */
function updateRows() {
  if (!s) return;
  clearTimeout(s.renderTimer); s.renderTimer = 0;
  const list = q('[data-recv-files]');
  for (const f of s.touched) if (f.i < s.shown.recv) list.children[f.i].outerHTML = recvRow(f);
  s.touched.clear();
  rowIcons(list);
  renderIncomingSummary();
}

function renderIncomingSummary() {
  const now = performance.now();
  if (s.recvState === 'receiving' && now - s.lastT >= 900) { s.rate = ((s.recvGot - s.lastGot) * 1000) / (now - s.lastT); s.lastGot = s.recvGot; s.lastT = now; }
  const sum = q('[data-recv-summary]');
  if (s.incoming.length) {
    const pct = s.recvTotal ? Math.min(100, (s.recvGot / s.recvTotal) * 100) : 100;
    sum.textContent = s.recvState === 'receiving'
      ? `${formatBytes(s.recvGot)} / ${formatBytes(s.recvTotal)} · ${Math.floor(pct)} % · ${formatRate(s.rate)}`
      : `${s.incoming.length} fichier(s) · ${formatBytes(s.recvTotal)}`;
  } else sum.textContent = '';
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
  q('[data-send-files]').classList.toggle('is-locked', ss !== 'idle');

  const join = q('[data-join]');
  join.disabled = !s.ready || (rs !== 'idle' && rs !== 'done');
  q('[data-action="connect"]').disabled = !s.ready || (rs !== 'idle' && rs !== 'done');
  q('[data-action="accept"]').hidden = rs !== 'offered';
  q('[data-action="accept-folder"]').hidden = rs !== 'offered' || !canPick('showDirectoryPicker');
  q('[data-action="cancel"]').hidden = !['connecting', 'offered', 'receiving'].includes(rs);
  const ready = s.incoming.filter((f) => f.blob);
  const tree = ready.some((f) => f.dir);
  const done = rs === 'done' && !s.disk?.folder; // dossier choisi avant : tout y est déjà
  // Le destinataire choisit : ZIP (arborescence si dossiers), dossier (Chrome / Edge), ou fichiers un par un.
  q('[data-action="save-all"]').hidden = !done || ready.length < 2;
  const zipBtn = q('[data-action="zip"]');
  zipBtn.hidden = !done || (!tree && ready.length < 2);
  zipBtn.lastChild.textContent = tree ? ' Télécharger en ZIP (arborescence)' : ' Télécharger en ZIP';
  q('[data-action="save-folder"]').hidden = !done || !ready.length || !canPick('showDirectoryPicker');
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
      <p class="security-tools__hint">Au-delà, les connexions sont refusées. Modifiable pendant le partage.</p>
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
        <button class="btn-secondary" type="button" data-action="accept-folder" hidden title="Les fichiers y sont écrits directement, arborescence conservée."><i data-lucide="folder-down"></i> Recevoir dans un dossier</button>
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
  <p class="security-tools__hint">Pair à pair chiffré (WebRTC), sans limite de taille, mise en relation via PeerJS. Internet requis.</p>`;

/** Garde l'écran allumé ; le navigateur rend le verrou dès que la page est masquée. Refus ou API absente : sans effet. */
async function keepAwake() {
  if (!s || s.awake || document.hidden || !navigator.wakeLock) return;
  const st = s;
  st.awake = 'pending';
  try {
    const lock = await navigator.wakeLock.request('screen');
    if (s !== st) { lock.release().catch(() => {}); return; }
    lock.addEventListener('release', () => { st.awake = null; });
    st.awake = lock.released ? null : lock;
  } catch { st.awake = null; }
}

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
    shown: { send: 0, recv: 0 }, touched: new Set(), names: new Set(), disk: null,
    recvTotal: 0, recvGot: 0, recvStored: 0, reported: 0, recvFiles: 0, recvEnded: 0, lastGot: 0, lastT: 0, rate: 0, renderTimer: 0, statsTimer: 0,
    zone: null, awake: null,
  };
  s.zone = bindDropzone(ui, { id: 'send', multiple: true, folders: true, onFiles: addFiles });

  for (const where of ['send', 'recv']) {
    const list = q(`[data-${where}-files]`);
    list.addEventListener('scroll', () => {
      if (list.scrollTop + list.clientHeight > list.scrollHeight - 600) showRows(where, s.shown[where] + ROWS);
    }, { signal: ui.signal, passive: true });
  }

  const dlg = q('[data-preview-dialog]');
  // Événement « close » asynchrone : ne vide rien si un autre aperçu a été rouvert entre-temps.
  dlg.addEventListener('close', () => { if (!dlg.open) closePreviewMedia(); }, { signal: ui.signal });
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); }, { signal: ui.signal }); // clic sur le fond

  ui.on('click', async (e) => {
    const pv = e.target.closest('[data-preview]');
    if (pv) {
      const idx = rowIndex(pv);
      if (pv.dataset.preview === 'send') {
        const f = s.files[idx];
        const { name, dir } = splitPath(pathOf(f || {}));
        if (f) openPreview(f, name, `${dir ? `${dir} · ` : ''}${formatBytes(f.size)}`);
      } else {
        const f = s.incoming[idx];
        if (f?.blob) openPreview(f.blob, f.name, `${f.dir ? `${f.dir} · ` : ''}${formatBytes(f.size)}`);
      }
      return;
    }
    const rm = e.target.closest('[data-remove]');
    if (rm && s.sendState === 'idle') { removeFile(rm); return; }
    const sv = e.target.closest('[data-save]');
    if (sv) { saving(saveFile(s.incoming[rowIndex(sv)])); return; }
    switch (e.target.closest('[data-action]')?.dataset.action) {
      case 'start': startSharing(); break;
      case 'stop': stopSharing(); break;
      case 'clear': s.files = []; renderSendFiles(); updateControls(); ui.setStatus('Liste vidée.'); break;
      case 'copy-code': await ui.copy(s.code, 'Code copié.'); break;
      case 'copy-link': await ui.copy(s.link, 'Lien copié.'); break;
      case 'connect': connect(); break;
      case 'accept': accept(); break;
      case 'accept-folder': acceptInFolder().catch((err) => ui?.setStatus(`Dossier inaccessible : ${diskError(err)}.`, 'error')); break;
      case 'save-all': saving(saveAll()); break;
      case 'save-folder': saving(saveToFolder(s.incoming.filter((f) => f.blob))); break;
      case 'zip': saving(saveZip(s.incoming.filter((f) => f.blob))); break;
      case 'pick-folder': q('[data-folder-input]').click(); break;
      case 'close-preview': q('[data-preview-dialog]').close(); break;
      case 'cancel': closeReceive(); ui.setStatus(`Réception annulée.${s.disk?.folder && s.incoming.length ? ` ${s.incoming.length} fichier(s) complet(s) gardé(s) dans « ${s.disk.folder.name} ».` : ''}`); break;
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

  // Verrou perdu ou refusé : redemandé au retour sur la page, sinon au prochain geste.
  keepAwake();
  document.addEventListener('visibilitychange', keepAwake, { signal: ui.signal });
  for (const type of ['click', 'keydown']) document.addEventListener(type, keepAwake, { signal: ui.signal, capture: true, passive: true });

  // Rafraîchit débit et progression côté expéditeur.
  s.statsTimer = ui.setInterval(() => { if (s?.sendState === 'sharing' && s.receivers.size) renderReceivers(); }, 1000);

  const joinCode = cleanCode(new URLSearchParams(location.search).get('transfer'));
  if (joinCode) q('[data-join]').value = joinCode;
  renderSendFiles();
  updateControls();
  icons();
  sweepDisks();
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
  s.awake?.release?.().catch(() => {});
  s = null;
  ui?.destroy();
  ui = null;
}
