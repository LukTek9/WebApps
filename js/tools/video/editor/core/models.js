/**
 * models.js — Point d'extension IA : modèles téléchargés à la demande, après confirmation explicite
 * de l'utilisateur (nom + taille affichés), puis gardés dans le Cache Storage du navigateur.
 * Usage dans un module : const bytes = await editor.models.ensure('mon-module.whisper-tiny');
 */
import { fmtBytes, abortError } from './util.js';

const CACHE = 'vedit-models-v1';

export async function isModelCached(def) {
  return !!(await (await caches.open(CACHE)).match(def.url));
}

/** Renvoie le contenu du modèle (ArrayBuffer). Rejette avec AbortError si l'utilisateur refuse. */
export async function ensureModel(editor, id, { onProgress } = {}) {
  const def = editor.registry.models.get(id);
  if (!def) throw new Error(`Modèle inconnu : ${id}`);
  const cache = await caches.open(CACHE);
  const hit = await cache.match(def.url);
  if (hit) return hit.arrayBuffer();
  const ok = await editor.ui.confirm({
    title: `Télécharger « ${def.name} » ?`,
    body: `Taille : ${fmtBytes(def.size)}. Téléchargé une seule fois, puis gardé dans ce navigateur.`,
    ok: 'Télécharger',
  });
  if (!ok) throw abortError();
  const res = await fetch(def.url);
  if (!res.ok || !res.body) throw new Error(`Téléchargement impossible (${res.status}).`);
  const total = Number(res.headers.get('content-length')) || def.size;
  const reader = res.body.getReader();
  const parts = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    got += value.length;
    onProgress?.(Math.min(1, got / total));
    editor.emit('model-progress', { id, progress: got / total });
  }
  const blob = new Blob(parts);
  await cache.put(def.url, new Response(blob, { headers: { 'content-type': res.headers.get('content-type') || 'application/octet-stream' } }));
  return blob.arrayBuffer();
}
