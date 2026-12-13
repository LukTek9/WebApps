/**
 * lut.js — Lecture des LUT 3D (.cube, .3dl), réduction à 7³ au plus, (dé)sérialisation compacte.
 * Table : Float32Array de N³ × 3 valeurs, rouge variant le plus vite, valeurs 0..1.
 */
// shortcut: table écrite dans le shader (l'API d'effet n'a pas de texture) ; au-delà de 7³ l'édition de liens
// Direct3D (ANGLE) prend des secondes. Passer à 33³ dès que le compositeur accepte une texture LUT.
export const MAX_SIZE = 7;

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

/** Réduit à MAX_SIZE par interpolation trilinéaire (exact pour 33, 65… car les nœuds coïncident). */
function shrink({ size: n, data }) {
  if (n <= MAX_SIZE) return { size: n, data };
  const N = MAX_SIZE, out = new Float32Array(N ** 3 * 3);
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
  const small = shrink(lut);
  return { name: (lut.title || fileName.replace(/\.[^.]+$/, '')).slice(0, 40), size: small.size, data: small.data };
}

/** Table → texte base64 (8 bits par valeur) pour project.ext ; l'inverse restitue 0..1. */
export function packLut(data) {
  let s = '';
  for (let i = 0; i < data.length; i++) s += String.fromCharCode(Math.round(Math.min(1, Math.max(0, data[i])) * 255));
  return btoa(s);
}
export function unpackLut(b64) {
  const s = atob(b64), out = new Float32Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) / 255;
  return out;
}

/** Empreinte courte (FNV-1a) des données : même LUT importée deux fois = même effet. */
export function lutHash(b64) {
  let h = 0x811c9dc5;
  for (let i = 0; i < b64.length; i++) { h ^= b64.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, '0');
}
