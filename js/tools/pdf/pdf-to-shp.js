/**
 * pdf-to-shp.js — Outil « PDF vers SHP » (Shapefile, 100 % client).
 * Contrat : export mount(container, ctx) / unmount().
 * Extraction : celle de « PDF vers DXF » (extractPage). Un Shapefile ne mélange pas les types :
 * un jeu .shp/.shx/.dbf/.cpg (+ .prj si CRS connu) par type — lignes (PolyLine), polygones
 * (formes fermées), points (tracés ponctuels et textes, attribut TEXTE) —, le tout dans un ZIP.
 * Coordonnées : GeoPDF lu (/VP /Measure GPTS/LPTS + WKT/EPSG, à défaut /LGIDict /CTM) ;
 * sinon millimètres sur papier, origine en bas à gauche, sans .prj.
 */
import { bindDropzone, createDropzone, createSecurityUI, showError } from '../shared/security-tool-ui.js';
import { loadScriptLib } from '../shared/dom-to-pdf.js';
import { ZipWriter } from '../video/editor/export/formats.js';
import { extractPage, fmtSize, nextFrame, PDFJS_LIB, PDFJS_WORKER, previewSvg } from './pdf-to-dxf.js';

const MM = 25.4 / 72;
const DOT = 0.05; // mm : un tracé plus petit que ça devient un point
const DEG = 'PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]]';
const GEOGCS = {
  4326: `GEOGCS["GCS_WGS_1984",DATUM["D_WGS_1984",SPHEROID["WGS_1984",6378137.0,298.257223563]],${DEG}`,
  4258: `GEOGCS["GCS_ETRS_1989",DATUM["D_ETRS_1989",SPHEROID["GRS_1980",6378137.0,298.257222101]],${DEG}`,
  4269: `GEOGCS["GCS_North_American_1983",DATUM["D_North_American_1983",SPHEROID["GRS_1980",6378137.0,298.257222101]],${DEG}`,
};
const EMPTY_PREVIEW = '<div class="doc2pdf-empty">L\'aperçu du dessin apparaîtra après conversion</div>';
const NOTE = 'Pour plans et cartes vectoriels. Un Shapefile (.shp, .shx, .dbf) par type de géométrie — lignes, polygones (formes fermées), points, les textes étant des points avec leur contenu dans l\'attribut TEXTE — et par catégorie : calque du PDF s\'il en a, sinon couleur, épaisseur (arrondie à la plume ISO) et tirets ; au-delà de 40 catégories par type, le reste va dans « autres ». Attributs : CALQUE, COULEUR, EPAISSEUR (mm), TIRETS. Un GeoPDF (géoréférencement /VP, /Measure, /LGIDict) est projeté en coordonnées réelles avec un fichier .prj ; sinon les coordonnées sont en millimètres sur le papier (origine en bas à gauche), sans .prj, à caler dans votre SIG. Les trous des polygones et les images ne sont pas repris. Un PDF scanné est refusé.';

let state = null;

/* ---------- Géoréférencement GeoPDF ---------- */

const nums = (s) => (String(s ?? '').match(/[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g) || []).map(Number);

/** Décompresse un flux Flate ; garde ce qui a été lu si le flux est tronqué ou suivi d'octets parasites. */
async function inflate(bytes) {
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate')).getReader();
  const chunks = [];
  try { for (;;) { const { done, value } = await reader.read(); if (done) break; chunks.push(value); } } catch (_) { /* fin de flux imparfaite */ }
  return new TextDecoder('latin1').decode(await new Blob(chunks).arrayBuffer());
}

/** Texte où chercher le géoréférencement : fichier brut + flux d'objets (ObjStm) décompressés. */
async function geoText(bytes) {
  const raw = new TextDecoder('latin1').decode(bytes); // 1 octet = 1 caractère : indices = offsets
  const parts = [raw];
  // shortcut: seuls les flux d'objets Flate sont ouverts (dictionnaires des PDF ≥ 1.5) ; ajouter les autres filtres si un GeoPDF y échappe
  for (const m of raw.matchAll(/\/Type\s*\/ObjStm/g)) {
    const objStart = raw.lastIndexOf(' obj', m.index);
    const kw = raw.indexOf('stream', m.index);
    if (kw < 0 || !/FlateDecode/.test(raw.slice(objStart, kw))) continue;
    let start = kw + 6;
    if (raw[start] === '\r') start++;
    if (raw[start] === '\n') start++;
    const len = raw.slice(objStart, kw).match(/\/Length\s+(\d+)(?!\s+\d+\s+R)/);
    const end = len ? start + Number(len[1]) : raw.indexOf('endstream', start);
    if (end > start) parts.push(await inflate(bytes.subarray(start, end)));
  }
  return parts.join('\n');
}

/** Correspondance `re` (globale) la plus proche de `at`, à ±span caractères. */
function near(text, re, at, span = 2000) {
  const from = Math.max(0, at - span);
  let best = null, dist = Infinity;
  for (const m of text.slice(from, at + span).matchAll(re)) {
    const d = Math.abs(from + m.index - at);
    if (d < dist) { dist = d; best = m; }
  }
  return best;
}

/** GEOGCS d'un WKT (celui d'un PROJCS : les GPTS sont en latitude/longitude de ce système). */
function geogcsOf(wkt) {
  const i = wkt.indexOf('GEOGCS[');
  if (i < 0) return null;
  let depth = 0;
  for (let k = i + 6; k < wkt.length; k++) {
    if (wkt[k] === '[') depth++;
    else if (wkt[k] === ']' && --depth === 0) return wkt.slice(i, k + 1);
  }
  return null;
}

/**
 * Géoréférencements trouvés, dans l'ordre du fichier :
 * { kind: 'gpts', lpts, gpts, bbox, prj, crs } ou { kind: 'ctm', ctm }.
 */
export function parseGeo(text) {
  const out = [];
  for (const m of text.matchAll(/\/GPTS\s*\[([^\]]*)\]/g)) {
    const g = nums(m[1]);
    const l = nums(near(text, /\/LPTS\s*\[([^\]]*)\]/g, m.index)?.[1]);
    const n = Math.min(g.length, l.length) >> 1;
    if (n < 3) continue;
    const bb = nums(near(text, /\/BBox\s*\[([^\]]*)\]/g, m.index)?.[1]);
    const wkt = near(text, /\/WKT\s*\(((?:\\.|[^\\)])*)\)/g, m.index)?.[1]?.replace(/\\(.)/g, '$1');
    const epsg = Number(near(text, /\/EPSG\s+(\d+)/g, m.index)?.[1]) || 0;
    const geog = wkt ? geogcsOf(wkt) : null;
    const prj = geog || GEOGCS[epsg] || GEOGCS[4326];
    const crs = geog ? (geog.match(/GEOGCS\["([^"]*)"/)?.[1] || 'WKT du PDF') : GEOGCS[epsg] ? `EPSG:${epsg}` : 'WGS 84 supposé';
    const lpts = [], gpts = [];
    for (let i = 0; i < n; i++) { lpts.push([l[2 * i], l[2 * i + 1]]); gpts.push([g[2 * i + 1], g[2 * i]]); } // GPTS : latitude, longitude
    out.push({ kind: 'gpts', lpts, gpts, bbox: bb.length === 4 ? bb : null, prj, crs });
  }
  if (out.length) return out;
  for (const m of text.matchAll(/\/LGIDict/g)) {
    const ctm = nums(text.slice(m.index, m.index + 3000).match(/\/CTM\s*\[([^\]]*)\]/)?.[1]);
    if (ctm.length === 6) out.push({ kind: 'ctm', ctm });
  }
  return out;
}

/** Affine (moindres carrés) src → dst ; null si points alignés. Renvoie (x, y) → [X, Y]. */
export function fitAffine(src, dst) {
  const n = src.length;
  const mean = (a, k) => a.reduce((s, p) => s + p[k], 0) / n;
  const sx = mean(src, 0), sy = mean(src, 1), dx = mean(dst, 0), dy = mean(dst, 1);
  let xx = 0, xy = 0, yy = 0, xX = 0, yX = 0, xY = 0, yY = 0;
  for (let i = 0; i < n; i++) {
    const x = src[i][0] - sx, y = src[i][1] - sy, X = dst[i][0] - dx, Y = dst[i][1] - dy;
    xx += x * x; xy += x * y; yy += y * y; xX += x * X; yX += y * X; xY += x * Y; yY += y * Y;
  }
  const det = xx * yy - xy * xy;
  if (!(Math.abs(det) > 1e-9 * (xx * yy || 1))) return null;
  const a = (xX * yy - yX * xy) / det, b = (yX * xx - xX * xy) / det;
  const c = (xY * yy - yY * xy) / det, d = (yY * xx - xY * xy) / det;
  return (x, y) => [dx + a * (x - sx) + b * (y - sy), dy + c * (x - sx) + d * (y - sy)];
}

/** Géoréférencement d'une page → { T: (xmm, ymm) → [X, Y], prj, crs } ou null. */
function pageGeo(geo, page) {
  if (!geo || page.rotate % 360) return null; // shortcut: pages pivotées non géoréférencées, gérer /Rotate si besoin
  const [vx, vy] = page.view;
  const toPt = (x, y) => [vx + x / MM, vy + y / MM];
  if (geo.kind === 'ctm') {
    const [a, b, c, d, e, f] = geo.ctm;
    return { T: (x, y) => { const [px, py] = toPt(x, y); return [a * px + c * py + e, b * px + d * py + f]; }, prj: null, crs: 'LGIDict, projection non lue' };
  }
  const [x0, y0, x1, y1] = geo.bbox || page.view;
  // shortcut: ajustement affine sur les points de calage, exact pour un plan local, approché pour une carte à très petite échelle
  const f = fitAffine(geo.lpts.map(([u, v]) => [x0 + u * (x1 - x0), y0 + v * (y1 - y0)]), geo.gpts);
  return f && { T: (x, y) => f(...toPt(x, y)), prj: geo.prj, crs: geo.crs };
}

/* ---------- Géométries ---------- */

const hex = (c) => (c ? `#${c.map((v) => v.toString(16).padStart(2, '0')).join('')}` : '');
const PENS = [0.05, 0.09, 0.13, 0.18, 0.25, 0.35, 0.5, 0.7, 1, 1.4, 2]; // plumes ISO : épaisseurs proches regroupées
const pen = (mm) => PENS.reduce((a, b) => (Math.abs(b - mm) < Math.abs(a - mm) ? b : a));
const NAMED = [['noir', [0, 0, 0]], ['gris', [128, 128, 128]], ['blanc', [255, 255, 255]], ['rouge', [220, 30, 30]], ['orange', [255, 140, 0]],
  ['jaune', [240, 220, 0]], ['vert', [30, 160, 50]], ['cyan', [0, 190, 220]], ['bleu', [30, 60, 220]], ['violet', [130, 50, 190]],
  ['magenta', [230, 0, 200]], ['marron', [140, 80, 30]]];
/** « rouge-ff0000 » : nom lisible + hex, pour que deux nuances ne se confondent pas. */
const colorName = (c) => {
  if (!c) return 'aucune';
  let best = NAMED[0][0], d = Infinity;
  for (const [n, [r, g, b]] of NAMED) { const e = (r - c[0]) ** 2 + (g - c[1]) ** 2 + (b - c[2]) ** 2; if (e < d) { d = e; best = n; } }
  return `${best}-${hex(c).slice(1)}`;
};
/** Motif de tirets → plein, tirets, pointilles ou mixte (trait d'axe). */
export function dashKind(dash, lw) {
  if (!dash || !dash.some((d) => d > 0)) return 'plein';
  const on = dash.filter((_, i) => i % 2 === 0), dot = Math.max(lw * 1.5, 0.3);
  const small = on.filter((d) => d <= dot).length;
  return small === on.length ? 'pointilles' : small ? 'mixte' : 'tirets';
}
const fmtMm = (mm) => `${pen(mm)}mm`;

/**
 * Pages → { lines, polys, points } ; chaque forme a ses attributs et sa catégorie `cat` :
 * le calque OCG du PDF s'il existe, sinon son style (couleur, épaisseur, tirets).
 * place(i) : transformation (xmm, ymm) → [X, Y] de la page i ; layerName : id OCG → nom.
 */
function collect(pages, place, layerName = {}, pageNo = (i) => i + 1) {
  const lines = [], polys = [], points = [];
  const calque = (id) => (id ? layerName[id] || id : '');
  pages.forEach((p, i) => {
    const T = place(i), PAGE = pageNo(i);
    for (const path of p.paths) {
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const [x, y] of path.pts) { if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y; }
      const CALQUE = calque(path.layer);
      if (maxX - minX < DOT && maxY - minY < DOT) {
        const c = path.fill || path.stroke;
        points.push({ pts: [T(path.pts[0][0], path.pts[0][1])], cat: CALQUE || colorName(c), attrs: { PAGE, CALQUE, TYPE: 'POINT', TEXTE: '', COULEUR: hex(c) } });
        continue;
      }
      const TIRETS = path.stroke ? dashKind(path.dash, path.lw) : '';
      const pts = path.pts.map(([x, y]) => T(x, y));
      if (path.closed && pts.length >= 3) {
        let area = 0;
        for (let k = 0, j = pts.length - 1; k < pts.length; j = k++) area += (pts[j][0] - pts[k][0]) * (pts[j][1] + pts[k][1]);
        if (area !== 0) {
          if (area > 0) pts.reverse(); // area > 0 = sens trigonométrique ; anneau extérieur ESRI : sens horaire
          const [fx, fy] = pts[0], [lx, ly] = pts[pts.length - 1];
          if (fx !== lx || fy !== ly) pts.push([fx, fy]);
          const style = path.fill ? `rempli_${colorName(path.fill)}` : `contour_${colorName(path.stroke)}_${fmtMm(path.lw)}_${TIRETS}`;
          polys.push({ pts, cat: CALQUE || style, attrs: { PAGE, CALQUE, COULEUR: hex(path.fill || path.stroke), CONTOUR: hex(path.stroke), EPAISSEUR: path.lw, TIRETS } });
          continue;
        }
      }
      lines.push({ pts, cat: CALQUE || `${colorName(path.stroke || path.fill)}_${fmtMm(path.lw)}_${TIRETS || 'plein'}`, attrs: { PAGE, CALQUE, COULEUR: hex(path.stroke || path.fill), EPAISSEUR: path.lw, TIRETS: TIRETS || 'plein' } });
    }
    for (const t of p.texts) {
      const CALQUE = calque(t.layer);
      points.push({ pts: [T(t.x, t.y)], cat: CALQUE || `textes_${colorName(t.color)}`, attrs: { PAGE, CALQUE, TYPE: 'TEXTE', TEXTE: t.str, COULEUR: hex(t.color), HAUTEUR: t.h, ANGLE: t.rot } });
    }
  });
  return { lines, polys, points };
}

/* ---------- Écriture Shapefile (ESRI, 1998) ---------- */

/** Enregistrements → { shp, shx } (Uint8Array). type 1 = Point, 3 = PolyLine, 5 = Polygon ; une partie par forme. */
export function writeShp(type, recs) {
  const content = (r) => (type === 1 ? 20 : 48 + 16 * r.pts.length);
  let size = 100;
  for (const r of recs) size += 8 + content(r);
  const shp = new DataView(new ArrayBuffer(size)), shx = new DataView(new ArrayBuffer(100 + 8 * recs.length));
  const box = (pts) => {
    let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
    for (const [x, y] of pts) { if (x < a) a = x; if (x > c) c = x; if (y < b) b = y; if (y > d) d = y; }
    return [a, b, c, d];
  };
  const all = [Infinity, Infinity, -Infinity, -Infinity];
  for (const r of recs) { const [a, b, c, d] = box(r.pts); all[0] = Math.min(all[0], a); all[1] = Math.min(all[1], b); all[2] = Math.max(all[2], c); all[3] = Math.max(all[3], d); }
  for (const [dv, bytes] of [[shp, size], [shx, 100 + 8 * recs.length]]) {
    dv.setInt32(0, 9994); dv.setInt32(24, bytes / 2); dv.setInt32(28, 1000, true); dv.setInt32(32, type, true);
    all.forEach((v, k) => dv.setFloat64(36 + 8 * k, v, true)); // Z et M restent à 0
  }
  let o = 100;
  recs.forEach((r, i) => {
    const len = content(r);
    shx.setInt32(100 + 8 * i, o / 2); shx.setInt32(104 + 8 * i, len / 2);
    shp.setInt32(o, i + 1); shp.setInt32(o + 4, len / 2);
    const c = o + 8;
    shp.setInt32(c, type, true);
    if (type === 1) { shp.setFloat64(c + 4, r.pts[0][0], true); shp.setFloat64(c + 12, r.pts[0][1], true); }
    else {
      box(r.pts).forEach((v, k) => shp.setFloat64(c + 4 + 8 * k, v, true));
      shp.setInt32(c + 36, 1, true); shp.setInt32(c + 40, r.pts.length, true); shp.setInt32(c + 44, 0, true);
      for (let k = 0; k < r.pts.length; k++) { shp.setFloat64(c + 48 + 16 * k, r.pts[k][0], true); shp.setFloat64(c + 56 + 16 * k, r.pts[k][1], true); }
    }
    o += 8 + len;
  });
  return { shp: new Uint8Array(shp.buffer), shx: new Uint8Array(shx.buffer) };
}

/** dBase III : fields = [[nom, 'C'|'N', longueur (max pour 'C'), décimales]], texte en UTF-8 (.cpg). */
export function writeDbf(fields, rows) {
  const enc = new TextEncoder();
  const clean = (v) => enc.encode(String(v ?? '').replace(/[\u0000-\u001F]/g, ' '));
  // Champ texte à la largeur du plus long contenu : évite des Mo d'espaces (TEXTE vide sur les tracés).
  fields = fields.map(([name, type, len, dec]) => {
    if (type !== 'C') return [name, type, len, dec];
    let w = 1;
    for (const r of rows) w = Math.max(w, clean(r[name]).length);
    return [name, type, Math.min(len, w), dec];
  });
  const recLen = 1 + fields.reduce((n, f) => n + f[2], 0), headLen = 33 + 32 * fields.length;
  const buf = new Uint8Array(headLen + recLen * rows.length + 1).fill(0x20, headLen);
  const dv = new DataView(buf.buffer), now = new Date();
  buf.set([3, now.getFullYear() - 1900, now.getMonth() + 1, now.getDate()]);
  dv.setUint32(4, rows.length, true); dv.setUint16(8, headLen, true); dv.setUint16(10, recLen, true);
  fields.forEach(([name, type, len, dec], i) => {
    buf.set(enc.encode(name), 32 + 32 * i);
    buf[43 + 32 * i] = type.charCodeAt(0); buf[48 + 32 * i] = len; buf[49 + 32 * i] = dec;
  });
  buf[headLen - 1] = 0x0d;
  let o = headLen;
  for (const row of rows) {
    o++; // drapeau « non supprimé » : espace
    for (const [name, type, len, dec] of fields) {
      const v = row[name];
      let bytes;
      if (type === 'N') {
        const s = Number.isFinite(v) ? v.toFixed(dec) : '';
        bytes = enc.encode(s.length <= len ? s.padStart(len) : '');
      } else {
        bytes = clean(v);
        if (bytes.length > len) { let n = len; while (n > 0 && (bytes[n] & 0xc0) === 0x80) n--; bytes = bytes.subarray(0, n); }
      }
      buf.set(bytes, o);
      o += len;
    }
  }
  buf[o] = 0x1a;
  return buf;
}

const CALQUE_F = ['CALQUE', 'C', 80, 0];
const LAYERS = [
  ['lines', 'lignes', 3, [['PAGE', 'N', 4, 0], CALQUE_F, ['COULEUR', 'C', 7, 0], ['EPAISSEUR', 'N', 10, 3], ['TIRETS', 'C', 10, 0]]],
  ['polys', 'polygones', 5, [['PAGE', 'N', 4, 0], CALQUE_F, ['COULEUR', 'C', 7, 0], ['CONTOUR', 'C', 7, 0], ['EPAISSEUR', 'N', 10, 3], ['TIRETS', 'C', 10, 0]]],
  ['points', 'points', 1, [['PAGE', 'N', 4, 0], CALQUE_F, ['TYPE', 'C', 5, 0], ['TEXTE', 'C', 254, 0], ['COULEUR', 'C', 7, 0], ['HAUTEUR', 'N', 10, 3], ['ANGLE', 'N', 10, 3]]],
];
const MAX_CATS = 40; // par type : au-delà, les catégories les moins fournies vont dans « autres »
/** Nom de fichier sûr partout (sans accents ni caractères spéciaux). */
const safe = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9.,-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'sans-nom';

/** Regroupe par catégorie (plafonnée) → [[nom, enregistrements]], les plus fournies d'abord. */
export function groupByCat(recs, max = MAX_CATS) {
  const by = new Map();
  for (const r of recs) { const k = r.cat || 'autres'; if (!by.has(k)) by.set(k, []); by.get(k).push(r); }
  const sorted = [...by.entries()].sort((a, b) => b[1].length - a[1].length);
  if (sorted.length > max) {
    const rest = [];
    for (const [, list] of sorted.splice(max - 1)) for (const r of list) rest.push(r);
    const autres = sorted.find(([k]) => k === 'autres');
    if (autres) for (const r of rest) autres[1].push(r); else sorted.push(['autres', rest]);
  }
  return sorted;
}

/** Géométries → { files: { nom: Uint8Array|string }, cats } : un jeu de fichiers par type et par catégorie. */
export function buildShapefiles(geom, prefix, prj) {
  const files = {};
  let cats = 0;
  for (const [key, suffix, type, fields] of LAYERS) {
    const used = new Set();
    for (const [cat, recs] of groupByCat(geom[key])) {
      let name = `${prefix}_${suffix}_${safe(cat)}`;
      for (let n = 2; used.has(name.toLowerCase()); n++) name = `${prefix}_${suffix}_${safe(cat)}-${n}`;
      used.add(name.toLowerCase());
      const { shp, shx } = writeShp(type, recs);
      files[`${name}.shp`] = shp;
      files[`${name}.shx`] = shx;
      files[`${name}.dbf`] = writeDbf(fields, recs.map((r) => r.attrs));
      files[`${name}.cpg`] = 'UTF-8';
      if (prj) files[`${name}.prj`] = prj;
      cats++;
    }
  }
  return { files, cats };
}

/* ---------- Outil ---------- */

export function mount(container, ctx) {
  const ui = createSecurityUI(container, {
    content: `
      <div class="doc2pdf">
        ${createDropzone({ id: 'pdf', title: 'Glissez-déposez un PDF vectoriel ici', hint: 'ou cliquez pour parcourir · plan, carte, GeoPDF', accept: '.pdf,application/pdf', label: 'Importer un PDF' })}
        <div class="doc2pdf-file" data-role="file" hidden>
          <i data-lucide="file-text"></i>
          <div class="doc2pdf-file-info">
            <span class="doc2pdf-file-name" data-role="name"></span>
            <span class="doc2pdf-file-sub" data-role="sub"></span>
          </div>
          <button type="button" class="btn-remove-file" data-role="clear"><i data-lucide="trash-2"></i> Retirer</button>
        </div>
        <div class="img2pdf-options">
          <label>Fichiers produits
            <select data-role="split">
              <option value="one">Un seul jeu de Shapefiles pour toutes les pages</option>
              <option value="pages">Un jeu de Shapefiles par page</option>
            </select>
          </label>
        </div>
        <button type="button" class="btn-primary doc2pdf-convert" data-role="convert" disabled>
          <i data-lucide="download"></i><span>Convertir et télécharger le .zip (Shapefile)</span>
        </button>
        <div class="doc2pdf-preview" data-role="preview">${EMPTY_PREVIEW}</div>
        <p class="doc2pdf-note status-muted">${NOTE}</p>
      </div>`,
  });

  state = { ui, file: null, busy: false, mounted: true, doc: null };
  const $ = (r) => ui.query(`[data-role="${r}"]`);
  const fileBox = $('file'), convertBtn = $('convert'), clearBtn = $('clear'), preview = $('preview');
  let dz = null;

  const render = () => {
    const has = Boolean(state.file);
    fileBox.hidden = !has;
    if (has) {
      $('name').textContent = state.file.name;
      $('sub').textContent = fmtSize(state.file.size);
    }
    convertBtn.disabled = !has || state.busy;
    clearBtn.disabled = state.busy;
    $('split').disabled = state.busy;
    dz?.setDisabled(state.busy);
  };
  const reset = () => { ui.setStatus(''); preview.innerHTML = EMPTY_PREVIEW; };

  dz = bindDropzone(ui, { id: 'pdf', multiple: false, onFiles: ([file]) => { state.file = file; reset(); render(); } });
  clearBtn.addEventListener('click', () => { state.file = null; reset(); render(); }, { signal: ui.signal });

  convertBtn.addEventListener('click', async () => {
    if (state.busy || !state.file) return;
    state.busy = true;
    render();
    reset();
    const label = convertBtn.querySelector('span');
    const original = label.textContent;
    const file = state.file;
    let doc = null;
    try {
      label.textContent = 'Chargement du moteur PDF…';
      const pdfjs = await loadScriptLib(PDFJS_LIB);
      if (!state?.mounted) return;
      pdfjs.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;

      label.textContent = 'Lecture du PDF…';
      const bytes = new Uint8Array(await file.arrayBuffer());
      const geos = parseGeo(await geoText(bytes)); // avant pdf.js, qui détache le tampon
      try {
        doc = await pdfjs.getDocument({ data: bytes, isOffscreenCanvasSupported: false }).promise;
      } catch (e) {
        if (e?.name === 'PasswordException') throw new Error('PDF protégé par mot de passe : retirez-le d\'abord avec « Suppresseur de mots de passe PDF ».');
        throw e;
      }
      state.doc = doc;

      const pages = [];
      for (let i = 1; i <= doc.numPages; i++) {
        label.textContent = `Analyse de la page ${i}/${doc.numPages}…`;
        const page = await doc.getPage(i);
        pages.push(await extractPage(pdfjs, page));
        page.cleanup();
        if (!state?.mounted) return;
        await nextFrame();
      }
      if (!pages.some((p) => p.paths.length || p.texts.length)) {
        const images = pages.reduce((n, p) => n + p.images, 0);
        ui.setStatus(images
          ? 'Aucune géométrie vectorielle : ce PDF semble scanné (pages en images). Aucun fichier créé. Utilisez un PDF exporté depuis un logiciel de CAO, de SIG ou de dessin.'
          : 'Aucune géométrie vectorielle trouvée dans ce PDF. Aucun fichier créé.', 'error');
        return;
      }

      // Une page reçoit un géoréférencement si le fichier en a un par page, ou si le PDF n'a qu'une page.
      // shortcut: plusieurs pages et un nombre de /VP différent = page non identifiable, lire /VP page par page si besoin
      const geoOf = pages.map((p, i) => pageGeo(geos.length === pages.length ? geos[i] : pages.length === 1 ? geos[0] : null, p));

      // Calques OCG : id → nom, pour nommer les catégories.
      const layerName = {};
      try { for (const [id, g] of Object.entries((await doc.getOptionalContentConfig())?.getGroups() || {})) layerName[id] = g?.name || id; } catch (_) { /* PDF sans calques */ }

      label.textContent = 'Écriture des Shapefiles…';
      const base = (file.name.replace(/\.pdf$/i, '') || 'dessin').replace(/[\\/:*?"<>|]/g, '_');
      const perPage = $('split').value === 'pages' && pages.length > 1;
      const zip = new ZipWriter();
      const counts = { lignes: 0, polygones: 0, points: 0, textes: 0, cats: 0 };
      const add = async (geom, prefix, prj) => {
        counts.lignes += geom.lines.length; counts.polygones += geom.polys.length;
        for (const p of geom.points) counts[p.attrs.TYPE === 'TEXTE' ? 'textes' : 'points']++;
        const { files, cats } = buildShapefiles(geom, prefix, prj);
        counts.cats += cats;
        for (const [name, data] of Object.entries(files)) await zip.add(name, new Blob([data]), true);
      };
      let geoNote;
      if (perPage) {
        for (let i = 0; i < pages.length; i++) {
          const g = geoOf[i];
          await add(collect([pages[i]], () => g ? g.T : (x, y) => [x, y], layerName, () => i + 1), `${base}-page-${i + 1}`, g?.prj);
        }
        const n = geoOf.filter(Boolean).length;
        geoNote = n ? `${n}/${pages.length} page${n > 1 ? 's' : ''} géoréférencée${n > 1 ? 's' : ''} (${geoOf.find(Boolean).crs})` : null;
      } else if (geoOf.every(Boolean)) {
        await add(collect(pages, (i) => geoOf[i].T, layerName), base, geoOf[0].prj);
        geoNote = `géoréférencé (${geoOf[0].crs})`;
      } else {
        // Pages côte à côte comme dans le DXF, pour qu'elles ne se superposent pas.
        let x0 = 0;
        const offs = pages.map((p) => { const off = x0; x0 += p.w + Math.max(10, p.w * 0.05); return off; });
        await add(collect(pages, (i) => (x, y) => [x + offs[i], y], layerName), base, null);
        geoNote = geoOf.some(Boolean) ? 'géoréférencement ignoré : toutes les pages ne l\'ont pas, choisissez « un jeu par page »' : null;
      }
      const blob = zip.finish();
      if (!state?.mounted) return;
      const outName = `${base}${perPage ? '-pages' : ''}-shp.zip`;
      ui.download(blob, outName, 'application/zip');

      preview.innerHTML = `<div class="doc2pdf-grid pdf2dxf-grid">${pages.map((p, i) => `
        <figure class="doc2pdf-page">${previewSvg(p)}<figcaption>Page ${i + 1}${geoOf[i] ? ' · géoréférencée' : ''}</figcaption></figure>`).join('')}</div>`;
      const coords = geoNote && !/ignoré/.test(geoNote)
        ? `Coordonnées réelles : ${geoNote}${geoOf.some((g) => g && !g.prj) ? ', sans .prj (projection non lue)' : ', .prj inclus'}.`
        : `Aucun géoréférencement exploitable${geoNote ? ` (${geoNote})` : ''} : coordonnées en millimètres sur le papier, origine en bas à gauche, sans .prj.`;
      ui.setStatus(`${outName} : ${counts.lignes} lignes, ${counts.polygones} polygones, ${counts.points} points, ${counts.textes} textes, en ${counts.cats} jeux de Shapefiles${Object.keys(layerName).length ? ' (par calque du PDF)' : ' (par couleur, épaisseur et tirets)'} · ${fmtSize(blob.size)}. ${coords}`, 'success');
      ctx?.toast?.('Shapefiles générés.');
    } catch (err) {
      showError(ui, err instanceof Error ? new Error(`Erreur : ${err.message}`) : err, 'Conversion impossible.');
    } finally {
      try { await doc?.destroy(); } catch (_) { /* déjà libéré */ }
      if (state) state.doc = null;
      if (state?.mounted) {
        label.textContent = original;
        state.busy = false;
        render();
      }
    }
  }, { signal: ui.signal });

  render();
  try { window.lucide?.createIcons({ root: container }); } catch (_) { /* icônes optionnelles */ }
}

export function unmount() {
  if (!state) return;
  state.mounted = false;
  try { state.doc?.destroy(); } catch (_) { /* déjà libéré */ }
  state.ui.destroy();
  state = null;
}
