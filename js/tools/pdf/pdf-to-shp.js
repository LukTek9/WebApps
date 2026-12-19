/**
 * pdf-to-shp.js — Outil « PDF vers SHP » (Shapefile, 100 % client).
 * Contrat : export mount(container, ctx) / unmount().
 * Extraction : celle de « PDF vers DXF » (extractPage). Un Shapefile par type de géométrie, toutes
 * catégories confondues : points.shp (tracés ponctuels, textes), multipoints.shp (plusieurs points
 * peints d'un seul ordre), polylignes.shp, polygones.shp (formes fermées) ; chacun avec .shx, .dbf,
 * .cpg (+ .prj si CRS connu), le tout dans un ZIP ; un type absent ne produit aucun fichier.
 * La catégorie de légende (calque OCG, sinon style) est un attribut : categorie.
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
const NOTE = 'Pour plans et cartes vectoriels. Un seul Shapefile (.shp, .shx, .dbf, .cpg) par type de géométrie, toutes catégories confondues : points.shp (points et textes), multipoints.shp (plusieurs points dessinés d\'un seul trait), polylignes.shp, polygones.shp (formes fermées) ; un type absent du PDF ne crée aucun fichier. Attributs : id_obj (identifiant unique), categorie (calque du PDF, sinon style : à utiliser pour une symbologie catégorisée), calque_src (nom exact du calque), couleur, epaisseur (mm), texte_lbl (texte), plus page, tirets, contour, hauteur et angle selon le type. Option barbules : un trait de moins de 5 mm qui touche la ligne d\'un autre calque (barbule de talus, hachure) prend la categorie de cette ligne, si la majorité des traits courts de son calque y sont accrochés ; calque_src garde le calque d\'origine. Un GeoPDF (géoréférencement /VP, /Measure, /LGIDict) est projeté en coordonnées réelles avec un fichier .prj ; sinon les coordonnées sont en millimètres sur le papier (origine en bas à gauche), sans .prj, à caler dans votre SIG. Les trous des polygones et les images ne sont pas repris. Un PDF scanné est refusé.';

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
/** Motif de tirets → plein, tirets, pointilles ou mixte (trait d'axe). */
export function dashKind(dash, lw) {
  if (!dash || !dash.some((d) => d > 0)) return 'plein';
  const on = dash.filter((_, i) => i % 2 === 0), dot = Math.max(lw * 1.5, 0.3);
  const small = on.filter((d) => d <= dot).length;
  return small === on.length ? 'pointilles' : small ? 'mixte' : 'tirets';
}

const TICK = 5; // mm papier : un trait de 2 points plus court peut être une barbule (talus : barbules courtes ~2 mm, longues ~3,5 mm)
const TOUCH = 0.1; // mm : tolérance de contact avec la ligne porteuse
const pathLen = (pts) => { let s = 0; for (let k = 1; k < pts.length; k++) s += Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]); return s; };
const segDist = (p, a, b) => {
  const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
  const t = l2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2)) : 0;
  return Math.hypot(a[0] + t * dx - p[0], a[1] + t * dy - p[1]);
};

/**
 * Barbules (talus, hachures accrochées à une ligne) : trait de 2 points ≤ TICK dont une extrémité touche (≤ TOUCH)
 * une ligne plus longue d'un autre calque et dont l'autre s'en écarte (≥ moitié du trait : pas un tiret posé sur la ligne). Cas sûrs seulement : pour chaque calque de barbules, seul le calque
 * porteur élu par la majorité de ses traits courts (chacun vote pour la ligne la plus proche, puis la plus longue)
 * est retenu ; une grille, un cadre ou une autre ligne touchés par hasard restent minoritaires et ne reçoivent rien.
 * Renvoie { target: Map(index du tracé → id du calque porteur), orphans } (orphelins : traits courts d'un calque
 * rattaché qui ne touchent pas le porteur).
 */
export function attachTicks(paths) {
  const lens = paths.map((p) => pathLen(p.pts));
  const isTick = (p, i) => p.pts.length === 2 && !p.closed && lens[i] <= TICK && lens[i] >= DOT;
  // Grille 1 mm des segments porteurs : chaque segment est parcouru par pas de 0,5 mm (pas de boîte englobante :
  // une longue diagonale couvrirait des milliers de cases) ; la requête lit la case et ses 8 voisines.
  const grid = new Map();
  const key = (i, j) => i * 1e6 + j;
  paths.forEach((p, idx) => {
    if (!p.layer || lens[idx] <= TICK) return;
    for (let k = 1; k < p.pts.length; k++) {
      const a = p.pts[k - 1], b = p.pts[k], n = Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 0.5);
      let last = NaN;
      for (let s = 0; s <= n; s++) {
        const c = key(Math.floor(a[0] + ((b[0] - a[0]) * s) / (n || 1)), Math.floor(a[1] + ((b[1] - a[1]) * s) / (n || 1)));
        if (c === last) continue;
        last = c;
        let cell = grid.get(c);
        if (!cell) grid.set(c, (cell = []));
        cell.push(idx, k);
      }
    }
  });
  // Contacts de chaque trait court : par ligne porteuse proche, distance de chaque extrémité ; une ligne est
  // touchée si une extrémité y est (≤ TOUCH) et l'autre s'en écarte. Choix : la plus proche, puis la plus longue.
  const ticks = [];
  paths.forEach((p, idx) => {
    if (!isTick(p, idx)) return;
    const near = new Map(); // index du tracé porteur → [distance extrémité 0, distance extrémité 1]
    p.pts.forEach((e, end) => {
      const ci = Math.floor(e[0]), cj = Math.floor(e[1]);
      for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) {
        const cell = grid.get(key(ci + di, cj + dj));
        if (!cell) continue;
        for (let m = 0; m < cell.length; m += 2) {
          const qi = cell[m], q = paths[qi];
          if (q.layer === p.layer) continue;
          if (!near.has(qi)) near.set(qi, [Infinity, Infinity]);
          const d = near.get(qi);
          d[end] = Math.min(d[end], segDist(e, q.pts[cell[m + 1] - 1], q.pts[cell[m + 1]])); // segments hors des cases voisines : à plus de 1 mm
        }
      }
    });
    const touched = new Set();
    let best = null, bestD = Infinity, bestL = -1;
    for (const [qi, [d0, d1]] of near) {
      const d = Math.min(d0, d1), far = Math.max(d0, d1);
      if (d > TOUCH || far < lens[idx] / 2) continue;
      touched.add(paths[qi].layer);
      if (d < bestD - 1e-9 || (Math.abs(d - bestD) <= 1e-9 && lens[qi] > bestL)) { bestD = d; bestL = lens[qi]; best = paths[qi].layer; }
    }
    ticks.push({ idx, src: p.layer || '', touched, best });
  });
  // Élection du porteur par calque source : majorité absolue de ses traits courts, et au moins 5.
  const votes = new Map();
  for (const t of ticks) {
    if (!votes.has(t.src)) votes.set(t.src, { n: 0, by: new Map() });
    const v = votes.get(t.src);
    v.n++;
    if (t.best) v.by.set(t.best, (v.by.get(t.best) || 0) + 1);
  }
  const winner = new Map();
  for (const [src, v] of votes) {
    let top = null, cnt = 0;
    for (const [l, c] of v.by) if (c > cnt) { cnt = c; top = l; }
    if (top && cnt >= 5 && cnt * 2 > v.n) winner.set(src, top);
  }
  const target = new Map();
  let orphans = 0;
  for (const t of ticks) {
    const w = winner.get(t.src);
    if (!w) continue;
    if (t.touched.has(w)) target.set(t.idx, w); else orphans++;
  }
  return { target, orphans };
}

/**
 * Pages → { points, multipoints, lines, polys, attached, orphans } ; attributs de chaque forme : id_obj (unique),
 * categorie (calque OCG du PDF, sinon style), calque_src (nom exact du calque ou ''), couleur, epaisseur, texte_lbl…
 * Une barbule rattachée (si attach) prend la categorie de sa ligne porteuse. Les tracés ponctuels peints par un même
 * ordre (op) forment un MultiPoint. place(i) : transformation (xmm, ymm) → [X, Y] de la page i ; layerName : id OCG → nom.
 */
export function collect(pages, place, { layerName = {}, pageNo = (i) => i + 1, attach = false } = {}) {
  const lines = [], polys = [], points = [], multipoints = [];
  let attached = 0, orphans = 0;
  const calque = (id) => (id ? layerName[id] || id : '');
  const cat = (id, style) => calque(id).trim().replace(/\s+/g, ' ') || style;
  pages.forEach((p, i) => {
    const T = place(i), page = pageNo(i);
    const ticks = attach ? attachTicks(p.paths) : { target: new Map(), orphans: 0 };
    attached += ticks.target.size; orphans += ticks.orphans;
    const dots = new Map(); // ordre de peinture → points
    p.paths.forEach((path, idx) => {
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const [x, y] of path.pts) { if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y; }
      const calque_src = calque(path.layer);
      if (maxX - minX < DOT && maxY - minY < DOT) {
        const couleur = hex(path.fill || path.stroke), k = path.op ?? `#${idx}`;
        if (!dots.has(k)) dots.set(k, { pts: [], attrs: { categorie: cat(path.layer, `point ${couleur}`), calque_src, couleur, page } });
        dots.get(k).pts.push(T(path.pts[0][0], path.pts[0][1]));
        return;
      }
      const tirets = path.stroke ? dashKind(path.dash, path.lw) : '';
      const pts = path.pts.map(([x, y]) => T(x, y));
      if (path.closed && pts.length >= 3) {
        let area = 0;
        for (let k = 0, j = pts.length - 1; k < pts.length; j = k++) area += (pts[j][0] - pts[k][0]) * (pts[j][1] + pts[k][1]);
        if (area !== 0) {
          if (area > 0) pts.reverse(); // area > 0 = sens trigonométrique ; anneau extérieur ESRI : sens horaire
          const [fx, fy] = pts[0], [lx, ly] = pts[pts.length - 1];
          if (fx !== lx || fy !== ly) pts.push([fx, fy]);
          const couleur = hex(path.fill || path.stroke);
          polys.push({ pts, attrs: { categorie: cat(path.layer, `surface ${couleur}`), calque_src, couleur, epaisseur: path.lw || undefined, page, contour: hex(path.stroke), tirets } });
          return;
        }
      }
      const couleur = hex(path.stroke || path.fill);
      const categorie = ticks.target.has(idx) ? cat(ticks.target.get(idx)) : cat(path.layer, `trait ${couleur} ${path.lw.toFixed(2)} mm ${tirets || 'plein'}`);
      lines.push({ pts, attrs: { categorie, calque_src, couleur, epaisseur: path.lw, page, tirets: tirets || 'plein' } });
    });
    for (const d of dots.values()) (d.pts.length > 1 ? multipoints : points).push(d);
    for (const t of p.texts) {
      points.push({ pts: [T(t.x, t.y)], attrs: { categorie: cat(t.layer, 'texte'), calque_src: calque(t.layer), couleur: hex(t.color), texte_lbl: t.str, page, hauteur: t.h, angle: t.rot } });
    }
  });
  let id = 0;
  for (const list of [points, multipoints, lines, polys]) for (const r of list) r.attrs.id_obj = ++id;
  return { points, multipoints, lines, polys, attached, orphans };
}

/* ---------- Écriture Shapefile (ESRI, 1998) ---------- */

/** Enregistrements → { shp, shx } (Uint8Array). type 1 = Point, 3 = PolyLine, 5 = Polygon, 8 = MultiPoint ; une partie par forme. */
export function writeShp(type, recs) {
  const content = (r) => (type === 1 ? 20 : type === 8 ? 40 + 16 * r.pts.length : 48 + 16 * r.pts.length);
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
    else if (type === 8) {
      box(r.pts).forEach((v, k) => shp.setFloat64(c + 4 + 8 * k, v, true));
      shp.setInt32(c + 36, r.pts.length, true);
      for (let k = 0; k < r.pts.length; k++) { shp.setFloat64(c + 40 + 16 * k, r.pts[k][0], true); shp.setFloat64(c + 48 + 16 * k, r.pts[k][1], true); }
    } else {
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

// Champs communs aux 4 couches (noms ≤ 10 caractères, limite dBase), puis champs propres au type.
const BASE_F = [['id_obj', 'N', 10, 0], ['categorie', 'C', 254, 0], ['calque_src', 'C', 254, 0], ['couleur', 'C', 7, 0], ['epaisseur', 'N', 10, 3], ['texte_lbl', 'C', 254, 0], ['page', 'N', 4, 0]];
const LAYERS = [
  ['points', 'points', 1, [...BASE_F, ['hauteur', 'N', 10, 3], ['angle', 'N', 10, 3]]],
  ['multipoints', 'multipoints', 8, BASE_F],
  ['lines', 'polylignes', 3, [...BASE_F, ['tirets', 'C', 10, 0]]],
  ['polys', 'polygones', 5, [...BASE_F, ['contour', 'C', 7, 0], ['tirets', 'C', 10, 0]]],
];

/** Géométries → { nom: Uint8Array|string } : un jeu .shp/.shx/.dbf/.cpg (+ .prj) par type présent, aucun fichier vide. */
export function buildShapefiles(geom, prj) {
  const files = {};
  for (const [key, name, type, fields] of LAYERS) {
    const recs = geom[key];
    if (!recs.length) continue;
    const { shp, shx } = writeShp(type, recs);
    files[`${name}.shp`] = shp;
    files[`${name}.shx`] = shx;
    files[`${name}.dbf`] = writeDbf(fields, recs.map((r) => r.attrs));
    files[`${name}.cpg`] = 'UTF-8';
    if (prj) files[`${name}.prj`] = prj;
  }
  return files;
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
          <label class="pdfprot-check"><input type="checkbox" data-role="attach" checked /> Classer les barbules (talus, hachures) dans la catégorie de leur ligne</label>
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
    $('attach').disabled = state.busy;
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
      const attach = $('attach').checked;
      let geom, prj = null, geoNote = null;
      if (geoOf.every(Boolean)) {
        geom = collect(pages, (i) => geoOf[i].T, { layerName, attach });
        prj = geoOf[0].prj;
        geoNote = `géoréférencé (${geoOf[0].crs})`;
      } else {
        // Pages côte à côte comme dans le DXF, pour qu'elles ne se superposent pas.
        // shortcut: PDF multipage dont seules certaines pages sont géoréférencées = coordonnées papier, extraire les pages d'abord si besoin
        let x0 = 0;
        const offs = pages.map((p) => { const off = x0; x0 += p.w + Math.max(10, p.w * 0.05); return off; });
        geom = collect(pages, (i) => (x, y) => [x + offs[i], y], { layerName, attach });
        if (geoOf.some(Boolean)) geoNote = 'géoréférencement ignoré : toutes les pages ne l\'ont pas, extrayez les pages géoréférencées dans un PDF à part';
      }
      const zip = new ZipWriter();
      for (const [name, data] of Object.entries(buildShapefiles(geom, prj))) await zip.add(name, new Blob([data]), true);
      const blob = zip.finish();
      if (!state?.mounted) return;
      const outName = `${base}-shp.zip`;
      ui.download(blob, outName, 'application/zip');

      preview.innerHTML = `<div class="doc2pdf-grid pdf2dxf-grid">${pages.map((p, i) => `
        <figure class="doc2pdf-page">${previewSvg(p)}<figcaption>Page ${i + 1}${geoOf[i] ? ' · géoréférencée' : ''}</figcaption></figure>`).join('')}</div>`;
      const coords = geoNote && !/ignoré/.test(geoNote)
        ? `Coordonnées réelles : ${geoNote}${geoOf.some((g) => g && !g.prj) ? ', sans .prj (projection non lue)' : ', .prj inclus'}.`
        : `Aucun géoréférencement exploitable${geoNote ? ` (${geoNote})` : ''} : coordonnées en millimètres sur le papier, origine en bas à gauche, sans .prj.`;
      const textes = geom.points.filter((p) => p.attrs.texte_lbl).length;
      const parts = [[geom.points.length - textes, 'points'], [textes, 'textes'], [geom.multipoints.length, 'multipoints'], [geom.lines.length, 'polylignes'], [geom.polys.length, 'polygones']].filter(([n]) => n).map(([n, l]) => `${n} ${l}`);
      const cats = new Set([...geom.points, ...geom.multipoints, ...geom.lines, ...geom.polys].map((r) => r.attrs.categorie)).size;
      ui.setStatus(`${outName} : ${parts.join(', ')}, un Shapefile par type de géométrie, ${cats} catégorie${cats > 1 ? 's' : ''}${Object.keys(layerName).length ? ' (calques du PDF)' : ' (PDF sans calques : par style)'}${geom.attached ? `, ${geom.attached} barbules classées avec leur ligne` : ''} · ${fmtSize(blob.size)}. ${coords}`, 'success');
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
