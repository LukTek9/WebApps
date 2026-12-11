/**
 * text-check-utils.js — Briques communes des analyseurs de texte
 * (vérificateur d'orthographe, détecteur de plagiat, détecteur de texte IA).
 */
export { escapeHtml } from '../shared/security-tool-ui.js';

export const STOP = {
  fr: new Set("a à afin ai aie alors au aucun aussi autre aux avec avoir avons bon car ce ceci cela ces cet cette ceux chaque ci comme comment d dans de des du donc dont elle elles en encore est et été être eu fait faire il ils je l la le les leur leurs lui m ma mais me même mes moi mon n ne ni nos notre nous on ont ou où par pas peu peut plus pour qu quand que quel quelle qui s sa sans se ses si son sont sous sur t ta te tes toi ton tous tout toute très tu un une vos votre vous y c j".split(' ')),
  en: new Set("a about after all also am an and any are as at be been but by can could did do does for from had has have he her him his how i if in into is it its just me more my no not of on one or our out she so some than that the their them then there these they this those to too up us was we were what when which who will with would you your".split(' ')),
};

/** Mots avec position. Apostrophes et traits d'union internes inclus (« l'arbre », « peut-être »). */
export function wordTokens(text) {
  return [...text.matchAll(/\p{L}[\p{L}\p{M}]*(?:['’-]\p{L}[\p{L}\p{M}]*)*/gu)].map((m) => ({ word: m[0], start: m.index, end: m.index + m[0].length }));
}

/** Minuscules sans accents, apostrophe droite. */
export const fold = (word) => word.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/’/g, "'");

/** Phrases avec position : coupure après . ! ? … suivis d'un blanc, ou sur une ligne vide / un retour à la ligne. */
export function sentences(text) {
  const out = [];
  const re = /[^.!?…\n]+(?:[.!?…]+["»”)\]]*|(?=\n)|$)/g;
  for (const m of text.matchAll(re)) {
    const raw = m[0];
    const lead = raw.length - raw.trimStart().length;
    const body = raw.trim();
    if (!body || !/\p{L}/u.test(body)) continue;
    const start = m.index + lead;
    out.push({ start, end: start + body.length, text: body, words: wordTokens(body).length });
  }
  return out;
}

/** Langue dominante (fr / en) d'après les mots vides. */
export function detectLang(text) {
  let fr = 0, en = 0;
  for (const { word } of wordTokens(text.slice(0, 20000))) {
    const w = fold(word);
    if (STOP.fr.has(w)) fr++;
    if (STOP.en.has(w)) en++;
  }
  return en > fr ? 'en' : 'fr';
}

export const clamp01 = (n) => Math.max(0, Math.min(1, n));

/** Copie avec repli execCommand (HTTP, file://, Safari). */
export async function copyToClipboard(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* repli */ }
  const field = Object.assign(document.createElement('textarea'), { value: text });
  field.setAttribute('readonly', '');
  field.style.cssText = 'position:fixed;top:0;left:-9999px;opacity:0';
  document.body.append(field);
  field.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  field.remove();
  return ok;
}

/** Lit des fichiers .txt / .md ; renvoie [{ name, text }] (fichiers illisibles ignorés). */
export async function readTextFiles(files) {
  const out = [];
  for (const file of files) {
    try { out.push({ name: file.name, text: await file.text() }); } catch { /* ignoré */ }
  }
  return out;
}
