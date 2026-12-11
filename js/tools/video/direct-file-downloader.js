/**
 * direct-file-downloader.js — Outil « Téléchargeur de fichier par lien direct » (100 % client).
 * Contrat : export mount(container, ctx) / unmount().
 *
 * Lien direct vers un média (.mp4, .webm, .mp3, .m4a, .wav, .ogg…) → fetch en flux avec progression,
 * Blob, nom de fichier tiré de Content-Disposition ou de l'URL, puis téléchargement.
 * Si le serveur ne permet pas la lecture (CORS), message clair + lien pour ouvrir le fichier dans un nouvel onglet.
 */

const MEDIA_EXT = ['mp4', 'webm', 'mov', 'mkv', 'avi', 'm4v', 'mp3', 'm4a', 'aac', 'wav', 'ogg', 'oga', 'opus', 'flac'];
const MIME_EXT = { 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/ogg': 'ogg', 'audio/opus': 'opus', 'audio/flac': 'flac', 'audio/webm': 'webm' };

let s = null;
const q = (id) => s?.root.querySelector('#dfdl-' + id);
const icons = () => { try { window.lucide?.createIcons?.(); } catch { /* ignoré */ } };
const fmtSize = (b) => (b >= 1048576 ? (b / 1048576).toFixed(1) + ' Mo' : Math.max(1, Math.round(b / 1024)) + ' Ko');
const sanitize = (n) => n.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim().slice(0, 150);

/** Nom de fichier : Content-Disposition (filename* puis filename), sinon dernier segment de l'URL, extension déduite du type MIME si absente. */
export function fileNameFrom(url, disposition, mime) {
  let name = '';
  const star = /filename\*\s*=\s*[^']*''([^;]+)/i.exec(disposition || '');
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(disposition || '');
  try { name = star ? decodeURIComponent(star[1]) : plain ? plain[1] : ''; } catch { name = plain?.[1] || ''; }
  if (!name) { try { name = decodeURIComponent(new URL(url).pathname.split('/').pop() || ''); } catch { /* ignoré */ } }
  name = sanitize(name) || 'fichier';
  const ext = MIME_EXT[(mime || '').split(';')[0].trim().toLowerCase()];
  if (ext && !/\.[a-z0-9]{2,5}$/i.test(name)) name += '.' + ext;
  return name;
}

function setStatus(msg, kind) {
  const el = q('status'); if (!el) return;
  el.textContent = msg;
  el.className = 'dfdl-status ' + (kind === 'error' ? 'status-error' : kind === 'ok' ? 'status-success' : 'status-muted');
}

/** p : 0..1 | null (indéterminé) | false (masquer). */
function setProgress(p) {
  const bar = q('bar'); if (!bar) return;
  bar.classList.toggle('is-on', p !== false);
  bar.classList.toggle('is-indeterminate', p === null);
  bar.firstElementChild.style.width = typeof p === 'number' ? Math.round(p * 100) + '%' : '';
  if (typeof p === 'number') bar.setAttribute('aria-valuenow', String(Math.round(p * 100)));
  else bar.removeAttribute('aria-valuenow');
}

function setBusy(busy) {
  q('go').disabled = busy;
  q('url').disabled = busy;
  q('cancel').hidden = !busy;
}

function clearResult() {
  if (s?.objectUrl) { URL.revokeObjectURL(s.objectUrl); s.objectUrl = null; }
  if (q('result')) q('result').hidden = true;
  if (q('fallback')) q('fallback').hidden = true;
}

function parseUrl(raw) {
  try { const u = new URL(String(raw).trim()); return /^https?:$/.test(u.protocol) ? u : null; } catch { return null; }
}

async function download() {
  const u = parseUrl(q('url').value);
  clearResult();
  if (!u) { setStatus('Lien invalide : collez une adresse complète (https://…/fichier.mp4).', 'error'); return; }
  const ext = (u.pathname.split('.').pop() || '').toLowerCase();
  const st = s;
  st.abort = new AbortController();
  setBusy(true); setProgress(null);
  setStatus('Connexion au serveur…');

  try {
    const res = await fetch(u.href, { signal: st.abort.signal });
    if (!res.ok) throw new Error(`le serveur répond ${res.status}${res.statusText ? ' ' + res.statusText : ''}`);
    const mime = res.headers.get('content-type') || '';
    if (/^text\/html/i.test(mime)) throw Object.assign(new Error('ce lien mène à une page web, pas à un fichier'), { page: true });
    const total = Number(res.headers.get('content-length')) || 0;
    const chunks = []; let got = 0;
    const reader = res.body?.getReader();
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value); got += value.length;
        if (s !== st) return;
        setProgress(total ? Math.min(1, got / total) : null);
        setStatus(total ? `Téléchargement : ${fmtSize(got)} / ${fmtSize(total)}` : `Téléchargement : ${fmtSize(got)}`);
      }
    } else {
      chunks.push(new Uint8Array(await res.arrayBuffer()));
    }
    if (s !== st) return;
    const blob = new Blob(chunks, { type: mime.split(';')[0] || 'application/octet-stream' });
    const name = fileNameFrom(res.url || u.href, res.headers.get('content-disposition'), mime);
    st.objectUrl = URL.createObjectURL(blob);
    const a = q('save');
    a.href = st.objectUrl; a.download = name;
    q('name').textContent = name;
    q('size').textContent = `${fmtSize(blob.size)}${blob.type ? ' · ' + blob.type : ''}`;
    const media = q('media');
    media.hidden = !/^(video|audio)\//.test(blob.type);
    if (!media.hidden) media.src = st.objectUrl;
    q('result').hidden = false;
    setProgress(1);
    setStatus(MEDIA_EXT.includes(ext) || /^(video|audio)\//.test(blob.type) ? 'Fichier prêt : enregistrement lancé.' : 'Fichier prêt (ce n\'est peut-être pas un média).', 'ok');
    a.click();
    icons();
  } catch (e) {
    if (s !== st) return;
    setProgress(false);
    if (e?.name === 'AbortError') { setStatus('Téléchargement annulé.'); return; }
    if (e?.page) { setStatus(`Impossible : ${e.message}. Pour YouTube ou un réseau social, utilisez le Téléchargeur vidéo par lien.`, 'error'); return; }
    // TypeError sans réponse = presque toujours CORS (ou réseau) : le navigateur ne donne pas plus de détail.
    const cors = e instanceof TypeError;
    setStatus(cors
      ? 'Le serveur bloque la lecture du fichier par un autre site (CORS) ou il est injoignable. Ouvrez le lien dans un nouvel onglet, puis clic droit sur la vidéo → « Enregistrer sous ».'
      : `Téléchargement impossible (${e?.message || 'erreur inconnue'}).`, 'error');
    const fb = q('fallback');
    fb.querySelector('a').href = u.href;
    fb.hidden = false;
    icons();
  } finally {
    if (s === st) { st.abort = null; setBusy(false); }
  }
}

const TEMPLATE = `
<div class="lnkdl dfdl" id="dfdl-root">
  <form class="lnkdl-panel" id="dfdl-form">
    <label class="lnkdl-field" for="dfdl-url">Lien direct vers le fichier</label>
    <div class="lnkdl-row">
      <input type="url" id="dfdl-url" inputmode="url" autocomplete="off" spellcheck="false" required
        placeholder="https://exemple.com/video.mp4" aria-describedby="dfdl-help dfdl-status">
      <button class="btn-primary" id="dfdl-go" type="submit"><i data-lucide="download"></i> Télécharger</button>
      <button class="btn-secondary" id="dfdl-cancel" type="button" hidden>Annuler</button>
    </div>
    <p class="lnkdl-platform" id="dfdl-help">Formats courants : MP4, WEBM, MOV, MP3, M4A, WAV, OGG, FLAC. Le fichier passe directement du serveur à votre navigateur.</p>
    <div class="dfdl-bar" id="dfdl-bar" role="progressbar" aria-label="Progression du téléchargement" aria-valuemin="0" aria-valuemax="100"><i></i></div>
    <p class="dfdl-status status-muted" id="dfdl-status" role="status" aria-live="polite">Collez un lien direct pour commencer.</p>
  </form>
  <div class="dfdl-result" id="dfdl-result" hidden>
    <video class="dfdl-media" id="dfdl-media" controls playsinline preload="metadata" hidden></video>
    <div class="lnkdl-item">
      <div class="lnkdl-item-text"><b id="dfdl-name"></b><small id="dfdl-size"></small></div>
      <a class="btn-primary" id="dfdl-save"><i data-lucide="save"></i> Enregistrer</a>
    </div>
    <p class="lnkdl-platform">Pour changer de format, utilisez le <a href="#video-converter">Convertisseur Vidéo</a> ou le <a href="#audio-converter">Convertisseur Audio</a>.</p>
  </div>
  <div class="lnkdl-notice" id="dfdl-fallback" role="note" hidden>
    <i data-lucide="external-link"></i>
    <div><p>Solution : <a target="_blank" rel="noopener noreferrer">ouvrir le fichier dans un nouvel onglet</a>, puis clic droit → « Enregistrer la vidéo sous… » (ou les trois points du lecteur → Télécharger).</p></div>
  </div>
  <div class="lnkdl-notice" role="note">
    <i data-lucide="shield-check"></i>
    <div><p>Seul un lien direct vers un fichier fonctionne ici. Pour YouTube ou les réseaux sociaux, utilisez le <a href="#link-downloader">Téléchargeur vidéo par lien</a>. Téléchargez uniquement du contenu dont vous avez les droits.</p></div>
  </div>
</div>`;

export function mount(container, ctx) {
  unmount();
  container.innerHTML = TEMPLATE;
  s = { root: container, ctx, abort: null, objectUrl: null, listeners: new AbortController() };
  const opt = { signal: s.listeners.signal };
  q('form').addEventListener('submit', (e) => { e.preventDefault(); download(); }, opt);
  q('cancel').addEventListener('click', () => s?.abort?.abort(), opt);
  q('url').addEventListener('input', () => { if (!s.abort) { clearResult(); setProgress(false); } }, opt);
  icons();
}

export function unmount() {
  if (!s) return;
  s.abort?.abort();
  const m = q('media'); if (m) { m.pause(); m.removeAttribute('src'); }
  clearResult();
  s.listeners.abort();
  s.root.innerHTML = '';
  s = null;
}
