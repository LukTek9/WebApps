/**
 * fonts.js — Polices importées par l'utilisateur : fichier → FontFace (document.fonts) + copie IndexedDB
 * locale. Le projet ne garde que les noms (project.ext['transitions-titres'].fonts) : le fichier projet
 * exporté ne contient pas la police (repli sur la police par défaut ailleurs).
 */
import { FONT_OPTIONS } from './text.js';

const DB = 'webapps-ve-fonts';
const loaded = new Set();
export const isLoaded = (name) => loaded.has(name);

function db() {
  return new Promise((ok, ko) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore('fonts', { keyPath: 'name' });
    r.onsuccess = () => ok(r.result);
    r.onerror = () => ko(r.error);
  });
}
async function tx(mode, fn) {
  const d = await db();
  try {
    return await new Promise((ok, ko) => {
      const t = d.transaction('fonts', mode);
      const req = fn(t.objectStore('fonts'));
      t.oncomplete = () => ok(req?.result);
      t.onerror = () => ko(t.error);
    });
  } finally { d.close(); }
}

/** Nom de famille sûr tiré du nom de fichier. */
export const fontName = (file) => String(file.name || 'Police').replace(/\.(ttf|otf|woff2?)$/i, '').replace(/[^\p{L}\p{N} _-]/gu, '').trim().slice(0, 60) || 'Police';

async function install(name, data) {
  if (loaded.has(name)) return;
  const face = new FontFace(name, data);
  await face.load();
  document.fonts.add(face);
  loaded.add(name);
  if (!FONT_OPTIONS.some((o) => o.value === name)) FONT_OPTIONS.push({ value: name, label: `${name} (importée)` });
}

/** Importe un fichier de police ; renvoie le nom de famille. Lève une erreur lisible si illisible. */
export async function importFont(file) {
  const name = fontName(file);
  const data = await file.arrayBuffer();
  try { await install(name, data); } catch { throw new Error(`« ${file.name} » n’est pas une police lisible (TTF, OTF, WOFF, WOFF2).`); }
  await tx('readwrite', (s) => s.put({ name, data }));
  return name;
}

/** Recharge les polices d'un projet depuis IndexedDB ; renvoie le nombre de polices nouvellement installées. */
export async function restoreFonts(names = []) {
  let added = 0;
  for (const name of names) {
    if (loaded.has(name)) continue;
    const rec = await tx('readonly', (s) => s.get(name)).catch(() => null);
    if (!rec) continue;
    if (await install(name, rec.data).then(() => true, () => false)) added++;
  }
  return added;
}
