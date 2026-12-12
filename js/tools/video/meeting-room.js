/**
 * meeting-room.js — Outil « Réunion par code » (WebRTC, mise en relation PeerJS).
 * Contrat : export mount(container, ctx) / unmount().
 *
 * Flux :
 *  - Créer : réglages (participants max hôte compris, prénom et nom demandés ou non, micro / webcam des participants
 *    obligatoires ou facultatifs) → code de 6 caractères (identifiant PeerJS `wat-meet-<CODE>`) + lien `?meet=CODE#<id>`.
 *  - Rejoindre : code → l'hôte envoie ses réglages (`cfg`) → nom + micro / webcam (accès exigé si obligatoire) → `hello`.
 *    Réunion pleine : message `full` puis fermeture ; nom manquant : `denied`.
 *  - Topologie : étoile vers l'hôte (DataConnection PeerJS `raw`, JSON texte) pour la liste des participants, le chat,
 *    l'état des médias et le relais de signalisation ; maillage (une RTCPeerConnection par paire, « perfect negotiation »)
 *    pour l'audio / la vidéo (micro, webcam, partage d'écran en même temps) et les fichiers du chat.
 *  - Chat : texte, mentions `@nom` (autocomplétion, `@tous`), notification (son, titre d'onglet, Notification API si autorisée).
 *    Fichiers : annonce dans le chat ; chaque destinataire clique « Recevoir » → canal de données direct avec l'expéditeur,
 *    morceaux de 64 Ko au plus avec contrôle de flux sur `bufferedAmount`. Aperçu dans la modale `.file-preview`.
 *  - Nettoyage (fin / unmount) : pistes arrêtées, connexions fermées, Peer détruit, URL d'objets révoquées, minuteurs,
 *    titre d'onglet restauré, écouteurs retirés.
 */
import { createSecurityUI, escapeHtml } from '../shared/security-tool-ui.js';

/* ---------- Constantes ---------- */
const PEERJS_URL = 'https://cdn.jsdelivr.net/npm/peerjs@1.5.4/dist/peerjs.min.js';
const ID_PREFIX = 'wat-meet-';
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // sans 0/O, 1/I/L
const CODE_LEN = 6;
const CONNECT_TIMEOUT_MS = 20000;
const LIMIT_MIN = 2;
const LIMIT_MAX = 12;
const NAME_MAX = 40;
const TEXT_MAX = 2000;
const HISTORY_MAX = 150;
const CHUNK = 64 * 1024;
const BUFFER_HIGH = 4 * 1024 * 1024;
const BUFFER_LOW = 512 * 1024;
const UI_MS = 250;
const KINDS = ['mic', 'cam', 'scr', 'scrAudio'];
const RESERVED = new Set(['tous', 'everyone', 'all']);
const CAM_CONSTRAINTS = { width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 24, max: 30 } };
const MIC_CONSTRAINTS = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
const TEXT_PREVIEW_MAX = 256 * 1024;
/** Extension → type MIME imposé à l'aperçu (jamais le type annoncé par l'expéditeur pour un <iframe>). */
const PREVIEW_MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp', svg: 'image/svg+xml', ico: 'image/x-icon',
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', ogv: 'video/ogg',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac', opus: 'audio/ogg',
  pdf: 'application/pdf',
};
const TEXT_EXT = new Set(['txt', 'md', 'csv', 'tsv', 'json', 'xml', 'html', 'htm', 'css', 'js', 'mjs', 'ts', 'jsx', 'tsx', 'py', 'java', 'c', 'cpp', 'h', 'cs', 'go', 'rs', 'php', 'rb', 'sh', 'ps1', 'bat', 'yml', 'yaml', 'toml', 'ini', 'cfg', 'log', 'sql', 'srt', 'vtt']);

/* ---------- État du module (null quand démonté) ---------- */
let ui = null;
let s = null;

/* ==========================================================================
   Utilitaires
   ========================================================================== */
const q = (sel) => ui?.query(sel);
const icons = () => { try { window.lucide?.createIcons?.(); } catch { /* ignoré */ } };
const setStatus = (msg, kind) => ui?.setStatus(msg, kind === 'ok' ? 'success' : kind || 'muted');
const norm = (v) => String(v || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const clampInt = (v, min, max, def) => { const n = Math.floor(Number(v)); return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : def; };
const str = (v, max = 200) => String(v ?? '').slice(0, max);
const rid = () => Array.from(crypto.getRandomValues(new Uint8Array(9)), (b) => b.toString(36).padStart(2, '0')).join('').slice(0, 16);

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} o`;
  const units = ['Ko', 'Mo', 'Go', 'To'];
  let value = bytes;
  let unit = -1;
  do { value /= 1024; unit += 1; } while (value >= 1024 && unit < units.length - 1);
  return `${value.toLocaleString('fr-FR', { maximumFractionDigits: 1 })} ${units[unit]}`;
}

function newCode() {
  const r = crypto.getRandomValues(new Uint32Array(CODE_LEN));
  return Array.from(r, (n) => CODE_ALPHABET[n % CODE_ALPHABET.length]).join('');
}
const cleanCode = (v) => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, CODE_LEN);
const cleanName = (v) => String(v || '').replace(/[\u0000-\u001f@<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX);
const safeName = (n) => String(n || 'fichier').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-').slice(0, 200) || 'fichier';
const initials = (name) => String(name || '?').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || '?';
const fmtTime = (ts) => new Date(ts).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });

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

/** Configuration ICE de PeerJS (STUN + TURN publics) réutilisée pour le maillage. */
const rtcConfig = (peer) => ({ iceServers: peer?.options?.config?.iceServers || [{ urls: 'stun:stun.l.google.com:19302' }] });

function peerErrorMessage(e, role) {
  switch (e?.type) {
    case 'peer-unavailable': return 'Code introuvable : la réunion est terminée ou le code est faux.';
    case 'network': case 'server-error': case 'socket-error': case 'socket-closed':
      return 'Serveur de connexion injoignable. Vérifiez votre connexion internet puis réessayez.';
    case 'browser-incompatible': return 'Ce navigateur ne prend pas en charge WebRTC.';
    case 'webrtc': return 'Échec de la connexion (réseau ou pare-feu).';
    default: return `${role === 'host' ? 'Création' : 'Connexion'} impossible : ${e?.message || e?.type || 'erreur inconnue'}.`;
  }
}

function mediaErrorMessage(e, kind) {
  const what = { mic: 'au micro', cam: 'à la webcam' }[kind];
  switch (e?.name) {
    case 'NotAllowedError': case 'PermissionDeniedError':
      return kind === 'screen' ? 'Partage d\'écran refusé ou annulé.' : `Accès ${what} refusé. Autorisez-le pour ce site puis réessayez.`;
    case 'NotFoundError': return kind === 'cam' ? 'Aucune webcam détectée.' : kind === 'mic' ? 'Aucun micro détecté.' : 'Aucune source de capture disponible.';
    case 'NotReadableError': case 'TrackStartError': return `Périphérique occupé par une autre application${e?.message ? ` (${e.message})` : ''}.`;
    case 'OverconstrainedError': return 'Périphérique incompatible avec les réglages demandés.';
    default: return `Capture impossible${e?.message ? ` : ${e.message}` : '.'}`;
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

/** Active / grise un contrôle et explique pourquoi au survol (title sur le contrôle et son libellé). */
function setOff(el, reason) {
  if (!el) return;
  el.disabled = !!reason;
  el.title = reason || '';
  const lbl = el.closest('label');
  if (lbl) lbl.title = reason || '';
}

const me = () => s?.roster.get(s.myId);
const inRoom = () => s?.state === 'room';

/* ==========================================================================
   Bus de la réunion (étoile vers l'hôte)
   ========================================================================== */
/** Envoie un message à la réunion : l'hôte le traite directement, un participant le confie à l'hôte. */
function post(m) {
  if (!s) return;
  if (s.role === 'host') hostPost(m);
  else if (s.hostConn) sendJson(s.hostConn, m);
}
const relay = (to, msg) => post({ t: 'relay', to, msg });

/** Diffuse à tous les participants admis (sauf `except`). */
function broadcast(m, except) {
  for (const g of s.guests.values()) if (g.joined && g.id !== except) sendJson(g.conn, m);
}

/** Message de chat ou annonce de fichier, horodaté par l'hôte avec l'expéditeur réel. */
function stamp(from, m) {
  const who = s.roster.get(from);
  if (!who) return null;
  if (m.t === 'chat') {
    const text = str(m.text, TEXT_MAX);
    if (!text.trim()) return null;
    const mentions = (Array.isArray(m.mentions) ? m.mentions : []).slice(0, 50).map((x) => str(x, 80));
    return { t: 'chat', mid: str(m.mid, 40), from, name: who.name, text, mentions, ts: Date.now() };
  }
  if (m.t === 'file') {
    const fid = str(m.fid, 40);
    if (!fid) return null;
    return { t: 'file', mid: fid, fid, from, name: who.name, fname: safeName(m.fname), size: Math.max(0, Number(m.size) || 0), type: str(m.type, 100), ts: Date.now() };
  }
  return null;
}

function pushHistory(msg) {
  s.history.push(msg);
  if (s.history.length > HISTORY_MAX) s.history.splice(0, s.history.length - HISTORY_MAX);
}

/** Messages émis par l'hôte lui-même (déjà affichés localement pour le chat et les fichiers). */
function hostPost(m) {
  if (m.t === 'chat' || m.t === 'file') {
    const msg = stamp(s.myId, m);
    if (msg) { pushHistory(msg); broadcast(msg); }
  } else if (m.t === 'state') {
    applyState(s.myId, m);
    broadcast({ t: 'state', id: s.myId, mic: !!m.mic, cam: !!m.cam, screen: !!m.screen });
  } else if (m.t === 'relay') {
    const g = s.guests.get(str(m.to, 80));
    if (g?.joined) sendJson(g.conn, { t: 'relay', from: s.myId, msg: m.msg });
  }
}

/* ==========================================================================
   Hôte
   ========================================================================== */
function readCfg() {
  return {
    max: clampInt(q('[data-max]').value, LIMIT_MIN, LIMIT_MAX, 4),
    askName: q('[data-ask-name]').checked,
    micReq: q('[data-mic-req]').value === 'required',
    camReq: q('[data-cam-req]').value === 'required',
  };
}
const publicCfg = () => ({ max: s.cfg.max, askName: s.cfg.askName, micReq: s.cfg.micReq, camReq: s.cfg.camReq });

async function createMeeting() {
  if (!s || s.state !== 'idle' || s.role !== 'host') return;
  const st = s;
  s.cfg = readCfg();
  q('[data-max]').value = String(s.cfg.max);
  s.state = 'starting'; updateControls();
  setStatus('Création de la réunion…');
  try {
    const Peer = await loadPeer();
    if (s !== st) return;
    let peer = null;
    for (let i = 0; i < 4 && !peer; i++) {
      const code = newCode();
      try { peer = await openPeer(Peer, ID_PREFIX + code); s.code = code; }
      catch (e) { if (e?.type !== 'unavailable-id') throw e; }
    }
    if (!peer) throw { type: 'unavailable-id', message: 'aucun code libre' };
    if (s !== st) { peer.destroy(); return; }
    s.peer = peer; s.myId = peer.id; s.rtc = rtcConfig(peer);
    peer.on('connection', onGuestConnect);
    peer.on('disconnected', () => { if (s?.peer === peer && inRoom()) { try { peer.reconnect(); } catch { /* ignoré */ } } });
    peer.on('error', (e) => { if (s?.peer === peer && e?.type !== 'peer-unavailable') setStatus(peerErrorMessage(e, 'host'), 'error'); });
    const name = cleanName(q('[data-host-name]').value) || 'Hôte';
    const info = { id: s.myId, name, host: true, mic: false, cam: false, screen: false, scr: s.scrStream.id };
    s.roster.set(s.myId, info); s.names.set(s.myId, name);
    enterRoom();
    systemMsg(`Réunion ouverte. Code : ${s.code}.`);
    setStatus('Réunion ouverte. Partagez le code ou le lien.', 'ok');
    const wantMic = q('[data-host-mic]').checked, wantCam = q('[data-host-cam]').checked;
    if (wantMic) await toggleMedia('mic', true);
    if (wantCam) await toggleMedia('cam', true);
  } catch (e) {
    if (s !== st) return;
    teardown();
    s.state = 'idle'; updateControls();
    setStatus(e?.type ? peerErrorMessage(e, 'host') : (e?.message || String(e)), 'error');
  }
}

function refuse(conn, m) {
  sendJson(conn, m);
  setTimeout(() => { try { conn.close(); } catch { /* ignoré */ } }, 800);
  if (s) s.refused += 1;
}

function onGuestConnect(conn) {
  if (!s || s.role !== 'host' || !inRoom()) { conn.close(); return; }
  const g = { id: conn.peer, conn, joined: false };
  conn.on('open', () => {
    if (!s || !inRoom()) { conn.close(); return; }
    if (s.roster.size >= s.cfg.max) { refuse(conn, { t: 'full', max: s.cfg.max }); renderRoomInfo(); return; }
    s.guests.set(conn.peer, g);
    sendJson(conn, { t: 'cfg', code: s.code, count: s.roster.size, host: me()?.name || 'Hôte', ...publicCfg() });
  });
  conn.on('data', (d) => {
    if (typeof d !== 'string' || s?.guests.get(conn.peer) !== g) return;
    const m = parseJson(d);
    if (m && typeof m === 'object') hostHandle(g, m);
  });
  const drop = () => {
    if (s?.guests.get(conn.peer) !== g) return;
    s.guests.delete(conn.peer);
    if (g.joined) removeMember(conn.peer);
  };
  conn.on('close', drop);
  conn.on('error', drop);
}

function uniqueName(name) {
  const taken = (n) => RESERVED.has(norm(n)) || [...s.roster.values()].some((x) => norm(x.name) === norm(n));
  let out = name, i = 2;
  while (taken(out)) out = `${name} ${i++}`;
  return out;
}

function hostHandle(g, m) {
  if (m.t === 'hello') {
    if (g.joined) return;
    if (s.roster.size >= s.cfg.max) { s.guests.delete(g.id); refuse(g.conn, { t: 'full', max: s.cfg.max }); renderRoomInfo(); return; }
    let name = cleanName(m.name);
    if (s.cfg.askName && name.length < 2) { s.guests.delete(g.id); refuse(g.conn, { t: 'denied', reason: 'Prénom et nom obligatoires pour cette réunion.' }); return; }
    if (!s.cfg.askName) name = `Participant ${++s.guestNo}`;
    name = uniqueName(name);
    const info = { id: g.id, name, host: false, mic: !!m.mic, cam: !!m.cam, screen: false, scr: str(m.scr, 80) };
    g.joined = true;
    s.roster.set(g.id, info);
    sendJson(g.conn, { t: 'welcome', you: info, code: s.code, cfg: publicCfg(), roster: [...s.roster.values()] });
    s.history.forEach((h) => sendJson(g.conn, { ...h, hist: true }));
    broadcast({ t: 'join', info }, g.id);
    onJoin(info);
    return;
  }
  if (!g.joined) return;
  switch (m.t) {
    case 'chat': case 'file': {
      const msg = stamp(g.id, m);
      if (!msg) return;
      pushHistory(msg);
      broadcast(msg, g.id);
      if (msg.t === 'chat') onChat(msg); else onFileOffer(msg);
      break;
    }
    case 'state':
      applyState(g.id, m);
      broadcast({ t: 'state', id: g.id, mic: !!m.mic, cam: !!m.cam, screen: !!m.screen }, g.id);
      break;
    case 'relay': {
      const to = str(m.to, 80);
      if (to === s.myId) { onRelay(g.id, m.msg); return; }
      const tg = s.guests.get(to);
      if (tg?.joined) sendJson(tg.conn, { t: 'relay', from: g.id, msg: m.msg });
      break;
    }
    case 'bye':
      s.guests.delete(g.id);
      try { g.conn.close(); } catch { /* ignoré */ }
      removeMember(g.id);
      break;
    default: break;
  }
}

function removeMember(id) {
  if (!s.roster.has(id)) return;
  broadcast({ t: 'leave', id });
  onLeave(id);
}

/* ==========================================================================
   Participant
   ========================================================================== */
async function connect() {
  if (!s || s.state !== 'idle' || s.role !== 'guest') return;
  const st = s;
  const code = cleanCode(q('[data-join]').value);
  q('[data-join]').value = code;
  if (code.length !== CODE_LEN) { setStatus(`Saisissez un code de ${CODE_LEN} caractères.`, 'error'); return; }
  s.state = 'connecting'; updateControls();
  const seq = ++s.joinSeq;
  const stale = () => s !== st || s.joinSeq !== seq || s.state !== 'connecting';
  setStatus('Connexion à la réunion…');
  try {
    const Peer = await loadPeer();
    if (stale()) return;
    const peer = await openPeer(Peer, undefined);
    if (stale()) { peer.destroy(); return; }
    s.peer = peer; s.myId = peer.id; s.rtc = rtcConfig(peer); s.code = code;
    const timer = setTimeout(() => { if (s === st && s.state === 'connecting') guestFail('Aucune réponse de l\'hôte. Vérifiez le code.'); }, CONNECT_TIMEOUT_MS);
    peer.on('error', (e) => { if (s?.peer === peer && s.state === 'connecting') { clearTimeout(timer); guestFail(peerErrorMessage(e, 'guest')); } });
    const conn = peer.connect(ID_PREFIX + code, { reliable: true, serialization: 'raw' });
    s.hostConn = conn;
    conn.on('data', (d) => {
      if (s?.hostConn !== conn || typeof d !== 'string') return;
      const m = parseJson(d);
      if (m && typeof m === 'object') { if (m.t === 'cfg') clearTimeout(timer); guestHandle(m); }
    });
    conn.on('close', () => {
      if (s?.hostConn !== conn) return;
      if (inRoom()) endRoom('La réunion est terminée : l\'hôte l\'a fermée ou la connexion a été perdue.');
      else if (s.state !== 'ended') guestFail('La réunion est terminée ou la connexion a été perdue.');
    });
  } catch (e) {
    if (stale()) return;
    guestFail(e?.type ? peerErrorMessage(e, 'guest') : (e?.message || String(e)));
  }
}

/** Échec avant l'entrée dans la réunion : tout est libéré, retour à la saisie du code. */
function guestFail(msg) {
  if (!s) return;
  s.joinSeq += 1;
  teardown();
  s.state = 'idle'; updateControls();
  setStatus(msg, 'error');
}

function guestHandle(m) {
  switch (m.t) {
    case 'cfg':
      if (s.state !== 'connecting') return;
      s.cfg = { max: clampInt(m.max, LIMIT_MIN, LIMIT_MAX, 4), askName: !!m.askName, micReq: !!m.micReq, camReq: !!m.camReq };
      s.hostName = cleanName(m.host) || 'Hôte';
      s.joinCount = clampInt(m.count, 1, LIMIT_MAX, 1);
      s.state = 'prejoin';
      q('[data-join-mic]').checked = s.cfg.micReq || q('[data-join-mic]').checked;
      q('[data-join-cam]').checked = s.cfg.camReq || q('[data-join-cam]').checked;
      updateControls();
      setStatus(s.cfg.askName ? 'Indiquez votre prénom et votre nom, puis rejoignez la réunion.' : 'Choisissez micro et webcam, puis rejoignez la réunion.', 'ok');
      if (s.cfg.askName) q('[data-guest-name]').focus();
      break;
    case 'full':
      guestFail(`Réunion complète (${clampInt(m.max, LIMIT_MIN, LIMIT_MAX, s.cfg?.max || LIMIT_MIN)} participants au maximum, hôte compris) : entrée refusée par l'hôte.`);
      break;
    case 'denied':
      guestFail(`Entrée refusée : ${str(m.reason, 200) || 'raison inconnue'}`);
      break;
    case 'welcome': {
      if (s.state !== 'joining') return;
      s.cfg = { ...s.cfg, ...(m.cfg || {}) };
      s.roster.clear();
      for (const x of (Array.isArray(m.roster) ? m.roster : [])) {
        const info = sanitizeInfo(x);
        if (info) { s.roster.set(info.id, info); s.names.set(info.id, info.name); }
      }
      if (!s.roster.has(s.myId)) { guestFail('Réponse de l\'hôte invalide.'); return; }
      enterRoom();
      for (const id of s.roster.keys()) if (id !== s.myId) getPc(id);
      systemMsg(`Vous avez rejoint la réunion en tant que « ${me().name} ».`);
      setStatus(`Vous êtes dans la réunion.${s.joinWarn ? ` ${s.joinWarn}` : ''}`, s.joinWarn ? 'error' : 'ok');
      s.joinWarn = '';
      break;
    }
    case 'join': {
      const info = sanitizeInfo(m.info);
      if (info && inRoom()) onJoin(info);
      break;
    }
    case 'leave': if (inRoom()) onLeave(str(m.id, 80)); break;
    case 'state': if (inRoom()) applyState(str(m.id, 80), m); break;
    case 'chat': if (inRoom()) onChat(m, { hist: !!m.hist }); break;
    case 'file': if (inRoom()) onFileOffer(m, { hist: !!m.hist }); break;
    case 'relay': if (inRoom()) onRelay(str(m.from, 80), m.msg); break;
    case 'end': if (inRoom()) endRoom('L\'hôte a terminé la réunion.'); break;
    default: break;
  }
}

function sanitizeInfo(x) {
  if (!x || typeof x !== 'object' || !x.id) return null;
  return { id: str(x.id, 80), name: cleanName(x.name) || 'Participant', host: !!x.host, mic: !!x.mic, cam: !!x.cam, screen: !!x.screen, scr: str(x.scr, 80) };
}

async function joinMeeting() {
  if (!s || s.state !== 'prejoin') return;
  const st = s;
  const name = cleanName(q('[data-guest-name]').value);
  q('[data-guest-name]').value = name;
  if (s.cfg.askName && name.length < 2) { setStatus('Indiquez votre prénom et votre nom (2 caractères au moins).', 'error'); q('[data-guest-name]').focus(); return; }
  const wantMic = s.cfg.micReq || q('[data-join-mic]').checked;
  const wantCam = s.cfg.camReq || q('[data-join-cam]').checked;
  s.state = 'joining'; updateControls();
  s.joinWarn = '';
  setStatus('Préparation du micro et de la webcam…');
  for (const [kind, want, req] of [['mic', wantMic, s.cfg.micReq], ['cam', wantCam, s.cfg.camReq]]) {
    if (!want || s.local[kind]) continue;
    const err = await toggleMedia(kind, true);
    if (s !== st || s.state !== 'joining') return;
    if (err && req) {
      ['mic', 'cam'].forEach((k) => setLocal(k, null));
      s.state = 'prejoin'; updateControls();
      setStatus(`${kind === 'mic' ? 'Micro' : 'Webcam'} obligatoire pour cette réunion. ${err}`, 'error');
      return;
    }
    if (err) s.joinWarn = `${s.joinWarn} ${err}`.trim();
  }
  setStatus('Entrée dans la réunion…');
  post({ t: 'hello', name, mic: !!s.local.mic, cam: !!s.local.cam, scr: s.scrStream.id });
}

/* ==========================================================================
   Salle (commun hôte / participant)
   ========================================================================== */
function enterRoom() {
  s.state = 'room';
  s.baseTitle = document.title;
  const url = new URL(location.href);
  url.search = ''; url.hash = '';
  url.searchParams.set('meet', s.code);
  url.hash = s.ctx?.tool?.id || 'meeting-room';
  s.link = url.toString();
  q('[data-code]').textContent = s.code;
  q('[data-link]').value = s.link;
  q('[data-log]').replaceChildren();
  updateControls();
  renderRoom();
}

function onJoin(info) {
  s.roster.set(info.id, info);
  s.names.set(info.id, info.name);
  getPc(info.id);
  systemMsg(`${info.name} a rejoint la réunion.`);
  renderRoom();
}

function onLeave(id) {
  const info = s.roster.get(id);
  if (!info || id === s.myId) return;
  if (s.menu?.pid === id) closeMenu(false);
  s.roster.delete(id);
  closePc(id);
  for (const o of s.offers.values()) if (o.from === id) { const d = s.dl.get(o.fid); if (!d || d.state !== 'done') renderFileCard(o.fid); }
  systemMsg(`${info.name} a quitté la réunion.`);
  renderRoom();
}

function applyState(id, m) {
  const info = s.roster.get(id);
  if (!info) return;
  info.mic = !!m.mic; info.cam = !!m.cam; info.screen = !!m.screen;
  // Flux distants conservés : un partage relancé réutilise la même piste (replaceTrack, sans nouvel événement track).
  renderRoom();
}

function publishState() {
  if (!inRoom()) return;
  const st = { t: 'state', mic: !!s.local.mic, cam: !!s.local.cam, screen: !!s.local.scr };
  if (s.role === 'guest') { applyState(s.myId, st); post(st); } else post(st);
}

function renderRoom() {
  renderTiles();
  renderPeople();
  renderRoomInfo();
  updateControls();
}

function renderRoomInfo() {
  const el = q('[data-count]');
  if (!el || !s.cfg) return;
  const n = s.roster.size, max = s.cfg.max;
  const refused = s.role === 'host' && s.refused ? ` · ${s.refused} entrée(s) refusée(s)` : '';
  el.textContent = `${n} / ${max} participant${max > 1 ? 's' : ''}${n >= max ? ' · complet' : ''}${refused}`;
}

/** Fin de la réunion (départ, fin par l'hôte, connexion perdue) : la conversation et les fichiers reçus restent consultables. */
function endRoom(msg, kind) {
  if (!s || !inRoom()) return;
  teardown(true);
  s.state = 'ended';
  systemMsg(msg);
  renderRoom();
  for (const fid of s.offers.keys()) renderFileCard(fid);
  setStatus(msg, kind);
}

function leaveMeeting() {
  if (!inRoom()) return;
  if (s.role === 'host') {
    if (!s.endArmed) {
      s.endArmed = true;
      updateControls();
      clearTimeout(s.endTimer);
      s.endTimer = setTimeout(() => { if (s) { s.endArmed = false; updateControls(); } }, 4000);
      setStatus('Cliquez à nouveau pour terminer la réunion pour tous les participants.');
      return;
    }
    broadcast({ t: 'end' });
    endRoom('Vous avez terminé la réunion.', 'ok');
  } else {
    post({ t: 'bye' });
    endRoom('Vous avez quitté la réunion.', 'ok');
  }
}

/** Retour à l'écran de départ : conversation effacée, fichiers reçus libérés. */
function resetAll() {
  if (!s) return;
  teardown();
  clearChat();
  s.state = 'idle';
  updateControls();
  setStatus(readyMsg());
}

/* ==========================================================================
   Médias locaux
   ========================================================================== */
/** Active / coupe micro, webcam ou partage d'écran. Retourne un message d'erreur ou ''. */
async function toggleMedia(kind, on) {
  if (!s || !['room', 'joining'].includes(s.state) || s.busy[kind]) return '';
  const st = s;
  s.busy[kind] = true; updateControls();
  let err = '';
  try {
    if (!on) {
      if (kind === 'screen') { setLocal('scr', null); setLocal('scrAudio', null); } else setLocal(kind, null);
    } else if (kind === 'screen') {
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 15, max: 30 } }, audio: true });
      if (s !== st || !inRoom()) { stream.getTracks().forEach((t) => t.stop()); return ''; }
      const vt = stream.getVideoTracks()[0];
      try { vt.contentHint = 'detail'; } catch { /* ignoré */ }
      vt.addEventListener('ended', () => { if (s?.local.scr === vt) toggleMedia('screen', false); });
      setLocal('scr', vt);
      setLocal('scrAudio', stream.getAudioTracks()[0] || null);
    } else {
      const stream = await navigator.mediaDevices.getUserMedia(kind === 'mic' ? { audio: MIC_CONSTRAINTS } : { video: CAM_CONSTRAINTS });
      const track = stream.getTracks()[0];
      if (s !== st || !['room', 'joining'].includes(s.state)) { stream.getTracks().forEach((t) => t.stop()); return ''; }
      track.addEventListener('ended', () => { if (s?.local[kind] === track) { toggleMedia(kind, false); setStatus(`${kind === 'mic' ? 'Micro' : 'Webcam'} déconnecté(e).`, 'error'); } });
      setLocal(kind, track);
    }
    publishState();
  } catch (e) {
    err = mediaErrorMessage(e, kind);
    if (s === st) setStatus(err, 'error');
  } finally {
    if (s === st) { s.busy[kind] = false; updateControls(); }
  }
  return err;
}

const streamFor = (kind) => (kind === 'mic' || kind === 'cam' ? s.avStream : s.scrStream);

function setLocal(kind, track) {
  const old = s.local[kind];
  if (old === track) return;
  s.local[kind] = track;
  const container = streamFor(kind);
  if (old) { container.removeTrack(old); try { old.stop(); } catch { /* ignoré */ } }
  if (track) container.addTrack(track);
  for (const p of s.pcs.values()) attachSender(p, kind);
  // Recharge les aperçus locaux (le lecteur ne suit pas toujours l'ajout de pistes).
  for (const key of [`${s.myId}|av`, `${s.myId}|scr`]) { const v = s.tiles.get(key)?.querySelector('video'); if (v) v.srcObject = null; }
  if (inRoom()) renderTiles();
  updateControls();
}

/** Envoie la piste locale `kind` sur une connexion : addTrack la première fois, replaceTrack ensuite (sans renégociation). */
function attachSender(p, kind) {
  const track = s.local[kind];
  const snd = p.senders[kind];
  try {
    if (snd) snd.replaceTrack(track).catch(() => {});
    else if (track) p.senders[kind] = p.pc.addTrack(track, streamFor(kind));
  } catch { /* connexion fermée */ }
}

/* ==========================================================================
   Maillage WebRTC (une connexion par paire, signalisation relayée par l'hôte)
   ========================================================================== */
function getPc(id) {
  let p = s.pcs.get(id);
  if (p) return p;
  const pc = new RTCPeerConnection(s.rtc);
  p = { id, pc, polite: s.myId > id, making: false, ignore: false, senders: {}, queue: Promise.resolve(), streams: { av: null, scr: null } };
  s.pcs.set(id, p);
  pc.onnegotiationneeded = async () => {
    try {
      p.making = true;
      await pc.setLocalDescription();
      relay(id, { t: 'sig', sdp: pc.localDescription });
    } catch { /* connexion fermée */ } finally { p.making = false; }
  };
  pc.onicecandidate = (e) => { if (e.candidate) relay(id, { t: 'sig', cand: e.candidate }); };
  pc.ontrack = (e) => onRemoteTrack(p, e);
  pc.ondatachannel = (e) => onFileChannel(p, e.channel);
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'failed') { try { pc.restartIce(); } catch { /* ignoré */ } }
  };
  KINDS.forEach((k) => attachSender(p, k));
  return p;
}

function closePc(id) {
  const p = s.pcs.get(id);
  if (!p) return;
  s.pcs.delete(id);
  try { p.pc.close(); } catch { /* ignoré */ }
}

/** « Perfect negotiation » : le pair poli cède en cas d'offres croisées. Messages traités dans l'ordre. */
function onSig(from, m) {
  if (!s.roster.has(from) || !m) return;
  const p = getPc(from);
  p.queue = p.queue.then(async () => {
    if (s?.pcs.get(from) !== p) return;
    const pc = p.pc;
    try {
      if (m.sdp) {
        const offer = m.sdp.type === 'offer';
        const collision = offer && (p.making || pc.signalingState !== 'stable');
        p.ignore = !p.polite && collision;
        if (p.ignore) return;
        await pc.setRemoteDescription(m.sdp);
        if (offer) {
          await pc.setLocalDescription();
          relay(from, { t: 'sig', sdp: pc.localDescription });
        }
      } else if (m.cand) {
        try { await pc.addIceCandidate(m.cand); } catch (err) { if (!p.ignore) throw err; }
      }
    } catch { /* négociation interrompue : la suivante corrigera */ }
  });
}

function onRemoteTrack(p, e) {
  const stream = e.streams[0] || new MediaStream([e.track]);
  const info = s.roster.get(p.id);
  const isScr = (info?.scr && stream.id === info.scr) || (!info?.scr && p.streams.av && p.streams.av !== stream);
  const key = isScr ? 'scr' : 'av';
  p.streams[key] = stream;
  const v = s.tiles.get(`${p.id}|${key}`)?.querySelector('video');
  if (v) v.srcObject = null; // recharge le lecteur avec la nouvelle piste
  e.track.addEventListener('unmute', () => { if (s?.pcs.get(p.id) === p) renderTiles(); });
  renderTiles();
}

function onRelay(from, msg) {
  if (!msg || typeof msg !== 'object' || !s.roster.has(from)) return;
  switch (msg.t) {
    case 'sig': onSig(from, msg); break;
    case 'get': serveFile(from, str(msg.fid, 40)); break;
    case 'nofile': {
      const fid = str(msg.fid, 40);
      const d = s.dl.get(fid);
      if (d && d.state === 'waiting' && s.offers.get(fid)?.from === from) { d.state = 'failed'; d.reason = 'Fichier indisponible chez l\'expéditeur.'; renderFileCard(fid); }
      break;
    }
    default: break;
  }
}

/* ==========================================================================
   Grille vidéo
   ========================================================================== */
function playVideo(v) {
  v.play().catch(() => {
    if (!s || v.muted) return;
    s.audioLocked = true;
    setStatus('Son bloqué par le navigateur : cliquez dans la réunion pour l\'activer.', 'error');
  });
}

/* ---------- Son par participant (réglage local, rien n'est envoyé aux autres) ---------- */
const volOf = (id) => s.vol.get(id) || { muted: false, gain: 1 };

function volBadge(id) {
  const v = s.vol.get(id);
  if (!v) return '';
  if (v.muted) return '<span class="meet-vol-badge is-muted" role="img" aria-label="Son coupé pour vous" title="Son coupé pour vous"><i data-lucide="volume-x"></i></span>';
  const pct = Math.round(v.gain * 100);
  return `<span class="meet-vol-badge" role="img" aria-label="Volume ${pct} % pour vous" title="Volume pour vous"><i data-lucide="${v.gain > 1 ? 'volume-2' : 'volume-1'}"></i>${pct} %</span>`;
}

function dropGraph(key) {
  const g = s.graphs.get(key);
  if (!g) return;
  try { g.src.disconnect(); g.gain.disconnect(); } catch { /* ignoré */ }
  s.graphs.delete(key);
}

/**
 * Applique coupure / volume au lecteur d'une vignette distante.
 * Jusqu'à 100 % : volume du lecteur. Au-delà : GainNode WebAudio, lecteur rendu muet
 * (il reste attaché au flux : Chrome n'envoie le son WebRTC à WebAudio que si un lecteur le lit).
 */
function applyAudio(key, id) {
  const v = s.tiles.get(key)?.querySelector('video');
  if (!v) return;
  const { muted, gain } = volOf(id);
  const track = v.srcObject?.getAudioTracks()[0];
  const boost = !muted && gain > 1 && track;
  let g = s.graphs.get(key);
  if (g && (!boost || g.track !== track)) { dropGraph(key); g = null; }
  if (boost) {
    try {
      if (!g) {
        s.ac ??= new AudioContext();
        const src = s.ac.createMediaStreamSource(new MediaStream([track]));
        const node = s.ac.createGain();
        src.connect(node).connect(s.ac.destination);
        g = { src, gain: node, track };
        s.graphs.set(key, g);
      }
      g.gain.gain.value = gain;
      s.ac.resume?.().catch(() => {});
      v.muted = true;
      return;
    } catch { dropGraph(key); }
  }
  v.muted = muted || gain === 0;
  v.volume = Math.min(1, gain);
}

function setVol(pid, patch) {
  const v = { ...volOf(pid), ...patch };
  v.gain = Math.max(0, Math.min(2, Number(v.gain) || 0));
  if (!v.muted && v.gain === 1) s.vol.delete(pid); else s.vol.set(pid, v);
  applyAudio(`${pid}|av`, pid);
  applyAudio(`${pid}|scr`, pid);
  renderTiles();
  renderPeople();
  if (s.menu?.pid === pid) renderMenu();
}

function openMenu(pid, el, x, y) {
  const m = s.roster.get(pid);
  if (!inRoom() || !m || pid === s.myId) return;
  const menu = q('[data-menu]');
  s.menu = { pid, at: performance.now(), from: el.closest('[data-people]') ? 'person' : 'tile', key: el.dataset.key || '' };
  q('[data-menu-name]').textContent = m.name;
  menu.setAttribute('aria-label', `Son de ${m.name}, pour vous seulement`);
  renderMenu();
  menu.hidden = false;
  const root = q('[data-meet-root]').getBoundingClientRect();
  const left = Math.max(4, Math.min(x - root.left, root.width - menu.offsetWidth - 4));
  const top = Math.max(4, Math.min(y - root.top, root.height - menu.offsetHeight - 4));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  q('[data-action="peer-mute"]').focus();
}

function renderMenu() {
  const { muted, gain } = volOf(s.menu.pid);
  const b = q('[data-action="peer-mute"]');
  const sig = String(muted);
  if (b.dataset.sig !== sig) {
    b.dataset.sig = sig;
    b.innerHTML = muted ? '<i data-lucide="volume-2"></i> Rétablir le son' : '<i data-lucide="volume-x"></i> Couper le son';
    icons();
  }
  b.setAttribute('aria-pressed', String(muted));
  const pct = Math.round(gain * 100);
  const r = q('[data-peer-vol]');
  if (Number(r.value) !== pct) r.value = String(pct);
  r.style.setProperty('--fill', `${pct / 2}%`);
  r.setAttribute('aria-valuetext', `${pct} %`);
  q('[data-peer-vol-out]').textContent = `${pct} %`;
  q('[data-action="peer-vol-reset"]').disabled = !muted && gain === 1;
}

/** Ferme le menu ; `refocus` : le focus revient sur la vignette ou la ligne qui l'a ouvert. */
function closeMenu(refocus) {
  if (!s?.menu) return;
  const { pid, from, key } = s.menu;
  s.menu = null;
  const menu = q('[data-menu]');
  if (menu) menu.hidden = true;
  if (!refocus) return;
  const el = from === 'tile' ? s.tiles.get(key) : q(`[data-people] [data-pid="${CSS.escape(pid)}"]`);
  if (el?.isConnected) el.focus();
}

function renderTiles() {
  const grid = q('[data-grid]');
  if (!grid || !s) return;
  const want = new Set();
  let created = false;
  for (const m of inRoom() ? s.roster.values() : []) {
    const self = m.id === s.myId;
    const p = self ? null : s.pcs.get(m.id);
    created = upsertTile(grid, `${m.id}|av`, m, false, self ? s.avStream : p?.streams.av || null, self) || created;
    want.add(`${m.id}|av`);
    if (m.screen) {
      created = upsertTile(grid, `${m.id}|scr`, m, true, self ? s.scrStream : p?.streams.scr || null, self) || created;
      want.add(`${m.id}|scr`);
    }
  }
  for (const [key, t] of s.tiles) {
    if (want.has(key)) continue;
    dropGraph(key);
    const v = t.querySelector('video');
    try { v.pause(); } catch { /* ignoré */ }
    v.srcObject = null;
    t.remove();
    s.tiles.delete(key);
  }
  grid.dataset.tiles = String(Math.min(s.tiles.size, 9));
  if (created) icons();
}

function upsertTile(grid, key, m, screen, stream, self) {
  let t = s.tiles.get(key);
  let created = false;
  if (!t) {
    t = document.createElement('figure');
    t.className = `meet-tile${screen ? ' meet-tile--screen' : ''}`;
    t.innerHTML = `<video autoplay playsinline></video><div class="meet-tile__avatar"><span></span></div><figcaption class="meet-tile__label"></figcaption><button class="meet-tile__full" type="button" data-action="tile-full" title="Plein écran" aria-label="Plein écran"><i data-lucide="maximize"></i></button>`;
    t.querySelector('video').muted = self;
    t.dataset.pid = m.id;
    t.dataset.key = key;
    if (!self) { t.tabIndex = 0; t.setAttribute('aria-haspopup', 'dialog'); }
    s.tiles.set(key, t);
    grid.append(t);
    created = true;
  }
  const v = t.querySelector('video');
  const live = stream && stream.getTracks().some((x) => x.readyState === 'live');
  if (v.srcObject !== (live ? stream : null)) { v.srcObject = live ? stream : null; if (live) playVideo(v); }
  if (!self) applyAudio(key, m.id);
  const hasVideo = !!live && (screen || m.cam) && stream.getVideoTracks().some((x) => x.readyState === 'live' && !x.muted);
  t.classList.toggle('has-video', hasVideo);
  t.classList.toggle('is-mirror', self && !screen);
  t.querySelector('.meet-tile__avatar span').textContent = screen ? 'Écran en cours de connexion…' : initials(m.name);
  t.querySelector('.meet-tile__avatar').classList.toggle('is-text', screen);
  const badge = self ? '' : volBadge(m.id);
  const sig = `${m.name}|${self}|${m.host}|${m.mic}|${screen}|${badge}`;
  if (t.dataset.sig !== sig) {
    t.dataset.sig = sig;
    const who = `${escapeHtml(m.name)}${self ? ' (vous)' : ''}`;
    t.querySelector('.meet-tile__label').innerHTML = screen
      ? `<i data-lucide="monitor-up"></i><span>Écran de ${who}</span>${badge}`
      : `${m.mic ? '' : '<i data-lucide="mic-off" aria-label="Micro coupé"></i>'}<span>${who}${m.host ? ' · hôte' : ''}</span>${badge}`;
    if (!self) t.setAttribute('aria-label', `${screen ? `Écran de ${m.name}` : m.name} : clic droit ou Maj+F10 pour couper son son ou régler son volume, pour vous seulement`);
    created = true;
  }
  return created;
}

function renderPeople() {
  const list = q('[data-people]');
  if (!list) return;
  const rows = [...s.roster.values()].sort((a, b) => (b.host - a.host) || a.name.localeCompare(b.name, 'fr'));
  list.innerHTML = rows.map((m) => `
    <li class="meet-person" data-pid="${escapeHtml(m.id)}"${m.id === s.myId ? '' : ` tabindex="0" aria-haspopup="dialog" title="Clic droit : son pour vous" aria-label="${escapeHtml(m.name)}${m.host ? ', hôte' : ''} : clic droit ou Maj+F10 pour régler son son, pour vous seulement"`}>
      <span class="meet-person__avatar" aria-hidden="true">${escapeHtml(initials(m.name))}</span>
      <span class="meet-person__name">${escapeHtml(m.name)}${m.id === s.myId ? ' <small>(vous)</small>' : ''}${m.host ? ' <small>· hôte</small>' : ''}</span>
      <span class="meet-person__icons">
        <i data-lucide="${m.mic ? 'mic' : 'mic-off'}" aria-label="${m.mic ? 'Micro activé' : 'Micro coupé'}"></i>
        <i data-lucide="${m.cam ? 'video' : 'video-off'}" aria-label="${m.cam ? 'Webcam activée' : 'Webcam coupée'}"></i>
        ${m.screen ? '<i data-lucide="monitor-up" aria-label="Partage d\'écran"></i>' : ''}
        ${m.id === s.myId ? '' : volBadge(m.id)}
      </span>
    </li>`).join('');
  q('[data-people-count]').textContent = String(rows.length);
  icons();
}

/* ==========================================================================
   Chat
   ========================================================================== */
function nearBottom(log) { return log.scrollHeight - log.scrollTop - log.clientHeight < 60; }

function appendMsg(el) {
  const log = q('[data-log]');
  if (!log) return;
  const stick = nearBottom(log);
  log.append(el);
  if (stick) log.scrollTop = log.scrollHeight;
}

function systemMsg(text) {
  const el = document.createElement('p');
  el.className = 'meet-msg meet-msg--system';
  el.textContent = `${fmtTime(Date.now())} · ${text}`;
  appendMsg(el);
}

/** Texte échappé, mentions `@nom` et `@tous` mises en évidence. */
function renderText(text, mentions) {
  let html = escapeHtml(text);
  const names = mentions.filter((id) => id !== 'all').map((id) => s.names.get(id)).filter(Boolean);
  if (mentions.includes('all')) names.push('tous', 'everyone');
  if (!names.length) return html;
  const esc = (v) => escapeHtml(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`@(${[...new Set(names)].sort((a, b) => b.length - a.length).map(esc).join('|')})`, 'gi');
  const mine = norm(me()?.name);
  return html.replace(re, (all, name) => {
    const isMe = norm(name) === mine || RESERVED.has(norm(name));
    return `<mark class="meet-mention${isMe ? ' is-me' : ''}">${all}</mark>`;
  });
}

function msgShell(msg, own) {
  const el = document.createElement('article');
  el.className = `meet-msg${own ? ' is-own' : ''}`;
  el.innerHTML = `<header><strong>${escapeHtml(msg.name || '?')}</strong><time>${fmtTime(msg.ts || Date.now())}</time></header>`;
  return el;
}

function onChat(m, { own = false, hist = false } = {}) {
  const from = str(m.from, 80);
  const name = cleanName(m.name) || s.names.get(from) || '?';
  if (from) s.names.set(from, name);
  const mentions = (Array.isArray(m.mentions) ? m.mentions : []).map((x) => str(x, 80));
  const text = str(m.text, TEXT_MAX);
  const el = msgShell({ name, ts: Number(m.ts) || Date.now() }, own);
  const body = document.createElement('p');
  body.innerHTML = renderText(text, mentions);
  el.append(body);
  const forMe = !own && from !== s.myId && (mentions.includes(s.myId) || mentions.includes('all'));
  if (forMe) el.classList.add('is-mention');
  appendMsg(el);
  if (own || hist) return;
  if (forMe) notifyMention(name, text);
  else noteUnread();
}

function findMentions(text) {
  const out = new Set();
  const lower = norm(text);
  if (/(^|\s)@(tous|everyone|all)(?=$|[\s.,;:!?)])/i.test(lower)) out.add('all');
  // Noms les plus longs d'abord : « @Bob 2 » ne mentionne pas aussi « Bob ».
  const taken = new Set();
  const members = [...s.roster.values()].filter((m) => m.id !== s.myId).sort((a, b) => b.name.length - a.name.length);
  for (const m of members) {
    const needle = `@${norm(m.name)}`;
    let i = lower.indexOf(needle);
    while (i >= 0) {
      const before = i === 0 ? ' ' : lower[i - 1];
      const after = lower[i + needle.length] ?? ' ';
      if (!taken.has(i) && /[\s(]/.test(before) && /[\s.,;:!?)'"]/.test(after)) { out.add(m.id); taken.add(i); break; }
      i = lower.indexOf(needle, i + 1);
    }
  }
  return [...out];
}

function sendChat() {
  if (!inRoom()) return;
  const box = q('[data-msg]');
  const text = box.value.replace(/\s+$/, '').slice(0, TEXT_MAX);
  if (!text.trim()) return;
  const msg = { t: 'chat', mid: rid(), text, mentions: findMentions(text) };
  box.value = '';
  closeSuggest();
  onChat({ ...msg, from: s.myId, name: me().name, ts: Date.now() }, { own: true });
  post(msg);
}

/* ---------- Autocomplétion des mentions ---------- */
function updateSuggest() {
  const box = q('[data-msg]');
  const pos = box.selectionStart ?? box.value.length;
  const m = box.value.slice(0, pos).match(/(?:^|\s)@([^\s@]{0,30})$/);
  if (!m || !inRoom()) { closeSuggest(); return; }
  const pre = norm(m[1]);
  const items = [...s.roster.values()]
    .filter((x) => x.id !== s.myId)
    .filter((x) => !pre || norm(x.name).startsWith(pre) || norm(x.name).split(' ').some((w) => w.startsWith(pre)))
    .map((x) => ({ name: x.name, hint: x.host ? 'hôte' : '' }));
  if ('tous'.startsWith(pre)) items.push({ name: 'tous', hint: 'tout le monde' });
  if (!items.length) { closeSuggest(); return; }
  s.sug = { items: items.slice(0, 8), index: 0, start: pos - m[1].length - 1 };
  renderSuggest();
}

function renderSuggest() {
  const list = q('[data-suggest]');
  list.innerHTML = s.sug.items.map((it, i) => `<li role="option" id="meet-sug-${i}" class="meet-suggest__item${i === s.sug.index ? ' is-active' : ''}" aria-selected="${i === s.sug.index}" data-sug="${i}"><strong>@${escapeHtml(it.name)}</strong>${it.hint ? `<small>${escapeHtml(it.hint)}</small>` : ''}</li>`).join('');
  list.hidden = false;
  const box = q('[data-msg]');
  box.setAttribute('aria-expanded', 'true');
  box.setAttribute('aria-activedescendant', `meet-sug-${s.sug.index}`);
}

function closeSuggest() {
  if (!s) return;
  s.sug = null;
  const list = q('[data-suggest]');
  if (list) { list.hidden = true; list.replaceChildren(); }
  const box = q('[data-msg]');
  box?.setAttribute('aria-expanded', 'false');
  box?.removeAttribute('aria-activedescendant');
}

function pickSuggest(i) {
  const it = s.sug?.items[i];
  if (!it) return;
  const box = q('[data-msg]');
  const pos = box.selectionStart ?? box.value.length;
  const insert = `@${it.name} `;
  box.value = box.value.slice(0, s.sug.start) + insert + box.value.slice(pos);
  const caret = s.sug.start + insert.length;
  closeSuggest();
  box.focus();
  box.setSelectionRange(caret, caret);
}

/* ---------- Notifications ---------- */
function beep() {
  try {
    s.ac ??= new AudioContext();
    const ac = s.ac;
    ac.resume?.().catch(() => {});
    const o = ac.createOscillator(), g = ac.createGain();
    o.type = 'sine';
    o.frequency.setValueAtTime(880, ac.currentTime);
    o.frequency.setValueAtTime(660, ac.currentTime + 0.12);
    g.gain.setValueAtTime(0.0001, ac.currentTime);
    g.gain.exponentialRampToValueAtTime(0.2, ac.currentTime + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, ac.currentTime + 0.3);
    o.connect(g).connect(ac.destination);
    o.start(); o.stop(ac.currentTime + 0.32);
  } catch { /* son indisponible */ }
}

const away = () => document.hidden || !document.hasFocus();

function notifyMention(name, text) {
  beep();
  setStatus(`${name} vous a mentionné dans le chat.`, 'ok');
  if (!away()) return;
  s.mentionBy = name;
  s.unread += 1;
  updateTitle();
  if ('Notification' in window && Notification.permission === 'granted') {
    try {
      const n = new Notification(`${name} vous a mentionné`, { body: text.slice(0, 160), tag: `wat-meet-${s.code}` });
      n.onclick = () => { window.focus(); n.close(); };
      s.notes.add(n);
      n.onclose = () => s?.notes.delete(n);
    } catch { /* notification refusée par le navigateur */ }
  }
}

function noteUnread() {
  if (!away()) return;
  s.unread += 1;
  updateTitle();
}

function updateTitle() {
  clearInterval(s.titleTimer); s.titleTimer = 0;
  if (!s.baseTitle) return;
  if (!s.unread) { document.title = s.baseTitle; return; }
  if (s.mentionBy) {
    let flip = false;
    const alt = `(@) ${s.mentionBy} vous a mentionné`;
    document.title = alt;
    s.titleTimer = setInterval(() => { flip = !flip; document.title = flip ? `(${s.unread}) ${s.baseTitle}` : alt; }, 1200);
  } else document.title = `(${s.unread}) ${s.baseTitle}`;
}

function seen() {
  if (!s || away() || !s.unread) return;
  s.unread = 0; s.mentionBy = '';
  updateTitle();
}

async function askNotifications() {
  if (!('Notification' in window)) return;
  try { await Notification.requestPermission(); } catch { /* ignoré */ }
  if (!s) return;
  updateControls();
  setStatus(Notification.permission === 'granted' ? 'Notifications activées : vous serez prévenu quand on vous mentionne.' : 'Notifications refusées : le son et le titre de l\'onglet préviennent quand même.', Notification.permission === 'granted' ? 'ok' : 'error');
}

/* ==========================================================================
   Fichiers du chat
   ========================================================================== */
function sendFiles(list) {
  if (!inRoom()) return;
  for (const f of list) {
    const fid = rid();
    s.myFiles.set(fid, f);
    const msg = { t: 'file', fid, fname: safeName(f.name), size: f.size, type: f.type };
    onFileOffer({ ...msg, mid: fid, from: s.myId, name: me().name, ts: Date.now() }, { own: true });
    post(msg);
  }
}

function onFileOffer(m, { own = false, hist = false } = {}) {
  const fid = str(m.fid, 40);
  if (!fid || s.offers.has(fid)) return;
  const o = { fid, from: str(m.from, 80), name: cleanName(m.name) || '?', fname: safeName(m.fname), size: Math.max(0, Number(m.size) || 0), type: str(m.type, 100), own };
  s.offers.set(fid, o);
  s.names.set(o.from, o.name);
  const el = msgShell({ name: o.name, ts: Number(m.ts) || Date.now() }, own);
  el.classList.add('meet-msg--file');
  el.dataset.fid = fid;
  el.append(document.createElement('div'));
  appendMsg(el);
  renderFileCard(fid);
  if (!own && !hist) noteUnread();
}

function renderFileCard(fid) {
  const o = s.offers.get(fid);
  const el = q(`[data-fid="${CSS.escape(fid)}"]`);
  if (!o || !el) return;
  const d = s.dl.get(fid);
  const present = s.state === 'room' && s.roster.has(o.from);
  let state = '', actions = '', bar = '';
  const pv = `<button class="btn-secondary" type="button" data-file-preview="${escapeHtml(fid)}" title="Aperçu" aria-label="Aperçu de ${escapeHtml(o.fname)}"><i data-lucide="eye"></i></button>`;
  if (o.own) {
    state = s.state === 'room' ? 'Envoyé dans le chat · reste disponible tant que vous êtes dans la réunion' : 'Envoyé dans le chat';
    actions = pv;
  } else if (d?.state === 'done') {
    state = d.ok ? 'Reçu' : 'Incomplet : recevez-le à nouveau';
    actions = `${pv}<button class="btn-secondary" type="button" data-file-save="${escapeHtml(fid)}"><i data-lucide="download"></i> Enregistrer</button>`;
  } else if (d?.state === 'waiting' || d?.state === 'receiving') {
    const pct = o.size ? Math.min(100, (d.got / o.size) * 100) : 0;
    state = d.state === 'waiting' ? 'Connexion à l\'expéditeur…' : `Réception · ${Math.floor(pct)} %`;
    bar = `<div class="fcmp-progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(pct)}"><div style="width:${pct.toFixed(1)}%"></div></div>`;
  } else if (!present) {
    state = s.state === 'room' ? 'Indisponible : l\'expéditeur a quitté la réunion' : 'Indisponible : réunion terminée';
  } else {
    state = d?.state === 'failed' ? (d.reason || 'Réception interrompue') : 'Cliquez sur « Recevoir » pour le télécharger';
    actions = `<button class="btn-secondary" type="button" data-file-get="${escapeHtml(fid)}"><i data-lucide="download"></i> Recevoir</button>`;
  }
  el.lastElementChild.className = 'meet-file';
  el.lastElementChild.innerHTML = `<i data-lucide="file" aria-hidden="true"></i><div><strong>${escapeHtml(o.fname)}</strong><span>${formatBytes(o.size)} · ${escapeHtml(state)}</span></div><div class="meet-file__actions">${actions}</div>${bar}`;
  icons();
}

function scheduleFileRender(fid) {
  const d = s.dl.get(fid);
  if (!d || d.timer) return;
  d.timer = setTimeout(() => { if (!s || s.dl.get(fid) !== d) return; d.timer = 0; renderFileCard(fid); }, UI_MS);
}

function requestFile(fid) {
  const o = s.offers.get(fid);
  if (!o || o.own || !inRoom() || !s.roster.has(o.from)) return;
  const old = s.dl.get(fid);
  if (old && old.state !== 'failed') return;
  s.dl.set(fid, { fid, parts: [], got: 0, state: 'waiting', blob: null, url: '', ok: false, dc: null, timer: 0, reason: '' });
  relay(o.from, { t: 'get', fid });
  renderFileCard(fid);
}

/** Expéditeur : canal de données direct vers le demandeur, morceaux binaires puis « end ». */
function serveFile(to, fid) {
  const f = s.myFiles.get(fid);
  if (!f || !s.roster.has(to)) { relay(to, { t: 'nofile', fid }); return; }
  const p = getPc(to);
  let dc;
  try { dc = p.pc.createDataChannel(`file:${fid}`, { ordered: true }); } catch { relay(to, { t: 'nofile', fid }); return; }
  dc.binaryType = 'arraybuffer';
  s.serving.add(dc);
  const st = s;
  dc.onclose = () => st.serving.delete(dc);
  dc.onopen = async () => {
    const max = Number(p.pc.sctp?.maxMessageSize) || 0;
    const chunk = max > 1024 ? Math.min(CHUNK, max - 64) : 16 * 1024;
    try {
      for (let off = 0; off < f.size; off += chunk) {
        if (s !== st || dc.readyState !== 'open') return;
        await drain(dc);
        const buf = await f.slice(off, off + chunk).arrayBuffer();
        if (s !== st || dc.readyState !== 'open') return;
        dc.send(buf);
      }
      dc.send(JSON.stringify({ t: 'end' }));
    } catch { /* canal fermé par le destinataire */ }
  };
}

/** Destinataire : canal ouvert par l'expéditeur du fichier demandé. */
function onFileChannel(p, ch) {
  const fid = ch.label.startsWith('file:') ? ch.label.slice(5) : '';
  const d = s.dl.get(fid);
  if (!d || d.state !== 'waiting' || s.offers.get(fid)?.from !== p.id) { try { ch.close(); } catch { /* ignoré */ } return; }
  ch.binaryType = 'arraybuffer';
  d.dc = ch; d.state = 'receiving';
  renderFileCard(fid);
  ch.onmessage = (e) => {
    if (s?.dl.get(fid) !== d || d.state !== 'receiving') return;
    if (typeof e.data === 'string') {
      if (parseJson(e.data)?.t === 'end') finishFile(fid);
      return;
    }
    const size = e.data instanceof Blob ? e.data.size : e.data.byteLength;
    d.parts.push(e.data);
    d.got += size;
    scheduleFileRender(fid);
  };
  ch.onclose = () => {
    if (s?.dl.get(fid) !== d || d.state !== 'receiving') return;
    d.state = 'failed'; d.parts = []; d.reason = 'Réception interrompue';
    renderFileCard(fid);
  };
}

function finishFile(fid) {
  const d = s.dl.get(fid), o = s.offers.get(fid);
  const blob = new Blob(d.parts, { type: o.type || 'application/octet-stream' });
  d.parts = [];
  d.blob = blob;
  d.url = URL.createObjectURL(blob);
  d.ok = blob.size === o.size;
  d.state = 'done';
  clearTimeout(d.timer); d.timer = 0;
  try { d.dc?.close(); } catch { /* ignoré */ }
  d.dc = null;
  renderFileCard(fid);
}

function saveFile(fid) {
  const d = s.dl.get(fid), o = s.offers.get(fid);
  if (!d?.url || !o) return;
  const a = Object.assign(document.createElement('a'), { href: d.url, download: o.fname });
  document.body.append(a); a.click(); a.remove();
}

/* ---------- Aperçu (fenêtre modale .file-preview) ---------- */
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

async function openPreview(fid) {
  const o = s.offers.get(fid);
  const blob = o?.own ? s.myFiles.get(fid) : s.dl.get(fid)?.blob;
  const dlg = q('[data-preview-dialog]');
  if (!dlg || !blob) return;
  closePreviewMedia();
  const token = s.previewToken;
  q('[data-preview-name]').textContent = o.fname;
  q('[data-preview-meta]').textContent = `${formatBytes(blob.size)} · envoyé par ${o.name}`;
  const body = q('[data-preview-body]');
  const note = (text) => { const p = document.createElement('p'); p.className = 'file-preview__empty'; p.textContent = text; body.replaceChildren(p); };
  if (!dlg.open) dlg.showModal();
  const [kind, mime] = previewKind(o.fname, blob.type);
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
  if (kind === 'image') el.alt = o.fname;
  if (kind === 'video' || kind === 'audio') { el.controls = true; el.preload = 'metadata'; el.playsInline = true; }
  if (kind === 'pdf') el.title = `Aperçu de ${o.fname}`;
  el.addEventListener('error', () => { if (s?.previewToken === token) note('Format non lisible par ce navigateur. Enregistrez le fichier pour l\'ouvrir.'); });
  el.src = s.previewUrl;
  body.replaceChildren(el);
}

/* ==========================================================================
   Nettoyage
   ========================================================================== */
/** Ferme connexions, pistes et Peer. `keepChat` : conversation et fichiers reçus conservés (réunion terminée). */
function teardown(keepChat = false) {
  if (!s) return;
  clearTimeout(s.endTimer); s.endTimer = 0; s.endArmed = false;
  for (const dc of s.serving) { try { dc.close(); } catch { /* ignoré */ } }
  s.serving.clear();
  for (const d of s.dl.values()) {
    clearTimeout(d.timer); d.timer = 0;
    try { d.dc?.close(); } catch { /* ignoré */ }
    d.dc = null;
    if (d.state !== 'done') { d.state = 'failed'; d.parts = []; d.reason = 'Réception interrompue'; }
  }
  for (const id of [...s.pcs.keys()]) closePc(id);
  KINDS.forEach((k) => { const t = s.local[k]; if (t) { try { t.stop(); } catch { /* ignoré */ } } s.local[k] = null; });
  s.avStream.getTracks().forEach((t) => s.avStream.removeTrack(t));
  s.scrStream.getTracks().forEach((t) => s.scrStream.removeTrack(t));
  closeMenu(false);
  for (const key of [...s.graphs.keys()]) dropGraph(key);
  for (const t of s.tiles.values()) { const v = t.querySelector('video'); try { v.pause(); } catch { /* ignoré */ } v.srcObject = null; t.remove(); }
  s.tiles.clear();
  const guests = [...s.guests.values()];
  s.guests.clear(); // avant la fermeture : l'événement « close » ne doit pas annoncer de départ
  for (const g of guests) { try { g.conn.close(); } catch { /* ignoré */ } }
  const peer = s.peer;
  const conn = s.hostConn;
  s.peer = null; s.hostConn = null;
  // Laisse partir les derniers messages (fin, départ) avant de fermer.
  setTimeout(() => { try { conn?.close(); } catch { /* ignoré */ } try { peer?.destroy(); } catch { /* ignoré */ } }, 400);
  s.busy = { mic: false, cam: false, screen: false };
  s.audioLocked = false;
  closeSuggest();
  if (!keepChat) {
    s.roster.clear(); s.history = []; s.guestNo = 0; s.refused = 0;
  } else {
    for (const m of s.roster.values()) { m.mic = false; m.cam = false; m.screen = false; }
  }
  s.notes.forEach((n) => { try { n.close(); } catch { /* ignoré */ } });
  s.notes.clear();
  s.unread = 0; s.mentionBy = '';
  if (s.baseTitle) { clearInterval(s.titleTimer); s.titleTimer = 0; document.title = s.baseTitle; }
}

function clearChat() {
  closePreviewMedia();
  for (const d of s.dl.values()) if (d.url) URL.revokeObjectURL(d.url);
  s.dl.clear(); s.offers.clear(); s.names.clear(); s.roster.clear(); s.myFiles.clear(); s.vol.clear();
  s.code = ''; s.link = ''; s.cfg = null;
  q('[data-log]')?.replaceChildren();
  q('[data-people]')?.replaceChildren();
}

/* ==========================================================================
   Contrôles
   ========================================================================== */
function readyMsg() {
  if (!s.ready) return s.unsupportedMsg;
  return s.role === 'host'
    ? 'Créez la réunion : un code à partager sera généré.'
    : 'Saisissez le code de la réunion reçu de l\'hôte.';
}

function toggleButton(btn, on, labels, iconsOnOff) {
  const sig = `${on}`;
  if (btn.dataset.sig !== sig) {
    btn.dataset.sig = sig;
    btn.innerHTML = `<i data-lucide="${on ? iconsOnOff[0] : iconsOnOff[1]}"></i> ${on ? labels[0] : labels[1]}`;
    icons();
  }
  btn.classList.toggle('is-active', on);
  btn.setAttribute('aria-pressed', String(on));
}

function updateControls() {
  if (!s) return;
  const st = s.state;
  const host = s.role === 'host';
  const room = st === 'room' || st === 'ended';
  q('[data-meet-root]').dataset.state = st;
  q('[data-roles]').hidden = room;
  ui.root.querySelectorAll('[data-role]').forEach((b) => {
    const on = b.dataset.role === s.role;
    setOff(b, st === 'idle' ? (s.ready ? '' : s.unsupportedMsg) : 'Annulez d\'abord la connexion en cours.');
    b.classList.toggle('is-active', on); b.setAttribute('aria-pressed', String(on));
  });
  q('[data-pane="host"]').hidden = !host || room;
  q('[data-pane="guest"]').hidden = host || room;
  q('[data-pane="room"]').hidden = !room;

  // Création
  const hostLock = !s.ready ? s.unsupportedMsg : st !== 'idle' ? 'Création en cours…' : '';
  ['[data-host-name]', '[data-max]', '[data-mic-req]', '[data-cam-req]', '[data-ask-name]'].forEach((sel) => setOff(q(sel), hostLock));
  setOff(q('[data-host-mic]'), hostLock || (s.dev.mic ? '' : 'Aucun micro détecté sur ce PC.'));
  setOff(q('[data-host-cam]'), hostLock || (s.dev.cam ? '' : 'Aucune webcam détectée sur ce PC.'));
  setOff(q('[data-action="create"]'), hostLock);

  // Participation
  const joinLock = !s.ready ? s.unsupportedMsg : st === 'connecting' ? 'Connexion en cours…' : st !== 'idle' ? 'Code déjà saisi : annulez pour en changer.' : '';
  setOff(q('[data-join]'), joinLock);
  setOff(q('[data-action="connect"]'), joinLock);
  const pre = st === 'prejoin' || st === 'joining';
  q('[data-prejoin]').hidden = !pre;
  q('[data-action="join"]').hidden = !pre;
  q('[data-action="cancel-join"]').hidden = !(st === 'connecting' || pre);
  if (pre && s.cfg) {
    const c = s.cfg;
    q('[data-prejoin-info]').textContent = `Réunion ${s.code} · hôte : ${s.hostName} · ${s.joinCount} / ${c.max} participant(s) · micro ${c.micReq ? 'obligatoire' : 'facultatif'} · webcam ${c.camReq ? 'obligatoire' : 'facultative'}.`;
    q('[data-name-field]').hidden = !c.askName;
    const busy = st === 'joining' ? 'Entrée en cours…' : '';
    setOff(q('[data-guest-name]'), busy);
    const micReason = busy || (c.micReq ? 'Obligatoire pour cette réunion.' : '') || (s.dev.mic ? '' : 'Aucun micro détecté sur ce PC.');
    const camReason = busy || (c.camReq ? 'Obligatoire pour cette réunion.' : '') || (s.dev.cam ? '' : 'Aucune webcam détectée sur ce PC.');
    if (c.micReq) q('[data-join-mic]').checked = true;
    if (c.camReq) q('[data-join-cam]').checked = true;
    setOff(q('[data-join-mic]'), micReason);
    setOff(q('[data-join-cam]'), camReason);
    const block = busy
      || (c.micReq && !s.dev.mic ? 'Micro obligatoire pour cette réunion, mais aucun micro n\'est détecté sur ce PC.' : '')
      || (c.camReq && !s.dev.cam ? 'Webcam obligatoire pour cette réunion, mais aucune webcam n\'est détectée sur ce PC.' : '');
    setOff(q('[data-action="join"]'), block);
  }

  // Salle
  if (room) {
    const ended = st === 'ended';
    const endReason = ended ? 'La réunion est terminée.' : '';
    const kinds = [
      ['mic', !!s.local.mic, ['Micro', 'Micro coupé'], ['mic', 'mic-off'], s.dev.mic ? '' : 'Aucun micro détecté sur ce PC.'],
      ['cam', !!s.local.cam, ['Webcam', 'Webcam coupée'], ['video', 'video-off'], s.dev.cam ? '' : 'Aucune webcam détectée sur ce PC.'],
      ['screen', !!s.local.scr, ['Écran partagé', 'Partager l\'écran'], ['monitor-up', 'monitor'], s.dev.screen ? '' : 'Partage d\'écran non pris en charge par ce navigateur.'],
    ];
    for (const [kind, on, labels, ic, noDev] of kinds) {
      const b = q(`[data-toggle="${kind}"]`);
      toggleButton(b, on, labels, ic);
      setOff(b, endReason || (s.busy[kind] ? 'Patientez…' : '') || (on ? '' : noDev));
    }
    const leave = q('[data-action="leave"]');
    leave.hidden = ended;
    const leaveSig = `${host}|${s.endArmed}`;
    if (leave.dataset.sig !== leaveSig) {
      leave.dataset.sig = leaveSig;
      leave.innerHTML = host
        ? `<i data-lucide="phone-off"></i> ${s.endArmed ? 'Confirmer : terminer pour tous' : 'Terminer la réunion'}`
        : '<i data-lucide="log-out"></i> Quitter la réunion';
      icons();
    }
    q('[data-action="new"]').hidden = !ended;
    setOff(q('[data-msg]'), endReason);
    setOff(q('[data-action="send"]'), endReason);
    setOff(q('[data-action="attach"]'), endReason);
    const nb = q('[data-action="notif"]');
    const perm = 'Notification' in window ? Notification.permission : 'unsupported';
    nb.hidden = perm === 'unsupported';
    setOff(nb, perm === 'granted' ? 'Notifications déjà activées.' : perm === 'denied' ? 'Notifications bloquées : autorisez-les dans les réglages du site.' : '');
    nb.lastChild.textContent = perm === 'granted' ? ' Notifications activées' : ' Activer les notifications';
    q('[data-share]').hidden = ended;
  }
}

/* ==========================================================================
   Gabarit
   ========================================================================== */
const CONTENT = `
<div class="scrrec meet" data-meet-root data-state="idle">
  <div class="scrrec-modes" role="group" aria-label="Rôle" data-roles>
    <button class="scrrec-mode" type="button" data-role="host" aria-pressed="true"><i data-lucide="users"></i> Créer une réunion</button>
    <button class="scrrec-mode" type="button" data-role="guest" aria-pressed="false"><i data-lucide="log-in"></i> Rejoindre avec un code</button>
  </div>

  <section class="meet-pane" data-pane="host">
    <div class="scrrec-panel">
      <div class="scrrec-field meet-span">Votre nom
        <div class="meet-row">
          <input type="text" class="meet-input" data-host-name maxlength="${NAME_MAX}" autocomplete="name" placeholder="Hôte" aria-label="Votre nom">
          <button class="btn-primary" type="button" data-action="create"><i data-lucide="video"></i> Créer la réunion</button>
        </div>
      </div>
    </div>
    <details class="meet-options">
      <summary><i data-lucide="sliders-horizontal"></i> Options</summary>
      <div class="scrrec-panel">
      <label class="scrrec-field">Participants max (vous compris)
        <input type="number" class="meet-input" data-max min="${LIMIT_MIN}" max="${LIMIT_MAX}" step="1" value="4" inputmode="numeric">
      </label>
      <label class="scrrec-field">Micro des participants
        <select data-mic-req>
          <option value="optional" selected>Facultatif</option>
          <option value="required">Obligatoire pour entrer</option>
        </select>
      </label>
      <label class="scrrec-field">Webcam des participants
        <select data-cam-req>
          <option value="optional" selected>Facultative</option>
          <option value="required">Obligatoire pour entrer</option>
        </select>
      </label>
      <div class="scrrec-checks">
        <label class="scrrec-check"><input type="checkbox" data-ask-name checked> Demander le prénom et le nom aux participants</label>
        <label class="scrrec-check"><input type="checkbox" data-host-mic> Mon micro activé à l'ouverture</label>
        <label class="scrrec-check"><input type="checkbox" data-host-cam> Ma webcam activée à l'ouverture</label>
      </div>
      <p class="scrrec-hint">Sans nom demandé : « Participant 1 », « Participant 2 »… Au-delà de 6 personnes, la connexion doit suivre.</p>
      </div>
    </details>
  </section>

  <section class="meet-pane" data-pane="guest" hidden>
    <div class="scrrec-panel">
      <div class="scrrec-field meet-span">Code de la réunion
        <div class="meet-row">
          <input type="text" class="meet-input meet-code-input" data-join maxlength="${CODE_LEN}" autocomplete="off" spellcheck="false" placeholder="ABC123" aria-label="Code de la réunion">
          <button class="btn-primary" type="button" data-action="connect"><i data-lucide="plug"></i> Se connecter</button>
        </div>
      </div>
    </div>
    <div class="scrrec-panel" data-prejoin hidden>
      <p class="scrrec-hint" data-prejoin-info></p>
      <label class="scrrec-field meet-span" data-name-field>Prénom et nom
        <input type="text" class="meet-input" data-guest-name maxlength="${NAME_MAX}" autocomplete="name" placeholder="Camille Martin">
      </label>
      <div class="scrrec-checks">
        <label class="scrrec-check"><input type="checkbox" data-join-mic> Micro activé à l'entrée</label>
        <label class="scrrec-check"><input type="checkbox" data-join-cam> Webcam activée à l'entrée</label>
      </div>
    </div>
    <div class="scrrec-controls">
      <button class="btn-primary" type="button" data-action="join" hidden><i data-lucide="log-in"></i> Rejoindre la réunion</button>
      <button class="btn-secondary" type="button" data-action="cancel-join" hidden><i data-lucide="x"></i> Annuler</button>
    </div>
  </section>

  <section class="meet-room" data-pane="room" hidden>
    <div class="meet-bar" data-share>
      <span class="lstream-live"><span class="scrrec-dot" aria-hidden="true"></span> Réunion</span>
      <output class="meet-code" data-code aria-label="Code de la réunion"></output>
      <button class="btn-secondary" type="button" data-action="copy-code"><i data-lucide="copy"></i> Copier le code</button>
      <input type="text" class="meet-input meet-link" data-link readonly aria-label="Lien d'invitation">
      <button class="btn-secondary" type="button" data-action="copy-link"><i data-lucide="link"></i> Copier le lien</button>
    </div>
    <div class="meet-main">
      <div class="meet-stage">
        <div class="meet-grid" data-grid aria-label="Participants en vidéo"></div>
        <div class="meet-controls">
          <button class="scrrec-mode" type="button" data-toggle="mic" aria-pressed="false"></button>
          <button class="scrrec-mode" type="button" data-toggle="cam" aria-pressed="false"></button>
          <button class="scrrec-mode" type="button" data-toggle="screen" aria-pressed="false"></button>
          <button class="btn-secondary meet-leave" type="button" data-action="leave"></button>
          <button class="btn-primary" type="button" data-action="new" hidden><i data-lucide="rotate-ccw"></i> Nouvelle réunion</button>
          <button class="btn-secondary meet-help-btn" type="button" popovertarget="meet-help" aria-label="Aide : régler le son d'un participant" title="Régler le son d'un participant"><i data-lucide="circle-help"></i></button>
        </div>
        <p class="meet-pop" id="meet-help" popover>Clic droit (ou Maj+F10) sur un participant : couper son son ou régler son volume, pour vous seulement.</p>
      </div>
      <aside class="meet-side" data-chat-zone>
        <details class="meet-people-box" open>
          <summary>Participants (<span data-people-count>0</span>) · <span data-count></span></summary>
          <ul class="meet-people" data-people></ul>
        </details>
        <div class="meet-chat-head">
          <strong>Chat</strong>
          <button class="btn-secondary" type="button" data-action="notif" hidden><i data-lucide="bell"></i><span> Activer les notifications</span></button>
        </div>
        <div class="meet-log" data-log role="log" aria-live="polite" aria-label="Messages"></div>
        <div class="meet-composer">
          <ul class="meet-suggest" data-suggest role="listbox" aria-label="Personnes à mentionner" hidden></ul>
          <textarea class="meet-input" data-msg rows="2" maxlength="${TEXT_MAX}" placeholder="Message… (@ pour mentionner, Maj+Entrée pour aller à la ligne)" aria-label="Message" role="combobox" aria-autocomplete="list" aria-expanded="false"></textarea>
          <div class="meet-composer__actions">
            <button class="btn-secondary" type="button" data-action="attach" title="Envoyer des fichiers dans le chat" aria-label="Envoyer des fichiers"><i data-lucide="paperclip"></i></button>
            <input type="file" data-file multiple hidden>
            <button class="btn-primary" type="button" data-action="send"><i data-lucide="send"></i> Envoyer</button>
          </div>
        </div>
        <p class="scrrec-hint">Glissez des fichiers ici ; restez connecté pendant l'envoi.</p>
      </aside>
    </div>
  </section>

  <div class="meet-menu" data-menu role="dialog" tabindex="-1" hidden>
    <p class="meet-menu__head"><strong data-menu-name></strong><small>Réglage pour vous seulement</small></p>
    <button class="meet-menu__item" type="button" data-action="peer-mute" aria-pressed="false"></button>
    <label class="meet-menu__vol"><span>Volume pour vous <output data-peer-vol-out>100 %</output></span>
      <input type="range" data-peer-vol min="0" max="200" step="5" value="100" aria-label="Volume de ce participant pour vous">
    </label>
    <button class="meet-menu__item" type="button" data-action="peer-vol-reset"><i data-lucide="rotate-ccw"></i> Volume à 100 %</button>
  </div>

  <dialog class="file-preview" data-preview-dialog aria-labelledby="meet-preview-name">
    <header class="file-preview__head">
      <div><strong id="meet-preview-name" data-preview-name></strong><span data-preview-meta></span></div>
      <button class="btn-secondary" type="button" data-action="close-preview" title="Fermer" aria-label="Fermer l'aperçu"><i data-lucide="x"></i></button>
    </header>
    <div class="file-preview__body" data-preview-body></div>
  </dialog>
  <p class="scrrec-hint meet-foot"><i data-lucide="lock"></i> Pair à pair chiffré (WebRTC), mise en relation via PeerJS. Internet requis, l'hôte reste connecté.</p>
</div>`;

/* ==========================================================================
   API publique du module
   ========================================================================== */
export function mount(container, ctx) {
  unmount();
  const md = navigator.mediaDevices;
  let unsupportedMsg = '';
  if (!window.isSecureContext) unsupportedMsg = 'Réunion indisponible : la page doit être servie en HTTPS (ou localhost).';
  else if (!window.RTCPeerConnection) unsupportedMsg = 'Réunion indisponible : WebRTC non pris en charge par ce navigateur.';

  ui = createSecurityUI(container, { content: CONTENT });
  const joinCode = cleanCode(new URLSearchParams(location.search).get('meet'));
  s = {
    ctx, ready: !unsupportedMsg, unsupportedMsg,
    role: joinCode ? 'guest' : 'host',
    state: 'idle', // idle | starting | connecting | prejoin | joining | room | ended
    peer: null, myId: '', rtc: null, code: '', link: '', cfg: null, hostName: '', joinCount: 0,
    joinSeq: 0, joinWarn: '',
    hostConn: null, guests: new Map(), roster: new Map(), names: new Map(), history: [], guestNo: 0, refused: 0,
    local: { mic: null, cam: null, scr: null, scrAudio: null },
    avStream: new MediaStream(), scrStream: new MediaStream(),
    busy: { mic: false, cam: false, screen: false },
    pcs: new Map(), tiles: new Map(),
    offers: new Map(), dl: new Map(), myFiles: new Map(), serving: new Set(),
    dev: { mic: !!md?.getUserMedia, cam: !!md?.getUserMedia, screen: !!md?.getDisplayMedia },
    sug: null, ac: null, vol: new Map(), graphs: new Map(), menu: null, notes: new Set(), unread: 0, mentionBy: '', baseTitle: '', titleTimer: 0,
    previewUrl: '', previewToken: 0, endArmed: false, endTimer: 0, audioLocked: false,
  };

  const dlg = q('[data-preview-dialog]');
  dlg.addEventListener('close', () => { if (!dlg.open) closePreviewMedia(); }, { signal: ui.signal });
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); }, { signal: ui.signal });

  ui.on('click', async (e) => {
    if (s.audioLocked) {
      s.audioLocked = false;
      for (const t of s.tiles.values()) { const v = t.querySelector('video'); if (v.srcObject && !v.muted) playVideo(v); }
    }
    const role = e.target.closest('[data-role]');
    if (role) { if (s.state === 'idle') { s.role = role.dataset.role; updateControls(); setStatus(readyMsg(), s.ready ? undefined : 'error'); } return; }
    const tg = e.target.closest('[data-toggle]');
    if (tg) { const kind = tg.dataset.toggle; toggleMedia(kind, !s.local[kind === 'screen' ? 'scr' : kind]); return; }
    const sug = e.target.closest('[data-sug]');
    if (sug) { pickSuggest(Number(sug.dataset.sug)); return; }
    const get = e.target.closest('[data-file-get]');
    if (get) { requestFile(get.dataset.fileGet); return; }
    const save = e.target.closest('[data-file-save]');
    if (save) { saveFile(save.dataset.fileSave); return; }
    const pv = e.target.closest('[data-file-preview]');
    if (pv) { openPreview(pv.dataset.filePreview); return; }
    switch (e.target.closest('[data-action]')?.dataset.action) {
      case 'create': createMeeting(); break;
      case 'connect': connect(); break;
      case 'join': joinMeeting(); break;
      case 'cancel-join': guestFail('Connexion annulée.'); setStatus('Connexion annulée.'); break;
      case 'leave': leaveMeeting(); break;
      case 'new': resetAll(); break;
      case 'copy-code': await ui.copy(s.code, 'Code copié.'); break;
      case 'copy-link': await ui.copy(s.link, 'Lien copié.'); break;
      case 'send': sendChat(); break;
      case 'attach': q('[data-file]').click(); break;
      case 'notif': askNotifications(); break;
      case 'peer-mute': if (s.menu) setVol(s.menu.pid, { muted: !volOf(s.menu.pid).muted }); break;
      case 'peer-vol-reset': if (s.menu) { setVol(s.menu.pid, { muted: false, gain: 1 }); q('[data-action="peer-mute"]').focus(); } break;
      case 'close-preview': dlg.close(); break;
      case 'tile-full': e.target.closest('.meet-tile')?.requestFullscreen?.().catch(() => {}); break;
      default: break;
    }
  });
  ui.on('mousedown', (e) => { if (e.target.closest('[data-sug]')) e.preventDefault(); });

  // Menu « son pour vous » : clic droit, touche Menu ou Maj+F10 sur une vignette / ligne de participant.
  const menuEl = q('[data-menu]');
  const menuAt = (el, e) => {
    const pid = el.dataset.pid;
    if (!inRoom() || pid === s.myId || !s.roster.has(pid)) return false;
    if (s.menu?.pid === pid && performance.now() - s.menu.at < 300) return true; // touche Menu : keydown puis contextmenu
    const r = el.getBoundingClientRect();
    const kb = !e || (!e.clientX && !e.clientY);
    openMenu(pid, el, kb ? r.left + Math.min(r.width / 2, 120) : e.clientX, kb ? r.top + Math.min(r.height / 2, 80) : e.clientY);
    return true;
  };
  ui.on('contextmenu', (e) => {
    if (menuEl.contains(e.target)) { e.preventDefault(); return; }
    const el = e.target.closest('[data-pid]');
    if (el && menuAt(el, e)) e.preventDefault();
  });
  ui.on('keydown', (e) => {
    if (s.menu && menuEl.contains(e.target)) {
      if (e.key === 'Escape') { e.preventDefault(); closeMenu(true); return; }
      if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !e.target.matches('[data-peer-vol]')) {
        e.preventDefault();
        const items = [...menuEl.querySelectorAll('button:not(:disabled), input')];
        const i = items.indexOf(e.target);
        items[(i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus();
      }
      return;
    }
    if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) {
      const el = e.target.closest?.('[data-pid]');
      if (el && menuAt(el, null)) e.preventDefault();
    }
  });
  ui.on('focusout', (e) => {
    if (s.menu && menuEl.contains(e.target) && !menuEl.contains(e.relatedTarget)) closeMenu(false);
  });
  document.addEventListener('pointerdown', (e) => { if (s?.menu && !menuEl.contains(e.target)) closeMenu(false); }, { signal: ui.signal });
  window.addEventListener('resize', () => closeMenu(false), { signal: ui.signal });
  ui.on('input', (e) => {
    if (e.target.matches('[data-join]')) e.target.value = cleanCode(e.target.value);
    else if (e.target.matches('[data-msg]')) updateSuggest();
    else if (e.target.matches('[data-peer-vol]') && s.menu) setVol(s.menu.pid, { gain: Number(e.target.value) / 100 });
  });
  ui.on('change', (e) => {
    if (e.target.matches('[data-max]')) e.target.value = String(clampInt(e.target.value, LIMIT_MIN, LIMIT_MAX, 4));
    else if (e.target.matches('[data-file]')) { const files = [...e.target.files]; e.target.value = ''; if (files.length) sendFiles(files); }
  });
  ui.on('keydown', (e) => {
    if (e.target.matches('[data-join]') && e.key === 'Enter') { connect(); return; }
    if (e.target.matches('[data-guest-name]') && e.key === 'Enter') { joinMeeting(); return; }
    if (!e.target.matches('[data-msg]')) return;
    if (s.sug) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const n = s.sug.items.length;
        s.sug.index = (s.sug.index + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
        renderSuggest();
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); pickSuggest(s.sug.index); return; }
      if (e.key === 'Escape') { e.preventDefault(); closeSuggest(); return; }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendChat(); }
  });
  ui.on('click', (e) => { if (e.target.matches('[data-msg]')) updateSuggest(); });
  ui.on('focusin', (e) => { if (e.target.matches('[data-link]')) e.target.select(); });
  ui.on('focusout', (e) => { if (e.target.matches('[data-msg]')) setTimeout(() => { if (s && document.activeElement !== q('[data-msg]')) closeSuggest(); }, 150); });

  // Fichiers glissés sur le chat.
  const zone = q('[data-chat-zone]');
  ['dragenter', 'dragover'].forEach((ev) => zone.addEventListener(ev, (e) => {
    if (!inRoom() || !e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault(); zone.classList.add('is-over');
  }, { signal: ui.signal }));
  ['dragleave', 'drop'].forEach((ev) => zone.addEventListener(ev, (e) => {
    if (ev === 'dragleave' && zone.contains(e.relatedTarget)) return;
    zone.classList.remove('is-over');
  }, { signal: ui.signal }));
  zone.addEventListener('drop', (e) => {
    if (!inRoom()) return;
    e.preventDefault();
    const files = [...(e.dataTransfer?.files || [])].filter((f) => f.size || f.type);
    if (files.length) sendFiles(files);
  }, { signal: ui.signal });

  // Onglet revenu au premier plan : compteur de non-lus remis à zéro.
  document.addEventListener('visibilitychange', seen, { signal: ui.signal });
  window.addEventListener('focus', seen, { signal: ui.signal });

  if (joinCode) q('[data-join]').value = joinCode;
  updateControls();
  icons();
  if (!s.ready) setStatus(unsupportedMsg, 'error');
  else if (joinCode) setStatus('Code détecté dans le lien : cliquez sur « Se connecter ».');
  else setStatus(readyMsg());

  // Périphériques présents (sans demander d'autorisation) : micro / webcam absents → grisés.
  const st = s;
  md?.enumerateDevices?.().then((devs) => {
    if (s !== st || !devs.length) return;
    s.dev.mic = s.dev.mic && devs.some((d) => d.kind === 'audioinput');
    s.dev.cam = s.dev.cam && devs.some((d) => d.kind === 'videoinput');
    updateControls();
  }).catch(() => {});
}

export function unmount() {
  if (!s) return;
  try { q('[data-preview-dialog]')?.close(); } catch { /* ignoré */ }
  if (inRoom()) {
    if (s.role === 'host') broadcast({ t: 'end' });
    else post({ t: 'bye' });
  }
  teardown();
  clearChat();
  s.ac?.close().catch(() => {});
  s = null;
  ui?.destroy();
  ui = null;
}
