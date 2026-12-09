/**
 * live-stream-share.js — Outil « Diffusion en direct par code » (WebRTC pair à pair).
 * Contrat : export mount(container, ctx) / unmount().
 *
 * Flux :
 *  - Diffuser : capture écran (getDisplayMedia) ou webcam (getUserMedia), audio système et/ou micro (mixés via AudioContext).
 *    Réglages : préréglage, résolution, images/s, débit vidéo max, codec préféré, priorité (fluidité / netteté), débit audio.
 *    Un code de 6 caractères est créé (identifiant PeerJS `wat-live-<CODE>`) ; chaque spectateur reçoit le flux en direct.
 *    Résolution / images/s (applyConstraints) et débit / priorité (RTCRtpSender.setParameters) modifiables pendant la diffusion.
 *  - Regarder : saisie du code (ou lien `?live=CODE#live-stream-share`), réception du flux, statistiques en direct, plein écran.
 *  - Signalisation : serveur public PeerJS (échange de connexion uniquement) ; la vidéo circule directement entre navigateurs
 *    (STUN / TURN par défaut de PeerJS en repli si le pair à pair direct est impossible).
 *  - Nettoyage (arrêt / unmount) : Peer détruit, MediaStreamTrack.stop(), AudioContext fermé, minuteurs, écouteurs.
 */

/* ---------- Constantes ---------- */
const PEERJS_URL = 'https://cdn.jsdelivr.net/npm/peerjs@1.5.4/dist/peerjs.min.js';
const ID_PREFIX = 'wat-live-';
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // sans 0/O, 1/I/L
const CODE_LEN = 6;
const STATS_MS = 1000;
/** « Illimité » : plafond d'encodage très haut (1 Gb/s) ; seule la connexion de l'envoyeur (contrôle de congestion WebRTC) limite le débit. */
const UNLIMITED_KBPS = 1000000;
const clampKbps = (v) => Math.max(100, Math.min(UNLIMITED_KBPS, Number(v) || 3000));
const CONNECT_TIMEOUT_MS = 20000;
const RES = { source: null, 2160: [3840, 2160], 1440: [2560, 1440], 1080: [1920, 1080], 720: [1280, 720], 480: [854, 480], 360: [640, 360] };
const PRESETS = {
  low:    { res: '480',  fps: '30', kbps: 1500 },
  medium: { res: '720',  fps: '30', kbps: 3000 },
  high:   { res: '1080', fps: '30', kbps: 6000 },
  ultra:  { res: '1080', fps: '60', kbps: 12000 },
  uhd:    { res: '2160', fps: '30', kbps: 20000 },
};
const PRIORITY = {
  balanced: { degradation: 'balanced', hint: '' },
  motion:   { degradation: 'maintain-framerate', hint: 'motion' },
  detail:   { degradation: 'maintain-resolution', hint: 'detail' },
};

/* ---------- État du module (null quand démonté) ---------- */
let s = null;

/* ==========================================================================
   Utilitaires
   ========================================================================== */
const q = (id) => s?.root.querySelector('#lstream-' + id);
const icons = () => { try { window.lucide?.createIcons?.(); } catch { /* ignoré */ } };
const fmtRate = (bps) => (bps >= 1e6 ? (bps / 1e6).toFixed(2) + ' Mb/s' : Math.round(bps / 1e3) + ' kb/s');

function newCode() {
  const r = crypto.getRandomValues(new Uint32Array(CODE_LEN));
  return Array.from(r, (n) => CODE_ALPHABET[n % CODE_ALPHABET.length]).join('');
}
const cleanCode = (v) => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, CODE_LEN);

function setStatus(msg, kind) {
  const el = q('status'); if (!el) return;
  el.textContent = msg;
  el.classList.toggle('status-error', kind === 'error');
  el.classList.toggle('status-success', kind === 'ok');
  el.classList.toggle('status-muted', !kind);
}

async function copyText(text) {
  if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return; }
  const f = Object.assign(document.createElement('textarea'), { value: text, readOnly: true });
  f.style.cssText = 'position:fixed;top:0;left:-9999px;opacity:0';
  document.body.append(f); f.select();
  const ok = document.execCommand('copy'); f.remove();
  if (!ok) throw new Error('copie impossible');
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

/** Codecs vidéo d'envoi disponibles dans ce navigateur. */
function videoCodecs() {
  try {
    const names = (RTCRtpSender.getCapabilities?.('video')?.codecs || []).map((c) => c.mimeType.split('/')[1].toUpperCase());
    return ['AV1', 'VP9', 'H264', 'VP8'].filter((n) => names.includes(n));
  } catch { return []; }
}

/** Codecs encodés par la carte graphique (mediaCapabilities.powerEfficient), H264 d'abord (décodé partout). */
async function hardwareCodecs() {
  const mc = navigator.mediaCapabilities;
  if (!mc?.encodingInfo) return [];
  const out = [];
  for (const c of ['H264', 'VP9', 'AV1']) {
    try {
      const r = await mc.encodingInfo({ type: 'webrtc', video: { contentType: `video/${c}`, width: 1920, height: 1080, bitrate: 6e6, framerate: 60 } });
      if (r.supported && r.powerEfficient) out.push(c);
    } catch { /* codec inconnu */ }
  }
  return out;
}

/** Place le codec choisi (et ses RTX) en tête de la section vidéo du SDP. */
function preferCodec(sdp, codec) {
  if (!codec) return sdp;
  const lines = sdp.split('\r\n');
  const m = lines.findIndex((l) => l.startsWith('m=video'));
  if (m < 0) return sdp;
  let end = lines.findIndex((l, i) => i > m && l.startsWith('m='));
  if (end < 0) end = lines.length;
  const sect = lines.slice(m, end);
  const main = sect.map((l) => l.match(/^a=rtpmap:(\d+) ([^/]+)/)).filter((x) => x && x[2].toUpperCase() === codec).map((x) => x[1]);
  if (!main.length) return sdp;
  const rtx = sect.map((l) => l.match(/^a=fmtp:(\d+) apt=(\d+)/)).filter((x) => x && main.includes(x[2])).map((x) => x[1]);
  const pref = [...main, ...rtx];
  const parts = lines[m].split(' ');
  lines[m] = [...parts.slice(0, 3), ...pref, ...parts.slice(3).filter((p) => !pref.includes(p))].join(' ');
  return lines.join('\r\n');
}

/**
 * H264 : Firefox annonce le niveau 3.1 (profile-level-id …1f), plafond 1280×720 à 30 i/s respecté par l'encodeur.
 * Annonce le niveau 5.2 (…34, jusqu'à 4K 60 i/s) dans l'offre et la réponse ; les décodeurs l'acceptent.
 */
function raiseH264Level(sdp) {
  return sdp.replace(/(profile-level-id=[0-9a-f]{4})([0-9a-f]{2})/gi, (m, head, lvl) => (parseInt(lvl, 16) < 0x34 ? head + '34' : m));
}

/** Débit de départ (Chrome / Edge) dans la réponse du spectateur : évite une montée lente depuis ~300 kb/s. */
function startBitrate(sdp, kbps) {
  if (!kbps) return sdp;
  const start = Math.round(Math.min(kbps * 0.7, 5000));
  const lines = sdp.split('\r\n');
  const m = lines.findIndex((l) => l.startsWith('m=video'));
  if (m < 0) return sdp;
  let end = lines.findIndex((l, i) => i > m && l.startsWith('m='));
  if (end < 0) end = lines.length;
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    let l = lines[i];
    if (i > m && i < end) {
      const rm = l.match(/^a=rtpmap:(\d+) (VP8|VP9|H264|AV1)\//i);
      if (rm && !lines.slice(m, end).some((x) => x.startsWith(`a=fmtp:${rm[1]} `))) { out.push(l, `a=fmtp:${rm[1]} x-google-start-bitrate=${start}`); continue; }
      const fm = l.match(/^a=fmtp:(\d+) /);
      if (fm && !/apt=/.test(l) && lines.slice(m, end).some((x) => new RegExp(`^a=rtpmap:${fm[1]} (VP8|VP9|H264|AV1)/`, 'i').test(x))) l += `;x-google-start-bitrate=${start}`;
    }
    out.push(l);
  }
  return out.join('\r\n');
}

function peerErrorMessage(e, role) {
  switch (e?.type) {
    case 'peer-unavailable': return 'Code introuvable : la diffusion est terminée ou le code est faux.';
    case 'network': case 'server-error': case 'socket-error': case 'socket-closed':
      return 'Serveur de connexion injoignable. Vérifiez votre connexion internet puis réessayez.';
    case 'browser-incompatible': return 'Ce navigateur ne prend pas en charge WebRTC.';
    case 'webrtc': return 'Échec de la connexion vidéo (réseau ou pare-feu).';
    default: return `${role === 'host' ? 'Diffusion' : 'Connexion'} impossible : ${e?.message || e?.type || 'erreur inconnue'}.`;
  }
}

function mediaErrorMessage(e, what, withAudio = false) {
  switch (e?.name) {
    case 'NotAllowedError': case 'PermissionDeniedError':
      return what === 'screen' ? 'Partage d\'écran refusé ou annulé.' : `Accès ${what === 'cam' ? 'à la webcam' : 'au micro'} refusé. Autorisez-le pour ce site puis réessayez.`;
    case 'NotFoundError': return what === 'cam' ? 'Aucune webcam détectée.' : what === 'mic' ? 'Aucun micro détecté.' : 'Aucune source de capture disponible.';
    case 'NotReadableError': case 'TrackStartError':
      if (what === 'screen' && withAudio && /audio/i.test(e?.message || '')) {
        return 'Son système impossible à capturer : la sortie audio de Windows est peut-être utilisée en mode exclusif ou par un pilote incompatible. Changez de sortie audio (ou désactivez le mode exclusif), ou décochez « Audio système », puis réessayez.';
      }
      return `Périphérique occupé par une autre application${e?.message ? ' (' + e.message + ')' : ''}.`;
    case 'OverconstrainedError': return 'Résolution ou images/s non prises en charge : choisissez « Source ».';
    default: return `Capture impossible${e?.message ? ' : ' + e.message : '.'}`;
  }
}

/* ==========================================================================
   Réglages (diffuseur)
   ========================================================================== */
function readCfg() {
  return {
    source: s.source,
    res: q('res').value,
    fps: Number(q('fps').value),
    kbps: q('unlimited').checked ? UNLIMITED_KBPS : clampKbps(q('kbps').value),
    codec: q('codec').value || s.hwCodec || '',
    priority: q('priority').value,
    sys: q('sys').checked && s.source === 'screen',
    mic: q('mic').checked,
    abps: Number(q('abps').value),
  };
}

function trackConstraints(cfg) {
  const c = { frameRate: { ideal: cfg.fps, max: cfg.fps } };
  const r = RES[cfg.res];
  if (r) { c.width = { ideal: r[0], max: r[0] }; c.height = { ideal: r[1], max: r[1] }; }
  return c;
}

function syncKbps(from) {
  const v = clampKbps(q(from).value);
  const unlimited = q('unlimited').checked;
  q('kbps').value = String(v);
  q('kbps-range').value = String(Math.min(v, Number(q('kbps-range').max)));
  const rg = q('kbps-range');
  rg.style.setProperty('--fill', unlimited ? '100%' : `${((Number(rg.value) - Number(rg.min)) / (Number(rg.max) - Number(rg.min))) * 100}%`);
  q('kbps-out').textContent = unlimited ? 'Illimité (selon votre connexion)' : fmtRate(v * 1000);
}

function applyPreset(name) {
  const p = PRESETS[name]; if (!p) return;
  q('res').value = p.res; q('fps').value = p.fps; q('kbps').value = String(p.kbps);
  q('unlimited').checked = false;
  syncKbps('kbps');
  updateControls();
}

/** Paramètres d'encodage appliqués à une connexion (vidéo + audio). */
async function applySenderParams(pc, cfg) {
  for (const snd of pc.getSenders()) {
    if (!snd.track) continue;
    const p = snd.getParameters();
    if (!p.encodings?.length) p.encodings = [{}];
    if (snd.track.kind === 'video') {
      p.encodings[0].maxBitrate = cfg.kbps * 1000;
      p.encodings[0].maxFramerate = cfg.fps;
      p.degradationPreference = PRIORITY[cfg.priority].degradation;
    } else {
      p.encodings[0].maxBitrate = cfg.abps * 1000;
    }
    try { await snd.setParameters(p); } catch {
      try { delete p.degradationPreference; await snd.setParameters(p); } catch { /* navigateur sans prise en charge */ }
    }
  }
}

async function applyLive() {
  if (!s || s.state !== 'live') return;
  const cfg = readCfg();
  s.cfg = { ...s.cfg, res: cfg.res, fps: cfg.fps, kbps: cfg.kbps, priority: cfg.priority, abps: cfg.abps };
  const vt = s.stream?.getVideoTracks()[0];
  if (vt) {
    try { vt.contentHint = PRIORITY[cfg.priority].hint; } catch { /* ignoré */ }
    try { await vt.applyConstraints(trackConstraints(cfg)); } catch { /* contrainte refusée : on garde l'actuelle */ }
  }
  for (const v of s.viewers.values()) if (v.call?.peerConnection) await applySenderParams(v.call.peerConnection, s.cfg);
  setStatus('Réglages appliqués en direct.', 'ok');
}

/* ==========================================================================
   Diffuseur
   ========================================================================== */
async function captureMedia(cfg) {
  const md = navigator.mediaDevices;
  let video;
  if (cfg.source === 'screen') {
    // Comme l'enregistreur : contraintes indicatives à l'ouverture, plafond appliqué ensuite (Chrome / Edge refusent parfois la capture sinon).
    const opts = { video: { frameRate: { ideal: cfg.fps } }, audio: cfg.sys };
    const r = RES[cfg.res];
    if (r) { opts.video.width = { ideal: r[0] }; opts.video.height = { ideal: r[1] }; }
    if (cfg.sys) opts.systemAudio = 'include'; // Chrome / Edge : pré-coche le partage du son (ignoré ailleurs)
    try { video = await md.getDisplayMedia(opts); } catch (e) { throw new Error(mediaErrorMessage(e, 'screen', cfg.sys)); }
    try { await video.getVideoTracks()[0]?.applyConstraints(trackConstraints(cfg)); } catch { /* plafond indicatif */ }
  } else {
    try { video = await md.getUserMedia({ video: trackConstraints(cfg), audio: false }); } catch (e) { throw new Error(mediaErrorMessage(e, 'cam')); }
  }
  s.tracks.push(...video.getTracks());
  let mic = null;
  if (cfg.mic) {
    try { mic = await md.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }); s.tracks.push(...mic.getTracks()); }
    catch (e) { s.tracks.forEach((t) => t.stop()); s.tracks = []; throw new Error(mediaErrorMessage(e, 'mic')); }
  }
  const vt = video.getVideoTracks()[0];
  try { vt.contentHint = PRIORITY[cfg.priority].hint; } catch { /* ignoré */ }
  const audios = [...video.getAudioTracks(), ...(mic?.getAudioTracks() || [])];
  let at = audios[0] || null;
  if (audios.length > 1) {
    s.ac = new AudioContext();
    const dest = s.ac.createMediaStreamDestination();
    audios.forEach((t) => s.ac.createMediaStreamSource(new MediaStream([t])).connect(dest));
    at = dest.stream.getAudioTracks()[0];
    s.tracks.push(at);
  }
  vt.addEventListener('ended', () => { if (s?.state === 'live') { stopBroadcast(); setStatus('Partage arrêté depuis le navigateur : diffusion terminée.'); } }, { signal: s.listeners.signal });
  return new MediaStream(at ? [vt, at] : [vt]);
}

function openPeer(Peer, id) {
  return new Promise((resolve, reject) => {
    const peer = new Peer(id, { debug: 0 });
    const t = setTimeout(() => { peer.destroy(); reject({ type: 'network' }); }, CONNECT_TIMEOUT_MS);
    peer.once('open', () => { clearTimeout(t); resolve(peer); });
    peer.once('error', (e) => { clearTimeout(t); peer.destroy(); reject(e); });
  });
}

async function startBroadcast() {
  if (!s || s.state !== 'idle') return;
  const cfg = readCfg();
  s.state = 'starting'; updateControls();
  setStatus('Démarrage de la capture…');
  try {
    const Peer = await loadPeer();
    if (!s) return;
    s.stream = await captureMedia(cfg);
    if (!s) return;
    q('preview').srcObject = s.stream;
    setStatus('Création du code de partage…');
    let peer = null;
    for (let i = 0; i < 4 && !peer; i++) {
      const code = newCode();
      try { peer = await openPeer(Peer, ID_PREFIX + code); s.code = code; }
      catch (e) { if (e?.type !== 'unavailable-id') throw e; }
    }
    if (!peer) throw { type: 'unavailable-id', message: 'aucun code libre' };
    if (!s) { peer.destroy(); return; }
    s.peer = peer; s.cfg = cfg;
    peer.on('connection', onViewerConnect);
    peer.on('disconnected', () => { if (s?.peer === peer && s.state === 'live') { try { peer.reconnect(); } catch { /* ignoré */ } } });
    peer.on('error', (e) => { if (s?.peer === peer && e?.type !== 'peer-unavailable') setStatus(peerErrorMessage(e, 'host'), 'error'); });
    s.state = 'live';
    s.statsTimer = setInterval(hostStats, STATS_MS);
    showShare();
    updateControls();
    setStatus('En direct. Partagez le code ou le lien avec vos amis.', 'ok');
  } catch (e) {
    if (!s) return;
    teardown();
    s.state = 'idle'; updateControls();
    setStatus(e?.type ? peerErrorMessage(e, 'host') : (e?.message || String(e)), 'error');
  }
}

function onViewerConnect(conn) {
  if (!s || s.state !== 'live') { conn.close(); return; }
  const v = { conn, call: null };
  s.viewers.set(conn.peer, v);
  const drop = () => {
    if (!s?.viewers.has(conn.peer)) return;
    try { v.call?.close(); } catch { /* ignoré */ }
    s.viewers.delete(conn.peer);
    renderViewers();
  };
  conn.on('open', () => {
    if (!s || s.state !== 'live') return;
    const codec = s.cfg.codec;
    try { conn.send({ t: 'cfg', kbps: s.cfg.kbps }); } catch { /* ignoré */ }
    v.call = s.peer.call(conn.peer, s.stream, { sdpTransform: (sdp) => raiseH264Level(preferCodec(sdp, codec)) });
    const pc = v.call.peerConnection;
    if (pc) {
      const tune = () => { if (s && (pc.connectionState === 'connected' || pc.iceConnectionState === 'connected')) applySenderParams(pc, s.cfg); };
      pc.addEventListener('connectionstatechange', () => { tune(); if (['failed', 'closed'].includes(pc.connectionState)) drop(); });
      pc.addEventListener('iceconnectionstatechange', tune);
    }
    v.call.on('close', drop);
    v.call.on('error', drop);
    renderViewers();
  });
  conn.on('close', drop);
  conn.on('error', drop);
}

function showShare() {
  const url = new URL(location.href);
  url.search = ''; url.hash = '';
  url.searchParams.set('live', s.code);
  url.hash = s.ctx?.tool?.id || 'live-stream-share';
  s.link = url.toString();
  q('code').textContent = s.code;
  q('link').value = s.link;
}

function renderViewers() {
  if (!s) return;
  const n = s.viewers.size;
  q('viewers').textContent = n === 0 ? 'Aucun spectateur pour le moment' : n === 1 ? '1 spectateur' : `${n} spectateurs`;
}

async function hostStats() {
  if (!s || s.state !== 'live') return;
  let bytes = 0, w = 0, h = 0, fps = 0, limit = '', codec = '';
  for (const v of s.viewers.values()) {
    const pc = v.call?.peerConnection; if (!pc) continue;
    let rep; try { rep = await pc.getStats(); } catch { continue; }
    if (!s) return;
    rep.forEach((r) => {
      if (r.type !== 'outbound-rtp') return;
      bytes += r.bytesSent || 0;
      if (r.kind === 'video') {
        w = Math.max(w, r.frameWidth || 0); h = Math.max(h, r.frameHeight || 0); fps = Math.max(fps, r.framesPerSecond || 0);
        if (r.qualityLimitationReason && r.qualityLimitationReason !== 'none') limit = r.qualityLimitationReason;
        const c = r.codecId && rep.get(r.codecId); if (c) codec = c.mimeType.split('/')[1];
      }
    });
  }
  const now = performance.now();
  const rate = s.lastBytes != null && bytes >= s.lastBytes ? ((bytes - s.lastBytes) * 8 * 1000) / (now - s.lastT) : 0;
  s.lastBytes = bytes; s.lastT = now;
  const vt = s.stream?.getVideoTracks()[0]?.getSettings?.() || {};
  renderStats('host-stats', [
    ['Capture', vt.width ? `${vt.width}×${vt.height}` : '—'],
    ['Envoyé', w ? `${w}×${h} · ${Math.round(fps)} i/s` : '—'],
    ['Débit sortant', s.viewers.size ? fmtRate(rate) : '—'],
    ['Codec', codec || '—'],
    ['Limitation', { bandwidth: 'bande passante', cpu: 'processeur', other: 'autre' }[limit] || 'aucune'],
  ]);
}

function stopBroadcast() {
  if (!s) return;
  teardown();
  s.state = 'idle';
  updateControls();
  setStatus('Diffusion arrêtée.');
}

/* ==========================================================================
   Spectateur
   ========================================================================== */
async function watch() {
  if (!s || s.state !== 'idle') return;
  const code = cleanCode(q('join-code').value);
  q('join-code').value = code;
  if (code.length !== CODE_LEN) { setStatus(`Saisissez un code de ${CODE_LEN} caractères.`, 'error'); return; }
  s.state = 'connecting'; updateControls();
  setStatus('Connexion à la diffusion…');
  try {
    const Peer = await loadPeer();
    if (!s) return;
    const peer = await openPeer(Peer, undefined);
    if (!s) { peer.destroy(); return; }
    s.peer = peer;
    const fail = (msg) => { if (s?.peer !== peer) return; teardown(); s.state = 'idle'; updateControls(); setStatus(msg, 'error'); };
    const ended = () => { if (s?.peer !== peer) return; teardown(); s.state = 'idle'; updateControls(); setStatus('La diffusion est terminée.'); };
    const timer = setTimeout(() => { if (s?.state === 'connecting') fail('Aucune réponse du diffuseur. Vérifiez le code.'); }, CONNECT_TIMEOUT_MS);
    peer.on('error', (e) => { clearTimeout(timer); if (s?.state === 'connecting') fail(peerErrorMessage(e, 'viewer')); });
    peer.on('call', (call) => {
      if (s?.peer !== peer) { call.close(); return; }
      s.call = call;
      const kbps = s.hostKbps;
      call.answer(undefined, { sdpTransform: (sdp) => raiseH264Level(startBitrate(sdp, kbps)) });
      call.on('stream', (stream) => {
        if (s?.peer !== peer) return;
        clearTimeout(timer);
        const vid = q('watch-video');
        vid.srcObject = stream;
        vid.play().catch(() => { vid.muted = true; vid.play().catch(() => {}); setStatus('Lecture lancée sans son : activez le son dans le lecteur.'); });
        s.state = 'watching'; updateControls();
        setStatus('Connecté. Diffusion en direct.', 'ok');
        s.lastBytes = null;
        s.statsTimer = setInterval(viewerStats, STATS_MS);
      });
      call.on('close', ended);
      const pc = call.peerConnection;
      pc?.addEventListener('connectionstatechange', () => { if (['failed', 'closed'].includes(pc.connectionState)) ended(); });
    });
    const conn = peer.connect(ID_PREFIX + code, { reliable: true });
    s.conn = conn;
    conn.on('data', (d) => { if (s?.peer === peer && d?.t === 'cfg') s.hostKbps = Number(d.kbps) || 0; });
    conn.on('close', ended);
  } catch (e) {
    if (!s) return;
    teardown();
    s.state = 'idle'; updateControls();
    setStatus(e?.type ? peerErrorMessage(e, 'viewer') : (e?.message || String(e)), 'error');
  }
}

async function viewerStats() {
  const pc = s?.call?.peerConnection; if (!pc) return;
  let rep; try { rep = await pc.getStats(); } catch { return; }
  if (!s) return;
  let bytes = 0, w = 0, h = 0, fps = 0, codec = '', lost = 0, rtt = -1;
  rep.forEach((r) => {
    if (r.type === 'inbound-rtp') {
      bytes += r.bytesReceived || 0;
      if (r.kind === 'video') {
        w = r.frameWidth || 0; h = r.frameHeight || 0; fps = r.framesPerSecond || 0; lost = r.packetsLost || 0;
        const c = r.codecId && rep.get(r.codecId); if (c) codec = c.mimeType.split('/')[1];
      }
    } else if (r.type === 'candidate-pair' && r.state === 'succeeded' && r.currentRoundTripTime != null) rtt = r.currentRoundTripTime;
  });
  const now = performance.now();
  const rate = s.lastBytes != null && bytes >= s.lastBytes ? ((bytes - s.lastBytes) * 8 * 1000) / (now - s.lastT) : 0;
  s.lastBytes = bytes; s.lastT = now;
  renderStats('watch-stats', [
    ['Résolution', w ? `${w}×${h}` : '—'],
    ['Images/s', fps ? String(Math.round(fps)) : '—'],
    ['Débit reçu', fmtRate(rate)],
    ['Codec', codec || '—'],
    ['Latence réseau', rtt >= 0 ? `${Math.max(1, Math.round(rtt * 1000))} ms` : '—'],
    ['Paquets perdus', String(lost)],
  ]);
}

function leave() {
  if (!s) return;
  teardown();
  s.state = 'idle'; updateControls();
  setStatus('Déconnecté.');
}

/* ==========================================================================
   Rendu / état commun
   ========================================================================== */
function renderStats(id, rows) {
  const el = q(id); if (!el) return;
  el.replaceChildren(...rows.map(([k, v]) => {
    const d = document.createElement('div'); d.className = 'lstream-stat';
    const a = document.createElement('span'); a.textContent = k;
    const b = document.createElement('strong'); b.textContent = v;
    d.append(a, b); return d;
  }));
}

function teardown() {
  if (!s) return;
  clearInterval(s.statsTimer); s.statsTimer = 0;
  s.lastBytes = null;
  for (const v of s.viewers.values()) { try { v.call?.close(); v.conn?.close(); } catch { /* ignoré */ } }
  s.viewers.clear();
  try { s.call?.close(); s.conn?.close(); } catch { /* ignoré */ }
  s.call = s.conn = null; s.hostKbps = 0;
  try { s.peer?.destroy(); } catch { /* ignoré */ }
  s.peer = null;
  s.tracks.forEach((t) => { try { t.stop(); } catch { /* ignoré */ } });
  s.tracks = [];
  s.stream = null;
  s.ac?.close().catch(() => {}); s.ac = null;
  const pv = q('preview'); if (pv) pv.srcObject = null;
  const wv = q('watch-video'); if (wv) wv.srcObject = null;
  s.code = ''; s.link = '';
}

/** Plafond de la source : capture en cours (getCapabilities / getSettings), sinon écran actuel (pixels physiques). */
function sourceLimits() {
  const vt = s.stream?.getVideoTracks()[0];
  if (vt) {
    const caps = vt.getCapabilities?.() || {};
    const set = vt.getSettings?.() || {};
    const ok = (n) => Number.isFinite(n) && n > 0 && n < 100000;
    const h = ok(caps.height?.max) ? caps.height.max : (set.height || 0);
    const w = ok(caps.width?.max) ? caps.width.max : (set.width || 0);
    const fps = ok(caps.frameRate?.max) ? caps.frameRate.max : 0;
    return { w, h, fps };
  }
  if (s.source === 'screen') {
    // Plusieurs écrans : le plus grand (si l'accès aux écrans est déjà autorisé), sinon rien n'est grisé avant la capture.
    if (s.screensMax) return s.screensMax;
    if (screen.isExtended !== false) return { w: 0, h: 0, fps: 0 }; // plusieurs écrans ou inconnu (Firefox)
    const dpr = window.devicePixelRatio || 1;
    return { w: Math.round(screen.width * dpr), h: Math.round(screen.height * dpr), fps: 0 };
  }
  return { w: 0, h: 0, fps: 0 }; // webcam non ouverte : capacités inconnues
}

/** Grise les options que la source, l'écran ou le navigateur ne peuvent pas respecter. */
function applyLimits() {
  const lim = sourceLimits();
  const tooBig = (res) => lim.h && RES[res] && RES[res][1] > lim.h + 8;
  const tooFast = (fps) => lim.fps && Number(fps) > lim.fps + 1;
  const tipRes = lim.h ? `Au-delà de ${s.stream ? 'la capture en cours' : 'votre écran'} (${lim.w}×${lim.h}) : aucun pixel à ajouter.` : '';
  for (const o of q('res').options) { const off = tooBig(o.value); o.disabled = off; o.title = off ? tipRes : ''; }
  for (const o of q('fps').options) { const off = tooFast(o.value); o.disabled = off; o.title = off ? `La capture en cours fournit au plus ${Math.round(lim.fps)} i/s.` : ''; }
  for (const o of q('preset').options) {
    const p = PRESETS[o.value];
    const big = !!p && tooBig(p.res), fast = !!p && tooFast(p.fps);
    o.disabled = big || fast;
    o.title = big ? tipRes : fast ? `La capture en cours fournit au plus ${Math.round(lim.fps)} i/s.` : '';
  }
  if (q('res').selectedOptions[0]?.disabled) { q('res').value = 'source'; q('preset').value = 'custom'; }
  if (q('fps').selectedOptions[0]?.disabled) {
    const ok = [...q('fps').options].filter((o) => !o.disabled).pop();
    if (ok) q('fps').value = ok.value;
    q('preset').value = 'custom';
  }
  if (q('preset').selectedOptions[0]?.disabled) q('preset').value = 'custom';

  const notes = [];
  if (lim.h && [...q('res').options].some((o) => o.disabled)) notes.push(`résolutions au-delà de la source (${lim.w}×${lim.h}) indisponibles`);
  if (lim.fps && [...q('fps').options].some((o) => o.disabled)) notes.push(`images/s limitées à ${Math.round(lim.fps)} par la source`);
  if (!s.sup.sysAudio) notes.push('audio système : Chrome / Edge uniquement');
  if (!s.sup.priority) notes.push('priorité : non prise en charge par ce navigateur');
  if (!s.sup.mic) notes.push('aucun microphone détecté');
  q('limits').textContent = notes.length ? 'Grisé : ' + notes.join(' · ') + '.' : '';
  q('limits').hidden = !notes.length;
}

/** Active / grise un contrôle et explique pourquoi au survol (title sur le contrôle et son libellé). */
function setOff(el, reason) {
  if (!el) return;
  el.disabled = !!reason;
  el.title = reason || '';
  const lbl = el.closest('label');
  if (lbl) lbl.title = reason || '';
}

/** Raison commune quand l'état courant bloque un contrôle (null = pas bloqué). */
function stateReason(kind) {
  if (!s.ready) return s.unsupportedMsg;
  switch (s.state) {
    case 'starting': return 'Démarrage de la diffusion en cours…';
    case 'connecting': return 'Connexion en cours…';
    case 'live': return kind === 'pre' ? 'Réglable avant le démarrage seulement : arrêtez la diffusion pour le changer.' : '';
    case 'watching': return kind === 'pre' ? 'Quittez le direct pour le changer.' : '';
    default: return '';
  }
}

function updateControls() {
  if (!s) return;
  const st = s.state;
  const idle = st === 'idle';
  const host = s.role === 'host';
  q('root').dataset.state = st;
  const pre = stateReason('pre');   // réglages figés après le démarrage
  const live = stateReason('live'); // réglages modifiables en direct
  s.root.querySelectorAll('[data-role]').forEach((b) => {
    const on = b.dataset.role === s.role;
    setOff(b, idle ? '' : (st === 'live' ? 'Arrêtez la diffusion pour changer de rôle.' : st === 'watching' ? 'Quittez le direct pour changer de rôle.' : pre));
    b.classList.toggle('is-active', on); b.setAttribute('aria-pressed', String(on));
  });
  s.root.querySelectorAll('[data-source]').forEach((b) => {
    const on = b.dataset.source === s.source;
    const none = !s.avail[b.dataset.source] ? (b.dataset.source === 'cam' ? 'Aucune webcam détectée sur ce PC.' : 'Partage d\'écran non pris en charge par ce navigateur.') : '';
    setOff(b, pre || none);
    b.classList.toggle('is-active', on); b.setAttribute('aria-pressed', String(on));
  });
  q('host').hidden = !host;
  q('viewer').hidden = host;
  // Réglages modifiables en direct : préréglage, résolution, i/s, débits, priorité. Source, audio, codec : avant le démarrage.
  ['preset', 'res', 'fps', 'abps', 'unlimited'].forEach((id) => setOff(q(id), live));
  const capOff = live || (q('unlimited').checked ? 'Débit illimité : décochez « Illimité » pour fixer un plafond.' : '');
  ['kbps', 'kbps-range'].forEach((id) => setOff(q(id), capOff));
  setOff(q('codec'), pre);
  setOff(q('priority'), live || (s.sup.priority ? '' : 'Non pris en charge par ce navigateur : utilisez Chrome ou Edge.'));
  setOff(q('mic'), pre || (s.sup.mic ? '' : 'Aucun microphone détecté sur ce PC.'));
  setOff(q('sys'), pre
    || (s.sup.sysAudio ? '' : 'Audio système non pris en charge par ce navigateur : utilisez Chrome ou Edge.')
    || (s.source !== 'screen' ? 'Audio système disponible uniquement en partage d\'écran.' : ''));
  if (!s.sup.sysAudio) q('sys').checked = false;
  if (!s.sup.mic) q('mic').checked = false;
  q('apply').hidden = st !== 'live';
  setOff(q('start'), !s.ready ? s.unsupportedMsg : st === 'live' ? 'Diffusion déjà en cours.' : st === 'starting' ? 'Démarrage en cours…' : '');
  setOff(q('stop'), st === 'live' ? '' : 'Aucune diffusion en cours.');
  q('share').hidden = st !== 'live';
  q('host-stage').classList.toggle('has-preview', st === 'live');
  q('host-stats').hidden = st !== 'live';
  setOff(q('join-code'), !idle ? (st === 'watching' ? 'Quittez le direct pour saisir un autre code.' : pre) : (!s.ready ? s.unsupportedMsg : ''));
  setOff(q('watch'), !s.ready ? s.unsupportedMsg : st === 'watching' ? 'Vous regardez déjà un direct.' : st === 'connecting' ? 'Connexion en cours…' : '');
  setOff(q('leave'), st === 'connecting' || st === 'watching' ? '' : 'Vous ne regardez aucun direct.');
  setOff(q('fullscreen'), st === 'watching' ? '' : 'Disponible pendant le visionnage d\'un direct.');
  q('watch-stage').classList.toggle('has-preview', st === 'watching');
  q('watch-stats').hidden = st !== 'watching';
  if (st === 'live') renderViewers();
  if (host) applyLimits();
}

/* ==========================================================================
   Gabarit
   ========================================================================== */
function template(codecs) {
  return `
<div class="scrrec lstream" id="lstream-root" data-state="idle">
  <div class="scrrec-modes" role="group" aria-label="Rôle">
    <button class="scrrec-mode" type="button" data-role="host" aria-pressed="true"><i data-lucide="cast"></i> Diffuser</button>
    <button class="scrrec-mode" type="button" data-role="viewer" aria-pressed="false"><i data-lucide="tv"></i> Regarder avec un code</button>
  </div>

  <section class="lstream-pane" id="lstream-host">
    <div class="scrrec-panel">
      <div class="scrrec-modes" role="group" aria-label="Source">
        <button class="scrrec-mode" type="button" data-source="screen" aria-pressed="true"><i data-lucide="monitor"></i> Écran / fenêtre / onglet</button>
        <button class="scrrec-mode" type="button" data-source="cam" aria-pressed="false"><i data-lucide="video"></i> Webcam</button>
      </div>
      <label class="scrrec-field">Préréglage
        <select id="lstream-preset">
          <option value="low">Basse · 480p 30 i/s · 1,5 Mb/s</option>
          <option value="medium">Moyenne · 720p 30 i/s · 3 Mb/s</option>
          <option value="high" selected>Haute · 1080p 30 i/s · 6 Mb/s</option>
          <option value="ultra">Ultra · 1080p 60 i/s · 12 Mb/s</option>
          <option value="uhd">4K · 2160p 30 i/s · 20 Mb/s</option>
          <option value="custom">Personnalisé</option>
        </select>
      </label>
      <label class="scrrec-field">Résolution max
        <select id="lstream-res">
          <option value="source">Source (d'origine)</option>
          <option value="2160">2160p (4K)</option>
          <option value="1440">1440p</option>
          <option value="1080" selected>1080p</option>
          <option value="720">720p</option>
          <option value="480">480p</option>
          <option value="360">360p</option>
        </select>
      </label>
      <label class="scrrec-field">Images par seconde
        <select id="lstream-fps">
          <option value="15">15 i/s</option>
          <option value="24">24 i/s</option>
          <option value="30" selected>30 i/s</option>
          <option value="60">60 i/s</option>
        </select>
      </label>
      <div class="scrrec-field lstream-span">
        <span>Débit vidéo max : <output id="lstream-kbps-out">6.00 Mb/s</output></span>
        <div class="lstream-rate">
          <input type="range" id="lstream-kbps-range" min="250" max="25000" step="250" value="6000" aria-label="Débit vidéo max">
          <input type="number" id="lstream-kbps" min="100" max="${UNLIMITED_KBPS}" step="100" value="6000" aria-label="Débit vidéo max en kb/s"><span>kb/s</span>
          <label class="scrrec-check" title="Aucun plafond fixé : le débit monte autant que votre connexion en envoi le permet."><input type="checkbox" id="lstream-unlimited"> Illimité</label>
        </div>
      </div>
      <label class="scrrec-field">Codec préféré
        <select id="lstream-codec">
          <option value="" id="lstream-codec-auto">Automatique</option>
          ${codecs.map((c) => `<option value="${c}">${c}</option>`).join('')}
        </select>
      </label>
      <label class="scrrec-field">Priorité si le réseau sature
        <select id="lstream-priority">
          <option value="motion" selected>Fluidité (jeux, vidéo)</option>
          <option value="balanced">Équilibrée</option>
          <option value="detail">Netteté (texte, code)</option>
        </select>
      </label>
      <label class="scrrec-field">Débit audio
        <select id="lstream-abps">
          <option value="64">64 kb/s</option>
          <option value="96">96 kb/s</option>
          <option value="128" selected>128 kb/s</option>
          <option value="192">192 kb/s</option>
          <option value="256">256 kb/s</option>
          <option value="510" title="Opus, le codec audio utilisé pour le direct, ne peut pas dépasser 510 kb/s.">510 kb/s (max Opus)</option>
        </select>
      </label>
      <div class="scrrec-checks">
        <label class="scrrec-check"><input type="checkbox" id="lstream-sys" checked> Audio système / onglet (si disponible)</label>
        <label class="scrrec-check"><input type="checkbox" id="lstream-mic"> Microphone</label>
      </div>
      <p class="scrrec-hint" id="lstream-limits" hidden></p>
      <p class="scrrec-hint">Le débit max est un plafond : il baisse automatiquement si votre connexion ou celle du spectateur ne suit pas. Chaque spectateur consomme ce débit en envoi. « Illimité » : aucun plafond, seule votre connexion en envoi limite le débit.</p>
    </div>

    <div class="scrrec-controls">
      <button class="btn-primary" id="lstream-start" type="button"><i data-lucide="radio"></i> Démarrer la diffusion</button>
      <button class="btn-secondary" id="lstream-apply" type="button" hidden><i data-lucide="sliders-horizontal"></i> Appliquer les réglages</button>
      <button class="btn-secondary" id="lstream-stop" type="button" disabled>■ Arrêter</button>
    </div>

    <div class="lstream-share" id="lstream-share" hidden>
      <span class="lstream-live"><span class="scrrec-dot" aria-hidden="true"></span> En direct</span>
      <div class="lstream-code-row">
        <output class="lstream-code" id="lstream-code" aria-label="Code de partage"></output>
        <button class="btn-secondary" id="lstream-copy-code" type="button"><i data-lucide="copy"></i> Copier le code</button>
      </div>
      <div class="lstream-link-row">
        <input type="text" id="lstream-link" readonly aria-label="Lien de partage">
        <button class="btn-secondary" id="lstream-copy-link" type="button"><i data-lucide="link"></i> Copier le lien</button>
      </div>
      <small class="scrrec-hint" id="lstream-viewers"></small>
    </div>

    <div class="scrrec-stage" id="lstream-host-stage">
      <div class="scrrec-view">
        <video class="scrrec-preview" id="lstream-preview" muted autoplay playsinline></video>
        <p class="scrrec-empty">L'aperçu de votre diffusion s'affichera ici.</p>
      </div>
      <div class="lstream-stats" id="lstream-host-stats" hidden></div>
    </div>
  </section>

  <section class="lstream-pane" id="lstream-viewer" hidden>
    <div class="scrrec-panel">
      <div class="scrrec-field lstream-span">Code reçu de votre ami
        <div class="lstream-link-row">
          <input type="text" id="lstream-join-code" class="lstream-code-input" maxlength="${CODE_LEN}" autocomplete="off" spellcheck="false" placeholder="ABC123" aria-label="Code de diffusion">
          <button class="btn-primary" id="lstream-watch" type="button"><i data-lucide="play"></i> Regarder</button>
          <button class="btn-secondary" id="lstream-leave" type="button" disabled><i data-lucide="x"></i> Quitter</button>
        </div>
      </div>
    </div>
    <div class="scrrec-stage" id="lstream-watch-stage">
      <div class="scrrec-view">
        <video class="scrrec-preview" id="lstream-watch-video" autoplay playsinline controls></video>
        <p class="scrrec-empty">Le direct de votre ami s'affichera ici.</p>
      </div>
      <div class="scrrec-controls">
        <button class="btn-secondary" id="lstream-fullscreen" type="button" disabled><i data-lucide="maximize"></i> Plein écran</button>
      </div>
      <div class="lstream-stats" id="lstream-watch-stats" hidden></div>
    </div>
  </section>

  <p class="scrrec-status status-muted" id="lstream-status" role="status"></p>
  <p class="scrrec-hint">Pair à pair (WebRTC) : la vidéo va directement de votre navigateur à celui de votre ami, chiffrée. Seule la mise en relation passe par le serveur public PeerJS (connexion internet requise).</p>
</div>`;
}

/* ==========================================================================
   API publique du module
   ========================================================================== */
export function mount(container, ctx) {
  unmount();
  const md = navigator.mediaDevices;
  const avail = { screen: !!md?.getDisplayMedia, cam: !!md?.getUserMedia };
  let unsupportedMsg = '';
  if (!window.isSecureContext) unsupportedMsg = 'Diffusion indisponible : la page doit être servie en HTTPS (ou localhost).';
  else if (!window.RTCPeerConnection) unsupportedMsg = 'Diffusion indisponible : WebRTC non pris en charge par ce navigateur.';
  const ready = !unsupportedMsg;

  container.innerHTML = template(videoCodecs());
  const joinCode = cleanCode(new URLSearchParams(location.search).get('live'));
  s = {
    root: container, ctx, ready, avail, unsupportedMsg,
    role: joinCode ? 'viewer' : 'host',
    source: avail.screen ? 'screen' : 'cam',
    state: 'idle', // idle | starting | live | connecting | watching
    cfg: null, peer: null, stream: null, tracks: [], ac: null, code: '', link: '',
    viewers: new Map(), call: null, conn: null, hostKbps: 0, hwCodec: '', screensMax: null,
    sup: {
      sysAudio: /Chrome\/|Edg\//.test(navigator.userAgent) && !/Firefox\//.test(navigator.userAgent),
      priority: typeof MediaStreamTrack !== 'undefined' && 'contentHint' in MediaStreamTrack.prototype,
      mic: !!md?.getUserMedia,
    },
    statsTimer: 0, lastBytes: null, lastT: 0,
    listeners: new AbortController(),
  };
  const opt = { signal: s.listeners.signal };

  s.root.querySelectorAll('[data-role]').forEach((b) => b.addEventListener('click', () => {
    if (s.state !== 'idle') return;
    s.role = b.dataset.role; updateControls(); setStatus(readyMsg(), ready ? undefined : 'error');
  }, opt));
  s.root.querySelectorAll('[data-source]').forEach((b) => b.addEventListener('click', () => {
    if (s.state !== 'idle' || !s.avail[b.dataset.source]) return;
    s.source = b.dataset.source; updateControls();
  }, opt));

  q('preset').addEventListener('change', () => applyPreset(q('preset').value), opt);
  const toCustom = () => { q('preset').value = 'custom'; };
  q('res').addEventListener('change', toCustom, opt);
  q('fps').addEventListener('change', toCustom, opt);
  q('kbps-range').addEventListener('input', () => { q('kbps').value = q('kbps-range').value; syncKbps('kbps'); toCustom(); }, opt);
  q('kbps').addEventListener('change', () => { syncKbps('kbps'); toCustom(); }, opt);
  q('unlimited').addEventListener('change', () => { syncKbps('kbps'); toCustom(); updateControls(); }, opt);

  q('start').addEventListener('click', startBroadcast, opt);
  q('apply').addEventListener('click', applyLive, opt);
  q('stop').addEventListener('click', stopBroadcast, opt);
  const copy = async (text, what) => {
    try { await copyText(text); setStatus(`${what} copié.`, 'ok'); } catch { setStatus('Copie impossible : sélectionnez et copiez manuellement.', 'error'); }
  };
  q('copy-code').addEventListener('click', () => copy(s.code, 'Code'), opt);
  q('copy-link').addEventListener('click', () => copy(s.link, 'Lien'), opt);
  q('link').addEventListener('focus', () => q('link').select(), opt);

  q('join-code').addEventListener('input', () => { q('join-code').value = cleanCode(q('join-code').value); }, opt);
  q('join-code').addEventListener('keydown', (e) => { if (e.key === 'Enter') watch(); }, opt);
  q('watch').addEventListener('click', watch, opt);
  q('leave').addEventListener('click', leave, opt);
  q('fullscreen').addEventListener('click', () => { q('watch-video').requestFullscreen?.().catch(() => {}); }, opt);

  if (joinCode) q('join-code').value = joinCode;
  syncKbps('kbps');
  updateControls();
  setStatus(readyMsg(), ready ? undefined : 'error');
  icons();

  // Automatique = encodeur matériel s'il existe (moins de charge processeur, images/s plus stables).
  const st = s;
  hardwareCodecs().then((hw) => {
    if (s !== st) return;
    const avail = videoCodecs();
    s.hwCodec = hw.find((c) => avail.includes(c)) || '';
    hw.forEach((c) => { const o = s.root.querySelector(`#lstream-codec option[value="${c}"]`); if (o) o.textContent = `${c} (carte graphique)`; });
    q('codec-auto').textContent = s.hwCodec ? `Automatique (${s.hwCodec}, carte graphique)` : 'Automatique';
  });

  // Plusieurs écrans : taille du plus grand, uniquement si l'accès aux écrans est déjà autorisé (aucune demande affichée).
  if (screen.isExtended && typeof window.getScreenDetails === 'function') {
    navigator.permissions?.query({ name: 'window-management' }).then(async (perm) => {
      if (perm.state !== 'granted' || s !== st) return;
      const det = await window.getScreenDetails();
      if (s !== st) return;
      const best = det.screens.reduce((m, sc) => {
        const k = sc.devicePixelRatio || 1;
        const w = Math.round(sc.width * k), h = Math.round(sc.height * k);
        return h > m.h ? { w, h, fps: 0 } : m;
      }, { w: 0, h: 0, fps: 0 });
      if (best.h) { s.screensMax = best; updateControls(); }
    }).catch(() => {});
  }

  // Périphériques présents (sans demander d'autorisation) : webcam / micro absents → grisés.
  md?.enumerateDevices?.().then((devs) => {
    if (s !== st || !devs.length) return;
    s.sup.mic = devs.some((d) => d.kind === 'audioinput');
    s.avail.cam = s.avail.cam && devs.some((d) => d.kind === 'videoinput');
    if (s.source === 'cam' && !s.avail.cam && s.avail.screen) s.source = 'screen';
    updateControls();
  }).catch(() => {});

  function readyMsg() {
    if (!ready) return unsupportedMsg;
    return s.role === 'host'
      ? 'Choisissez la source et la qualité, puis démarrez : un code à partager sera créé.'
      : 'Saisissez le code que votre ami vous a envoyé.';
  }
}

export function unmount() {
  if (!s) return;
  teardown();
  s.listeners.abort();
  s.root.innerHTML = '';
  s = null;
}
