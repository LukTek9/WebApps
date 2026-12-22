/**
 * pdf-to-shp.js — Outil « PDF vers SHP » (Shapefile, 100 % client).
 * Contrat : export mount(container, ctx) / unmount().
 * Extraction : celle de « PDF vers DXF » (extractPage). Un Shapefile par type de géométrie, toutes
 * catégories confondues : points.shp (tracés ponctuels, textes), multipoints.shp (plusieurs points
 * peints d'un seul ordre), polylignes.shp, polygones.shp (formes fermées) ; chacun avec .shx, .dbf,
 * .cpg (+ .prj si CRS connu), le tout dans un ZIP ; un type absent ne produit aucun fichier.
 * La catégorie de légende (calque OCG, sinon style) est un attribut : categorie.
 * L'analyse se fait dès l'import (aperçu zoomable, plan-viewer.js) ; la conversion la réutilise.
 * Coordonnées, au choix :
 * - calage par 3 repères cliqués sur l'aperçu, en Lambert-93 ou WGS 84 (plan-calage.js), une seule page exportée ;
 * - GeoPDF lu (/VP /Measure GPTS/LPTS + WKT/EPSG, à défaut /LGIDict /CTM) : l'utilisateur choisit entre les deux ;
 * - sans saisie ni GeoPDF : millimètres sur papier, origine en bas à gauche, sans .prj.
 */
import { bindDropzone, createDropzone, createSecurityUI, escapeHtml, showError } from '../shared/security-tool-ui.js';
import { loadScriptLib } from '../shared/dom-to-pdf.js';
import { formatNumber, parseNumber } from '../shared/calculation-utils.js';
import { ZipWriter } from '../video/editor/export/formats.js';
import { extractPage, fmtSize, nextFrame, PDFJS_LIB, PDFJS_WORKER } from './pdf-to-dxf.js';
import { checkCoord, fmt, GEOGCS, solveCalage, SYSTEMS } from './plan-calage.js';
import { createPlanViewer } from './plan-viewer.js';

const MM = 25.4 / 72;
const DOT = 0.05; // mm : un tracé plus petit que ça devient un point
const EMPTY_PREVIEW = '<div class="doc2pdf-empty">L\'aperçu du dessin apparaîtra dès l\'import</div>';
const NOTE = 'Pour plans et cartes vectoriels. Un seul Shapefile (.shp, .shx, .dbf, .cpg) par type de géométrie, toutes catégories confondues : points.shp (points et textes), multipoints.shp (plusieurs points dessinés d\'un seul trait), polylignes.shp, polygones.shp (formes fermées) ; un type absent du PDF ne crée aucun fichier. Attributs : id_obj (identifiant unique), categorie (calque du PDF, sinon style : à utiliser pour une symbologie catégorisée), calque_src (nom exact du calque), couleur, epaisseur (mm), texte_lbl (texte), plus page, tirets, contour, hauteur et angle selon le type. Option barbules : un trait de moins de 5 mm qui touche la ligne d\'un autre calque (barbule de talus, hachure) prend la categorie de cette ligne, si la majorité des traits courts de son calque y sont accrochés ; calque_src garde le calque d\'origine. Un GeoPDF (géoréférencement /VP, /Measure, /LGIDict) est projeté en coordonnées réelles avec un fichier .prj ; sinon, calez le plan : cliquez 3 repères sur l\'aperçu et saisissez leurs coordonnées en Lambert-93 ou WGS 84. Le plan est mis à l\'échelle et tourné sans être déformé ; épaisseur et hauteur des textes restent en mm papier. Sans calage, les coordonnées sont en millimètres sur le papier (origine en bas à gauche), sans .prj. Les trous des polygones et les images ne sont pas repris. Un PDF scanné est refusé.';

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

/** Double aire signée : > 0 = sens trigonométrique. */
const area2 = (pts) => {
  let a = 0;
  for (let k = 0, j = pts.length - 1; k < pts.length; j = k++) a += (pts[j][0] - pts[k][0]) * (pts[j][1] + pts[k][1]);
  return a;
};

/**
 * Pages → { points, multipoints, lines, polys, attached, orphans } ; attributs de chaque forme : id_obj (unique),
 * categorie (calque OCG du PDF, sinon style), calque_src (nom exact du calque ou ''), couleur, epaisseur, texte_lbl…
 * Une barbule rattachée (si attach) prend la categorie de sa ligne porteuse. Les tracés ponctuels peints par un même
 * ordre (op) forment un MultiPoint. place(i) : transformation (xmm, ymm) → [X, Y] de la page i ; turn : rotation
 * du plan (degrés, sens trigonométrique) à ajouter à l'angle des textes ; layerName : id OCG → nom.
 */
export function collect(pages, place, { layerName = {}, pageNo = (i) => i + 1, attach = false, turn = 0 } = {}) {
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
      // Aire nulle testée sur le papier : après rotation, l'arrondi donnerait une aire minuscule à une forme plate.
      if (path.closed && pts.length >= 3 && area2(path.pts) !== 0) {
        if (area2(pts) > 0) pts.reverse(); // anneau extérieur ESRI : sens horaire
        const [fx, fy] = pts[0], [lx, ly] = pts[pts.length - 1];
        if (fx !== lx || fy !== ly) pts.push([fx, fy]);
        const couleur = hex(path.fill || path.stroke);
        polys.push({ pts, attrs: { categorie: cat(path.layer, `surface ${couleur}`), calque_src, couleur, epaisseur: path.lw || undefined, page, contour: hex(path.stroke), tirets } });
        return;
      }
      const couleur = hex(path.stroke || path.fill);
      const categorie = ticks.target.has(idx) ? cat(ticks.target.get(idx)) : cat(path.layer, `trait ${couleur} ${path.lw.toFixed(2)} mm ${tirets || 'plein'}`);
      lines.push({ pts, attrs: { categorie, calque_src, couleur, epaisseur: path.lw, page, tirets: tirets || 'plein' } });
    });
    for (const d of dots.values()) (d.pts.length > 1 ? multipoints : points).push(d);
    for (const t of p.texts) {
      points.push({ pts: [T(t.x, t.y)], attrs: { categorie: cat(t.layer, 'texte'), calque_src: calque(t.layer), couleur: hex(t.color), texte_lbl: t.str, page, hauteur: t.h, angle: turn ? ((t.rot + turn + 540) % 360 + 360) % 360 - 180 : t.rot } });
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

const CONVERT = 'Convertir et télécharger le .zip (Shapefile)';
const blankCalage = () => ({ marks: [null, null, null], text: [['', ''], ['', ''], ['', '']], scale: '', rotation: '' });
const isBlank = (c) => !c.marks.some(Boolean) && !c.text.flat().some((t) => t.trim()) && !c.scale.trim() && !c.rotation.trim();
const readNumber = (text, label) => parseNumber(text.replace('−', '-'), label);
const plural = (n, word) => `${formatNumber(n)} ${word}${n > 1 ? 's' : ''}`;

/**
 * Saisie d'une page → { missing } (texte de ce qui manque), ou le résultat de solveCalage.
 * Lève une erreur avec un message affichable, et `field` ([point, axe], 'scale' ou 'rotation') si un champ est en cause.
 */
function readCalage(c, epsg) {
  const guard = (field, fn) => { try { return fn(); } catch (e) { e.field = field; throw e; } };
  const { names } = SYSTEMS[epsg];
  const missing = [];
  const coords = c.text.map((pair, i) => {
    const xy = pair.map((t, k) => (t.trim() ? guard([i, k], () => readNumber(t, `${names[k]} du point ${i + 1}`)) : null));
    if (!c.marks[i]) missing.push(`repère ${i + 1} sur l'aperçu`);
    const lack = names.filter((_, k) => xy[k] === null);
    if (lack.length) missing.push(`${lack.join(' et ')} du point ${i + 1}`);
    else guard([i], () => checkCoord(xy, epsg, `Point ${i + 1}`));
    return xy;
  });
  const scale = c.scale.trim() ? guard('scale', () => {
    const v = readNumber(c.scale.replace(/^\s*1\s*[/:]/, ''), 'L\'échelle');
    if (!(v > 0)) throw new Error('L\'échelle doit être un nombre positif, par exemple 1500 pour 1/1500.');
    return v;
  }) : null;
  const rotation = c.rotation.trim() ? guard('rotation', () => readNumber(c.rotation.replace('°', ''), 'La rotation')) : null;
  if (missing.length) return { missing: missing.join(', ') };
  return solveCalage({ paper: c.marks, coords, epsg, scale, rotation });
}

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
        <div class="doc2pdf-preview" data-role="preview">${EMPTY_PREVIEW}</div>
        <div class="pdfshp" data-role="work" hidden>
          <fieldset class="pdfshp-choice" data-role="choice" hidden>
            <legend>Ce PDF contient déjà un géoréférencement (<span data-role="crs"></span>). Que voulez-vous utiliser ?</legend>
            <label class="pdfprot-check"><input type="radio" name="pdfshp-source" value="pdf" /> Garder le géoréférencement du PDF</label>
            <label class="pdfprot-check"><input type="radio" name="pdfshp-source" value="points" /> Utiliser ma saisie de coordonnées (3 points)</label>
          </fieldset>
          <p class="pdfshp-info" data-role="info"></p>
          <div class="pdfshp-grid">
            <div class="pdfshp-view">
              <div class="pdfshp-bar">
                <label data-role="page-field">Page <select data-role="page"></select></label>
                <span class="pdfshp-zoom">
                  <button type="button" class="btn-secondary" data-zoom="1.6" aria-label="Zoom avant" title="Zoom avant"><i data-lucide="zoom-in"></i></button>
                  <button type="button" class="btn-secondary" data-zoom="0.625" aria-label="Zoom arrière" title="Zoom arrière"><i data-lucide="zoom-out"></i></button>
                  <button type="button" class="btn-secondary" data-zoom="fit" aria-label="Voir toute la page" title="Voir toute la page"><i data-lucide="maximize"></i></button>
                </span>
              </div>
              <canvas data-role="canvas" tabindex="0" role="application" aria-label="Aperçu du plan" aria-describedby="pdfshp-help"></canvas>
              <p class="pdfprot-hint" id="pdfshp-help">Molette ou pincement : zoomer. Glisser : se déplacer. Clavier : flèches, + et −<span data-role="help-place"> ; clic ou Entrée : poser le repère choisi, puis le glisser pour l'ajuster</span>.</p>
            </div>
            <div class="pdfshp-panel" data-role="panel">
              <label class="pdfprot-field">Système de coordonnées
                <select data-role="epsg">${Object.entries(SYSTEMS).reverse().map(([k, s]) => `<option value="${k}"${k === '2154' ? ' selected' : ''}>${s.name} (${s.epsg})</option>`).join('')}</select>
              </label>
              ${[0, 1, 2].map((i) => `
              <div class="pdfshp-point" role="group" aria-label="Point ${i + 1}">
                <button type="button" class="pdfshp-num" data-point="${i}" aria-pressed="false">${i + 1}</button>
                ${[0, 1].map((k) => `<label class="pdfprot-field"><span data-axis="${k}"></span><input type="text" autocomplete="off" data-coord="${i}${k}" /></label>`).join('')}
                <span class="pdfprot-hint" data-gap="${i}"></span>
              </div>`).join('')}
              <div class="pdfshp-pair">
                <label class="pdfprot-field">Échelle 1/<input type="text" autocomplete="off" inputmode="decimal" data-role="scale" aria-describedby="pdfshp-scale" /><span class="pdfprot-hint" id="pdfshp-scale"></span></label>
                <label class="pdfprot-field">Rotation (°)<input type="text" autocomplete="off" data-role="rotation" aria-describedby="pdfshp-rotation" /><span class="pdfprot-hint" id="pdfshp-rotation"></span></label>
              </div>
              <div class="pdfshp-fit" data-role="fit" role="status" aria-live="polite"></div>
              <button type="button" class="btn-secondary" data-role="wipe">Effacer le calage</button>
            </div>
          </div>
        </div>
        <div class="img2pdf-options">
          <label class="pdfprot-check"><input type="checkbox" data-role="attach" checked /> Classer les barbules (talus, hachures) dans la catégorie de leur ligne</label>
        </div>
        <button type="button" class="btn-primary doc2pdf-convert" data-role="convert" disabled>
          <i data-lucide="download"></i><span>${CONVERT}</span>
        </button>
        <p class="doc2pdf-note status-muted">${NOTE}</p>
      </div>`,
  });

  // work : analyse du PDF { pages, geoOf, layerName } ; calage : saisie de chaque page ; cur : page affichée ; active : repère à poser au prochain clic, -1 si aucun.
  state = { ui, file: null, busy: false, mounted: true, doc: null, work: null, calage: [], cur: 0, active: 0 };
  const $ = (r) => ui.query(`[data-role="${r}"]`);
  const all = (sel) => [...ui.root.querySelectorAll(sel)];
  const on = (el, type, fn) => el.addEventListener(type, fn, { signal: ui.signal });
  const convertBtn = $('convert'), label = convertBtn.querySelector('span'), scaleIn = $('scale'), rotIn = $('rotation');
  const inputs = all('[data-coord]');
  let dz = null, typing = 0;

  const epsg = () => Number($('epsg').value);
  const calage = () => state.calage[state.cur];
  const georef = () => Boolean(state.work?.geoOf.every(Boolean));
  /** 'pdf', 'points', ou null si le PDF est géoréférencé et que le choix n'est pas fait. */
  const source = () => (georef() ? ui.query('[name="pdfshp-source"]:checked')?.value ?? null : 'points');

  /** Ce que l'export utilisera : { mode: 'pdf' | 'paper' | 'points', fit } ou { block, error, field } si l'export est impossible. */
  function plan() {
    const src = source();
    if (src === null) return { block: 'Choisissez d\'abord quel géoréférencement utiliser.' };
    if (src === 'pdf') return { mode: 'pdf' };
    const c = calage();
    if (isBlank(c)) {
      const other = state.calage.findIndex((o) => !isBlank(o));
      if (other >= 0) return { block: `Le calage est saisi sur la page ${other + 1} : revenez à cette page pour l'exporter, ou effacez son calage.` };
      return georef() ? { block: 'Cliquez 3 repères sur l\'aperçu, puis saisissez leurs coordonnées.' } : { mode: 'paper' };
    }
    const page = state.work.pages[state.cur];
    if (!page.paths.length && !page.texts.length) return { block: `La page ${state.cur + 1} ne contient aucune géométrie vectorielle.`, error: true };
    try {
      const fit = readCalage(c, epsg());
      return fit.missing ? { block: `Il manque : ${fit.missing}.` } : { mode: 'points', fit };
    } catch (e) {
      return { block: e.message, error: true, field: e.field };
    }
  }

  const viewer = createPlanViewer($('canvas'), {
    signal: ui.signal,
    onPlace(p) {
      const { marks } = calage();
      if (state.busy || state.active < 0) return;
      marks[state.active] = p;
      state.active = marks.findIndex((m) => !m); // -1 quand tout est posé : un clic égaré ne déplace rien
      render();
    },
    onMove(i, p) { if (!state.busy) { calage().marks[i] = p; render(); } },
    onSelect(i) { state.active = i; render(); },
  });

  function render() {
    clearTimeout(typing);
    const { file, work, busy } = state;
    $('file').hidden = !file;
    if (file) {
      $('name').textContent = file.name;
      $('sub').textContent = [fmtSize(file.size), ...(work ? [plural(work.pages.length, 'page'), plural(work.pages.reduce((n, p) => n + p.paths.length + p.texts.length, 0), 'objet')] : [])].join(' · ');
    }
    $('clear').disabled = $('attach').disabled = busy;
    dz?.setDisabled(busy);
    $('preview').hidden = Boolean(work);
    $('work').hidden = !work;
    const p = work && plan();
    convertBtn.disabled = busy || !work || Boolean(p.block);
    if (!work) return;

    const points = source() === 'points', c = calage(), sys = SYSTEMS[epsg()];
    $('panel').hidden = $('help-place').hidden = !points;
    all('.pdfshp-panel :is(input, select, button), .pdfshp-choice input, [data-role="page"]').forEach((el) => { el.disabled = busy; });
    viewer.setMarks(points ? c.marks : null, state.active);
    if (!points) return;
    all('[data-point]').forEach((b, i) => {
      b.setAttribute('aria-pressed', String(i === state.active));
      b.setAttribute('aria-label', `Repère ${i + 1}, ${c.marks[i] ? 'posé' : 'à poser'}`);
      b.classList.toggle('is-set', Boolean(c.marks[i]));
    });
    all('[data-axis]').forEach((s) => { s.textContent = sys.axes[s.dataset.axis]; });
    inputs.forEach((el) => {
      const [i, k] = [...el.dataset.coord].map(Number);
      if (el.value !== c.text[i][k]) el.value = c.text[i][k];
      el.inputMode = sys.geographic ? 'text' : 'decimal'; // longitude négative : le pavé décimal d'iOS n'a pas de signe moins
      el.placeholder = [['ex. 652 469,02', 'ex. 6 862 035,26'], ['ex. 2,352200', 'ex. 48,856600']][sys.geographic ? 1 : 0][k];
      el.setAttribute('aria-invalid', String(Array.isArray(p.field) && p.field[0] === i && (p.field[1] ?? k) === k));
    });
    const fit = p.fit;
    all('[data-gap]').forEach((s, i) => { s.textContent = fit && i !== state.active ? `Écart : ${fmt(fit.residuals[i], 2)} m` : i === state.active ? `Cliquez ${c.marks[i] ? 'sa nouvelle position' : 'ce repère'} sur l'aperçu` : c.marks[i] ? 'Repère posé' : 'Repère à poser'; });
    for (const [el, key, digits, unit] of [[scaleIn, 'scale', 1, '1/'], [rotIn, 'rotation', 3, '']]) {
      const imposed = c[key].trim(), free = fit && fmt(fit.free[key], digits);
      // Champ vide = valeur calculée, affichée dans le champ (pas pendant que l'utilisateur l'efface pour en saisir une autre).
      if (imposed) { if (el.value !== c[key]) el.value = c[key]; }
      else if (document.activeElement !== el) el.value = fit ? fmt(fit[key], digits) : '';
      el.setAttribute('aria-invalid', String(p.field === key));
      ui.query(`#pdfshp-${key}`).textContent = (el === rotIn ? 'Sens horaire. ' : '') + (imposed
        ? `Imposée${free ? ` ; les points donnent ${unit}${free}` : ''}. Videz le champ pour la calculer.`
        : fit ? 'Proposée d\'après les points, modifiable.' : 'Facultative : calculée avec les 3 points.');
    }
    $('wipe').disabled = busy || isBlank(c);
    const lines = p.block ? [p.block] : fit ? (fit.warnings.length ? fit.warnings : ['Calage cohérent.']) : ['Sans calage, l\'export reste en millimètres sur le papier.'];
    if (fit && work.pages.length > 1) lines.push(`Seule la page ${state.cur + 1} sera exportée.`);
    $('fit').dataset.state = p.error ? 'error' : fit ? (fit.warnings.length ? 'warning' : 'success') : 'muted';
    const html = lines.map((l) => `<p>${escapeHtml(l)}</p>`).join('');
    if ($('fit').innerHTML !== html) $('fit').innerHTML = html; // pas de relecture par le lecteur d'écran si rien ne change
  }

  function showPage(i) {
    state.cur = i;
    state.active = state.calage[i].marks.findIndex((m) => !m);
    render(); // d'abord visible : la visionneuse mesure son canvas
    viewer.setPage(state.work.pages[i]);
  }
  function reset(file) {
    Object.assign(state, { file, work: null, calage: [], cur: 0, active: 0 });
    viewer.setPage(null);
    ui.setStatus('');
    render();
  }

  /** Exécute une étape longue : interface bloquée, erreurs affichées, bouton rétabli. */
  async function run(task, fallback) {
    state.busy = true;
    render();
    try {
      await task();
    } catch (err) {
      showError(ui, err instanceof Error ? new Error(`Erreur : ${err.message}`) : err, fallback);
    } finally {
      if (state?.mounted) {
        label.textContent = CONVERT;
        state.busy = false;
        render();
      }
    }
  }

  async function analyze(file) {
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
      if (!state?.mounted) return;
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
          ? 'Aucune géométrie vectorielle : ce PDF semble scanné (pages en images). Conversion impossible. Utilisez un PDF exporté depuis un logiciel de CAO, de SIG ou de dessin.'
          : 'Aucune géométrie vectorielle trouvée dans ce PDF. Conversion impossible.', 'error');
        return;
      }

      // Une page reçoit un géoréférencement si le fichier en a un par page, ou si le PDF n'a qu'une page.
      // shortcut: plusieurs pages et un nombre de /VP différent = page non identifiable, lire /VP page par page si besoin
      const geoOf = pages.map((p, i) => pageGeo(geos.length === pages.length ? geos[i] : pages.length === 1 ? geos[0] : null, p));

      // Calques OCG : id → nom, pour nommer les catégories.
      const layerName = {};
      try { for (const [id, g] of Object.entries((await doc.getOptionalContentConfig())?.getGroups() || {})) layerName[id] = g?.name || id; } catch (_) { /* PDF sans calques */ }
      if (!state?.mounted) return;

      state.work = { pages, geoOf, layerName, geoFound: geos.length > 0 };
      state.calage = pages.map(blankCalage);
      const known = georef();
      $('choice').hidden = !known;
      all('[name="pdfshp-source"]').forEach((r) => { r.checked = false; });
      $('crs').textContent = known ? geoOf[0].crs : '';
      $('info').hidden = known;
      $('info').textContent = `${geos.length ? 'Un géoréférencement a été trouvé dans ce PDF, mais il n\'est pas exploitable (pages pivotées, ou pages qui ne l\'ont pas toutes).' : 'Ce PDF n\'est pas géoréférencé.'} Pour que le plan se place au bon endroit dans QGIS, cliquez 3 repères éloignés les uns des autres et saisissez leurs coordonnées.`;
      $('page-field').hidden = pages.length < 2;
      $('page').innerHTML = pages.map((_, i) => `<option value="${i}">${i + 1} / ${pages.length}</option>`).join('');
      showPage(0);
    } finally {
      try { await doc?.destroy(); } catch (_) { /* déjà libéré */ }
      if (state) state.doc = null;
    }
  }

  async function convert() {
    const { file, cur, work: { pages, geoOf, layerName, geoFound } } = state;
    const { mode, fit } = plan();
    if (!mode) return;
    ui.setStatus('');
    label.textContent = 'Écriture des Shapefiles…';
    await nextFrame(); await nextFrame(); // libellé affiché avant le calcul
    const base = (file.name.replace(/\.pdf$/i, '') || 'dessin').replace(/[\\/:*?"<>|]/g, '_');
    const attach = $('attach').checked;
    let geom, prj = null, coords;
    if (mode === 'points') {
      const sys = SYSTEMS[epsg()];
      geom = collect([pages[cur]], () => fit.T, { layerName, attach, pageNo: () => cur + 1, turn: -fit.rotation });
      prj = fit.prj;
      coords = `Calé par 3 points en ${sys.name} (${sys.epsg}), échelle 1/${fmt(fit.scale, 1)}, rotation ${fmt(fit.rotation, 2)}°, écart maximal ${fmt(Math.max(...fit.residuals), 2)} m, .prj inclus.${pages.length > 1 ? ` Seule la page ${cur + 1} est exportée.` : ''}${fit.warnings.length ? ` Attention : ${fit.warnings.join(' ')}` : ''}`;
    } else if (mode === 'pdf') {
      geom = collect(pages, (i) => geoOf[i].T, { layerName, attach });
      prj = geoOf[0].prj;
      coords = `Coordonnées réelles : géoréférencé (${geoOf[0].crs})${geoOf.some((g) => !g.prj) ? ', sans .prj (projection non lue)' : ', .prj inclus'}.`;
    } else {
      // Pages côte à côte comme dans le DXF, pour qu'elles ne se superposent pas.
      // shortcut: PDF multipage dont seules certaines pages sont géoréférencées = coordonnées papier, extraire les pages d'abord si besoin
      let x0 = 0;
      const offs = pages.map((p) => { const off = x0; x0 += p.w + Math.max(10, p.w * 0.05); return off; });
      geom = collect(pages, (i) => (x, y) => [x + offs[i], y], { layerName, attach });
      coords = `${geoFound ? 'Géoréférencement du PDF inexploitable' : 'Aucun géoréférencement'} et aucun calage : coordonnées en millimètres sur le papier, origine en bas à gauche, sans .prj.`;
    }
    const zip = new ZipWriter();
    for (const [name, data] of Object.entries(buildShapefiles(geom, prj))) await zip.add(name, new Blob([data]), true);
    const blob = zip.finish();
    if (!state?.mounted) return;
    const outName = `${base}-shp.zip`;
    ui.download(blob, outName, 'application/zip');

    const textes = geom.points.filter((p) => p.attrs.texte_lbl).length;
    const parts = [[geom.points.length - textes, 'points'], [textes, 'textes'], [geom.multipoints.length, 'multipoints'], [geom.lines.length, 'polylignes'], [geom.polys.length, 'polygones']].filter(([n]) => n).map(([n, l]) => `${n} ${l}`);
    const cats = new Set([...geom.points, ...geom.multipoints, ...geom.lines, ...geom.polys].map((r) => r.attrs.categorie)).size;
    ui.setStatus(`${outName} : ${parts.join(', ')}, un Shapefile par type de géométrie, ${cats} catégorie${cats > 1 ? 's' : ''}${Object.keys(layerName).length ? ' (calques du PDF)' : ' (PDF sans calques : par style)'}${geom.attached ? `, ${geom.attached} barbules classées avec leur ligne` : ''} · ${fmtSize(blob.size)}. ${coords}`, 'success');
    ctx?.toast?.('Shapefiles générés.');
  }

  dz = bindDropzone(ui, { id: 'pdf', multiple: false, onFiles: ([file]) => { reset(file); run(() => analyze(file), 'Lecture impossible.'); } });
  on($('clear'), 'click', () => reset(null));
  on(convertBtn, 'click', () => { if (!state.busy && state.work) run(convert, 'Conversion impossible.'); });
  on($('page'), 'change', (e) => showPage(Number(e.target.value)));
  on($('choice'), 'change', render);
  on($('epsg'), 'change', render);
  on($('wipe'), 'click', () => { state.calage[state.cur] = blankCalage(); state.active = 0; render(); });
  all('[data-point]').forEach((b, i) => on(b, 'click', () => { state.active = i; render(); }));
  all('[data-zoom]').forEach((b) => on(b, 'click', () => (b.dataset.zoom === 'fit' ? viewer.fit() : viewer.zoom(Number(b.dataset.zoom)))));
  on($('panel'), 'input', ({ target }) => {
    const c = calage(), at = target.dataset.coord;
    if (at) c.text[at[0]][at[1]] = target.value;
    else if (target === scaleIn) c.scale = target.value;
    else if (target === rotIn) c.rotation = target.value;
    else return;
    clearTimeout(typing);
    typing = setTimeout(() => { if (state?.mounted) render(); }, 250); // pas de message d'erreur à chaque frappe
  });
  on($('panel'), 'focusout', (e) => { if (e.target.matches('input')) setTimeout(() => { if (state?.mounted && state.work) render(); }); });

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
