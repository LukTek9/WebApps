/**
 * lut.js — Lecture des LUT 3D (.cube, .3dl), ajustement polynomial, (dé)sérialisation compacte.
 * Table : Float32Array de N³ × 3 valeurs, rouge variant le plus vite, valeurs 0..1.
 *
 * L'API d'effet n'offre aucune texture : une table écrite dans le shader (tableau constant) fait exploser
 * l'édition de liens Direct3D (ANGLE), jusqu'à perdre le contexte. La LUT est donc approchée par un polynôme
 * de degré 4 en (r, v, b) (35 coefficients par canal, moindres carrés sur toute la table) : shader minuscule.
 * shortcut: exact pour les LUT lisses (courbes, matrices, looks doux), approché pour les LUT à cassures nettes
 * (l'écart est mesuré et affiché) ; passer à une vraie LUT 33³ dès que le compositeur accepte une texture.
 */
/** Taille gardée dans le projet (données d'origine, pour un futur rendu exact par texture). */
export const MAX_SIZE = 17;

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
export function shrink({ size: n, data }) {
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
  return { name: (lut.title || fileName.replace(/\.[^.]+$/, '')).slice(0, 40), size: lut.size, data: lut.data };
}

export const DEGREE = 5;
/** Monômes x^i y^j z^k de degré ≤ DEGREE, en coordonnées centrées (2c − 1) ou (2√c − 1). */
export const MONOMIALS = [];
for (let d = 0; d <= DEGREE; d++) for (let i = d; i >= 0; i--) for (let j = d - i; j >= 0; j--) MONOMIALS.push([i, j, d - i - j]);

function basis(r, g, b, out, sqrt) {
  const p = [r, g, b].map((v) => { const x = 2 * (sqrt ? Math.sqrt(v) : v) - 1, a = [1]; for (let k = 1; k <= DEGREE; k++) a.push(a[k - 1] * x); return a; });
  MONOMIALS.forEach(([i, j, k], m) => { out[m] = p[0][i] * p[1][j] * p[2][k]; });
}

/**
 * Polynôme d'une table : { coef (monôme × 3), sqrt, rms, max } (écarts en 0..1). Deux espaces d'entrée sont essayés
 * (linéaire, et racine carrée qui suit mieux les courbes gamma/log) : le meilleur est gardé.
 */
export function fitLut(lut) {
  const a = fitIn(lut, false), b = fitIn(lut, true);
  return b.rms < a.rms ? b : a;
}
function fitIn({ size: n, data }, sqrt) {
  const M = MONOMIALS.length, ata = new Float64Array(M * M), atb = new Float64Array(M * 3), v = new Float64Array(M);
  const each = (fn) => {
    for (let b = 0; b < n; b++) for (let g = 0; g < n; g++) for (let r = 0; r < n; r++) {
      basis(r / (n - 1), g / (n - 1), b / (n - 1), v, sqrt);
      fn((r + n * (g + n * b)) * 3);
    }
  };
  each((o) => {
    for (let p = 0; p < M; p++) {
      const vp = v[p];
      for (let q = p; q < M; q++) ata[p * M + q] += vp * v[q];
      for (let c = 0; c < 3; c++) atb[p * 3 + c] += vp * data[o + c];
    }
  });
  for (let p = 0; p < M; p++) { ata[p * M + p] += 1e-9; for (let q = 0; q < p; q++) ata[p * M + q] = ata[q * M + p]; }
  // Élimination de Gauss avec pivot partiel, trois seconds membres à la fois.
  for (let col = 0; col < M; col++) {
    let piv = col;
    for (let r = col + 1; r < M; r++) if (Math.abs(ata[r * M + col]) > Math.abs(ata[piv * M + col])) piv = r;
    if (piv !== col) {
      for (let k = 0; k < M; k++) [ata[col * M + k], ata[piv * M + k]] = [ata[piv * M + k], ata[col * M + k]];
      for (let c = 0; c < 3; c++) [atb[col * 3 + c], atb[piv * 3 + c]] = [atb[piv * 3 + c], atb[col * 3 + c]];
    }
    const d = ata[col * M + col];
    for (let r = col + 1; r < M; r++) {
      const f = ata[r * M + col] / d;
      if (!f) continue;
      for (let k = col; k < M; k++) ata[r * M + k] -= f * ata[col * M + k];
      for (let c = 0; c < 3; c++) atb[r * 3 + c] -= f * atb[col * 3 + c];
    }
  }
  const coef = new Float64Array(M * 3);
  for (let r = M - 1; r >= 0; r--) for (let c = 0; c < 3; c++) {
    let s = atb[r * 3 + c];
    for (let k = r + 1; k < M; k++) s -= ata[r * M + k] * coef[k * 3 + c];
    coef[r * 3 + c] = s / ata[r * M + r];
  }
  const out = Array.from(coef, (x) => Number(x.toPrecision(7)));
  let se = 0, max = 0, cnt = 0;
  each((o) => {
    for (let c = 0; c < 3; c++) {
      let y = 0;
      for (let m = 0; m < M; m++) y += out[m * 3 + c] * v[m];
      const e = Math.abs(Math.min(1, Math.max(0, y)) - data[o + c]);
      se += e * e; max = Math.max(max, e); cnt++;
    }
  });
  return { coef: out, sqrt, rms: Math.sqrt(se / cnt), max };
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
