/**
 * Détecteur de texte généré par IA — 100 % local, purement indicatif.
 * Heuristiques statistiques (régularité des phrases, tournures typiques, marques personnelles…).
 * Aucun modèle de langage : le score ne prouve rien et ne doit jamais servir à accuser.
 */
import { bindDropzone, createDropzone } from '../shared/security-tool-ui.js';
import { escapeHtml, wordTokens, sentences, fold, detectLang, clamp01, readTextFiles } from './text-check-utils.js';

const MIN_WORDS = 60;
const TYPICAL = {
  fr: ['en outre', 'par ailleurs', 'de plus', 'en somme', 'en conclusion', 'en définitive', 'en fin de compte', 'il est important de noter', 'il est essentiel de', 'il convient de', 'il est crucial de', 'dans un monde où', 'à l\'ère du', 'joue un rôle crucial', 'joue un rôle essentiel', 'joue un rôle clé', 'un large éventail', 'une myriade', 'au cœur de', 'témoigne de', 'souligne l\'importance', 's\'inscrit dans', 'plonger dans', 'naviguer dans', 'le paysage', 'un levier', 'incontournable', 'crucial', 'cruciale', 'essentiel', 'essentielle', 'favoriser', 'optimiser', 'robuste', 'holistique', 'pertinent', 'pertinente', 'enrichissant', 'enrichissante', 'véritable', 'ainsi', 'notamment', 'permettant de', 'tout en', 'en effet'],
  en: ['moreover', 'furthermore', 'additionally', 'in conclusion', 'in summary', 'overall', 'ultimately', 'it is important to note', 'it is worth noting', 'it is essential to', 'in today\'s', 'plays a crucial role', 'plays a vital role', 'plays a key role', 'a testament to', 'a wide range of', 'a myriad of', 'delve', 'delves', 'tapestry', 'landscape', 'realm', 'crucial', 'pivotal', 'seamless', 'seamlessly', 'robust', 'leverage', 'foster', 'navigate', 'navigating', 'underscore', 'underscores', 'vibrant', 'intricate', 'multifaceted', 'embark', 'showcase', 'elevate', 'comprehensive', 'notably', 'thus'],
};
const CONNECTOR_START = {
  fr: ['de plus', 'en outre', 'par ailleurs', 'ainsi', 'enfin', 'en effet', 'cependant', 'toutefois', 'en conclusion', 'en somme', 'néanmoins', 'par conséquent', 'premièrement', 'deuxièmement', 'finalement'],
  en: ['moreover', 'furthermore', 'additionally', 'however', 'in addition', 'overall', 'ultimately', 'in conclusion', 'firstly', 'secondly', 'finally', 'therefore', 'consequently', 'thus'],
};
const PERSONAL = {
  fr: /(?<![\p{L}])j['’]|(?<![\p{L}])(?:je|moi|mon|ma|mes|perso|ouais|bah|bref|genre|hein|franchement|bon|ok|lol|mdr)(?![\p{L}])|[?!]|\(|…|\.\.\./giu,
  en: /(?<![\p{L}])(?:i|me|my|mine|gonna|wanna|kinda|yeah|lol|ok|honestly|anyway)(?![\p{L}])|n['’]t|['’](?:m|re|ll|ve|d)(?![\p{L}])|[?!]|\(|…|\.\.\./giu,
};

let state;

const TEMPLATE = `
<section class="text-tools text-check">
  <p class="text-tools__notice is-danger" role="note"><i data-lucide="triangle-alert"></i><span><strong>Résultat indicatif, non fiable.</strong> Ce score repose sur des statistiques simples, sans modèle de langage. Il se trompe souvent dans les deux sens (textes formels, scolaires, traduits ou écrits par des non-natifs). Il ne prouve jamais qu'un texte a été écrit par une IA : ne l'utilisez pas pour accuser ou sanctionner quelqu'un.</span></p>
  <label class="tool-field">Texte à analyser<textarea class="tool-textarea text-tools__editor" data-text rows="10" placeholder="Collez un texte d'au moins ${MIN_WORDS} mots…"></textarea></label>
  ${createDropzone({ id: 'file', title: 'Glissez-déposez un fichier texte ici', hint: 'ou cliquez pour parcourir · .txt, .md', accept: '.txt,.md,text/plain,text/markdown', label: 'Importer un fichier texte' })}
  <div class="text-check__layout">
    <section class="tool-panel text-check__result" data-result aria-live="polite"></section>
    <section class="tool-panel"><h3>Critères mesurés</h3><ul class="text-check__metrics" data-metrics></ul></section>
  </div>
  <section class="tool-panel"><h3>Tournures typiques repérées</h3><div class="tool-preview-box text-check__preview" data-preview></div></section>
  <p class="text-tools__status" data-status role="status" aria-live="polite"></p>
</section>`;

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / (xs.length || 1);
const sd = (xs) => { const m = mean(xs); return Math.sqrt(mean(xs.map((x) => (x - m) ** 2))); };
const phraseRe = (list) => new RegExp(`(?<![\\p{L}'’])(?:${list.map((p) => p.replace(/'/g, "['’]")).sort((a, b) => b.length - a.length).join('|')})(?![\\p{L}])`, 'giu');
const num = (x, d = 2) => x.toFixed(d).replace('.', ',');

/** Analyse pure (exportée pour test). Chaque critère : score 0 (humain) → 1 (typique des textes générés), ou null si non mesurable. */
export function analyzeText(text) {
  const lang = detectLang(text);
  const words = wordTokens(text);
  const sents = sentences(text).filter((s) => s.words >= 3);
  const lens = sents.map((s) => s.words);
  const per100 = (count) => (count / (words.length || 1)) * 100;
  const metrics = [];

  // 1. Régularité de la longueur des phrases (burstiness)
  if (lens.length >= 4) {
    const cv = sd(lens) / mean(lens);
    metrics.push({ id: 'burst', weight: 0.3, label: 'Régularité des phrases', score: clamp01((0.65 - cv) / 0.4),
      detail: `Variation des longueurs : ${num(cv)} (moyenne ${num(mean(lens), 0)} mots). Les textes humains alternent souvent phrases courtes et longues (variation > 0,5).` });
  } else metrics.push({ id: 'burst', weight: 0.3, label: 'Régularité des phrases', score: null, detail: 'Pas assez de phrases pour mesurer.' });

  // 2. Tournures et connecteurs typiques
  const typical = [...text.matchAll(phraseRe(TYPICAL[lang]))];
  const rate = per100(typical.length);
  metrics.push({ id: 'typical', weight: 0.25, label: 'Tournures typiques', score: clamp01(rate / 2.5),
    detail: `${typical.length} occurrence${typical.length > 1 ? 's' : ''} (${num(rate, 1)} pour 100 mots) de formules fréquentes dans les textes générés (« ${lang === 'fr' ? 'en outre, il convient de, crucial…' : 'moreover, delve, crucial…'} »).` });

  // 3. Marques personnelles et spontanéité
  const personal = (text.match(PERSONAL[lang]) || []).length;
  const prate = per100(personal);
  metrics.push({ id: 'personal', weight: 0.2, label: 'Peu de marques personnelles', score: clamp01(1 - prate / 2.5),
    detail: `${personal} marque${personal > 1 ? 's' : ''} (${num(prate, 1)} pour 100 mots) : première personne, questions, exclamations, parenthèses, ton familier.` });

  // 4. Débuts de phrase répétitifs ou par connecteur
  if (sents.length >= 4) {
    const starts = sents.map((s) => fold(s.text).replace(/^[^\p{L}]+/u, ''));
    const conn = starts.filter((s) => CONNECTOR_START[lang].some((c) => s.startsWith(`${fold(c)} `) || s.startsWith(`${fold(c)},`))).length / starts.length;
    const first = starts.map((s) => s.split(/[^\p{L}']+/u)[0]);
    const dup = 1 - new Set(first).size / first.length;
    metrics.push({ id: 'starts', weight: 0.1, label: 'Débuts de phrase formatés', score: clamp01(conn * 2.5 + Math.max(0, dup - 0.3)),
      detail: `${Math.round(conn * 100)} % des phrases commencent par un connecteur ; ${Math.round(dup * 100)} % reprennent un premier mot déjà utilisé.` });
  } else metrics.push({ id: 'starts', weight: 0.1, label: 'Débuts de phrase formatés', score: null, detail: 'Pas assez de phrases pour mesurer.' });

  // 5. Stabilité du vocabulaire (variation du ratio mots uniques / mots par fenêtre de 50)
  const folded = words.map((w) => fold(w.word));
  const ttrs = [];
  for (let i = 0; i + 50 <= folded.length; i += 50) ttrs.push(new Set(folded.slice(i, i + 50)).size / 50);
  if (ttrs.length >= 3) {
    const cvT = sd(ttrs) / mean(ttrs);
    metrics.push({ id: 'lexical', weight: 0.1, label: 'Vocabulaire très uniforme', score: clamp01((0.08 - cvT) / 0.06),
      detail: `Diversité lexicale moyenne ${num(mean(ttrs))}, variation ${num(cvT)} d'un passage à l'autre (très stable = plus typique des textes générés).` });
  } else metrics.push({ id: 'lexical', weight: 0.1, label: 'Vocabulaire très uniforme', score: null, detail: 'Il faut au moins 150 mots pour mesurer.' });

  // 6. Répétitivité (trigrammes de mots répétés)
  const tri = new Map();
  for (let i = 0; i + 3 <= folded.length; i++) { const k = folded.slice(i, i + 3).join(' '); tri.set(k, (tri.get(k) || 0) + 1); }
  const repeatedTri = [...tri.values()].filter((c) => c > 1).reduce((a, c) => a + c, 0) / (Math.max(1, folded.length - 2));
  metrics.push({ id: 'repeat', weight: 0.05, label: 'Formules répétées', score: clamp01(repeatedTri / 0.1),
    detail: `${Math.round(repeatedTri * 100)} % des suites de trois mots apparaissent plusieurs fois.` });

  const usable = metrics.filter((m) => m.score !== null);
  const totalWeight = usable.reduce((a, m) => a + m.weight, 0);
  const score = totalWeight ? Math.round((usable.reduce((a, m) => a + m.score * m.weight, 0) / totalWeight) * 100) : 0;
  return { lang, words: words.length, score, metrics, typical };
}

function verdict(score) {
  if (score < 35) return ['Peu d\'indices statistiques de génération automatique', 'is-low'];
  if (score < 60) return ['Indices mixtes : impossible de trancher', 'is-mid'];
  return ['Plusieurs indices fréquents dans les textes générés', 'is-high'];
}

function render() {
  if (!state) return;
  const text = state.text.value;
  const result = state.root.querySelector('[data-result]');
  const metricsBox = state.root.querySelector('[data-metrics]');
  const preview = state.root.querySelector('[data-preview]');
  const count = wordTokens(text).length;
  if (count < MIN_WORDS) {
    result.innerHTML = `<h3>Indice</h3><p class="text-tools__empty">${count ? `${count} mot${count > 1 ? 's' : ''} : ajoutez au moins ${MIN_WORDS} mots pour une analyse.` : `Collez un texte d'au moins ${MIN_WORDS} mots.`}</p>`;
    metricsBox.innerHTML = '';
    preview.innerHTML = '<span class="text-tools__empty">Les formules typiques seront surlignées ici.</span>';
    return;
  }
  const r = analyzeText(text);
  const [label, cls] = verdict(r.score);
  const reliability = r.words < 150 ? 'très faible (texte court)' : r.words < 400 ? 'faible' : 'limitée';
  result.innerHTML = `<h3>Indice statistique</h3>
    <p class="text-check__score ${cls}"><strong>${r.score}</strong><span>/ 100</span></p>
    <div class="text-check__meter ${cls}" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${r.score}" aria-label="Indice statistique"><i style="width:${r.score}%"></i></div>
    <p><strong>${label}</strong></p>
    <p class="text-tools__empty">Fiabilité : ${reliability}. Langue détectée : ${r.lang === 'fr' ? 'français' : 'anglais'} · ${r.words} mots. Un indice élevé n'est pas une preuve ; un indice bas non plus.</p>`;
  metricsBox.innerHTML = r.metrics.map((m) => `<li class="text-check__metric">
      <div class="text-check__issue-head"><span>${m.label}</span><strong>${m.score === null ? '—' : `${Math.round(m.score * 100)} %`}</strong></div>
      <div class="text-check__meter" aria-hidden="true"><i style="width:${m.score === null ? 0 : Math.round(m.score * 100)}%"></i></div>
      <p>${escapeHtml(m.detail)}</p>
    </li>`).join('');
  let html = '', pos = 0;
  for (const m of r.typical) {
    html += `${escapeHtml(text.slice(pos, m.index))}<mark class="text-check__mark is-grammar">${escapeHtml(m[0])}</mark>`;
    pos = m.index + m[0].length;
  }
  preview.innerHTML = r.typical.length ? html + escapeHtml(text.slice(pos)) : '<span class="text-tools__empty">Aucune tournure typique repérée.</span>';
}

export function mount(container) {
  container.innerHTML = TEMPLATE;
  state = { root: container, text: container.querySelector('[data-text]'), abort: new AbortController(), timer: 0 };
  const { signal } = state.abort;
  const status = container.querySelector('[data-status]');
  bindDropzone({ root: container, signal, setStatus: (msg) => { status.textContent = msg; } }, {
    id: 'file',
    onFiles: async (files) => {
      const [file] = await readTextFiles(files);
      if (!state || !file) return;
      state.text.value = file.text; render();
    },
  });
  container.addEventListener('input', (e) => {
    if (!e.target.matches('[data-text]')) return;
    clearTimeout(state.timer);
    state.timer = setTimeout(render, 300);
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
