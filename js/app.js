/**
 * app.js — Pilotage UI : grille de cartes, filtres, workspace, lazy loading des outils.
 */
import { categories, relatedTools, tools } from './tools.config.js';
import {
  animateHeroAndGrid,
  animateHomeEnter,
  animateToolContent,
  animateWorkspaceEnter,
  initCategoryScrollBg,
  initMobileHeaderAutoHide,
} from './animations.js';

const $ = (id) => document.getElementById(id);
const els = {
  home: $('home-view'),
  grid: $('tools-grid'),
  filters: $('filters'),
  filtersPrev: $('filters-prev'),
  filtersNext: $('filters-next'),
  workspace: $('workspace'),
  title: $('workspace-title'),
  body: $('workspace-body'),
  back: $('workspace-back'),
  related: $('related-tools'),
  relatedList: $('related-tools-list'),
  brand: $('brand-home'),
  search: $('tool-search'),
  searchInput: $('tool-search-input'),
  searchClear: $('tool-search-clear'),
  resultsCount: $('results-count'),
  catalogTitle: $('catalog-title'),
  heroToolCount: $('hero-tool-count'),
  empty: $('tools-empty'),
  reset: $('tools-reset'),
  tiles: $('cat-tiles'),
  featured: $('featured'),
  featuredGrid: $('featured-grid'),
  random: $('hero-random'),
  toTop: $('to-top'),
  scrollBg: $('scroll-bg'),
  cat: $('category-view'),
  catBack: $('category-back'),
  catIcon: $('category-icon'),
  catTitle: $('category-title'),
  catCount: $('category-count'),
  catSearch: $('category-search'),
  catInput: $('category-search-input'),
  catClear: $('category-search-clear'),
  catGrid: $('category-grid'),
  catEmpty: $('category-empty'),
};

const state = { category: 'all', query: '', catQuery: '', activeModule: null, loaded: new Map() };
const toolMotions = ['tilt', 'bounce', 'spin', 'pulse', 'swing', 'flip'];

/** Rafraîchit les icônes Lucide (no-op si CDN indisponible). */
const refreshIcons = () => window.lucide?.createIcons();

/** Couleur d'une catégorie (fallback neutre). */
const catColor = (id) => categories.find((c) => c.id === id)?.color ?? 'var(--cat-default)';

function setActiveThemeColor(categoryId) {
  const color = categoryId === 'all'
    ? 'var(--color-primary)'
    : categories.find((category) => category.id === categoryId)?.color ?? 'var(--color-primary)';
  document.documentElement.style.setProperty('--theme-accent', color);
}

/* ---------- Filtres ---------- */
function renderFilters() {
  els.filters.innerHTML = '';
  for (const cat of categories) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'filter-btn' + (cat.id === state.category ? ' is-active' : '');
    btn.dataset.category = cat.id;
    btn.style.setProperty('--filter-color', cat.id === 'all' ? 'var(--color-primary)' : cat.color);
    btn.setAttribute('aria-pressed', String(cat.id === state.category));
    const icon = document.createElement('i');
    icon.className = 'filter-btn__icon';
    icon.setAttribute('data-lucide', cat.icon ?? (cat.id === 'all' ? 'layers' : 'audio-lines'));
    icon.setAttribute('aria-hidden', 'true');
    const label = document.createElement('span');
    label.className = 'filter-btn__label';
    label.textContent = cat.label;
    const count = document.createElement('span');
    count.className = 'filter-btn__count';
    count.textContent = String(cat.id === 'all' ? tools.length : tools.filter((tool) => tool.category === cat.id).length);
    btn.append(icon, label, count);
    btn.addEventListener('click', () => navigate(cat.id === 'all' ? '' : `#cat-${cat.id}`));
    bindMiddleClickNewTab(btn, cat.id === 'all' ? '' : `#cat-${cat.id}`);
    els.filters.appendChild(btn);
  }
  refreshIcons(); // sinon les <i data-lucide> recréés restent vides jusqu'au prochain rendu
  centerChip(els.filters.querySelector('.is-active'), 'auto');
}

/** Centre une puce dans le rail défilant (horizontal seulement, sans bouger la page). */
function centerChip(chip, behavior = scrollBehavior()) {
  if (!chip || els.filters.scrollWidth <= els.filters.clientWidth) return;
  els.filters.scrollTo({ left: chip.offsetLeft - (els.filters.clientWidth - chip.offsetWidth) / 2, behavior });
}

const scrollBehavior = () => (window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth');

/* ---------- Tuiles de catégories (accueil « Tout ») : saut vers la section ---------- */
function renderCategoryTiles() {
  els.tiles.replaceChildren(...categories.filter(({ id }) => id !== 'all').map((cat) => {
    const tile = document.createElement('button');
    tile.type = 'button';
    tile.className = 'cat-tile';
    tile.dataset.category = cat.id;
    tile.style.setProperty('--category-color', cat.color);
    const icon = document.createElement('span');
    icon.className = 'cat-tile__icon';
    icon.setAttribute('aria-hidden', 'true');
    const i = document.createElement('i');
    i.setAttribute('data-lucide', cat.icon);
    icon.appendChild(i);
    const label = document.createElement('span');
    label.className = 'cat-tile__label';
    label.textContent = cat.label;
    const count = document.createElement('span');
    count.className = 'cat-tile__count';
    count.textContent = String(tools.filter((tool) => tool.category === cat.id).length);
    tile.append(icon, label, count);
    tile.addEventListener('click', () => navigate(`#cat-${cat.id}`));
    bindMiddleClickNewTab(tile, `#cat-${cat.id}`);
    return tile;
  }));
}

/* ---------- Outils phares (accueil « Tout ») : outils marqués `featured` dans la config ---------- */
function renderFeatured() {
  const list = tools.filter((tool) => tool.featured).sort((a, b) => a.featured - b.featured);
  els.featuredGrid.replaceChildren(...list.map((tool) => {
    const card = createToolCard(tool);
    card.classList.add('tool-card--featured');
    const badge = document.createElement('span');
    badge.className = 'tool-card__badge';
    badge.innerHTML = '<i data-lucide="star" aria-hidden="true"></i>Phare';
    const cat = document.createElement('span');
    cat.className = 'tool-card__cat';
    cat.textContent = categories.find((c) => c.id === tool.category)?.label ?? '';
    card.prepend(badge);
    card.querySelector('.tool-card__title').before(cat);
    return card;
  }));
}

/* Repère de la catégorie visible : suit le fond de scroll (data-active-category posé par initCategoryScrollBg). */
function syncCurrentCategory() {
  const current = els.home.hidden ? '' : (els.scrollBg?.dataset.activeCategory ?? '');
  const sectioned = state.category === 'all';
  for (const el of document.querySelectorAll('.filter-btn[data-category], .cat-tile')) {
    el.classList.toggle('is-current', sectioned && el.dataset.category === current);
  }
  if (sectioned && current) centerChip(els.filters.querySelector(`.filter-btn[data-category="${current}"]`));
}

function motionForTool(id) {
  let hash = 0;
  for (const character of id) hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  return toolMotions[hash % toolMotions.length];
}

function createToolCard(tool) {
  const card = document.createElement('button');
  card.type = 'button';
  card.className = 'tool-card';
  card.style.setProperty('--tool-color', catColor(tool.category));
  card.dataset.motion = motionForTool(tool.id);

  const icon = document.createElement('span');
  icon.className = 'tool-card__icon';
  const iconElement = document.createElement('i');
  iconElement.setAttribute('data-lucide', tool.icon);
  icon.appendChild(iconElement);

  const title = document.createElement('span');
  title.className = 'tool-card__title';
  title.textContent = tool.name;

  const desc = document.createElement('span');
  desc.className = 'tool-card__desc';
  desc.textContent = tool.description;

  const go = document.createElement('span');
  go.className = 'tool-card__go';
  go.setAttribute('aria-hidden', 'true');
  const goIcon = document.createElement('i');
  goIcon.setAttribute('data-lucide', 'arrow-up-right');
  go.appendChild(goIcon);

  card.append(icon, title, desc, go);
  card.addEventListener('click', () => navigate(`#${tool.id}`));
  bindMiddleClickNewTab(card, `#${tool.id}`);
  return card;
}

/** Clic molette ou Ctrl/Cmd+clic : ouvre la page correspondante dans un nouvel onglet. */
function bindMiddleClickNewTab(element, hash = '') {
  const open = () => window.open(`${location.pathname}${location.search}${hash}`, '_blank', 'noopener');
  element.addEventListener('mousedown', (event) => {
    if (event.button === 1) event.preventDefault(); // bloque l'autoscroll
  });
  element.addEventListener('auxclick', (event) => {
    if (event.button !== 1) return;
    event.preventDefault();
    open();
  });
  // Capture : passe avant le clic de navigation posé sur le même élément.
  element.addEventListener('click', (event) => {
    if (!event.ctrlKey && !event.metaKey) return;
    event.stopImmediatePropagation();
    open();
  }, true);
}

/* ---------- Recherche floue ---------- */
const STOP_WORDS = new Set(['de', 'du', 'des', 'le', 'la', 'les', 'un', 'une', 'et', 'en', 'au', 'aux', 'vos', 'votre', 'pour', 'a', 'l', 'd']);

/** Synonymes de catégories (sans accents, minuscules). */
const CATEGORY_SYNONYMS = {
  audio: 'son sons musique music sound mp3 voix micro wav',
  video: 'film clip mp4 movie webm',
  image: 'photo photos picture img png jpg jpeg webp illustration',
  pdf: 'document documents doc fichier papier',
  text: 'texte redaction ecriture mot mots writing article',
  dev: 'developpement developpeur code programmation web developer programming html css javascript',
  security: 'securite crypto chiffrement cryptage password protection confidentialite',
  utils: 'utilitaire utilitaires productivite outil tools productivity',
  color: 'couleur couleurs design palette graphisme',
  data: 'donnees fichiers base tableur csv json',
  calc: 'calcul calculs conversion conversions calculatrice math convertir',
};

const fold = (value) => String(value ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('fr');
const toWords = (value) => fold(value).split(/[^a-z0-9]+/).filter(Boolean);

/** Levenshtein borné : renvoie max + 1 dès que la distance dépasse `max`. */
function levenshtein(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const curr = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (curr[j] < rowMin) rowMin = curr[j];
    }
    if (rowMin > max) return max + 1;
    prev = curr;
  }
  return prev[b.length];
}

/** Score d'un token de requête contre un mot (0 = aucun match). */
function wordScore(token, word) {
  if (word === token) return 1;
  if (word.startsWith(token)) return 0.85;
  if (token.length >= 3 && word.includes(token)) return 0.6;
  if (token.length < 4) return 0;
  const max = token.length >= 8 ? 3 : token.length >= 5 ? 2 : 1;
  const dist = Math.min(levenshtein(token, word, max), levenshtein(token, word.slice(0, token.length), max));
  return dist <= max ? 0.55 - 0.1 * dist : 0;
}

const searchIndex = new Map();
function getSearchIndex(tool) {
  let idx = searchIndex.get(tool.id);
  if (idx) return idx;
  const category = categories.find((cat) => cat.id === tool.category);
  const catText = `${category?.label ?? ''} ${CATEGORY_SYNONYMS[tool.category] ?? ''}`;
  const keywords = Array.isArray(tool.keywords) ? tool.keywords.join(' ') : (tool.tags ?? tool.keywords ?? '');
  idx = {
    nameFold: fold(tool.name),
    hayFold: fold(`${tool.name} ${tool.description} ${category?.label ?? ''} ${keywords}`),
    fields: [
      [toWords(tool.name), 10],
      [toWords(`${tool.id} ${keywords}`), 6],
      [toWords(catText), 5],
      [toWords(tool.description), 2],
    ],
  };
  searchIndex.set(tool.id, idx);
  return idx;
}

/** Prépare la requête ; null si vide. */
function buildQuery(raw) {
  const folded = fold(raw).trim();
  if (!folded) return null;
  const all = toWords(folded);
  const tokens = all.filter((word) => !STOP_WORDS.has(word));
  return { fold: folded, tokens: tokens.length ? tokens : all };
}

/** Score de pertinence d'un outil (0 = exclu). Sous-chaîne exacte > préfixe/mot > fuzzy. */
function scoreTool(tool, q) {
  if (!q.tokens.length) return 0;
  const idx = getSearchIndex(tool);
  let total = 0;
  for (const token of q.tokens) {
    let best = 0;
    for (const [words, weight] of idx.fields) {
      for (const word of words) {
        const score = wordScore(token, word) * weight;
        if (score > best) best = score;
      }
    }
    if (!best) return 0;
    total += best;
  }
  if (idx.nameFold.includes(q.fold)) total += idx.nameFold.startsWith(q.fold) ? 120 : 100;
  else if (idx.hayFold.includes(q.fold)) total += 50;
  return total;
}

/* ---------- Grille ---------- */
function renderGrid() {
  els.grid.innerHTML = '';
  const activeCategory = categories.find((cat) => cat.id === state.category);
  els.home.classList.toggle('is-category-view', state.category !== 'all');
  const q = buildQuery(state.query);
  // Requête active : recherche sur tous les outils, quelle que soit la catégorie sélectionnée
  const showAll = state.category === 'all' || Boolean(q);
  els.catalogTitle.textContent = state.category === 'all'
    ? 'Explorez les outils'
    : q ? 'Résultats de la recherche' : `Outils ${activeCategory?.label ?? ''}`.trim();
  const scores = new Map();
  // Tri stable par ordre des catégories (config) ; ordre relatif conservé dans chaque catégorie
  const catRank = (id) => {
    const idx = categories.findIndex((c) => c.id === id);
    return idx === -1 ? Number.MAX_SAFE_INTEGER : idx;
  };
  const visible = tools
    .map((t, i) => ({ t, i, s: q ? scoreTool(t, q) : 1 }))
    .filter(({ t, s }) => (showAll || t.category === state.category) && s > 0)
    .sort(q
      ? (a, b) => b.s - a.s || a.i - b.i
      : (a, b) => catRank(a.t.category) - catRank(b.t.category) || a.i - b.i)
    .map(({ t, s }) => { scores.set(t.id, s); return t; });
  // Sections triées par meilleur score quand une requête est active (tri stable sinon)
  const orderedCats = categories.filter(({ id }) => id !== 'all');
  if (q) {
    const bestByCat = new Map();
    for (const tool of visible) bestByCat.set(tool.category, Math.max(bestByCat.get(tool.category) ?? 0, scores.get(tool.id)));
    orderedCats.sort((a, b) => (bestByCat.get(b.id) ?? 0) - (bestByCat.get(a.id) ?? 0));
  }

  if (showAll) {
    for (const category of orderedCats) {
      const categoryTools = visible.filter((tool) => tool.category === category.id);
      if (!categoryTools.length) continue;

      const section = document.createElement('section');
      section.className = 'category-section';
      section.dataset.category = category.id;
      section.style.setProperty('--category-color', category.color);

      const heading = document.createElement('div');
      heading.className = 'category-section__heading';
      const badge = document.createElement('span');
      badge.className = 'category-section__icon';
      badge.setAttribute('aria-hidden', 'true');
      const badgeIcon = document.createElement('i');
      badgeIcon.setAttribute('data-lucide', category.icon);
      badge.appendChild(badgeIcon);
      const title = document.createElement('h3');
      title.className = 'category-section__title';
      title.textContent = category.label;
      const count = document.createElement('span');
      count.className = 'category-section__count';
      count.textContent = `${categoryTools.length} ${categoryTools.length === 1 ? 'outil' : 'outils'}`;
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'category-section__more';
      more.setAttribute('aria-label', `Ouvrir la page ${category.label}`);
      more.innerHTML = '<span>Ouvrir</span><i data-lucide="arrow-right" aria-hidden="true"></i>';
      heading.addEventListener('click', () => navigate(`#cat-${category.id}`));
      bindMiddleClickNewTab(heading, `#cat-${category.id}`);
      heading.append(badge, title, count, more);

      const grid = document.createElement('div');
      grid.className = 'tools-grid';
      categoryTools.forEach((tool) => grid.appendChild(createToolCard(tool)));
      section.append(heading, grid);
      els.grid.appendChild(section);
    }
  } else {
    const grid = document.createElement('div');
    grid.className = 'tools-grid';
    visible.forEach((tool) => grid.appendChild(createToolCard(tool)));
    els.grid.appendChild(grid);
  }
  const resultLabel = visible.length === 1 ? 'outil' : 'outils';
  els.resultsCount.textContent = `${visible.length} ${resultLabel}`;
  els.heroToolCount.textContent = state.category === 'all' && !q
    ? `${tools.length} outils gratuits`
    : `${visible.length} ${resultLabel} ${showAll ? 'trouvés' : 'dans cette catégorie'}`;
  els.empty.hidden = visible.length > 0;
  els.grid.hidden = visible.length === 0;
  els.tiles.hidden = state.category !== 'all' || Boolean(q);
  els.featured.hidden = els.tiles.hidden || !els.featuredGrid.childElementCount;
  refreshIcons();
  animateHeroAndGrid(els.home);
  syncCategoryBg(showAll);
}

/** Fond : suivi au scroll en vue sectionnée, fond fixe de la catégorie sinon. */
function syncCategoryBg(sectioned = state.category === 'all' || Boolean(buildQuery(state.query))) {
  initCategoryScrollBg(sectioned ? els.home : null, sectioned ? null : categories.find((c) => c.id === state.category));
}

/* ---------- SEO : titre, description, Open Graph, canonical et JSON-LD selon la vue ---------- */
const SITE_URL = 'https://luktek9.github.io/WebApps/'; // GitHub Pages du dépôt
const SITE_NAME = 'WebApp Tools';
const HOME_SEO = {
  title: 'WebApp Tools — Boîte à outils en ligne',
  description: document.querySelector('meta[name="description"]')?.content ?? '',
  url: SITE_URL,
};
const APP_CATEGORY = {
  audio: 'MultimediaApplication', video: 'MultimediaApplication', image: 'MultimediaApplication',
  pdf: 'BusinessApplication', text: 'BusinessApplication', dev: 'DeveloperApplication',
  security: 'SecurityApplication', color: 'DesignApplication',
};
/** URL indexable d'un outil : le fragment (#id) est ignoré par les moteurs, la requête non. */
const toolUrl = (tool) => `${SITE_URL}?outil=${encodeURIComponent(tool.id)}`;

function setMeta(attr, key, content) {
  let meta = document.head.querySelector(`meta[${attr}="${key}"]`);
  if (!meta) {
    meta = document.createElement('meta');
    meta.setAttribute(attr, key);
    document.head.appendChild(meta);
  }
  meta.content = content;
}

function setSeo({ title, description, url, tool }) {
  document.title = title;
  setMeta('name', 'description', description);
  setMeta('property', 'og:title', title);
  setMeta('property', 'og:description', description);
  setMeta('property', 'og:url', url);
  setMeta('name', 'twitter:title', title);
  setMeta('name', 'twitter:description', description);
  const canonical = document.head.querySelector('link[rel="canonical"]');
  if (canonical) canonical.href = url;
  const ld = document.getElementById('ld-json');
  if (ld) ld.textContent = JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'SoftwareApplication',
    name: tool?.name ?? SITE_NAME,
    description,
    url,
    applicationCategory: APP_CATEGORY[tool?.category] ?? 'UtilitiesApplication',
    operatingSystem: 'Web',
    browserRequirements: 'Navigateur récent avec JavaScript',
    inLanguage: 'fr',
    isAccessibleForFree: true,
    offers: { '@type': 'Offer', price: '0', priceCurrency: 'EUR' },
    image: `${SITE_URL}icons/icon-512.png`,
    ...(tool && { isPartOf: { '@type': 'WebSite', name: SITE_NAME, url: SITE_URL } }),
  });
}

/* ---------- Workspace ---------- */
function showStatus(message, isError = false) {
  els.body.innerHTML = '';
  const p = document.createElement('p');
  p.className = 'workspace__status' + (isError ? ' is-error' : '');
  p.textContent = message;
  els.body.appendChild(p);
}

/* ---------- Outils associés (panneau droit, version PC) ---------- */
const RELATED_MAX = 6;
/** Relations curées rendues symétriques : A → B implique B → A. */
const relatedMap = (() => {
  const map = new Map(tools.map((t) => [t.id, []]));
  const link = (a, b) => { if (map.has(a) && map.has(b) && a !== b && !map.get(a).includes(b)) map.get(a).push(b); };
  Object.entries(relatedTools).forEach(([id, list]) => list.forEach((other) => link(id, other)));
  Object.entries(relatedTools).forEach(([id, list]) => list.forEach((other) => link(other, id)));
  return map;
})();

function getRelated(tool) {
  const ids = [...(relatedMap.get(tool.id) || [])];
  for (const t of tools) { // complément : même catégorie
    if (ids.length >= RELATED_MAX) break;
    if (t.category === tool.category && t.id !== tool.id && !ids.includes(t.id)) ids.push(t.id);
  }
  return ids.slice(0, RELATED_MAX).map((rid) => tools.find((t) => t.id === rid)).filter(Boolean);
}

function renderRelated(tool) {
  const list = getRelated(tool);
  els.relatedList.replaceChildren(...list.map((t) => {
    const li = document.createElement('li');
    const link = document.createElement('a');
    link.className = 'related-tools__link';
    link.href = `#${t.id}`;
    link.dataset.toolId = t.id;
    link.style.setProperty('--tool-color', catColor(t.category));
    const icon = document.createElement('span');
    icon.className = 'related-tools__icon';
    icon.setAttribute('aria-hidden', 'true');
    const i = document.createElement('i');
    i.setAttribute('data-lucide', t.icon);
    icon.appendChild(i);
    const label = document.createElement('span');
    label.className = 'related-tools__label';
    label.textContent = t.name;
    link.setAttribute('aria-label', t.name);
    link.append(icon, label);
    li.appendChild(link);
    return li;
  }));
  els.related.hidden = !list.length;
}

els.relatedList.addEventListener('click', (event) => {
  const link = event.target.closest('[data-tool-id]');
  if (!link || event.ctrlKey || event.metaKey || event.shiftKey || event.button !== 0) return; // nouvel onglet : comportement natif
  event.preventDefault();
  if (link.dataset.toolId === state.activeToolId) return;
  navigate(`#${link.dataset.toolId}`);
});

async function openTool(id) {
  const tool = tools.find((t) => t.id === id);
  if (!tool) return;

  unmountTool();
  state.activeToolId = id;
  renderRelated(tool);
  setActiveThemeColor(tool.category);
  els.home.hidden = true;
  els.cat.hidden = true;
  els.workspace.hidden = false;
  // Même fond que la page de la catégorie de l'outil (couleur + motif).
  initCategoryScrollBg(null, categories.find((c) => c.id === tool.category));
  animateWorkspaceEnter(els.workspace);
  els.title.textContent = tool.name;
  setSeo({ title: `${tool.name} — ${SITE_NAME}`, description: tool.description, url: toolUrl(tool), tool });
  showStatus('Chargement…');
  window.scrollTo({ top: 0 });

  try {
    // Lazy loading : import dynamique, mis en cache après le 1er chargement
    if (!state.loaded.has(id)) state.loaded.set(id, await tool.module());
    const mod = state.loaded.get(id);
    els.body.innerHTML = '';
    await mod.mount(els.body, { tool });
    state.activeModule = mod;
    if (tool.network && !navigator.onLine) {
      const notice = document.createElement('p');
      notice.className = 'workspace__status is-error';
      notice.setAttribute('role', 'status');
      notice.textContent = 'Hors ligne : cet outil passe par un service tiers et a besoin d’une connexion internet.';
      els.body.prepend(notice);
    }
    refreshIcons();
    animateToolContent(els.body);
  } catch (err) {
    console.error(`[tool:${id}]`, err);
    state.loaded.delete(id);
    const offline = navigator.onLine ? '' : ' Hors ligne : ouvrez-le une première fois avec une connexion pour l’utiliser ensuite sans réseau.';
    showStatus(`Impossible de charger l'outil « ${tool.name} ». ${err.message ?? ''}${offline}`, true);
  }
}

function unmountTool() {
  try { state.activeModule?.unmount?.(); } catch (err) { console.error(err); }
  state.activeModule = null;
  state.activeToolId = null;
  els.related.hidden = true;
  els.body.innerHTML = '';
}

/* ---------- Routage par ancre : '' accueil, #cat-<id> catégorie, #<id> outil ---------- */
function navigate(hash) {
  history.pushState(null, '', hash || location.pathname + location.search);
  route();
}

function showHome() {
  unmountTool();
  state.category = 'all';
  setActiveThemeColor('all');
  renderFilters();
  els.workspace.hidden = true;
  els.cat.hidden = true;
  els.home.hidden = false;
  animateHomeEnter(els.home);
  syncCategoryBg();
  syncCurrentCategory();
  window.scrollTo({ top: 0 });
}

function renderCategoryPage() {
  const cat = categories.find((c) => c.id === state.category);
  const q = buildQuery(state.catQuery);
  const list = tools
    .map((tool) => ({ tool, s: q ? scoreTool(tool, q) : 1 }))
    .filter(({ tool, s }) => tool.category === cat.id && s > 0)
    .sort((a, b) => b.s - a.s) // tri stable : ordre de la config sans requête
    .map(({ tool }) => tool);
  els.catGrid.replaceChildren(...list.map(createToolCard));
  els.catCount.textContent = `${list.length} ${list.length === 1 ? 'outil' : 'outils'}${q ? ' trouvés' : ''}`;
  els.catGrid.hidden = !list.length;
  els.catEmpty.hidden = list.length > 0;
  refreshIcons();
  animateHeroAndGrid(els.cat);
}

function showCategory(id) {
  const cat = categories.find((c) => c.id === id);
  unmountTool();
  state.category = id;
  state.catQuery = '';
  els.catInput.value = '';
  els.catClear.hidden = true;
  setActiveThemeColor(id);
  renderFilters();
  const catTotal = tools.filter((tool) => tool.category === id).length;
  setSeo({
    title: `${cat.label} — ${SITE_NAME}`,
    description: `${catTotal} outils ${cat.label} gratuits, traités localement dans votre navigateur.`,
    url: SITE_URL, // pas d'URL indexable propre aux catégories
  });
  els.cat.style.setProperty('--category-color', cat.color);
  els.catIcon.replaceChildren(document.createElement('i'));
  els.catIcon.firstChild.setAttribute('data-lucide', cat.icon); // Lucide remplace le <i> par un <svg>
  els.catTitle.textContent = cat.label;
  els.home.hidden = true;
  els.workspace.hidden = true;
  els.cat.hidden = false;
  initCategoryScrollBg(null, cat);
  animateWorkspaceEnter(els.cat);
  renderCategoryPage();
  window.scrollTo({ top: 0 });
}

function route() {
  const id = decodeURIComponent(location.hash.slice(1));
  setSeo(HOME_SEO);
  if (id.startsWith('cat-') && categories.some((c) => c.id === id.slice(4) && c.id !== 'all')) showCategory(id.slice(4));
  else if (tools.some((t) => t.id === id)) openTool(id);
  else showHome();
}

/* ---------- Init ---------- */
setActiveThemeColor(state.category);
els.back.addEventListener('click', () => {
  const tool = tools.find((t) => t.id === state.activeToolId);
  navigate(tool ? `#cat-${tool.category}` : '');
});
els.brand.addEventListener('click', () => navigate(''));
els.catBack.addEventListener('click', () => navigate(''));
window.addEventListener('popstate', route);
els.catSearch.addEventListener('submit', (event) => {
  event.preventDefault();
  els.catGrid.querySelector('.tool-card')?.click();
});
els.catInput.addEventListener('input', () => {
  state.catQuery = els.catInput.value;
  els.catClear.hidden = !state.catQuery;
  renderCategoryPage();
});
els.catClear.addEventListener('click', () => {
  els.catInput.value = '';
  els.catInput.dispatchEvent(new Event('input'));
  els.catInput.focus();
});
bindMiddleClickNewTab(els.brand);
bindMiddleClickNewTab(els.catBack);
// Entrée : ouvre le premier résultat de la recherche.
els.search.addEventListener('submit', (event) => {
  event.preventDefault();
  if (!state.query.trim()) return;
  const cat = findCategory(state.query);
  if (cat) navigate(`#cat-${cat.id}`);
  else els.grid.querySelector('.tool-card')?.click();
});

/** Catégorie nommée par la requête : id, libellé complet ou son 1er mot (casse et accents ignorés). */
function findCategory(raw) {
  const q = toWords(raw).join(' ');
  return categories.find(({ id, label }) => {
    if (id === 'all') return false;
    const words = toWords(label);
    return q === id || q === words.join(' ') || q === words[0];
  });
}
els.random.addEventListener('click', () => navigate(`#${tools[Math.floor(Math.random() * tools.length)].id}`));
els.toTop.addEventListener('click', () => window.scrollTo({ top: 0, behavior: scrollBehavior() }));
{
  let ticking = false;
  const syncToTop = () => {
    ticking = false;
    const show = window.scrollY > 700;
    els.toTop.classList.toggle('is-visible', show);
    els.toTop.inert = !show;
  };
  window.addEventListener('scroll', () => { if (!ticking) { ticking = true; requestAnimationFrame(syncToTop); } }, { passive: true });
}
// Spot lumineux qui suit le pointeur sur les cartes (souris uniquement).
for (const grid of [els.grid, els.catGrid]) grid.addEventListener('pointermove', (event) => {
  if (event.pointerType !== 'mouse') return;
  const card = event.target.closest('.tool-card');
  if (!card) return;
  const rect = card.getBoundingClientRect();
  card.style.setProperty('--mx', `${event.clientX - rect.left}px`);
  card.style.setProperty('--my', `${event.clientY - rect.top}px`);
});
// Molette verticale → défilement horizontal du rail de catégories quand il déborde.
els.filters.addEventListener('wheel', (event) => {
  if (!event.deltaY || Math.abs(event.deltaX) > Math.abs(event.deltaY) || els.filters.scrollWidth <= els.filters.clientWidth) return;
  event.preventDefault();
  els.filters.scrollLeft += event.deltaY;
}, { passive: false });
// Flèches du rail : visibles seulement s'il reste des puces cachées de leur côté.
function syncRailArrows() {
  const { filters: rail, filtersPrev: prev, filtersNext: next } = els;
  const max = rail.scrollWidth - rail.clientWidth;
  const states = [[prev, rail.scrollLeft > 2], [next, rail.scrollLeft < max - 2]];
  for (const [btn, show] of states) {
    if (!show && document.activeElement === btn) states.find(([other, ok]) => other !== btn && ok)?.[0].focus(); // garde le focus clavier
    btn.classList.toggle('is-hidden', !show);
    btn.tabIndex = show ? 0 : -1;
  }
  rail.parentElement.classList.toggle('can-prev', states[0][1]);
  rail.parentElement.classList.toggle('can-next', states[1][1]);
}
let railTicking = false;
els.filters.addEventListener('scroll', () => {
  if (railTicking) return;
  railTicking = true;
  requestAnimationFrame(() => { railTicking = false; syncRailArrows(); });
}, { passive: true });
new ResizeObserver(syncRailArrows).observe(els.filters);
for (const [btn, dir] of [[els.filtersPrev, -1], [els.filtersNext, 1]]) {
  btn.addEventListener('click', () => els.filters.scrollBy({ left: dir * els.filters.clientWidth * 0.8, behavior: scrollBehavior() }));
}
if (els.scrollBg) new MutationObserver(syncCurrentCategory).observe(els.scrollBg, { attributes: true, attributeFilter: ['data-active-category'] });
els.searchInput.addEventListener('input', () => {
  state.query = els.searchInput.value;
  els.searchClear.hidden = !state.query;
  renderGrid();
});
els.searchClear.addEventListener('click', () => {
  els.searchInput.value = '';
  state.query = '';
  els.searchClear.hidden = true;
  renderGrid();
  els.searchInput.focus();
});
els.reset.addEventListener('click', () => {
  state.query = '';
  els.searchInput.value = '';
  els.searchClear.hidden = true;
  renderGrid();
  els.searchInput.focus();
});
renderCategoryTiles();
renderFeatured();
document.addEventListener('keydown', (event) => {
  const target = event.target;
  const isTyping = target instanceof HTMLElement
    && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
  if (event.key === '/' && !isTyping && (!els.home.hidden || !els.cat.hidden)) {
    event.preventDefault();
    (els.home.hidden ? els.catInput : els.searchInput).focus();
  }
  if (event.key === 'Escape' && document.activeElement === els.searchInput) {
    els.searchClear.click();
  }
});

renderFilters();
renderGrid();
initMobileHeaderAutoHide(document.querySelector('.site-header'));

/* Hauteur du header sticky → --site-header-h (position sticky du panneau « Outils associés »). */
{
  const siteHeader = document.querySelector('.site-header');
  const syncHeaderHeight = () => document.documentElement.style.setProperty('--site-header-h', `${siteHeader.offsetHeight}px`);
  if (siteHeader) {
    syncHeaderHeight();
    new ResizeObserver(syncHeaderHeight).observe(siteHeader);
  }
}

// URL indexable ?outil=<id> (sitemap.xml) → route par ancre #<id> de l'app.
{
  const params = new URLSearchParams(location.search);
  const id = params.get('outil');
  if (id && !location.hash && tools.some((t) => t.id === id)) {
    params.delete('outil');
    const rest = params.toString();
    history.replaceState(null, '', `${location.pathname}${rest ? `?${rest}` : ''}#${id}`);
  }
}

// Deep link : index.html#<tool-id> ou #cat-<id>
if (location.hash.slice(1)) route();
