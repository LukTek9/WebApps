/**
 * sw.js — Cache hors ligne.
 * Stratégie : fichiers du site = réseau d'abord en contournant le cache HTTP (comme Ctrl+Maj+R), cache en secours hors ligne ;
 * bibliothèques CDN versionnées = cache d'abord, mise à jour en arrière-plan.
 * - Coquille de l'app pré-cachée à l'installation (accueil utilisable hors ligne).
 * - Modules d'outils et bibliothèques CDN mis en cache au premier usage : un outil déjà ouvert
 *   une fois fonctionne ensuite hors ligne.
 * - Jamais mis en cache : requêtes non GET, plages (médias), services tiers (PeerJS, téléchargeurs…),
 *   qui restent dépendants du réseau.
 * Publier une nouvelle version du site : incrémenter VERSION (les anciens caches sont supprimés).
 */
const VERSION = 'v4';
const CACHE = `webapp-tools-${VERSION}`;

const SHELL = [
  './',
  'css/theme.css',
  'css/fonts/inter-latin-wght-normal.woff2',
  'js/app.js',
  'js/tools.config.js',
  'js/animations.js',
  'favicon.svg',
  'manifest.webmanifest',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/maskable-512.png',
  'https://cdn.jsdelivr.net/npm/lucide@0.460.0/dist/umd/lucide.min.js',
  'https://cdn.jsdelivr.net/npm/gsap@3.12.5/+esm',
  'https://cdn.jsdelivr.net/npm/gsap@3.12.5/ScrollTrigger/+esm',
];

/** Hôtes tiers dont les réponses (bibliothèques statiques versionnées) peuvent être cachées. */
const CDN_HOSTS = new Set(['cdn.jsdelivr.net', 'cdnjs.cloudflare.com', 'unpkg.com', 'esm.sh']);

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key.startsWith('webapp-tools-') && key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

function isCacheable(request) {
  if (request.method !== 'GET' || request.headers.has('range')) return false;
  const url = new URL(request.url);
  if (url.origin === self.location.origin) return true;
  return url.protocol === 'https:' && CDN_HOSTS.has(url.hostname);
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (!isCacheable(request)) return; // réseau direct (services tiers, POST, médias…)

  // Navigation (avec ou sans ?meet=…) : la page unique, quelle que soit la requête.
  const key = request.mode === 'navigate' ? './' : request;

  const own = new URL(request.url).origin === self.location.origin;
  event.respondWith(caches.open(CACHE).then(async (cache) => {
    const cached = await cache.match(key, { ignoreSearch: request.mode === 'navigate' });
    // cache: 'reload' = rechargement forcé (ignore le cache HTTP du navigateur), seulement pour nos fichiers.
    const update = fetch(request, own ? { cache: 'reload' } : undefined).then((response) => {
      if ((response.ok && !response.redirected) || response.type === 'opaque') cache.put(key, response.clone());
      return response;
    });
    if (own) return update.catch(() => cached || Response.error()); // hors ligne : copie en cache
    if (cached) {
      event.waitUntil(update.catch(() => {})); // mise à jour silencieuse, hors ligne compris
      return cached;
    }
    return update;
  }));
});
