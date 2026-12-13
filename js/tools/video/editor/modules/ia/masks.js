/**
 * masks.js — Détourage par un VRAI masque par image : le masque du modèle (une image par image du projet) est gardé
 * hors du projet (trop gros pour le JSON) et rendu par le moteur comme texture de masque (api.mask) :
 *  - mémoire de la page, puis stockage privé du navigateur (OPFS, dossier « vedit-ia-masks », compressé gzip) ;
 *  - le projet ne garde que la référence : clip.ext.ia.seg = { id, n } et le masque `ia.sujet` dans clip.masks
 *    (fond transparent) ou dans fx.masks de l'effet caché `ia.fond` (fond coloré ou assombri).
 * Masque introuvable (projet ouvert ailleurs, stockage vidé) : le clip reste entier (rien n'est effacé à tort).
 */
const DIR = 'vedit-ia-masks';
const store = new Map();          // id → Promise<{ w, h, times: Float64Array (s, temps média), frames: Uint8Array } | null>
const FULL = { data: new Uint8Array([255]), width: 1, height: 1 };

async function dir(create) {
  const root = await navigator.storage?.getDirectory?.();
  return root ? root.getDirectoryHandle(DIR, { create }) : null;
}

/** Garde un masque (mémoire + OPFS). seg = { w, h, times: number[], frames: Uint8Array (n·w·h) }. */
export async function saveSeg(id, seg) {
  const s = { w: seg.w, h: seg.h, times: Float64Array.from(seg.times), frames: seg.frames };
  store.set(id, Promise.resolve(s));
  try {
    const head = new TextEncoder().encode(JSON.stringify({ v: 1, w: s.w, h: s.h, times: [...s.times] }));
    const gz = await new Response(new Blob([s.frames]).stream().pipeThrough(new CompressionStream('gzip'))).blob();
    const fh = await (await dir(true)).getFileHandle(id, { create: true });
    const out = await fh.createWritable();
    await out.write(new Blob([new Uint32Array([head.length]), head, gz]));
    await out.close();
    return true;
  } catch {
    // shortcut: sans OPFS (ou createWritable, Safari), le masque ne vit que le temps de la page ; repli IndexedDB si besoin.
    return false;
  }
}

/** Masque par son id (mémoire, sinon relu du stockage) ou null. */
export function loadSeg(id) {
  if (!store.has(id)) {
    store.set(id, (async () => {
      try {
        const file = await (await (await dir(false)).getFileHandle(id)).getFile();
        const n = new Uint32Array(await file.slice(0, 4).arrayBuffer())[0];
        const head = JSON.parse(new TextDecoder().decode(await file.slice(4, 4 + n).arrayBuffer()));
        const frames = new Uint8Array(await new Response(file.slice(4 + n).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
        return { w: head.w, h: head.h, times: Float64Array.from(head.times), frames };
      } catch { return null; }
    })());
  }
  return store.get(id);
}

const descs = new Map();          // clipId → descripteur réutilisé (une seule texture par clip, `version` à chaque image)

/** Texture du masque au temps local `time` du clip (image la plus proche en temps média). */
export async function segTexture({ clip, time }) {
  const ref = clip?.ext?.ia?.seg;
  const seg = ref?.id ? await loadSeg(ref.id) : null;
  if (!seg || !seg.times.length) return FULL;
  const m = clip.in + time * clip.speed, t = seg.times;
  let lo = 0, hi = t.length - 1;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (t[mid] < m) lo = mid + 1; else hi = mid; }
  const k = lo > 0 && m - t[lo - 1] < t[lo] - m ? lo - 1 : lo;
  let d = descs.get(clip.id);
  if (!d || d.seg !== seg) { d = { width: seg.w, height: seg.h, version: 0, seg, k: -1 }; descs.set(clip.id, d); }
  if (d.k !== k) {
    const n = seg.w * seg.h;
    Object.assign(d, { data: seg.frames.subarray(k * n, (k + 1) * n), k, version: d.version + 1 });
  }
  if (descs.size > 64) descs.delete(descs.keys().next().value);
  return d;
}

/** Couverture du masque 0..1 (pour les tests et l'inspection) : valeur au point (u, v depuis le haut) de l'image k. */
export async function segAt(id, k, u, v) {
  const s = await loadSeg(id);
  if (!s) return null;
  const x = Math.min(s.w - 1, Math.floor(u * s.w)), y = Math.min(s.h - 1, Math.floor(v * s.h));
  return s.frames[k * s.w * s.h + y * s.w + x] / 255;
}

export const SEG_GLSL = 'float mask(vec2 uv) { float a = texture(u_seg, uv).r; return smoothstep(u_seuil - u_douceur, u_seuil + u_douceur, a); }';
