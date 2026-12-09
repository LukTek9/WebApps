/**
 * file-transfer.js — Outil « Transfert de fichiers par code » (WebRTC pair à pair).
 * Contrat : export mount(container, ctx) / unmount().
 *
 * Flux :
 *  - Envoyer : fichiers déposés → « Créer le code » : code de 6 caractères (identifiant PeerJS `wat-file-<CODE>`) + lien.
 *    Chaque destinataire qui se connecte reçoit la liste ; l'envoi démarre quand il accepte.
 *  - Recevoir : saisie du code (ou lien `?transfer=CODE#file-transfer`) → liste → « Recevoir » → fichiers à enregistrer.
 *  - Protocole (DataConnection `raw`) : messages texte JSON (list, accept, file, end, done) + morceaux binaires (ArrayBuffer).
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
  const known = new Set(s.files.map((f) => `${f.name}|${f.size}|${f.lastModified}`));
  for (const f of list) if (!known.has(`${f.name}|${f.size}|${f.lastModified}`)) s.files.push(f);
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

function onReceiverConnect(conn) {
  if (!s || s.sendState !== 'sharing') { conn.close(); return; }
  const r = { id: conn.peer, conn, sent: 0, total: totalSize(s.files), state: 'waiting', rate: 0, lastSent: 0, lastT: 0 };
  s.receivers.set(conn.peer, r);
  const drop = () => {
    if (!s?.receivers.has(conn.peer)) return;
    if (r.state !== 'done') r.state = 'closed';
    r.closed = true;
    renderReceivers();
  };
  conn.on('open', () => {
    if (!s || s.sendState !== 'sharing') { conn.close(); return; }
    sendJson(conn, { t: 'list', files: s.files.map((f) => ({ name: f.name, size: f.size, type: f.type })) });
    renderReceivers();
  });
  conn.on('data', (d) => {
    if (typeof d !== 'string') return;
    const m = parseJson(d);
    if (m?.t === 'accept' && r.state === 'waiting') sendAll(r);
    else if (m?.t === 'done') { r.state = 'done'; renderReceivers(); }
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
  s.peer = null; s.code = ''; s.link = '';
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
    if (m.t === 'list' && s.recvState === 'connecting') {
      s.incoming = (Array.isArray(m.files) ? m.files : []).map((f) => ({
        name: safeName(f.name), size: Math.max(0, Number(f.size) || 0), type: String(f.type || ''), parts: [], got: 0, url: '',
      }));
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
        f.url = URL.createObjectURL(blob);
        f.ok = blob.size === f.size;
      }
      s.cur = null;
      if (s.incoming.every((x) => x.url)) finishReceive();
      else scheduleRender();
    }
    return;
  }
  if (s.recvState !== 'receiving' || !s.cur) return;
  const add = (buf) => { if (!s?.cur) return; s.cur.parts.push(buf); s.cur.got += buf.byteLength; s.recvGot += buf.byteLength; scheduleRender(); };
  if (d instanceof ArrayBuffer) add(d);
  else if (ArrayBuffer.isView(d)) add(d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength));
  else if (d instanceof Blob) { s.cur.parts.push(d); s.cur.got += d.size; s.recvGot += d.size; scheduleRender(); }
}

function accept() {
  if (!s || s.recvState !== 'offered' || !s.rconn) return;
  s.recvState = 'receiving';
  s.recvGot = 0; s.lastGot = 0; s.lastT = performance.now(); s.rate = 0;
  sendJson(s.rconn, { t: 'accept' });
  updateControls(); renderIncoming();
  ui.setStatus('Réception en cours… Gardez cet onglet ouvert.');
}

function finishReceive() {
  s.recvState = 'done';
  sendJson(s.rconn, { t: 'done' });
  renderIncoming(); updateControls();
  // Libère la connexion une fois l'accusé « done » parti (sauf si une nouvelle connexion a commencé entre-temps).
  const peer = s.rpeer, st = s;
  setTimeout(() => { if (s === st && s.rpeer === peer) closeReceive(true); }, 1500);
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
}

async function saveAll() {
  if (!s) return;
  const st = s;
  for (let i = 0; i < st.incoming.length; i++) {
    if (s !== st) return;
    saveFile(i);
    await new Promise((r) => setTimeout(r, 400)); // laisse le navigateur traiter chaque téléchargement
  }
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
  s.incoming.forEach((f) => { if (f.url) URL.revokeObjectURL(f.url); f.parts = []; });
  s.incoming = [];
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
    ? s.files.map((f, i) => `<article class="data-tools__part ftx-file"><div><strong>${escapeHtml(f.name)}</strong><span>${formatBytes(f.size)}</span></div>${locked ? '' : `<button class="btn-secondary" type="button" data-remove="${i}" aria-label="Retirer ${escapeHtml(f.name)}"><i data-lucide="x"></i></button>`}</article>`).join('')
    : '<p class="security-tools__hint">Aucun fichier sélectionné.</p>';
  q('[data-send-summary]').textContent = s.files.length ? `${s.files.length} fichier(s) · ${formatBytes(totalSize(s.files))}` : '';
  icons();
}

const RECEIVER_LABEL = { waiting: 'Connecté · en attente d\'acceptation', sending: 'Envoi en cours', sent: 'Envoyé · finalisation', done: 'Reçu', closed: 'Déconnecté' };

function renderReceivers() {
  const box = q('[data-receivers]');
  if (!box) return;
  const now = performance.now();
  const rows = [...s.receivers.values()];
  for (const r of rows) {
    if (r.state === 'sending' && now - r.lastT >= 900) { r.rate = ((r.sent - r.lastSent) * 1000) / (now - r.lastT); r.lastSent = r.sent; r.lastT = now; }
  }
  box.innerHTML = rows.length
    ? rows.map((r, n) => {
      const pct = r.total ? (r.sent / r.total) * 100 : 100;
      const detail = r.state === 'sending' ? ` · ${formatBytes(r.sent)} / ${formatBytes(r.total)} · ${formatRate(r.rate)}` : '';
      return `<article class="data-tools__part ftx-file"><div><strong>Destinataire ${n + 1}</strong><span>${RECEIVER_LABEL[r.state] || ''}${detail}</span></div>${progress(r.state === 'done' ? 100 : pct)}</article>`;
    }).join('')
    : (s.sendState === 'sharing' ? '<p class="security-tools__hint">En attente d\'un destinataire…</p>' : '');
}

function renderIncoming() {
  const list = q('[data-recv-files]');
  if (!list) return;
  const now = performance.now();
  if (s.recvState === 'receiving' && now - s.lastT >= 900) { s.rate = ((s.recvGot - s.lastGot) * 1000) / (now - s.lastT); s.lastGot = s.recvGot; s.lastT = now; }
  list.innerHTML = s.incoming.map((f, i) => {
    const pct = f.size ? (f.got / f.size) * 100 : (f.url ? 100 : 0);
    const state = f.url ? (f.ok ? 'Prêt' : 'Incomplet') : s.recvState === 'receiving' ? `${Math.floor(pct)} %` : 'En attente';
    const btn = f.url ? `<button class="btn-secondary" type="button" data-save="${i}"><i data-lucide="download"></i> Enregistrer</button>` : '';
    return `<article class="data-tools__part ftx-file"><div><strong>${escapeHtml(f.name)}</strong><span>${formatBytes(f.size)} · ${state}</span></div>${btn}${s.recvState === 'receiving' || f.url ? progress(f.url ? 100 : pct) : ''}</article>`;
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
  q('[data-action="save-all"]').hidden = rs !== 'done' || s.incoming.filter((f) => f.url).length < 2;
}

/* ==========================================================================
   Gabarit
   ========================================================================== */
const CONTENT = `
  <div class="security-tools__layout ftx">
    <section class="security-tools__panel">
      <div class="security-tools__panel-heading"><div><h3>Envoyer</h3><p>Déposez les fichiers puis partagez le code avec le destinataire.</p></div></div>
      ${createDropzone({ id: 'send', title: 'Glissez-déposez vos fichiers ici', hint: 'ou cliquez pour parcourir · tous formats, plusieurs fichiers', label: 'Choisir les fichiers à envoyer', multiple: true })}
      <div class="data-tools__parts" data-send-files></div>
      <p class="security-tools__hint" data-send-summary></p>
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
        <button class="btn-secondary" type="button" data-action="save-all" hidden><i data-lucide="download"></i> Tout enregistrer</button>
        <button class="btn-secondary" type="button" data-action="cancel" hidden><i data-lucide="x"></i> Annuler</button>
      </div>
      <p class="security-tools__hint" data-recv-summary></p>
      <div class="data-tools__parts" data-recv-files></div>
    </section>
  </div>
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
    recvState: 'idle', rpeer: null, rconn: null, incoming: [], cur: null,
    recvTotal: 0, recvGot: 0, lastGot: 0, lastT: 0, rate: 0, renderTimer: 0, statsTimer: 0,
    zone: null,
  };
  s.zone = bindDropzone(ui, { id: 'send', multiple: true, onFiles: addFiles });

  ui.on('click', async (e) => {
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
      case 'cancel': closeReceive(); ui.setStatus('Réception annulée.'); break;
      default: break;
    }
  });
  ui.on('input', (e) => { if (e.target.matches('[data-join]')) e.target.value = cleanCode(e.target.value); });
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
  stopSharing(true);
  closeReceive(true);
  clearIncoming();
  s = null;
  ui?.destroy();
  ui = null;
}
