/**
 * util.js — Petits utilitaires partagés du Montage vidéo (sans dépendance).
 */
export const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
export const EPS = 1e-6;

let seq = 0;
/** Identifiant court, unique dans la session et entre sessions (horodatage + aléa). */
export const uid = (prefix = 'id') => `${prefix}_${Date.now().toString(36)}${(seq++).toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/** Émetteur d'événements minimal : on(type, fn) renvoie la fonction de désabonnement. */
export class Emitter {
  #map = new Map();
  on(type, fn) {
    if (!this.#map.has(type)) this.#map.set(type, new Set());
    this.#map.get(type).add(fn);
    return () => this.#map.get(type)?.delete(fn);
  }
  emit(type, payload) {
    for (const fn of [...(this.#map.get(type) || [])]) {
      try { fn(payload); } catch (err) { console.error(`[montage] écouteur « ${type} »`, err); }
    }
  }
}

/**
 * Constructeur DOM : h('button', { class: 'x', onclick: fn, 'aria-label': '…' }, 'texte', enfant…).
 * Les chaînes deviennent des nœuds texte (jamais d'innerHTML : pas d'injection).
 */
export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k in el && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}

/** Icône Lucide (remplacée par window.lucide.createIcons() après insertion). */
export const icon = (name) => h('i', { 'data-lucide': name, 'aria-hidden': 'true' });
export const refreshIcons = (root) => { try { window.lucide?.createIcons?.({ root }); } catch { /* lucide absent : libellés seuls */ } };

/** Secondes → « HH:MM:SS:II » (II = image dans la seconde). */
export function timecode(sec, fps) {
  const f = Math.max(0, Math.round((Number(sec) || 0) * fps));
  const ff = f % fps, s = Math.floor(f / fps);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(Math.floor(s / 3600))}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}:${p(ff)}`;
}

/** Secondes → « m:ss » ou « h:mm:ss » (affichage compact). */
export function shortTime(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const p = (n) => String(n).padStart(2, '0');
  return s >= 3600 ? `${Math.floor(s / 3600)}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}` : `${Math.floor(s / 60)}:${p(s % 60)}`;
}

export const fmtBytes = (b) => (b < 1048576 ? `${Math.max(1, Math.round(b / 1024))} Ko` : b < 1073741824 ? `${(b / 1048576).toFixed(1)} Mo` : `${(b / 1073741824).toFixed(2)} Go`);

export function debounce(fn, ms) {
  let t = 0;
  const d = (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
  d.flush = () => { clearTimeout(t); fn(); };
  d.cancel = () => clearTimeout(t);
  return d;
}

export const isAbort = (e) => e?.name === 'AbortError';
export const abortError = () => new DOMException('Annulé', 'AbortError');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Déclenche le téléchargement d'un Blob (l'URL est libérée après coup). */
export function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

export const safeName = (n) => String(n || 'montage').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim().slice(0, 100) || 'montage';
