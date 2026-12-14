/**
 * lut.js — Lecture des LUT 3D (.cube, .3dl), rééchantillonnage, (dé)sérialisation compacte.
 * Table : Float32Array de N³ × 3 valeurs, rouge variant le plus vite (ordre des .cube).
 *
 * Rendu exact : la table devient une texture 3D flottante 16 bits du compositeur (interpolation trilinéaire).
 * Elle est gardée dans le projet en demi-flottants (base64), c.-à-d. exactement ce que reçoit le GPU.
 * Les tailles des fichiers (17, 33, 65…) sont conservées ; au-delà de MAX_SIZE, la table est rééchantillonnée.
 */
/** Plus grande table gardée (65³ : 1,6 Mo de données, 2,2 Mo dans le projet). */
export const MAX_SIZE = 65;

/** .cube : LUT_3D_SIZE N, puis N³ lignes « r g b » (rouge le plus rapide). */
function parseCube(text) {
  let size = 0, title = '';
  const vals = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const [k, ...rest] = line.split(/\s+/);
    if (k === 'TITLE') title = rest.join(' ').replace(/^"|"$/g, '');
    else if (k === 'LUT_3D_SIZE') size = parseInt(rest[0], 10);
    else if (k === 'LUT_1D_SIZE') throw new Error('Les LUT 1D ne sont pas prises en charge (LUT 3D attendue).');
    else if (/^[A-Z_]+$/.test(k)) continue; // DOMAIN_MIN, DOMAIN_MAX…
    else if (rest.length >= 2) vals.push(+k, +rest[0], +rest[1]);
  }
  if (!(size >= 2 && size <= 256)) throw new Error('Fichier .cube : LUT_3D_SIZE manquant ou invalide.');
  return { size, title, data: Float32Array.from(vals) };
}

/** .3dl : ligne de repères optionnelle, puis N³ lignes d'entiers (bleu le plus rapide), profondeur déduite du maximum. */
function parse3dl(text) {
  const rows = [];
  for (const raw of text.split(/\r?\n/)) {
    const nums = raw.trim().split(/\s+/);
    if (nums.length === 3 && nums.every((n) => /^-?\d+(\.\d+)?$/.test(n))) rows.push(nums.map(Number));
  }
  const size = Math.round(Math.cbrt(rows.length));
  if (size < 2 || size ** 3 !== rows.length) throw new Error('Fichier .3dl : nombre de lignes incohérent.');
  const max = Math.max(...rows.flat());
  const depth = max > 1023 ? 4095 : max > 255 ? 1023 : 255;
  const data = new Float32Array(rows.length * 3);
  // Le .3dl varie en bleu le plus vite : on le réordonne en rouge le plus vite.
  for (let r = 0; r < size; r++) for (let g = 0; g < size; g++) for (let b = 0; b < size; b++) {
    const src = rows[(r * size + g) * size + b], dst = (r + size * (g + size * b)) * 3;
    data[dst] = src[0] / depth; data[dst + 1] = src[1] / depth; data[dst + 2] = src[2] / depth;
  }
  return { size, title: '', data };
}

/** Réduit à N nœuds par interpolation trilinéaire (exact quand les nœuds coïncident : 129 → 65). */
export function shrink({ size: n, data }, N = MAX_SIZE) {
  if (n <= N) return { size: n, data };
  const out = new Float32Array(N ** 3 * 3);
  const at = (r, g, b, c) => data[(r + n * (g + n * b)) * 3 + c];
  for (let b = 0; b < N; b++) for (let g = 0; g < N; g++) for (let r = 0; r < N; r++) {
    const p = [r, g, b].map((v) => (v / (N - 1)) * (n - 1));
    const i = p.map((v) => Math.min(Math.floor(v), n - 2)), f = p.map((v, k) => v - i[k]);
    for (let c = 0; c < 3; c++) {
      let acc = 0;
      for (let k = 0; k < 8; k++) {
        const dr = k & 1, dg = (k >> 1) & 1, db = (k >> 2) & 1;
        const w = (dr ? f[0] : 1 - f[0]) * (dg ? f[1] : 1 - f[1]) * (db ? f[2] : 1 - f[2]);
        if (w) acc += w * at(i[0] + dr, i[1] + dg, i[2] + db, c);
      }
      out[(r + N * (g + N * b)) * 3 + c] = acc;
    }
  }
  return { size: N, data: out };
}

/** Texte d'une LUT → { name, size, data: Float32Array }. `fileName` décide du format. */
export function parseLut(text, fileName = 'lut.cube') {
  const is3dl = /\.3dl$/i.test(fileName);
  const lut = is3dl ? parse3dl(text) : parseCube(text);
  if (lut.data.length !== lut.size ** 3 * 3 || lut.data.some((v) => !Number.isFinite(v))) throw new Error('LUT illisible : valeurs manquantes ou invalides.');
  return { name: (lut.title || fileName.replace(/\.[^.]+$/, '')).slice(0, 40), size: lut.size, data: lut.data };
}

const f32 = new Float32Array(1), u32 = new Uint32Array(f32.buffer);
/** Flottant → demi-flottant IEEE 754 (arrondi au plus proche pair, borné à ±65504). */
export function toHalf(v) {
  f32[0] = Math.max(-65504, Math.min(65504, v));
  const x = u32[0], sign = (x >>> 16) & 0x8000, e = ((x >>> 23) & 0xff) - 112, m = x & 0x7fffff;
  let h, r;
  if (e <= 0) {
    if (e < -10) return sign;
    const mm = (m | 0x800000) >>> (1 - e);
    h = sign | (mm >>> 13); r = mm & 0x1fff;
  } else { h = sign | (e << 10) | (m >>> 13); r = m & 0x1fff; }
  return h + (r > 0x1000 || (r === 0x1000 && (h & 1)) ? 1 : 0);
}
export function fromHalf(h) {
  const e = (h >> 10) & 0x1f, m = h & 0x3ff, v = e === 0 ? m * 2 ** -24 : (1 + m / 1024) * 2 ** (e - 15);
  return h & 0x8000 ? -v : v;
}

/** Table → base64 de demi-flottants (petit-boutiste) ; l'inverse restitue un Float32Array. */
export function packF16(data) {
  const u8 = new Uint8Array(data.length * 2);
  for (let i = 0; i < data.length; i++) { const h = toHalf(data[i]); u8[2 * i] = h & 0xff; u8[2 * i + 1] = h >> 8; }
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(s);
}
export function unpackF16(b64) {
  const s = atob(b64), out = new Float32Array(s.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = fromHalf(s.charCodeAt(2 * i) | (s.charCodeAt(2 * i + 1) << 8));
  return out;
}

/** Ancien format (version 1 du module : 8 bits par valeur, base64), lu pour la migration. */
export function unpackLut(b64) {
  const s = atob(b64), out = new Float32Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) / 255;
  return out;
}

/** Table d'une LUT du projet : format actuel `f16`, ou ancien `data` 8 bits. */
export const lutTable = (l) => (l.f16 ? unpackF16(l.f16) : unpackLut(l.data));

/** Empreinte courte (FNV-1a) des données : même LUT importée deux fois = même effet. */
export function lutHash(b64) {
  let h = 0x811c9dc5;
  for (let i = 0; i < b64.length; i++) { h ^= b64.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, '0');
}
