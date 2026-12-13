/**
 * persist.js — Sauvegarde automatique locale.
 *  - Projet (JSON) : IndexedDB, base « vedit », magasin « projects », clé « current ».
 *  - Médias (fichiers) : OPFS, dossier « vedit-media/<id> » ; repli IndexedDB (magasin « media ») si OPFS
 *    ou createWritable() manque (Safari).
 *  - Fichier projet : .json autonome qui référence les médias (nom, taille, date) sans les embarquer.
 */
import { normalizeProject } from '../core/project.js';

const DB = 'vedit';
const DIR = 'vedit-media';
let dbPromise = null;

function db() {
  dbPromise ||= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('projects');
      req.result.createObjectStore('media');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

async function tx(store, mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(store, mode);
    const req = fn(t.objectStore(store));
    t.oncomplete = () => resolve(req?.result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('Transaction annulée'));
  });
}

export const saveProject = (project) => tx('projects', 'readwrite', (s) => s.put(project, 'current'));
export const loadProject = () => tx('projects', 'readonly', (s) => s.get('current'));

async function mediaDir(create) {
  if (!navigator.storage?.getDirectory) return null;
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(DIR, { create });
}

/** Copie le fichier dans le stockage local ; renvoie 'opfs' | 'idb'. */
export async function storeMedia(id, file) {
  navigator.storage?.persist?.().catch(() => {});
  try {
    const dir = await mediaDir(true);
    const fh = await dir.getFileHandle(id, { create: true });
    if (typeof fh.createWritable !== 'function') throw new Error('createWritable indisponible');
    const w = await fh.createWritable();
    await w.write(file);
    await w.close();
    return 'opfs';
  } catch (err) {
    if (err?.name === 'QuotaExceededError') throw new Error('Stockage du navigateur plein : média non sauvegardé.');
    await tx('media', 'readwrite', (s) => s.put(file, id));
    return 'idb';
  }
}

/** Fichier d'un média sauvegardé (File) ou null. */
export async function readMedia(meta) {
  try {
    const dir = await mediaDir(false);
    const f = await (await dir.getFileHandle(meta.id)).getFile();
    return new File([f], meta.name, { type: meta.mime || f.type, lastModified: meta.lastModified || Date.now() });
  } catch { /* pas dans OPFS */ }
  const blob = await tx('media', 'readonly', (s) => s.get(meta.id)).catch(() => null);
  return blob ? new File([blob], meta.name, { type: meta.mime || blob.type }) : null;
}

export async function deleteMedia(id) {
  try { await (await mediaDir(false))?.removeEntry(id); } catch { /* absent */ }
  await tx('media', 'readwrite', (s) => s.delete(id)).catch(() => {});
}

/** Supprime les médias stockés (et leurs copies légères « <id>.proxy ») qui ne sont plus référencés par le projet. */
export async function pruneMedia(keepIds) {
  const keep = new Set(keepIds.flatMap((id) => [id, `${id}.proxy`]));
  try {
    const dir = await mediaDir(false);
    for await (const name of dir.keys()) if (!keep.has(name)) await dir.removeEntry(name).catch(() => {});
  } catch { /* pas d'OPFS */ }
  const keys = await tx('media', 'readonly', (s) => s.getAllKeys()).catch(() => []);
  for (const k of keys || []) if (!keep.has(k)) await tx('media', 'readwrite', (s) => s.delete(k)).catch(() => {});
}

export const projectToBlob = (project) => new Blob([JSON.stringify(project, null, 1)], { type: 'application/json' });

export async function projectFromFile(file) {
  let raw;
  try { raw = JSON.parse(await file.text()); } catch { throw new Error('Fichier projet illisible (JSON invalide).'); }
  return normalizeProject(raw);
}
