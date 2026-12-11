/**
 * Vérificateur d'orthographe avancé — 100 % local.
 * Orthographe : nspell + dictionnaires Hunspell (FR/EN) chargés à l'ouverture dans un Worker (UI fluide).
 * Grammaire, typographie et style : règles locales prudentes (accords et conjugaisons courants seulement).
 */
import { bindDropzone, createDropzone } from '../shared/security-tool-ui.js';
import { escapeHtml, wordTokens, sentences, fold, STOP, copyToClipboard, readTextFiles } from './text-check-utils.js';

const NSPELL_URLS = ['https://cdn.jsdelivr.net/npm/nspell@2.1.5/+esm', 'https://esm.sh/nspell@2.1.5'];
const DICTS = {
  fr: { label: 'français', bases: ['https://cdn.jsdelivr.net/npm/dictionary-fr@3.0.0/', 'https://unpkg.com/dictionary-fr@3.0.0/'] },
  en: { label: 'anglais', bases: ['https://cdn.jsdelivr.net/npm/dictionary-en@4.0.0/', 'https://unpkg.com/dictionary-en@4.0.0/'] },
};
const TYPES = { spelling: 'Orthographe', grammar: 'Grammaire', punctuation: 'Typographie', style: 'Style' };
const PRIO = { spelling: 0, grammar: 1, punctuation: 2, style: 3 };
const LONG = { fr: 30, en: 25 };
const SAMPLE = {
  fr: "Aujourd'hui , nous avons visité le musée et nous avons vu des tableau magnifiques.Il à fallu attendre très longtemps devant l'entrée !Les enfants étaient vraiment très contents , et ils parle encore de cette journée... On y pense tjr avec plaisir. Si il fait beau demain, nous retournerons au au parc. En fait, la visite était vraiment intéressante, et la visite guidée nous a appris beaucoups de choses sur l'histoire de la ville, sur ses monuments, sur ses habitants célèbres et sur la façon dont les quartiers se sont développés au fil des siècles jusqu'à aujourd'hui.",
  en: "Yesterday i went to the libary with a friend and we spent alot of time reading.It was a amazing experience , and we really enjoyed it. We should of stayed longer but the the library closed at six. Basically, the staff was very very helpful and the building itself, with its tall windows, its quiet reading rooms, its huge collection of old maps and its friendly cafe on the ground floor, is honestly one of the nicest places in town.",
};

/* ---------- Worker nspell (chargé depuis un Blob : pas de fichier supplémentaire) ---------- */
function workerMain() {
  let spell;
  const ELISION = /^(l|d|j|m|n|s|t|c|qu|jusqu|lorsqu|puisqu|quoiqu|presqu)'(.+)$/i;
  const okPart = (p) => !p || spell.correct(p) || /^(t|ce|ci|là)$/i.test(p);
  const ok = (w) => {
    if (spell.correct(w)) return true;
    const m = w.match(ELISION);
    if (m) return ok(m[2]);
    return w.includes('-') && w.split('-').every(okPart);
  };
  const suggest = (w) => {
    if (w.length > 24) return [];
    const m = w.match(ELISION);
    if (m) return spell.suggest(m[2]).slice(0, 5).map((s) => `${m[1]}'${s}`);
    return spell.suggest(w).slice(0, 5);
  };
  self.onmessage = async ({ data }) => {
    if (data.type === 'load') {
      try {
        let mod, lastError;
        for (const url of data.libs) {
          try { mod = await import(url); break; } catch (error) { lastError = error; }
        }
        if (!mod) throw lastError || new Error('nspell');
        const fetchText = async (file) => {
          for (const base of data.bases) {
            try { const res = await fetch(base + file); if (res.ok) return await res.text(); } catch { /* source suivante */ }
          }
          throw new Error('dictionnaire');
        };
        const [aff, dic] = await Promise.all([fetchText('index.aff'), fetchText('index.dic')]);
        spell = (mod.default || mod)({ aff, dic });
        self.postMessage({ type: 'ready' });
      } catch (error) {
        self.postMessage({ type: 'error', message: String(error?.message || error) });
      }
    } else if (data.type === 'check' && spell) {
      const out = {};
      for (const w of data.words) out[w] = ok(w) ? null : suggest(w);
      self.postMessage({ type: 'result', out });
    }
  };
}

let state;

const TEMPLATE = `
<section class="text-tools text-check">
  <header class="text-tools__heading">
    <div><span class="text-tools__eyebrow">Correction locale</span><p>Orthographe, accords courants, typographie française et style. Votre texte ne quitte pas votre appareil.</p></div>
    <div class="text-tools__toolbar">
      <label class="tool-field text-check__lang">Langue<select data-lang><option value="fr">Français</option><option value="en">English</option></select></label>
      <button class="btn-secondary" type="button" data-action="sample">Texte d'exemple</button>
    </div>
  </header>
  <p class="text-tools__notice" data-dict-status role="status" aria-live="polite"><i data-lucide="book-open"></i><span>Chargement du dictionnaire…</span></p>
  <label class="tool-field">Votre texte<textarea class="tool-textarea text-tools__editor" data-text rows="10" spellcheck="false" placeholder="Collez ou écrivez votre texte…"></textarea></label>
  ${createDropzone({ id: 'file', title: 'Glissez-déposez un fichier texte ici', hint: 'ou cliquez pour parcourir · .txt, .md', accept: '.txt,.md,text/plain,text/markdown', label: 'Importer un fichier texte' })}
  <div class="text-tools__summary" data-counts></div>
  <div class="text-tools__toolbar">
    <button class="btn-primary" type="button" data-action="copy">Copier le texte corrigé</button>
    <button class="btn-secondary" type="button" data-action="fix-all">Tout corriger</button>
    <button class="btn-secondary" type="button" data-action="fix-spelling">Corriger les fautes</button>
    <button class="btn-secondary" type="button" data-action="fix-typo">Corriger toute la typographie</button>
    <button class="btn-secondary" type="button" data-action="fix-style">Corriger le style</button>
    <button class="btn-secondary" type="button" data-action="undo" hidden>Annuler</button>
  </div>
  <div class="text-check__layout">
    <section class="tool-panel"><h3>Texte annoté</h3><div class="tool-preview-box text-check__preview" data-preview aria-live="off"></div></section>
    <section class="tool-panel"><h3>Suggestions</h3><ul class="text-check__issues" data-issues aria-label="Problèmes détectés"></ul></section>
  </div>
  <p class="text-tools__status" data-status role="status" aria-live="polite"></p>
</section>`;

/* ---------- Règles locales ---------- */
const CLITICS = new Set("le la les l se me te ne nous vous lui leur y en ce ça qui que s m t n c".split(' '));
const PLURAL_DET = new Set('des ces mes tes ses nos vos plusieurs quelques aux'.split(' '));
const NOT_NOUN = new Set('plus moins très bien peu trop tant fois même autre leur dont lors deux trois quatre cinq six sept huit neuf dix cent mille'.split(' '));
const WEAK = {
  fr: { remove: ['très', 'vraiment', 'carrément', 'totalement', 'absolument', 'littéralement', 'en fait', 'du coup', 'juste'], vague: ['chose', 'choses', 'truc', 'trucs', 'il y a', 'quelque chose', 'en quelque sorte', 'plutôt', 'assez'] },
  en: { remove: ['very', 'really', 'actually', 'basically', 'literally', 'totally', 'just', 'quite'], vague: ['thing', 'things', 'stuff', 'somewhat', 'kind of', 'sort of', 'a lot'] },
};
// Mots faibles retirés automatiquement par « Corriger le style » (les autres restent des propositions)
const AUTO_REMOVE = { fr: ['très', 'vraiment', 'carrément', 'totalement', 'absolument', 'littéralement', 'en fait', 'du coup'], en: ['very', 'really', 'actually', 'basically', 'literally', 'totally'] };
const NNBSP = ' ', NBSP = ' ';

const matchCase = (model, word) => (model[0] && model[0] === model[0].toUpperCase() && model[0] !== model[0].toLowerCase() ? word.charAt(0).toUpperCase() + word.slice(1) : word);
const issue = (type, rule, start, end, message, suggestions = [], text = '') => ({ type, rule, start, end, message, suggestions, key: `${rule}:${fold(text)}` });

function urlRanges(text) {
  return [...text.matchAll(/\b(?:https?:\/\/|www\.)\S+|\S+@\S+\.\S+/gi)].map((m) => [m.index, m.index + m[0].length]);
}

function punctuationRules(text, lang) {
  const out = [];
  const add = (re, fn) => { for (const m of text.matchAll(re)) { const r = fn(m); if (r) out.push(r); } };
  if (lang === 'fr') {
    // Espace fine insécable avant ; ! ? et insécable avant : (typographie française)
    add(/([^\s  (\[«])( ?)([;!?]+)(?=[\s»)\]"]|$)/gu, (m) => {
      const s = m.index + m[1].length;
      return issue('punctuation', 'nbsp', s, m.index + m[0].length, `Espace fine insécable attendue avant « ${m[3]} »${m[2] ? ' (au lieu d\'une espace normale)' : ''}.`, [NNBSP + m[3]], m[3]);
    });
    add(/([^\s  \d(\[«/])( ?)(:)(?=\s|$)/gu, (m) => {
      const s = m.index + m[1].length;
      return issue('punctuation', 'nbsp', s, m.index + m[0].length, 'Espace insécable attendue avant « : ».', [NBSP + ':'], ':');
    });
    add(/([^\s  ])( ?)(»)/gu, (m) => issue('punctuation', 'nbsp', m.index + m[1].length, m.index + m[0].length, 'Espace insécable attendue avant « » ».', [NBSP + '»'], '»'));
    add(/(«)( ?)(?=[^\s  ])/gu, (m) => issue('punctuation', 'nbsp', m.index, m.index + m[0].length, 'Espace insécable attendue après « « ».', ['«' + NBSP], '«'));
    add(/"([^"\n]+)"/g, (m) => issue('punctuation', 'quotes', m.index, m.index + m[0].length, 'Guillemets français attendus : « … ».', [`«${NBSP}${m[1].trim()}${NBSP}»`], '""'));
    add(/(?<!\.)\.{3}(?!\.)/g, (m) => issue('punctuation', 'ellipsis', m.index, m.index + 3, 'Points de suspension : utilisez le caractère « … ».', ['…'], '...'));
    add(/([!?])(?=\p{L})/gu, (m) => issue('punctuation', 'space-after', m.index, m.index + 1, `Espace manquante après « ${m[1]} ».`, [`${m[1]} `], m[1]));
  } else {
    add(/(\S)([  ]+)([;:!?])(?=\s|$)/g, (m) => issue('punctuation', 'space-before', m.index + 1, m.index + m[0].length, `No space before “${m[3]}”.`, [m[3]], m[3]));
    add(/([!?])(?=\p{L})/gu, (m) => issue('punctuation', 'space-after', m.index, m.index + 1, `Missing space after “${m[1]}”.`, [`${m[1]} `], m[1]));
  }
  const fr = lang === 'fr';
  add(/(\S)([   ]+)([,.…])(?=\s|$)/g, (m) => issue('punctuation', 'space-before', m.index + 1, m.index + m[0].length, fr ? `Pas d'espace avant « ${m[3]} ».` : `No space before “${m[3]}”.`, [m[3]], m[3]));
  add(/([,;])(?=\p{L})/gu, (m) => issue('punctuation', 'space-after', m.index, m.index + 1, fr ? `Espace manquante après « ${m[1]} ».` : `Missing space after “${m[1]}”.`, [`${m[1]} `], m[1]));
  add(/(\p{Ll}{2,})\.(?=\p{Lu}\p{Ll})/gu, (m) => issue('punctuation', 'space-after', m.index + m[1].length, m.index + m[0].length, fr ? 'Espace manquante après le point.' : 'Missing space after the period.', ['. '], '.'));
  add(/(\S)( {2,})(?=\S)/g, (m) => issue('punctuation', 'spaces', m.index + 1, m.index + m[0].length, fr ? 'Espaces multiples.' : 'Multiple spaces.', [' '], '  '));
  return out;
}

/**
 * Règles grammaticales prudentes. Celles qui dépendent du dictionnaire renvoient `needs` (mots à valider par nspell).
 */
function grammarRules(text, lang, tokens) {
  const out = [];
  const fr = lang === 'fr';
  for (let i = 0; i < tokens.length - 1; i++) {
    const a = tokens[i], b = tokens[i + 1];
    if (!/^\s+$/.test(text.slice(a.end, b.start))) continue;
    const la = fold(a.word), lb = b.word.toLowerCase(), raw = `${a.word} ${b.word}`;
    // Mot répété (« le le »)
    if (la === fold(b.word) && !(fr ? ['nous', 'vous'] : ['had', 'that']).includes(la)) {
      out.push(issue('grammar', 'double', a.end, b.end, fr ? `Mot répété : « ${raw} ».` : `Repeated word: “${raw}”.`, [''], raw));
      continue;
    }
    if (fr) {
      if (['il', 'elle', 'on'].includes(la) && lb === 'à') out.push(issue('grammar', 'a-accent', b.start, b.end, '« à » est une préposition ; ici, le verbe avoir s\'écrit « a ».', ['a'], raw));
      else if (la === 'si' && (lb === 'il' || lb === 'ils')) out.push(issue('grammar', 'si-il', a.start, b.end, `Élision : « s'${lb} ».`, [matchCase(a.word, `s'${lb}`)], raw));
      else if (la === 'quand' && lb === 'à') out.push(issue('grammar', 'quant', a.start, a.end, '« quand à » s\'écrit « quant à ».', [matchCase(a.word, 'quant')], raw));
      else if (la === 'quant' && ['je', 'tu', 'il', 'elle', 'on', 'nous', 'vous', 'ils', 'elles'].includes(lb)) out.push(issue('grammar', 'quant', a.start, a.end, 'Conjonction de temps : « quand ».', [matchCase(a.word, 'quand')], raw));
      if (/^[\p{Ll}]+$/u.test(b.word) && !CLITICS.has(lb) && !NOT_NOUN.has(lb)) {
        if (PLURAL_DET.has(la) && lb.length >= 3 && !/[sxz]$/.test(lb)) {
          const plural = /al$/.test(lb) ? `${lb.slice(0, -2)}aux` : /(eau|eu)$/.test(lb) ? `${lb}x` : `${lb}s`;
          out.push({ ...issue('grammar', 'det-plural', b.start, b.end, `Accord : « ${a.word} » est pluriel, « ${b.word} » devrait l'être aussi.`, [plural], raw), needs: [lb, plural] });
        } else if ((la === 'ils' || la === 'elles') && /e$/.test(lb) && lb.length >= 3) {
          out.push({ ...issue('grammar', 'conj-ils', b.start, b.end, `Conjugaison : avec « ${a.word} », le verbe prend généralement « -ent ».`, [`${lb}nt`], raw), needs: [lb, `${lb}nt`] });
        } else if (la === 'je' && /[^s]es$/.test(lb) && lb.length >= 4) {
          out.push({ ...issue('grammar', 'conj-je', b.start, b.end, 'Conjugaison : avec « je », pas de « s » final ici.', [lb.slice(0, -1)], raw), needs: [lb.slice(0, -1)] });
        } else if (la === 'tu' && /[^e]e$/.test(lb) && lb.length >= 3) {
          out.push({ ...issue('grammar', 'conj-tu', b.start, b.end, 'Conjugaison : avec « tu », le verbe prend généralement un « s ».', [`${lb}s`], raw), needs: [lb, `${lb}s`] });
        }
      }
    } else {
      const vowel = /^(?:[aio]|e(?!u)|u(?!ni|s[aeu]|ti|r[aeiou]|bi))/i.test(lb) && !/^one|^once/.test(lb);
      const silentH = /^h(?:our|onest|onou?r|eir)/.test(lb);
      if (la === 'a' && (vowel || silentH)) out.push(issue('grammar', 'a-an', a.start, a.end, 'Use “an” before a vowel sound.', [matchCase(a.word, 'an')], raw));
      else if (la === 'an' && !vowel && !silentH && /^\p{Ll}/u.test(b.word)) out.push(issue('grammar', 'a-an', a.start, a.end, 'Use “a” before a consonant sound.', [matchCase(a.word, 'a')], raw));
      else if (['could', 'would', 'should', 'must', 'might'].includes(la) && lb === 'of') out.push(issue('grammar', 'could-of', b.start, b.end, `“${a.word} of” should be “${a.word} have”.`, ['have'], raw));
    }
  }
  if (!fr) for (const t of tokens) if (t.word === 'i') out.push(issue('grammar', 'i-upper', t.start, t.end, 'The pronoun “I” is always capitalized.', ['I'], 'i'));
  return out;
}

/** Coupe proposée pour une phrase longue : « ; » ou « , mais » = coupe nette (appliquée par « Corriger le style ») ; « , et » = proposition seulement. */
function splitProposal(text, s, fr) {
  const cuts = [
    [/;\s+(\p{L})/gu, true, (m) => `. ${m[1].toUpperCase()}`],
    [fr ? /,\s+(mais|cependant|pourtant|toutefois)\s/giu : /,\s+(but|however)\s/giu, true, (m) => `. ${m[1][0].toUpperCase()}${m[1].slice(1)} `],
    [fr ? /,\s+et\s+(\p{L})/gu : /,\s+and\s+(\p{L})/gu, false, (m) => `. ${m[1].toUpperCase()}`],
  ];
  const body = text.slice(s.start, s.end);
  let best = null;
  for (const [re, sure, replace] of cuts) {
    for (const m of body.matchAll(re)) {
      const left = wordTokens(body.slice(0, m.index)).length, right = s.words - left;
      if (left < 4 || right < 4) continue;
      const score = (sure ? 0 : 1000) + Math.abs(left - right);
      if (!best || score < best.score) best = { score, sure, start: s.start + m.index, end: s.start + m.index + m[0].length, replacement: replace(m) };
    }
  }
  return best;
}

function styleRules(text, lang, tokens) {
  const out = [];
  const fr = lang === 'fr';
  let doncCount = 0;
  for (const s of sentences(text)) {
    if (s.words > LONG[lang]) {
      out.push(issue('style', 'long', s.start, s.end, fr ? `Phrase longue (${s.words} mots) : envisagez de la couper.` : `Long sentence (${s.words} words): consider splitting it.`, [], s.text.slice(0, 40)));
      const cut = splitProposal(text, s, fr);
      if (cut) out.push({ ...issue('style', 'split', cut.start, cut.end, fr ? `Phrase longue : la couper ici${cut.sure ? '' : ' (vérifiez que la suite reste une phrase complète)'}.` : `Long sentence: split it here${cut.sure ? '' : ' (check the rest still reads as a sentence)'}.`, [cut.replacement], s.text.slice(0, 40)), labels: [fr ? 'Couper ici' : 'Split here'], auto: cut.sure });
    }
    // « Donc » (« So ») en tête de phrase : retiré à partir de la 2ᵉ occurrence
    const m = s.text.match(fr ? /^(donc)(,?\s+)(\p{L})/iu : /^(so)(,?\s+)(\p{L})/iu);
    if (m && ++doncCount > 1) out.push({ ...issue('style', 'donc', s.start, s.start + m[0].length, fr ? '« Donc » en début de phrase revient souvent.' : '“So” keeps starting sentences.', [m[3].toUpperCase()], m[1]), labels: [fr ? 'Supprimer' : 'Remove'], auto: true });
  }
  const weak = WEAK[lang];
  const autoRemove = new Set(AUTO_REMOVE[lang]);
  for (const phrase of weak.remove) {
    for (const m of text.matchAll(new RegExp(`(?<![\\p{L}'’-])${phrase}(?![\\p{L}'’-])`, 'giu'))) {
      const s = m.index, e = s + m[0].length;
      const before = text.slice(Math.max(0, s - 3), s), after = text.slice(e, e + 4);
      // Suppression sans casser la phrase : en tête (majuscule reportée sur le mot suivant), en incise « , x, », ou suivi d'un autre mot
      let fix = null;
      const head = after.match(/^,?\s+(\p{L})/u);
      if ((s === 0 || /(?:[.!?…]\s+|\n\s*)$/.test(before)) && head) fix = { start: s, end: e + head[0].length, rep: head[1].toUpperCase() };
      else if (/,\s*$/.test(before) && /^\s*,/.test(after)) fix = { start: s - before.match(/,\s*$/)[0].length, end: e + after.match(/^\s*,/)[0].length, rep: '' };
      else if (/^ \p{L}/u.test(after)) fix = { start: s, end: e + 1, rep: '' };
      const msg = fr ? `« ${m[0]} » affaiblit souvent la phrase.` : `“${m[0]}” often weakens the sentence.`;
      out.push({ ...issue('style', 'weak', fix ? fix.start : s, fix ? fix.end : e, msg, fix ? [fix.rep] : [], phrase), labels: [fr ? 'Supprimer' : 'Remove'], auto: !!fix && autoRemove.has(phrase) });
    }
  }
  for (const phrase of weak.vague) {
    for (const m of text.matchAll(new RegExp(`(?<![\\p{L}'’-])${phrase}(?![\\p{L}'’-])`, 'giu'))) {
      out.push(issue('style', 'vague', m.index, m.index + m[0].length, fr ? `Formulation vague : « ${m[0]} ». Soyez plus précis.` : `Vague wording: “${m[0]}”. Be more specific.`, [], phrase));
    }
  }
  // Répétitions proches (mot plein répété à moins de 20 mots)
  const last = new Map();
  tokens.forEach((t, i) => {
    const w = fold(t.word);
    if (w.length < 5 || STOP[lang].has(w)) return;
    const stem = w.replace(/(?:es|s|x)$/, '');
    if (last.has(stem) && i - last.get(stem) <= 20) out.push(issue('style', 'repeat', t.start, t.end, fr ? `Répétition proche de « ${t.word} » : un synonyme ?` : `“${t.word}” is repeated nearby: a synonym?`, [], stem));
    last.set(stem, i);
  });
  return out;
}

/* ---------- Analyse ---------- */
function analyze() {
  if (!state) return;
  const text = state.text.value;
  const lang = state.lang;
  const cache = state.cache[lang];
  const urls = urlRanges(text);
  const inUrl = (s, e) => urls.some(([a, b]) => s < b && e > a);
  const tokens = wordTokens(text);
  const toCheck = new Set();
  const known = (w) => { if (!cache.has(w)) { toCheck.add(w); return false; } return true; };
  const issues = [];

  // Orthographe
  if (state.ready) {
    for (const t of tokens) {
      const w = t.word.replace(/’/g, "'");
      if (w.length < 2 || inUrl(t.start, t.end) || /^[\p{Lu}'-]+$/u.test(w) || /\p{Ll}\p{Lu}/u.test(w)) continue;
      if (state.ignored.has(`spelling:${fold(w)}`) || !known(w)) continue;
      const sugg = cache.get(w);
      if (sugg) {
        const curly = t.word.includes('’');
        issues.push(issue('spelling', 'spelling', t.start, t.end, lang === 'fr' ? `« ${t.word} » est absent du dictionnaire.` : `“${t.word}” is not in the dictionary.`, sugg.map((s) => matchCase(t.word, curly ? s.replace(/'/g, '’') : s)), w));
      }
    }
  }
  for (const it of grammarRules(text, lang, tokens)) {
    if (it.needs) {
      if (!state.ready) continue;
      const all = it.needs.every(known);
      if (!all || it.needs.some((w) => cache.get(w) !== null)) continue;
    }
    issues.push(it);
  }
  issues.push(...punctuationRules(text, lang), ...styleRules(text, lang, tokens));

  state.issues = issues
    .filter((it) => !inUrl(it.start, it.end) && !state.ignored.has(it.key))
    .sort((x, y) => x.start - y.start || PRIO[x.type] - PRIO[y.type]);
  render();

  const words = [...toCheck].filter((w) => !state.pending.has(w));
  if (words.length && state.ready) {
    words.forEach((w) => state.pending.add(w));
    state.worker.postMessage({ type: 'check', words });
  }
}

function render() {
  const { issues } = state;
  const text = state.text.value;
  const longs = issues.filter((it) => it.rule === 'long');
  const crosses = (m) => longs.some((l) => (m.start < l.start && m.end > l.start) || (m.start < l.end && m.end > l.end));
  const marks = [];
  let reach = -1;
  for (const it of issues) {
    if (it.rule === 'long' || it.start < reach || crosses(it)) continue;
    marks.push(it); reach = it.end;
  }
  const points = [...new Set([0, text.length, ...marks.flatMap((m) => [m.start, m.end]), ...longs.flatMap((l) => [l.start, l.end])])].sort((a, b) => a - b);
  let html = '';
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (marks.some((m) => m.end === p)) html += '</mark>';
    if (longs.some((l) => l.end === p)) html += '</span>';
    const long = longs.find((l) => l.start === p);
    if (long) html += `<span class="text-check__long" title="${escapeHtml(long.message)}">`;
    const mark = marks.find((m) => m.start === p);
    if (mark) html += `<mark class="text-check__mark is-${mark.type}" data-issue="${issues.indexOf(mark)}" tabindex="0" role="button" aria-label="${escapeHtml(`${TYPES[mark.type]} : ${mark.message}`)}">`;
    if (i < points.length - 1) html += escapeHtml(text.slice(p, points[i + 1]));
  }
  state.preview.innerHTML = text.trim() ? html : '<span class="text-tools__empty">Le texte annoté s\'affichera ici.</span>';

  const counts = Object.fromEntries(Object.keys(TYPES).map((t) => [t, issues.filter((it) => it.type === t).length]));
  const spellNote = state.ready ? counts.spelling : state.failed ? '—' : '…';
  state.root.querySelector('[data-counts]').innerHTML = `<span class="tool-badge"><strong>${issues.length}</strong>&nbsp;problème${issues.length > 1 ? 's' : ''}</span>`
    + Object.entries(TYPES).map(([t, label]) => `<span class="tool-badge text-check__count is-${t}">${label} : ${t === 'spelling' ? spellNote : counts[t]}</span>`).join('');

  const shown = issues.slice(0, 200);
  state.list.innerHTML = shown.length ? shown.map((it, i) => {
    const excerpt = text.slice(it.start, it.end).replace(/ | /g, '·');
    const buttons = it.suggestions.map((s, j) => `<button class="btn-secondary text-tools__small-button" type="button" data-apply="${i}" data-sugg="${j}">${escapeHtml(it.labels?.[j] ?? (s === '' ? 'Supprimer' : s.replace(/ | /g, '·')))}</button>`).join('');
    return `<li class="text-check__issue is-${it.type}" data-card="${i}" tabindex="-1">
      <div class="text-check__issue-head"><span>${TYPES[it.type]}</span>${it.rule === 'long' ? '' : `<code>${escapeHtml(excerpt.length > 40 ? `${excerpt.slice(0, 40)}…` : excerpt)}</code>`}</div>
      <p>${escapeHtml(it.message)}</p>
      <div class="text-check__actions">${buttons}<button class="btn-secondary text-tools__small-button" type="button" data-ignore="${i}">Ignorer</button></div>
    </li>`;
  }).join('') + (issues.length > shown.length ? `<li class="text-tools__empty">… et ${issues.length - shown.length} autres.</li>` : '')
    : `<li class="text-tools__empty">${text.trim() ? 'Aucun problème détecté.' : 'Saisissez un texte pour lancer la vérification.'}</li>`;
}

function setDictStatus(kind, message) {
  const box = state.root.querySelector('[data-dict-status]');
  box.classList.toggle('is-danger', kind === 'error');
  box.innerHTML = `<i data-lucide="${kind === 'error' ? 'wifi-off' : kind === 'ready' ? 'book-check' : 'loader-circle'}"${kind === 'loading' ? ' class="text-check__spin"' : ''}></i><span>${escapeHtml(message)}</span>${kind === 'error' ? ' <button class="btn-secondary text-tools__small-button" type="button" data-action="retry">Réessayer</button>' : ''}`;
  try { window.lucide?.createIcons({ root: box }); } catch { /* icônes optionnelles */ }
}

function loadDictionary() {
  state.worker?.terminate();
  state.ready = false; state.failed = false; state.pending.clear();
  const { label, bases } = DICTS[state.lang];
  setDictStatus('loading', `Chargement du dictionnaire ${label} (≈ 1 Mo, une seule fois)… Typographie et style sont déjà vérifiés.`);
  let worker;
  try {
    const url = URL.createObjectURL(new Blob([`(${workerMain})()`], { type: 'text/javascript' }));
    worker = new Worker(url, { type: 'module' });
    URL.revokeObjectURL(url);
  } catch {
    state.failed = true;
    setDictStatus('error', 'Ce navigateur ne permet pas de charger le dictionnaire (Web Worker indisponible). Typographie et style restent vérifiés.');
    analyze();
    return;
  }
  const lang = state.lang;
  worker.onmessage = ({ data }) => {
    if (!state || state.worker !== worker) return;
    if (data.type === 'ready') { state.ready = true; setDictStatus('ready', `Dictionnaire ${label} prêt. Cliquez sur un passage surligné pour voir la suggestion.`); analyze(); }
    else if (data.type === 'error') { state.failed = true; setDictStatus('error', `Dictionnaire ${label} indisponible (connexion ?). Typographie et style restent vérifiés.`); render(); }
    else if (data.type === 'result') {
      for (const [w, sugg] of Object.entries(data.out)) { state.cache[lang].set(w, sugg); state.pending.delete(w); }
      if (state.lang === lang) analyze();
    }
  };
  worker.onerror = () => { if (state?.worker === worker) { state.failed = true; setDictStatus('error', `Dictionnaire ${label} indisponible (connexion ?). Typographie et style restent vérifiés.`); render(); } };
  state.worker = worker;
  worker.postMessage({ type: 'load', libs: NSPELL_URLS, bases });
}

function applySuggestion(index, suggIndex) {
  const it = state.issues[index];
  const text = state.text.value;
  if (!it) return;
  state.text.setRangeText(it.suggestions[suggIndex], it.start, it.end, 'end');
  analyze();
  if (state.text.value === text) return;
  state.status.textContent = 'Correction appliquée.';
  const next = state.list.querySelector(`[data-card="${Math.min(index, state.issues.length - 1)}"]`);
  next?.focus({ preventScroll: true });
}

function focusIssue(index) {
  state.list.querySelectorAll('.is-active').forEach((el) => el.classList.remove('is-active'));
  const card = state.list.querySelector(`[data-card="${index}"]`);
  if (!card) return;
  card.classList.add('is-active');
  card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  card.focus({ preventScroll: true });
}

/** Applique en lot les corrections retenues par `pick` (plusieurs passes : une correction peut en révéler une autre). */
function applyBatch(pick) {
  const before = state.text.value;
  let n = 0;
  for (let pass = 0; pass < 3; pass++) {
    const fixes = state.issues.filter(pick);
    if (!fixes.length) break;
    let reach = Infinity;
    let text = state.text.value;
    for (const it of [...fixes].sort((a, b) => b.start - a.start)) {
      if (it.end > reach) continue;
      text = text.slice(0, it.start) + it.suggestions[0] + text.slice(it.end);
      reach = it.start; n++;
    }
    state.text.value = text;
    analyze();
  }
  if (n) { state.undo = before; state.root.querySelector('[data-action="undo"]').hidden = false; }
  return n;
}

function fixTypography() {
  const n = applyBatch(isSureTypo);
  state.status.textContent = n ? `${n} correction${n > 1 ? 's' : ''} typographique${n > 1 ? 's' : ''} appliquée${n > 1 ? 's' : ''}.` : 'Aucune correction typographique à appliquer.';
}

/**
 * Correction sûre seulement : règle de grammaire (suggestion unique) ou mot inconnu à suggestion unique.
 * Laissés au choix manuel : suggestions multiples, noms propres (majuscule), mots courts ou sans voyelle (abréviations, SMS : « tjr »), style.
 */
function isSureFix(it) {
  if (it.suggestions.length !== 1) return false;
  if (it.type === 'grammar') return true;
  if (it.type !== 'spelling') return false;
  const word = state.text.value.slice(it.start, it.end);
  return word.length >= 4 && /^\p{Ll}/u.test(word) && /[aeiouyàâäéèêëîïôöùûüœæ]/i.test(word);
}

function fixMistakes() {
  const n = applyBatch(isSureFix);
  const left = state.issues.filter((it) => it.type === 'spelling' || it.type === 'grammar').length;
  const doubt = `${left} laissée${left > 1 ? 's' : ''} à vérifier`;
  state.status.textContent = `${n} corrigée${n > 1 ? 's' : ''}, ${doubt}.${state.ready ? '' : ' Orthographe non vérifiée : dictionnaire indisponible.'}`;
}

function resetUndo() {
  state.undo = undefined;
  state.root.querySelector('[data-action="undo"]').hidden = true;
}

const isSureTypo = (it) => it.type === 'punctuation' && it.suggestions.length === 1;
const plural = (n, word) => `${n} ${word}${n > 1 ? 's' : ''}`;

function fixAll() {
  const n = applyBatch((it) => isSureFix(it) || isSureTypo(it));
  const left = state.issues.filter((it) => it.type !== 'style').length;
  state.status.textContent = `${plural(n, 'corrigée')}, ${plural(left, 'laissée')} à vérifier.${state.ready ? '' : ' Orthographe non vérifiée : dictionnaire indisponible.'}`;
}

function fixStyle() {
  const n = applyBatch((it) => it.type === 'style' && it.auto && it.suggestions.length === 1);
  const left = state.issues.filter((it) => it.type === 'style').length;
  state.status.textContent = `${plural(n, 'amélioration')} de style appliquée${n > 1 ? 's' : ''}, ${plural(left, 'suggestion')} à examiner (répétitions, phrases longues, formulations vagues).`;
}

function undo() {
  if (state.undo === undefined) return;
  state.text.value = state.undo;
  resetUndo();
  analyze();
  state.status.textContent = 'Corrections annulées.';
}

export function mount(container) {
  container.innerHTML = TEMPLATE;
  const lang = (navigator.language || 'fr').toLowerCase().startsWith('en') ? 'en' : 'fr';
  state = {
    root: container, lang, issues: [], ignored: new Set(), pending: new Set(), cache: { fr: new Map(), en: new Map() },
    text: container.querySelector('[data-text]'), preview: container.querySelector('[data-preview]'), list: container.querySelector('[data-issues]'),
    status: container.querySelector('[data-status]'), abort: new AbortController(), timer: 0,
  };
  container.querySelector('[data-lang]').value = lang;
  const { signal } = state.abort;
  bindDropzone({ root: container, signal, setStatus: (msg) => { state.status.textContent = msg; } }, {
    id: 'file',
    onFiles: async (files) => {
      const [file] = await readTextFiles(files);
      if (!state || !file) return;
      state.text.value = file.text; resetUndo(); analyze();
    },
  });
  container.addEventListener('input', (e) => {
    if (!e.target.matches('[data-text]')) return;
    resetUndo(); // saisie manuelle : l'annulation restaurerait un texte périmé
    clearTimeout(state.timer);
    state.timer = setTimeout(analyze, 350);
  }, { signal });
  container.addEventListener('change', (e) => {
    if (!e.target.matches('[data-lang]')) return;
    state.lang = e.target.value; loadDictionary(); analyze();
  }, { signal });
  container.addEventListener('click', async (e) => {
    const t = e.target.closest('button, mark');
    if (!t) return;
    if (t.dataset.apply) applySuggestion(Number(t.dataset.apply), Number(t.dataset.sugg));
    else if (t.dataset.ignore) { const it = state.issues[Number(t.dataset.ignore)]; if (it) { state.ignored.add(it.key); analyze(); state.status.textContent = 'Signalement ignoré pour cette session.'; } }
    else if (t.dataset.issue) focusIssue(Number(t.dataset.issue));
    else if (t.dataset.action === 'sample') { state.text.value = SAMPLE[state.lang]; resetUndo(); analyze(); }
    else if (t.dataset.action === 'retry') loadDictionary();
    else if (t.dataset.action === 'fix-typo') fixTypography();
    else if (t.dataset.action === 'fix-spelling') fixMistakes();
    else if (t.dataset.action === 'undo') undo();
    else if (t.dataset.action === 'fix-all') fixAll();
    else if (t.dataset.action === 'fix-style') fixStyle();
    else if (t.dataset.action === 'copy') {
      state.status.textContent = (await copyToClipboard(state.text.value)) ? 'Texte corrigé copié.' : 'Copie impossible dans ce navigateur.';
    }
  }, { signal });
  container.addEventListener('keydown', (e) => {
    const mark = e.target.closest?.('mark[data-issue]');
    if (mark && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); focusIssue(Number(mark.dataset.issue)); }
  }, { signal });
  loadDictionary();
  analyze();
}

export function unmount() {
  if (!state) return;
  clearTimeout(state.timer);
  state.abort.abort();
  state.worker?.terminate();
  state.root.innerHTML = '';
  state = null;
}
