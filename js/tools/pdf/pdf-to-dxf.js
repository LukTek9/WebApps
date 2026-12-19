/**
 * pdf-to-dxf.js — Outil « PDF vers DXF » (100 % client).
 * Contrat : export mount(container, ctx) / unmount().
 * Moteur : pdf.js lit la liste d'opérateurs de chaque page (tracés, rectangles, courbes de Bézier,
 * couleurs, épaisseurs) et le texte positionné ; le tout est écrit en DXF AutoCAD 2004 (AC1018)
 * en millimètres, à l'échelle du papier. Une page = un calque (géométrie) + un calque texte.
 * PDF sans géométrie vectorielle (scan) : refusé, aucun fichier produit.
 */
import { bindDropzone, createDropzone, createSecurityUI, showError } from '../shared/security-tool-ui.js';
import { loadScriptLib } from '../shared/dom-to-pdf.js';
import { ZipWriter } from '../video/editor/export/formats.js';

const PDFJS_VERSION = '3.11.174';
export const PDFJS_LIB = {
  key: 'pdfjs',
  global: () => window.pdfjsLib,
  sources: [
    `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}/build/pdf.min.js`,
    `https://unpkg.com/pdfjs-dist@${PDFJS_VERSION}/build/pdf.min.js`,
  ],
};
export const PDFJS_WORKER = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}/build/pdf.worker.min.js`;

const MM = 25.4 / 72; // 1 pt = 0,3528 mm
const BEZIER_STEPS = 16; // shortcut: courbes approchées par 16 segments, passer en SPLINE si la précision ne suffit pas
const TEXT_CAP = 0.7; // hauteur DXF ≈ hauteur des majuscules ≈ 0,7 × corps
const PREVIEW_MAX = 6000; // shortcut: aperçu limité aux 6000 premiers tracés par page, le DXF contient tout
const LINEWEIGHTS = [0, 5, 9, 13, 15, 18, 20, 25, 30, 35, 40, 50, 53, 60, 70, 80, 90, 100, 106, 120, 140, 158, 200, 211];
const EMPTY_PREVIEW = '<div class="doc2pdf-empty">L\'aperçu du dessin apparaîtra après conversion</div>';
const NOTE = 'Pour plans et dessins vectoriels (export d\'un logiciel de CAO, d\'Illustrator…). Traits, polylignes, courbes, aplats de couleur, épaisseurs et texte sont convertis en entités DXF, en millimètres à l\'échelle du papier ; chaque page devient un calque. Les images, pointillés et aplats blancs ne sont pas repris. Un PDF scanné n\'a pas de géométrie vectorielle : il est refusé.';

let state = null;

/* ---------- Utilitaires ---------- */

export const fmtSize = (b) => {
  if (b < 1024) return `${b} o`;
  if (b < 1048576) return `${(b / 1024).toFixed(1)} Ko`;
  return `${(b / 1048576).toFixed(2)} Mo`;
};
export const nextFrame = () => new Promise((r) => requestAnimationFrame(() => r()));
const num = (v) => (Math.abs(v) < 1e-9 ? '0' : String(Math.round(v * 1e4) / 1e4));

/** pdf.js 3.x : couleur en [r,g,b] 0–255 ; 4.x : '#rrggbb'. */
function rgbOf(args) {
  if (typeof args?.[0] === 'string') {
    const h = args[0].replace('#', '');
    return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) || 0);
  }
  return args?.length >= 3 ? [args[0], args[1], args[2]].map((v) => Math.round(v)) : [0, 0, 0];
}

/* ---------- Extraction d'une page ---------- */

function bezier(p0, p1, p2, p3, out) {
  for (let s = 1; s <= BEZIER_STEPS; s++) {
    const t = s / BEZIER_STEPS, u = 1 - t;
    const a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
    out.push([a * p0[0] + b * p1[0] + c * p2[0] + d * p3[0], a * p0[1] + b * p1[1] + c * p2[1] + d * p3[1]]);
  }
}

/** Géométrie + texte d'une page, en mm, origine en bas à gauche (y vers le haut). dash : motif de tirets en mm ; layer : id du calque OCG ; op : n° de l'ordre de peinture. */
export async function extractPage(pdfjs, page) {
  const viewport = page.getViewport({ scale: 1 });
  const { Util, OPS } = pdfjs;
  const H = viewport.height;
  const ops = await page.getOperatorList();

  let gs = { ctm: [1, 0, 0, 1, 0, 0], fill: [0, 0, 0], stroke: [0, 0, 0], lw: 1, dash: [] };
  const stack = [];
  const marked = []; // contenu marqué ouvert : id OCG ou null
  const layerNow = () => { for (let k = marked.length - 1; k >= 0; k--) if (marked[k]) return marked[k]; return null; };
  let subpaths = []; // tracé courant : [{ pts, closed }] en coordonnées utilisateur
  const paths = [];
  const colorStream = [];
  let images = 0, painted = 0;

  const toMm = (p) => {
    const v = Util.applyTransform(Util.applyTransform(p, gs.ctm), viewport.transform);
    return [v[0] * MM, (H - v[1]) * MM];
  };
  const paint = (stroke, fill, close) => {
    const scale = Math.sqrt(Math.abs(gs.ctm[0] * gs.ctm[3] - gs.ctm[1] * gs.ctm[2]));
    const op = painted++; // sous-tracés d'un même ordre de peinture : même objet (points → MultiPoint)
    for (const sp of subpaths) {
      if (sp.pts.length < 2) continue;
      const white = fill && gs.fill.every((c) => c >= 250);
      const doFill = fill && !white && sp.pts.length >= 3;
      if (!stroke && !doFill) continue;
      paths.push({
        pts: sp.pts.map(toMm),
        closed: sp.closed || close || doFill,
        stroke: stroke ? gs.stroke : null,
        fill: doFill ? gs.fill : null,
        lw: stroke ? gs.lw * scale * MM : 0,
        dash: stroke && gs.dash.some((d) => d > 0) ? gs.dash.map((d) => d * scale * MM) : null,
        layer: layerNow(),
        op,
      });
    }
    subpaths = [];
  };

  for (let i = 0; i < ops.fnArray.length; i++) {
    const fn = ops.fnArray[i], args = ops.argsArray[i];
    switch (fn) {
      case OPS.save: stack.push({ ...gs }); break;
      case OPS.restore: if (stack.length) gs = stack.pop(); break;
      case OPS.transform: gs.ctm = Util.transform(gs.ctm, args); break;
      case OPS.paintFormXObjectBegin: stack.push({ ...gs }); if (args?.[0]) gs.ctm = Util.transform(gs.ctm, args[0]); break;
      case OPS.paintFormXObjectEnd: if (stack.length) gs = stack.pop(); break;
      case OPS.setFillRGBColor: gs.fill = rgbOf(args); break;
      case OPS.setStrokeRGBColor: gs.stroke = rgbOf(args); break;
      case OPS.setLineWidth: gs.lw = args[0]; break;
      case OPS.setDash: gs.dash = Array.isArray(args?.[0]) ? args[0] : []; break;
      case OPS.setGState:
        for (const [k, v] of args[0] || []) {
          if (k === 'LW') gs.lw = v;
          else if (k === 'D') gs.dash = Array.isArray(v?.[0]) ? v[0] : [];
        }
        break;
      case OPS.beginMarkedContentProps: marked.push(args?.[0] === 'OC' ? (args[1]?.id || args[1]?.ids?.[0] || null) : null); break;
      case OPS.beginMarkedContent: marked.push(null); break;
      case OPS.endMarkedContent: marked.pop(); break;
      case OPS.constructPath: {
        const [sub, coords] = args;
        let k = 0, cur = null;
        for (const op of sub) {
          if (op === OPS.moveTo) { cur = { pts: [[coords[k], coords[k + 1]]], closed: false }; subpaths.push(cur); k += 2; }
          else if (op === OPS.lineTo) { if (!cur) { cur = { pts: [], closed: false }; subpaths.push(cur); } cur.pts.push([coords[k], coords[k + 1]]); k += 2; }
          else if (op === OPS.rectangle) {
            const [x, y, w, h] = coords.slice(k, k + 4); k += 4;
            subpaths.push({ pts: [[x, y], [x + w, y], [x + w, y + h], [x, y + h]], closed: true });
            cur = null;
          } else if (op === OPS.curveTo || op === OPS.curveTo2 || op === OPS.curveTo3) {
            const p0 = cur?.pts.at(-1) || [0, 0];
            let c1, c2, end;
            if (op === OPS.curveTo) { c1 = [coords[k], coords[k + 1]]; c2 = [coords[k + 2], coords[k + 3]]; end = [coords[k + 4], coords[k + 5]]; k += 6; }
            else if (op === OPS.curveTo2) { c1 = p0; c2 = [coords[k], coords[k + 1]]; end = [coords[k + 2], coords[k + 3]]; k += 4; }
            else { c1 = [coords[k], coords[k + 1]]; end = [coords[k + 2], coords[k + 3]]; c2 = end; k += 4; }
            if (!cur) { cur = { pts: [p0], closed: false }; subpaths.push(cur); }
            bezier(p0, c1, c2, end, cur.pts);
          } else if (op === OPS.closePath) { if (cur) cur.closed = true; }
        }
        break;
      }
      case OPS.stroke: paint(true, false, false); break;
      case OPS.closeStroke: paint(true, false, true); break;
      case OPS.fill: case OPS.eoFill: paint(false, true, true); break;
      case OPS.fillStroke: case OPS.eoFillStroke: paint(true, true, false); break;
      case OPS.closeFillStroke: case OPS.closeEOFillStroke: paint(true, true, true); break;
      case OPS.endPath: subpaths = []; break; // tracé de découpe, non dessiné
      case OPS.showText: case OPS.showSpacedText:
        for (const gl of args[0] || []) {
          if (gl && typeof gl === 'object' && gl.unicode) for (const ch of gl.unicode) if (/\S/.test(ch)) colorStream.push([ch, gs.fill, layerNow()]);
        }
        break;
      case OPS.paintImageXObject: case OPS.paintInlineImageXObject: case OPS.paintImageMaskXObject: images++; break;
      default: break;
    }
  }

  // Texte : base gauche, angle, hauteur ; couleur resynchronisée sur le flux des caractères.
  const tc = await page.getTextContent();
  const texts = [];
  let cursor = 0;
  for (const it of tc.items) {
    if (!it.str || !it.str.trim()) continue;
    const tx = Util.transform(viewport.transform, it.transform);
    const size = Math.hypot(tx[2], tx[3]);
    if (size < 0.5) continue;
    const first = it.str.match(/\S/)[0];
    let color = [0, 0, 0], layer = null;
    for (let k = cursor; k < Math.min(colorStream.length, cursor + 40); k++) {
      if (colorStream[k][0] === first) { [, color, layer] = colorStream[k]; cursor = k; break; }
    }
    cursor += it.str.replace(/\s/g, '').length;
    texts.push({
      str: it.str, x: tx[4] * MM, y: (H - tx[5]) * MM, h: size * TEXT_CAP * MM,
      rot: (Math.atan2(-tx[1], tx[0]) * 180) / Math.PI, color, layer,
    });
  }

  return { w: viewport.width * MM, h: H * MM, paths, texts, images, view: page.view, rotate: page.rotate };
}

/* ---------- Écriture DXF (AC1018) ---------- */

const BASIC_ACI = [[1, [255, 0, 0]], [2, [255, 255, 0]], [3, [0, 255, 0]], [4, [0, 255, 255]], [5, [0, 0, 255]], [6, [255, 0, 255]], [7, [255, 255, 255]], [8, [128, 128, 128]], [9, [192, 192, 192]]];
const isBlack = (c) => c[0] < 24 && c[1] < 24 && c[2] < 24;
/** Couleur ACI approchée (repli) ; le noir passe en 7 (noir/blanc selon le fond du logiciel). */
function aci(c) {
  if (isBlack(c)) return 7;
  let best = 7, d = Infinity;
  for (const [n, [r, g, b]] of BASIC_ACI) {
    const e = (r - c[0]) ** 2 + (g - c[1]) ** 2 + (b - c[2]) ** 2;
    if (e < d) { d = e; best = n; }
  }
  return best;
}
const lineweight = (mm) => LINEWEIGHTS.reduce((a, b) => (Math.abs(b - mm * 100) < Math.abs(a - mm * 100) ? b : a));
/** Texte DXF ≤ 2004 : ASCII, autres caractères en \U+XXXX. */
const dxfText = (s) => [...s.replace(/[\u0000-\u001F]/g, '')].map((ch) => {
  const cp = ch.codePointAt(0);
  if (cp < 127) return ch;
  return cp > 0xFFFF ? '?' : `\\U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;
}).join('');

/** Pages extraites → { dxf, counts }. Pages côte à côte de gauche à droite. */
export function buildDxf(pages) {
  const out = [];
  const g = (code, value) => out.push(String(code), String(value));
  let seed = 1;
  const handle = () => (seed++).toString(16).toUpperCase();
  const counts = { LINE: 0, LWPOLYLINE: 0, HATCH: 0, TEXT: 0 };

  // Placement des pages et emprise.
  let x0 = 0;
  const placed = pages.map((p, i) => { const off = x0; x0 += p.w + Math.max(10, p.w * 0.05); return { ...p, off, layer: `PAGE_${i + 1}`, textLayer: `PAGE_${i + 1}_TEXTE` }; });
  const ext = { minX: 0, minY: 0, maxX: Math.max(1, x0), maxY: pages.reduce((m, p) => Math.max(m, p.h), 1) };

  // Handles fixes.
  const H = {};
  for (const k of ['vportT', 'vport', 'ltypeT', 'byBlock', 'byLayer', 'cont', 'layerT', 'layer0', 'styleT', 'style', 'viewT', 'ucsT', 'appidT', 'appid', 'dimT', 'dim', 'brT', 'brModel', 'brPaper', 'blkModel', 'endModel', 'blkPaper', 'endPaper', 'root', 'group']) H[k] = handle();
  const layerHandles = placed.flatMap((p) => [[p.layer, handle()], [p.textLayer, handle()]]);

  const body = [];
  const entity = (type, layer, color, extra) => {
    const e = [];
    const push = (c, v) => e.push(String(c), String(v));
    push(0, type); push(5, handle()); push(330, H.brModel); push(100, 'AcDbEntity'); push(8, layer);
    push(62, aci(color));
    if (!isBlack(color)) push(420, (color[0] << 16) + (color[1] << 8) + color[2]);
    extra(push);
    for (let i = 0; i < e.length; i++) body.push(e[i]); // pas de spread : gros tracés/HATCH dépassent la limite d'arguments
    counts[type]++;
  };

  for (const p of placed) {
    const X = (v) => num(v + p.off);
    for (const path of p.paths) {
      if (path.fill) {
        entity('HATCH', p.layer, path.fill, (push) => {
          push(100, 'AcDbHatch'); push(10, 0); push(20, 0); push(30, 0); push(210, 0); push(220, 0); push(230, 1);
          push(2, 'SOLID'); push(70, 1); push(71, 0); push(91, 1);
          push(92, 3); push(72, 0); push(73, 1); push(93, path.pts.length);
          for (const [x, y] of path.pts) { push(10, X(x)); push(20, num(y)); }
          push(97, 0); push(75, 0); push(76, 1); push(98, 0);
        });
      }
      if (!path.stroke) continue;
      const lw = lineweight(path.lw);
      if (path.pts.length === 2 && !path.closed) {
        const [[ax, ay], [bx, by]] = path.pts;
        entity('LINE', p.layer, path.stroke, (push) => {
          push(370, lw); push(100, 'AcDbLine');
          push(10, X(ax)); push(20, num(ay)); push(30, 0); push(11, X(bx)); push(21, num(by)); push(31, 0);
        });
      } else {
        entity('LWPOLYLINE', p.layer, path.stroke, (push) => {
          push(370, lw); push(100, 'AcDbPolyline'); push(90, path.pts.length); push(70, path.closed ? 1 : 0); push(43, 0);
          for (const [x, y] of path.pts) { push(10, X(x)); push(20, num(y)); }
        });
      }
    }
    for (const t of p.texts) {
      entity('TEXT', p.textLayer, t.color, (push) => {
        push(100, 'AcDbText'); push(10, X(t.x)); push(20, num(t.y)); push(30, 0); push(40, num(t.h));
        push(1, dxfText(t.str)); if (Math.abs(t.rot) > 0.01) push(50, num(t.rot)); push(7, 'Standard'); push(100, 'AcDbText');
      });
    }
  }

  // HEADER
  g(0, 'SECTION'); g(2, 'HEADER');
  g(9, '$ACADVER'); g(1, 'AC1018');
  g(9, '$DWGCODEPAGE'); g(3, 'ANSI_1252');
  g(9, '$INSUNITS'); g(70, 4);
  g(9, '$MEASUREMENT'); g(70, 1);
  g(9, '$EXTMIN'); g(10, num(ext.minX)); g(20, num(ext.minY)); g(30, 0);
  g(9, '$EXTMAX'); g(10, num(ext.maxX)); g(20, num(ext.maxY)); g(30, 0);
  g(9, '$LIMMIN'); g(10, 0); g(20, 0);
  g(9, '$LIMMAX'); g(10, num(ext.maxX)); g(20, num(ext.maxY));
  g(9, '$HANDSEED'); g(5, (seed + 1).toString(16).toUpperCase());
  g(0, 'ENDSEC');
  g(0, 'SECTION'); g(2, 'CLASSES'); g(0, 'ENDSEC');

  // TABLES
  const table = (name, h, n, rows, sub) => {
    g(0, 'TABLE'); g(2, name); g(5, h); g(330, 0); g(100, 'AcDbSymbolTable'); g(70, n);
    if (sub) g(100, sub);
    rows();
    g(0, 'ENDTAB');
  };
  const rec = (type, h, owner, sub) => { g(0, type); g(type === 'DIMSTYLE' ? 105 : 5, h); g(330, owner); g(100, 'AcDbSymbolTableRecord'); g(100, sub); };
  g(0, 'SECTION'); g(2, 'TABLES');
  table('VPORT', H.vportT, 1, () => {
    rec('VPORT', H.vport, H.vportT, 'AcDbViewportTableRecord');
    g(2, '*ACTIVE'); g(70, 0); g(10, 0); g(20, 0); g(11, 1); g(21, 1);
    g(12, num(ext.maxX / 2)); g(22, num(ext.maxY / 2)); g(13, 0); g(23, 0); g(14, 10); g(24, 10); g(15, 10); g(25, 10);
    g(16, 0); g(26, 0); g(36, 1); g(17, 0); g(27, 0); g(37, 0);
    g(40, num(ext.maxY * 1.1)); g(41, num(Math.max(1, ext.maxX / ext.maxY))); g(42, 50); g(43, 0); g(44, 0); g(50, 0); g(51, 0);
    g(71, 0); g(72, 100); g(73, 1); g(74, 3); g(75, 0); g(76, 0); g(77, 0); g(78, 0);
  });
  table('LTYPE', H.ltypeT, 3, () => {
    for (const [h, name] of [[H.byBlock, 'ByBlock'], [H.byLayer, 'ByLayer'], [H.cont, 'Continuous']]) {
      rec('LTYPE', h, H.ltypeT, 'AcDbLinetypeTableRecord');
      g(2, name); g(70, 0); g(3, name === 'Continuous' ? 'Solid line' : ''); g(72, 65); g(73, 0); g(40, 0);
    }
  });
  table('LAYER', H.layerT, 1 + layerHandles.length, () => {
    for (const [name, h] of [['0', H.layer0], ...layerHandles]) {
      rec('LAYER', h, H.layerT, 'AcDbLayerTableRecord');
      g(2, name); g(70, 0); g(62, 7); g(6, 'Continuous'); g(370, -3);
    }
  });
  table('STYLE', H.styleT, 1, () => {
    rec('STYLE', H.style, H.styleT, 'AcDbTextStyleTableRecord');
    g(2, 'Standard'); g(70, 0); g(40, 0); g(41, 1); g(50, 0); g(71, 0); g(42, 2.5); g(3, 'arial.ttf'); g(4, '');
  });
  table('VIEW', H.viewT, 0, () => {});
  table('UCS', H.ucsT, 0, () => {});
  table('APPID', H.appidT, 1, () => { rec('APPID', H.appid, H.appidT, 'AcDbRegAppTableRecord'); g(2, 'ACAD'); g(70, 0); });
  table('DIMSTYLE', H.dimT, 1, () => { rec('DIMSTYLE', H.dim, H.dimT, 'AcDbDimStyleTableRecord'); g(2, 'Standard'); g(70, 0); }, 'AcDbDimStyleTable');
  table('BLOCK_RECORD', H.brT, 2, () => {
    rec('BLOCK_RECORD', H.brModel, H.brT, 'AcDbBlockTableRecord'); g(2, '*Model_Space');
    rec('BLOCK_RECORD', H.brPaper, H.brT, 'AcDbBlockTableRecord'); g(2, '*Paper_Space');
  });
  g(0, 'ENDSEC');

  // BLOCKS
  g(0, 'SECTION'); g(2, 'BLOCKS');
  for (const [blk, end, br, name, paper] of [[H.blkModel, H.endModel, H.brModel, '*Model_Space', false], [H.blkPaper, H.endPaper, H.brPaper, '*Paper_Space', true]]) {
    g(0, 'BLOCK'); g(5, blk); g(330, br); g(100, 'AcDbEntity'); if (paper) g(67, 1); g(8, '0'); g(100, 'AcDbBlockBegin');
    g(2, name); g(70, 0); g(10, 0); g(20, 0); g(30, 0); g(3, name); g(1, '');
    g(0, 'ENDBLK'); g(5, end); g(330, br); g(100, 'AcDbEntity'); if (paper) g(67, 1); g(8, '0'); g(100, 'AcDbBlockEnd');
  }
  g(0, 'ENDSEC');

  g(0, 'SECTION'); g(2, 'ENTITIES'); for (let i = 0; i < body.length; i++) out.push(body[i]); g(0, 'ENDSEC');

  // OBJECTS : dictionnaire racine + ACAD_GROUP.
  g(0, 'SECTION'); g(2, 'OBJECTS');
  g(0, 'DICTIONARY'); g(5, H.root); g(330, 0); g(100, 'AcDbDictionary'); g(281, 1); g(3, 'ACAD_GROUP'); g(350, H.group);
  g(0, 'DICTIONARY'); g(5, H.group); g(330, H.root); g(100, 'AcDbDictionary'); g(281, 1);
  g(0, 'ENDSEC');
  g(0, 'EOF');
  return { dxf: `${out.join('\r\n')}\r\n`, counts };
}

/* ---------- Aperçu ---------- */

const css = (c) => `rgb(${c.join(',')})`;
const escapeXml = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
export function previewSvg(p) {
  const pt = ([x, y]) => `${x.toFixed(2)},${(p.h - y).toFixed(2)}`;
  const shapes = p.paths.slice(0, PREVIEW_MAX).map((s) => {
    const tag = s.closed ? 'polygon' : 'polyline';
    const stroke = s.stroke ? `stroke="${css(s.stroke)}" stroke-width="${Math.max(0.15, s.lw).toFixed(2)}"` : 'stroke="none"';
    return `<${tag} points="${s.pts.map(pt).join(' ')}" fill="${s.fill ? css(s.fill) : 'none'}" ${stroke}/>`;
  }).join('');
  const texts = p.texts.map((t) => `<text x="${t.x.toFixed(2)}" y="${(p.h - t.y).toFixed(2)}" font-size="${(t.h / TEXT_CAP).toFixed(2)}" fill="${css(t.color)}"${t.rot ? ` transform="rotate(${(-t.rot).toFixed(2)} ${t.x.toFixed(2)} ${(p.h - t.y).toFixed(2)})"` : ''}>${escapeXml(t.str)}</text>`).join('');
  return `<svg viewBox="0 0 ${p.w.toFixed(2)} ${p.h.toFixed(2)}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Aperçu du dessin" style="background:#fff;font-family:Arial,sans-serif" stroke-linecap="round" stroke-linejoin="round">${shapes}${texts}</svg>`;
}

/* ---------- Outil ---------- */

export function mount(container, ctx) {
  const ui = createSecurityUI(container, {
    content: `
      <div class="doc2pdf">
        ${createDropzone({ id: 'pdf', title: 'Glissez-déposez un PDF vectoriel ici', hint: 'ou cliquez pour parcourir · plan, dessin exporté en .pdf', accept: '.pdf,application/pdf', label: 'Importer un PDF' })}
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
              <option value="one">Un seul fichier pour toutes les pages</option>
              <option value="pages">Un fichier par page (ZIP si plusieurs pages)</option>
            </select>
          </label>
        </div>
        <button type="button" class="btn-primary doc2pdf-convert" data-role="convert" disabled>
          <i data-lucide="download"></i><span>Convertir et télécharger le .dxf</span>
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
      try {
        doc = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()), isOffscreenCanvasSupported: false }).promise;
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
      if (!pages.some((p) => p.paths.length)) {
        const images = pages.reduce((n, p) => n + p.images, 0);
        ui.setStatus(images
          ? 'Aucune géométrie vectorielle : ce PDF semble scanné (pages en images). Aucun fichier créé. Utilisez un PDF exporté depuis un logiciel de CAO ou de dessin.'
          : 'Aucune géométrie vectorielle trouvée dans ce PDF. Aucun fichier créé.', 'error');
        return;
      }

      label.textContent = 'Écriture du DXF…';
      const base = file.name.replace(/\.pdf$/i, '') || 'dessin';
      const perPage = $('split').value === 'pages' && pages.length > 1;
      let outName, size;
      const counts = { LINE: 0, LWPOLYLINE: 0, HATCH: 0, TEXT: 0 };
      if (perPage) {
        // Une page = un DXF (calque PAGE_1), réunis dans un ZIP.
        const zip = new ZipWriter();
        for (let i = 0; i < pages.length; i++) {
          const r = buildDxf([pages[i]]);
          for (const k in counts) counts[k] += r.counts[k];
          await zip.add(`${base}-page-${i + 1}.dxf`, new Blob([r.dxf]));
        }
        const blob = zip.finish();
        if (!state?.mounted) return;
        outName = `${base}-pages-dxf.zip`; size = blob.size;
        ui.download(blob, outName, 'application/zip');
      } else {
        const r = buildDxf(pages);
        if (!state?.mounted) return;
        Object.assign(counts, r.counts);
        outName = pages.length === 1 && $('split').value === 'pages' ? `${base}-page-1.dxf` : `${base}.dxf`;
        size = r.dxf.length;
        ui.download(r.dxf, outName, 'application/dxf');
      }
      preview.innerHTML = `<div class="doc2pdf-grid pdf2dxf-grid">${pages.map((p, i) => `
        <figure class="doc2pdf-page">${previewSvg(p)}<figcaption>Calque PAGE_${i + 1}</figcaption></figure>`).join('')}</div>`;
      const total = Object.values(counts).reduce((a, b) => a + b, 0);
      ui.setStatus(`${outName} : ${pages.length} page${pages.length > 1 ? 's' : ''} · ${total} entités (${counts.LINE} lignes, ${counts.LWPOLYLINE} polylignes, ${counts.HATCH} aplats, ${counts.TEXT} textes) · ${fmtSize(size)}.`, 'success');
      ctx?.toast?.('Fichier DXF généré.');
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
