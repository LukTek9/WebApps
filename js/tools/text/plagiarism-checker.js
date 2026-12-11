/**
 * Détecteur de plagiat — 100 % local.
 * Compare un texte à des sources fournies par l'utilisateur (n-grammes de mots, Jaccard, cosinus)
 * et repère les passages répétés dans le texte lui-même. Aucune recherche sur Internet.
 */
import { bindDropzone, createDropzone } from '../shared/security-tool-ui.js';
import { escapeHtml, fold, STOP, detectLang, readTextFiles } from './text-check-utils.js';

const MAX_SOURCES = 8;
const PALETTE = 6; // couleurs de sources (cf. .text-check__src-*)
let state;

const TEMPLATE = `
<section class="text-tools text-check">
  <p class="text-tools__notice" role="note"><i data-lucide="info"></i><span><strong>Comparaison locale uniquement.</strong> Aucune recherche sur Internet ni dans une base de documents : l'outil compare votre texte aux sources que vous ajoutez ci-dessous et signale les passages répétés dans le texte lui-même. Un score faible veut seulement dire qu'aucun passage commun n'a été trouvé avec ces sources.</span></p>
  <label class="tool-field">Texte à vérifier<textarea class="tool-textarea text-tools__editor" data-main rows="9" placeholder="Collez le texte à analyser…"></textarea></label>
  <section class="tool-panel">
    <header class="text-tools__section-head"><div><h3>Sources à comparer</h3><p>Collez un ou plusieurs textes de référence, ou importez des fichiers (jusqu'à ${MAX_SOURCES}).</p></div></header>
    <div class="text-check__sources" data-sources></div>
    <div class="text-tools__toolbar"><button class="btn-secondary" type="button" data-action="add"><i data-lucide="plus"></i> Ajouter une source</button><button class="btn-secondary" type="button" data-action="sample">Exemple</button></div>
    ${createDropzone({ id: 'sources', title: 'Glissez-déposez des fichiers sources ici', hint: 'ou cliquez pour parcourir · .txt, .md · plusieurs fichiers possibles', accept: '.txt,.md,text/plain,text/markdown', multiple: true, label: 'Importer des fichiers sources' })}
  </section>
  <div class="text-tools__controls">
    <label class="tool-field">Taille des séquences comparées<select data-n><option value="4">4 mots (plus sensible)</option><option value="5" selected>5 mots</option><option value="7">7 mots</option><option value="10">10 mots (plus strict)</option></select></label>
    <label class="text-tools__check"><input type="checkbox" data-stop> Ignorer les mots vides (détecte mieux les reformulations légères)</label>
  </div>
  <div class="tool-stats-grid text-tools__stats" data-stats></div>
  <section class="tool-panel" data-table-panel hidden><h3>Détail par source</h3><div class="tool-preview-box"><table class="tool-table"><thead><tr><th>Source</th><th>Texte couvert</th><th>Jaccard (séquences)</th><th>Cosinus (vocabulaire)</th><th>Passages</th></tr></thead><tbody data-table></tbody></table></div></section>
  <div class="text-check__layout">
    <section class="tool-panel"><h3>Texte annoté</h3><div class="tool-preview-box text-check__preview" data-preview></div><p class="text-check__legend" data-legend></p></section>
    <section class="tool-panel"><h3>Passages communs</h3><ul class="text-check__issues" data-passages></ul></section>
  </div>
  <p class="text-tools__status" data-status role="status" aria-live="polite"></p>
</section>`;

const SAMPLE = {
  main: "La photosynthèse est le processus par lequel les plantes vertes transforment l'énergie lumineuse en énergie chimique. Ce mécanisme se déroule principalement dans les feuilles, au sein des chloroplastes. Grâce à la chlorophylle, la plante capte la lumière du soleil et produit du glucose à partir d'eau et de dioxyde de carbone. Ce mécanisme se déroule principalement dans les feuilles, ce qui explique leur forme large et plate.",
  source: "En biologie, la photosynthèse est le processus par lequel les plantes vertes transforment l'énergie lumineuse en énergie chimique. Elle libère de l'oxygène dans l'atmosphère. La chlorophylle permet de capter la lumière du soleil et produit du glucose à partir d'eau et de dioxyde de carbone.",
};

/** Mots normalisés avec position dans le texte d'origine. */
function tokens(text, dropStop, stop) {
  const out = [];
  for (const m of text.matchAll(/[\p{L}\p{N}]+/gu)) {
    const norm = fold(m[0]);
    if (dropStop && stop.has(norm)) continue;
    out.push({ norm, start: m.index, end: m.index + m[0].length });
  }
  return out;
}

const shingles = (toks, n) => {
  const out = [];
  for (let i = 0; i + n <= toks.length; i++) out.push(toks.slice(i, i + n).map((t) => t.norm).join(' '));
  return out;
};

function cosine(a, b) {
  const freq = (toks) => toks.reduce((m, t) => m.set(t.norm, (m.get(t.norm) || 0) + 1), new Map());
  const fa = freq(a), fb = freq(b);
  let dot = 0, na = 0, nb = 0;
  for (const [w, c] of fa) { na += c * c; if (fb.has(w)) dot += c * fb.get(w); }
  for (const c of fb.values()) nb += c * c;
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/** Suites contiguës de positions marquées → [{ from, to }] (indices de mots, `to` inclus). */
function runs(flags) {
  const out = [];
  let from = -1;
  for (let i = 0; i <= flags.length; i++) {
    if (i < flags.length && flags[i]) { if (from < 0) from = i; }
    else if (from >= 0) { out.push({ from, to: i - 1 }); from = -1; }
  }
  return out;
}

/** Analyse pure (exportée pour test) : couverture par source, similarités et répétitions internes. */
export function compare(mainText, sources, { n = 5, dropStop = false } = {}) {
  const stop = STOP[detectLang(mainText)];
  const main = tokens(mainText, dropStop, stop);
  const mainSh = shingles(main, n);
  const owner = new Array(main.length).fill(-1);
  const results = sources.map((src, s) => {
    const toks = tokens(src.text, dropStop, stop);
    const set = new Set(shingles(toks, n));
    const covered = new Array(main.length).fill(false);
    mainSh.forEach((sh, i) => {
      if (!set.has(sh)) return;
      for (let k = i; k < i + n; k++) { covered[k] = true; if (owner[k] < 0) owner[k] = s; }
    });
    const mainSet = new Set(mainSh);
    let inter = 0;
    for (const sh of mainSet) if (set.has(sh)) inter++;
    const union = mainSet.size + set.size - inter;
    const passages = runs(covered);
    return {
      name: src.name, coverage: main.length ? covered.filter(Boolean).length / main.length : 0,
      jaccard: union ? inter / union : 0, cosine: cosine(main, toks), passages: passages.map((p) => ({ ...p, source: s })),
    };
  });
  // Répétitions internes : séquences de n mots présentes plusieurs fois dans le texte
  const seen = new Map();
  const repeated = new Array(main.length).fill(false);
  mainSh.forEach((sh, i) => {
    const first = seen.get(sh);
    if (first === undefined) { seen.set(sh, i); return; }
    if (i - first < n) return; // chevauchement (ex. « très très très … »)
    for (let k = 0; k < n; k++) { repeated[first + k] = true; repeated[i + k] = true; }
  });
  const anyCovered = owner.filter((o) => o >= 0).length;
  return { main, owner, repeated, results, coverage: main.length ? anyCovered / main.length : 0, repeats: runs(repeated) };
}

const pct = (x) => `${(x * 100).toFixed(x > 0 && x < 0.1 ? 1 : 0).replace('.', ',')} %`;

function render() {
  if (!state) return;
  const mainText = state.main.value;
  const sources = [...state.root.querySelectorAll('[data-source]')].map((el, i) => ({ name: el.dataset.name || `Source ${i + 1}`, text: el.querySelector('textarea').value })).filter((s) => s.text.trim());
  const n = Number(state.root.querySelector('[data-n]').value);
  const stats = state.root.querySelector('[data-stats]');
  const preview = state.root.querySelector('[data-preview]');
  const list = state.root.querySelector('[data-passages]');
  const tablePanel = state.root.querySelector('[data-table-panel]');
  const legend = state.root.querySelector('[data-legend]');
  const r = compare(mainText, sources, { n, dropStop: state.root.querySelector('[data-stop]').checked });

  if (r.main.length < n) {
    stats.innerHTML = ''; tablePanel.hidden = true; legend.innerHTML = '';
    preview.innerHTML = `<span class="text-tools__empty">Ajoutez un texte d'au moins ${n} mots.</span>`;
    list.innerHTML = '<li class="text-tools__empty">Aucun passage à afficher.</li>';
    return;
  }
  const passages = r.results.flatMap((res) => res.passages).sort((a, b) => (b.to - b.from) - (a.to - a.from));
  const commonWords = r.owner.filter((o) => o >= 0).length;
  stats.innerHTML = [
    ['Texte couvert par les sources', sources.length ? pct(r.coverage) : '—'],
    ['Passages communs', sources.length ? passages.length : '—'],
    ['Mots en commun', sources.length ? commonWords : '—'],
    ['Passages répétés dans le texte', new Set(r.repeats.map((p) => r.main.slice(p.from, p.to + 1).map((t) => t.norm).join(' '))).size],
  ].map(([label, value]) => `<article class="tool-stat-card"><span>${label}</span><strong>${value}</strong></article>`).join('');

  tablePanel.hidden = !sources.length;
  state.root.querySelector('[data-table]').innerHTML = r.results.map((res, s) => `<tr><td><span class="text-check__swatch text-check__src-${s % PALETTE}"></span>${escapeHtml(res.name)}</td><td>${pct(res.coverage)}</td><td>${pct(res.jaccard)}</td><td>${pct(res.cosine)}</td><td>${res.passages.length}</td></tr>`).join('');

  // Texte annoté : groupes de mots consécutifs de même état
  const key = (i) => (r.owner[i] >= 0 ? `s${r.owner[i]}` : r.repeated[i] ? 'r' : '');
  let html = '', pos = 0;
  for (let i = 0; i < r.main.length;) {
    const k = key(i);
    let j = i;
    while (j + 1 < r.main.length && key(j + 1) === k) j++;
    if (k) {
      const start = r.main[i].start, end = r.main[j].end;
      html += escapeHtml(mainText.slice(pos, start));
      const cls = k === 'r' ? 'text-check__repeat' : `text-check__src text-check__src-${Number(k.slice(1)) % PALETTE}`;
      const title = k === 'r' ? 'Passage répété dans le texte' : `Passage commun avec ${sources[Number(k.slice(1))].name}`;
      html += `<mark class="${cls}" title="${escapeHtml(title)}">${escapeHtml(mainText.slice(start, end))}</mark>`;
      pos = end;
    }
    i = j + 1;
  }
  preview.innerHTML = html + escapeHtml(mainText.slice(pos));
  legend.innerHTML = sources.map((s, i) => `<span><span class="text-check__swatch text-check__src-${i % PALETTE}"></span>${escapeHtml(s.name)}</span>`).join('') + '<span><span class="text-check__swatch text-check__repeat"></span>Répétition interne</span>';

  const excerpt = (from, to) => escapeHtml(mainText.slice(r.main[from].start, r.main[to].end));
  // Répétitions internes regroupées par contenu (« × 2 »)
  const repeatGroups = new Map();
  for (const p of r.repeats) {
    const k = r.main.slice(p.from, p.to + 1).map((t) => t.norm).join(' ');
    const g = repeatGroups.get(k);
    if (g) g.count++; else repeatGroups.set(k, { ...p, count: 1 });
  }
  const items = [
    ...passages.slice(0, 30).map((p) => `<li class="text-check__issue text-check__src-${p.source % PALETTE}"><div class="text-check__issue-head"><span><span class="text-check__swatch text-check__src-${p.source % PALETTE}"></span>${escapeHtml(sources[p.source].name)}</span><span>${p.to - p.from + 1} mots</span></div><p>« ${excerpt(p.from, p.to)} »</p></li>`),
    ...[...repeatGroups.values()].slice(0, 15).map((p) => `<li class="text-check__issue is-style"><div class="text-check__issue-head"><span>Répétition interne · × ${p.count}</span><span>${p.to - p.from + 1} mots</span></div><p>« ${excerpt(p.from, p.to)} »</p></li>`),
  ];
  list.innerHTML = items.join('') || `<li class="text-tools__empty">${sources.length ? 'Aucun passage commun avec ces sources.' : 'Ajoutez une source pour rechercher des passages communs.'}</li>`;
}

function schedule() {
  clearTimeout(state.timer);
  state.timer = setTimeout(render, 250);
}

function addSource(name = '', text = '') {
  const box = state.root.querySelector('[data-sources]');
  if (box.children.length >= MAX_SOURCES) { state.status.textContent = `Maximum ${MAX_SOURCES} sources.`; return false; }
  const el = document.createElement('div');
  el.className = 'text-check__source';
  el.dataset.source = '';
  if (name) el.dataset.name = name;
  el.innerHTML = `<div class="text-check__issue-head"><span data-label></span><button class="btn-secondary text-tools__small-button" type="button" data-remove aria-label="Retirer cette source">Retirer</button></div>
    <textarea class="tool-textarea" rows="4" placeholder="Collez un texte source…"></textarea>`;
  el.querySelector('textarea').value = text;
  box.append(el);
  relabel();
  return true;
}

function relabel() {
  state.root.querySelectorAll('[data-source]').forEach((el, i) => {
    const label = el.dataset.name || `Source ${i + 1}`;
    el.querySelector('[data-label]').innerHTML = `<span class="text-check__swatch text-check__src-${i % PALETTE}"></span>${escapeHtml(label)}`;
    el.querySelector('textarea').setAttribute('aria-label', label);
  });
}

export function mount(container) {
  container.innerHTML = TEMPLATE;
  state = { root: container, main: container.querySelector('[data-main]'), status: container.querySelector('[data-status]'), abort: new AbortController(), timer: 0 };
  const { signal } = state.abort;
  addSource();
  bindDropzone({ root: container, signal, setStatus: (msg) => { state.status.textContent = msg; } }, {
    id: 'sources',
    onFiles: async (files) => {
      const read = await readTextFiles(files);
      if (!state) return;
      // Remplace la source vide initiale avant d'ajouter
      const empty = [...container.querySelectorAll('[data-source]')].filter((el) => !el.querySelector('textarea').value.trim());
      empty.forEach((el) => el.remove());
      let added = 0;
      for (const f of read) if (addSource(f.name, f.text)) added++;
      if (!container.querySelector('[data-source]')) addSource();
      relabel();
      state.status.textContent = `${added} source${added > 1 ? 's' : ''} importée${added > 1 ? 's' : ''}.`;
      render();
    },
  });
  container.addEventListener('input', schedule, { signal });
  container.addEventListener('change', (e) => { if (e.target.matches('[data-n], [data-stop]')) render(); }, { signal });
  container.addEventListener('click', (e) => {
    const t = e.target.closest('button');
    if (!t) return;
    if (t.dataset.action === 'add') { if (addSource()) container.querySelector('[data-source]:last-child textarea').focus(); }
    else if (t.dataset.action === 'sample') {
      state.main.value = SAMPLE.main;
      container.querySelectorAll('[data-source]').forEach((el) => el.remove());
      addSource('Article de référence', SAMPLE.source);
      render();
    } else if (t.hasAttribute('data-remove')) {
      t.closest('[data-source]').remove();
      if (!container.querySelector('[data-source]')) addSource();
      relabel(); render();
    }
  }, { signal });
  render();
}

export function unmount() {
  if (!state) return;
  clearTimeout(state.timer);
  state.abort.abort();
  state.root.innerHTML = '';
  state = null;
}
