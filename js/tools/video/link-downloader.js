/**
 * link-downloader.js — Outil « Téléchargeur vidéo par lien ».
 * Contrat : export mount(container, ctx) / unmount().
 *
 * Un navigateur ne peut pas extraire seul une vidéo YouTube / TikTok / Instagram… (CORS, flux protégés).
 * L'outil détecte la plateforme du lien collé, puis propose des services tiers : le lien est prérempli
 * quand le service accepte un paramètre d'URL vérifié, sinon bouton « Copier et ouvrir ».
 * Rien n'est envoyé par ce site : le lien part chez le service seulement au clic de l'utilisateur.
 */

/* ---------- Plateformes (hôte → libellé) ---------- */
const PLATFORMS = [
  { id: 'youtube', label: 'YouTube', re: /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/ },
  { id: 'tiktok', label: 'TikTok', re: /(^|\.)tiktok\.com$/ },
  { id: 'instagram', label: 'Instagram', re: /(^|\.)instagram\.com$/ },
  { id: 'twitter', label: 'X / Twitter', re: /(^|\.)(twitter\.com|x\.com)$/ },
  { id: 'facebook', label: 'Facebook', re: /(^|\.)(facebook\.com|fb\.watch|fb\.com)$/ },
  { id: 'reddit', label: 'Reddit', re: /(^|\.)(reddit\.com|redd\.it)$/ },
  { id: 'vimeo', label: 'Vimeo', re: /(^|\.)vimeo\.com$/ },
  { id: 'soundcloud', label: 'SoundCloud', re: /(^|\.)(soundcloud\.com|snd\.sc)$/ },
  { id: 'dailymotion', label: 'Dailymotion', re: /(^|\.)(dailymotion\.com|dai\.ly)$/ },
  { id: 'twitch', label: 'Twitch', re: /(^|\.)twitch\.tv$/ },
  { id: 'pinterest', label: 'Pinterest', re: /(^|\.)(pinterest\.[a-z.]+|pin\.it)$/ },
  { id: 'bluesky', label: 'Bluesky', re: /(^|\.)bsky\.app$/ },
  // drm : aucun service proposé, message explicatif à la place (morceau complet protégé).
  { id: 'spotify', label: 'Spotify', re: /(^|\.)(spotify\.com|spotify\.link)$/, drm: true },
];

/**
 * Services tiers — liste à tenir à jour (ces services changent souvent).
 * prefill : motif d'URL avec {url} (lien encodé), vérifié dans un navigateur le 2026-12-11 ; null = copier + ouvrir.
 * platforms : ids de PLATFORMS gérés ; audio : propose l'audio seul.
 */
const SERVICES = [
  {
    name: 'cobalt', home: 'https://cobalt.tools/', prefill: 'https://cobalt.tools/?u={url}',
    note: 'Open source, sans pub ni compte. Choisissez « audio » sur la page pour le son seul.',
    audio: true,
    platforms: ['youtube', 'tiktok', 'instagram', 'twitter', 'facebook', 'reddit', 'vimeo', 'soundcloud', 'dailymotion', 'twitch', 'pinterest', 'bluesky'],
  },
  {
    name: '9xbuddy', home: 'https://9xbuddy.site/', prefill: 'https://9xbuddy.site/process?url={url}',
    note: 'Sans compte, nombreux sites, formats vidéo et audio listés.',
    audio: true,
    platforms: ['youtube', 'tiktok', 'instagram', 'twitter', 'facebook', 'reddit', 'vimeo', 'soundcloud', 'dailymotion', 'twitch', 'pinterest'],
  },
  {
    name: 'SaveFrom.net', home: 'https://savefrom.net/', prefill: 'https://savefrom.net/?url={url}',
    note: 'Sans compte ; publicités et proposition d\'application, choisissez le téléchargement dans le navigateur.',
    audio: false,
    platforms: ['youtube', 'tiktok', 'instagram', 'facebook', 'vimeo', 'dailymotion', 'twitter'],
  },
  {
    name: 'SSSTik', home: 'https://ssstik.io/', prefill: null,
    note: 'TikTok sans filigrane, MP4 ou MP3. Collez le lien sur la page.',
    audio: true,
    platforms: ['tiktok'],
  },
];

/* ---------- État ---------- */
let s = null;
const q = (id) => s?.root.querySelector('#lnkdl-' + id);
const icons = () => { try { window.lucide?.createIcons?.(); } catch { /* ignoré */ } };
const esc = (t) => String(t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Lien saisi → URL http(s) valide ou null (ajoute https:// si absent). */
export function parseLink(raw) {
  const t = String(raw || '').trim();
  if (!t) return null;
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(t) ? t : 'https://' + t);
    return /^https?:$/.test(u.protocol) && u.hostname.includes('.') ? u : null;
  } catch { return null; }
}

/** URL → plateforme connue ou null. */
export function detectPlatform(u) {
  const host = u.hostname.toLowerCase().replace(/^www\.|^m\./, '');
  return PLATFORMS.find((p) => p.re.test(host)) || null;
}

function setStatus(msg, kind) {
  const el = q('status'); if (!el) return;
  el.textContent = msg;
  el.className = 'lnkdl-status ' + (kind === 'error' ? 'status-error' : kind === 'ok' ? 'status-success' : 'status-muted');
}

async function copy(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { return false; }
}

function render() {
  if (!s) return;
  const list = q('services');
  const u = parseLink(q('url').value);
  const audioOnly = q('mode-audio').checked;
  list.innerHTML = '';
  q('platform').hidden = true;
  if (!q('url').value.trim()) { setStatus('Collez un lien de vidéo ou de musique pour commencer.'); return; }
  if (!u) { setStatus('Lien invalide : collez une adresse complète (https://…).', 'error'); return; }

  const p = detectPlatform(u);
  const pf = q('platform');
  pf.hidden = false;
  pf.textContent = p ? `Plateforme détectée : ${p.label}` : `Site non reconnu (${u.hostname}) : essayez quand même les services ci-dessous.`;

  if (p?.drm) {
    const podcast = /\/(episode|show)\//.test(u.pathname);
    const li = document.createElement('li');
    li.className = 'lnkdl-notice';
    li.innerHTML = `
      <i data-lucide="lock"></i>
      <div>
        <p><b>Téléchargement impossible : ${esc(p.label)} protège ses morceaux par DRM.</b> Les services tiers ne donnent en général qu'un extrait de 30 secondes, aucun n'est proposé ici.</p>
        <p>Pour écouter hors ligne, utilisez le téléchargement de l'application ${esc(p.label)} (abonnement Premium) ou achetez le titre sur une plateforme légale.</p>
        ${podcast ? "<p>Podcast : beaucoup sont aussi publiés en flux RSS ou sur d'autres plateformes (Apple Podcasts, YouTube, site de l'émission), souvent téléchargeables librement.</p>" : ''}
        <p><a href="${esc(u.href)}" target="_blank" rel="noopener noreferrer">Ouvrir dans ${esc(p.label)}<span class="sr-only"> (nouvel onglet)</span></a></p>
      </div>`;
    list.appendChild(li);
    setStatus(`Aucun service : contenu ${p.label} protégé (DRM).`, 'error');
    icons();
    return;
  }

  const href = u.href;
  const items = SERVICES
    .filter((sv) => (p ? sv.platforms.includes(p.id) : sv.platforms.length > 1)) // site inconnu : services généralistes seulement
    .filter((sv) => !audioOnly || sv.audio);
  if (!items.length) { setStatus('Aucun service de la liste ne gère ce cas. Essayez l\'autre mode.', 'error'); return; }
  setStatus(`${items.length} service${items.length > 1 ? 's' : ''} disponible${items.length > 1 ? 's' : ''}.`, 'ok');

  for (const sv of items) {
    const li = document.createElement('li');
    li.className = 'lnkdl-item';
    const open = sv.prefill ? sv.prefill.replace('{url}', encodeURIComponent(href)) : sv.home;
    li.innerHTML = `
      <div class="lnkdl-item-text"><b>${esc(sv.name)}</b><small>${esc(sv.note)}</small></div>
      <a class="btn-primary lnkdl-open" href="${esc(open)}" target="_blank" rel="noopener noreferrer">
        <i data-lucide="${sv.prefill ? 'external-link' : 'clipboard-copy'}"></i>
        ${sv.prefill ? 'Ouvrir avec le lien' : 'Copier et ouvrir'}<span class="sr-only"> ${esc(sv.name)} (nouvel onglet)</span>
      </a>`;
    if (!sv.prefill) {
      // Pas de paramètre d'URL vérifié : on copie le lien, l'utilisateur le colle sur la page du service.
      li.querySelector('a').addEventListener('click', async () => {
        const ok = await copy(href);
        setStatus(ok ? `Lien copié : collez-le sur ${sv.name}.` : `Copie impossible : copiez le lien vous-même puis collez-le sur ${sv.name}.`, ok ? 'ok' : 'error');
      });
    }
    list.appendChild(li);
  }
  icons();
}

const TEMPLATE = `
<div class="lnkdl" id="lnkdl-root">
  <div class="lnkdl-panel">
    <label class="lnkdl-field" for="lnkdl-url">Lien de la vidéo ou de la musique</label>
    <div class="lnkdl-row">
      <input type="url" id="lnkdl-url" inputmode="url" autocomplete="off" spellcheck="false"
        placeholder="https://www.youtube.com/watch?v=…" aria-describedby="lnkdl-status">
      <button class="btn-secondary" id="lnkdl-paste" type="button"><i data-lucide="clipboard-paste"></i> Coller</button>
    </div>
    <fieldset class="lnkdl-mode">
      <legend>Je veux</legend>
      <label><input type="radio" name="lnkdl-mode" id="lnkdl-mode-video" checked> Vidéo</label>
      <label><input type="radio" name="lnkdl-mode" id="lnkdl-mode-audio"> Audio seul</label>
    </fieldset>
    <p class="lnkdl-platform" id="lnkdl-platform" hidden></p>
    <p class="lnkdl-status status-muted" id="lnkdl-status" role="status" aria-live="polite"></p>
  </div>
  <div class="lnkdl-notice" role="note">
    <i data-lucide="triangle-alert"></i>
    <p><b>Services instables.</b> Ces services tiers ne dépendent pas de ce site : ils peuvent changer, tomber en panne ou cesser de fonctionner sans préavis.</p>
  </div>
  <ul class="lnkdl-list" id="lnkdl-services" aria-label="Services de téléchargement"></ul>
  <div class="lnkdl-notice" role="note">
    <i data-lucide="shield-alert"></i>
    <div>
      <p><b>Services tiers.</b> Ce site n'envoie rien : votre lien est transmis au service choisi seulement quand vous cliquez. Un navigateur ne peut pas extraire seul une vidéo YouTube ou d'un réseau social.</p>
      <p>Téléchargez uniquement du contenu dont vous avez les droits ou libre de droits, et respectez les conditions d'utilisation des plateformes.</p>
      <p>Lien direct vers un fichier (.mp4, .mp3…) ? Utilisez le <a href="#direct-file-downloader">Téléchargeur de fichier par lien direct</a>, 100 % local.</p>
    </div>
  </div>
</div>`;

export function mount(container, ctx) {
  unmount();
  container.innerHTML = TEMPLATE;
  s = { root: container, ctx, listeners: new AbortController() };
  const opt = { signal: s.listeners.signal };
  q('url').addEventListener('input', render, opt);
  q('mode-video').addEventListener('change', render, opt);
  q('mode-audio').addEventListener('change', render, opt);
  q('paste').addEventListener('click', async () => {
    try { q('url').value = (await navigator.clipboard.readText()).trim(); render(); }
    catch { setStatus('Collage refusé par le navigateur : utilisez Ctrl+V dans le champ.', 'error'); q('url').focus(); }
  }, opt);
  render();
  icons();
}

export function unmount() {
  if (!s) return;
  s.listeners.abort();
  s.root.innerHTML = '';
  s = null;
}
