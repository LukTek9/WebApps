/**
 * tests/site/pdf-to-shp.mjs — outil « PDF vers SHP » de bout en bout dans le navigateur.
 * Usage : node tests/site/pdf-to-shp.mjs [--save=dossier]
 * 1. PDF vectoriel sans géoréférencement → ZIP relu : .shp/.shx/.dbf validés octet par octet
 *    (en-têtes, longueurs, emprises, index), exactement points/polylignes/polygones (pas de multipoints
 *    vide), pas de .prj, coordonnées en mm, attributs id_obj uniques, categorie par style.
 * 2. Même dessin en GeoPDF (/VP /Measure GPTS/LPTS, EPSG 4326, dictionnaire dans un flux d'objets
 *    compressé) → coordonnées lon/lat attendues et .prj WGS 84.
 * 3. PDF de 2 pages → toujours un seul fichier par type, attribut page.
 * 4. Calques OCG : un seul fichier par type, categorie et calque_src = calque ; points d'un même trait → MultiPoint.
 * 5. Barbules : traits courts accrochés à la ligne d'un autre calque prennent sa categorie (calque_src d'origine
 *    gardé) ; trait isolé et trait touchant seulement une grille gardent la leur ; option décochée = aucun rattachement.
 * Nécessite le réseau (pdf.js chargé depuis le CDN, comme dans l'outil). Échec : code 1.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync, inflateRawSync } from 'node:zlib';
import { launch, serve, sleep } from './browser.mjs';

const ROOT = resolve(fileURLToPath(import.meta.url), '../../..');
const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, '').split('=')).map(([k, v]) => [k, v ?? true]));
const MM = 25.4 / 72;

/** PDF minimal (latin1) ; un objet = chaîne ou Buffer ; xref calculée. */
function makePdf(objects) {
  const chunks = [Buffer.from('%PDF-1.5\n', 'latin1')];
  let len = chunks[0].length;
  const offsets = [];
  const push = (b) => { chunks.push(b); len += b.length; };
  objects.forEach((body, i) => {
    offsets.push(len);
    push(Buffer.from(`${i + 1} 0 obj\n`, 'latin1')); push(Buffer.isBuffer(body) ? body : Buffer.from(body, 'latin1')); push(Buffer.from('\nendobj\n', 'latin1'));
  });
  const xref = len;
  push(Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`, 'latin1'));
  return Buffer.concat(chunks);
}
const stream = (s) => `<< /Length ${Buffer.byteLength(s, 'latin1')} >>\nstream\n${s}\nendstream`;
const DRAWING = stream([
  '1 0 0 RG 2 w 50 50 m 300 50 l S', // trait rouge → ligne
  '[6 3] 0 d 50 80 m 300 80 l S', // même trait en tirets → autre catégorie
  '[0 4] 0 d 50 110 m 300 110 l S [] 0 d', // même trait en pointillés → autre catégorie
  '0 0 1 RG 0.5 w 60 100 200 120 re S', // rectangle bleu fermé → polygone
  '0 g 1 w 100 400 m 150 500 250 500 300 400 c S', // courbe (trait encore bleu) → ligne
  '0 0.5 0 rg 350 300 100 80 re f', // aplat vert → polygone
  '1 1 1 rg 0 0 595 842 re f', // aplat blanc → ignoré
  '0 0 0 RG 1 w 200 600 m 200 600 l S', // tracé ponctuel → point
  'BT /F1 18 Tf 0 0 0 rg 72 700 Td (Plan d\'\xE9tage) Tj ET', // texte accentué → point TEXTE
].join('\n'));
const FONT = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
const PAGE = (vp = '') => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] ${vp}/Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>`;

const PLAIN = makePdf(['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', PAGE(), DRAWING, FONT]);

// GeoPDF : longitude = 2 + x/595, latitude = 48 + y/842 ; /VP dans un flux d'objets Flate (objet 6).
const VP = '<< /Type /Viewport /BBox [0 0 595 842] /Measure << /Type /Measure /Subtype /GEO /Bounds [0 0 0 1 1 1 1 0] /GPTS [48 2 49 2 49 3 48 3] /LPTS [0 0 0 1 1 1 1 0] /GCS << /Type /GEOGCS /EPSG 4326 >> >> >>';
const objStmBody = `6 0 ${VP}`;
const objStm = deflateSync(Buffer.from(objStmBody, 'latin1'));
const GEO = makePdf([
  '<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', PAGE('/VP [6 0 R] '), DRAWING, FONT,
  Buffer.concat([Buffer.from(`<< /Type /ObjStm /N 1 /First 4 /Filter /FlateDecode /Length ${objStm.length} >>\nstream\n`, 'latin1'), objStm, Buffer.from('\nendstream', 'latin1')]),
]);
// pdf.js ne connaît l'objet 6 que via la xref : on garde un objet 6 « libre » ici, le test vise la lecture du flux par l'outil.

const TWO = makePdf(['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 >>', PAGE(), DRAWING, FONT, PAGE()]);

/** Lit un ZIP (ZipWriter : stocké ou deflate) → { nom: Buffer }, CRC et tailles vérifiés. */
function unzip(buf) {
  const files = {};
  let o = 0;
  while (buf.readUInt32LE(o) === 0x04034b50) {
    const size = buf.readUInt32LE(o + 18), n = buf.readUInt16LE(o + 26), extra = buf.readUInt16LE(o + 28);
    const name = buf.subarray(o + 30, o + 30 + n).toString('utf8');
    const stored = buf.subarray(o + 30 + n + extra, o + 30 + n + extra + size);
    const data = buf.readUInt16LE(o + 8) === 8 ? inflateRawSync(stored) : stored;
    if (data.length !== buf.readUInt32LE(o + 22) || crc32(data) !== buf.readUInt32LE(o + 14)) throw new Error(`${name} : taille ou CRC du ZIP faux`);
    files[name] = data;
    o += 30 + n + extra + size;
  }
  return files;
}

/** Valide un jeu .shp/.shx/.dbf ; renvoie { type, recs: [[x,y]…], rows: [{champ: valeur}] }. */
function readShapefile(shp, shx, dbf) {
  const assert = (ok, msg) => { if (!ok) throw new Error(msg); };
  for (const [b, name] of [[shp, 'shp'], [shx, 'shx']]) {
    assert(b.readInt32BE(0) === 9994, `${name} : code 9994`);
    assert(b.readInt32BE(24) * 2 === b.length, `${name} : longueur d'en-tête ${b.readInt32BE(24) * 2} ≠ ${b.length}`);
    assert(b.readInt32LE(28) === 1000, `${name} : version 1000`);
  }
  const type = shp.readInt32LE(32);
  assert(shx.readInt32LE(32) === type, 'shx : même type');
  const bbox = [0, 1, 2, 3].map((k) => shp.readDoubleLE(36 + 8 * k));
  assert(bbox.every((v, k) => v === shx.readDoubleLE(36 + 8 * k)), 'shx : même emprise');
  const recs = [], all = [Infinity, Infinity, -Infinity, -Infinity];
  let o = 100, i = 0;
  while (o < shp.length) {
    assert(shp.readInt32BE(o) === i + 1, `enregistrement ${i + 1} : numéro`);
    const len = shp.readInt32BE(o + 4) * 2;
    assert(shx.readInt32BE(100 + 8 * i) * 2 === o && shx.readInt32BE(104 + 8 * i) * 2 === len, `enregistrement ${i + 1} : index shx`);
    const c = o + 8;
    assert(shp.readInt32LE(c) === type, `enregistrement ${i + 1} : type`);
    let pts;
    if (type === 1) { assert(len === 20, 'point : 20 octets'); pts = [[shp.readDoubleLE(c + 4), shp.readDoubleLE(c + 12)]]; }
    else if (type === 8) {
      const n = shp.readInt32LE(c + 36);
      assert(len === 40 + 16 * n, `multipoint ${i + 1} : longueur`);
      pts = [];
      for (let k = 0; k < n; k++) pts.push([shp.readDoubleLE(c + 40 + 16 * k), shp.readDoubleLE(c + 48 + 16 * k)]);
    } else {
      const parts = shp.readInt32LE(c + 36), n = shp.readInt32LE(c + 40);
      assert(len === 44 + 4 * parts + 16 * n, `enregistrement ${i + 1} : longueur`);
      pts = [];
      for (let k = 0; k < n; k++) pts.push([shp.readDoubleLE(c + 44 + 4 * parts + 16 * k), shp.readDoubleLE(c + 52 + 4 * parts + 16 * k)]);
      const rb = [0, 1, 2, 3].map((k) => shp.readDoubleLE(c + 4 + 8 * k));
      assert(rb[0] === Math.min(...pts.map((p) => p[0])) && rb[3] === Math.max(...pts.map((p) => p[1])), `enregistrement ${i + 1} : emprise`);
      if (type === 5) {
        assert(pts[0][0] === pts.at(-1)[0] && pts[0][1] === pts.at(-1)[1], 'polygone fermé');
        let area = 0;
        for (let k = 0; k < pts.length - 1; k++) area += (pts[k + 1][0] - pts[k][0]) * (pts[k + 1][1] + pts[k][1]);
        assert(area > 0, 'polygone : anneau en sens horaire');
      }
    }
    for (const [x, y] of pts) { all[0] = Math.min(all[0], x); all[1] = Math.min(all[1], y); all[2] = Math.max(all[2], x); all[3] = Math.max(all[3], y); }
    recs.push(pts);
    o += 8 + len; i++;
  }
  assert(o === shp.length && shx.length === 100 + 8 * i, 'tailles shp/shx cohérentes');
  assert(bbox.every((v, k) => v === all[k]), `emprise du fichier ${bbox} ≠ ${all}`);
  // dBase
  const n = dbf.readUInt32LE(4), headLen = dbf.readUInt16LE(8), recLen = dbf.readUInt16LE(10);
  assert(dbf[0] === 3, 'dbf : version 3');
  assert(n === recs.length, `dbf : ${n} lignes ≠ ${recs.length} formes`);
  assert(dbf.length === headLen + n * recLen + 1 && dbf.at(-1) === 0x1a && dbf[headLen - 1] === 0x0d, 'dbf : tailles et terminateurs');
  const fields = [];
  for (let f = 32; dbf[f] !== 0x0d; f += 32) fields.push([dbf.subarray(f, f + 11).toString('latin1').replace(/\0.*$/, ''), String.fromCharCode(dbf[f + 11]), dbf[f + 16]]);
  assert(1 + fields.reduce((s, f) => s + f[2], 0) === recLen, 'dbf : longueur d\'enregistrement');
  const rows = [];
  for (let r = 0; r < n; r++) {
    let p = headLen + r * recLen + 1;
    const row = {};
    for (const [name, t, l] of fields) { const s = dbf.subarray(p, p + l).toString('utf8').trim(); row[name] = t === 'N' ? Number(s) : s; p += l; }
    rows.push(row);
  }
  return { type, recs, rows, bbox };
}

const { base, server } = await serve(ROOT);
const browser = await launch();
const { cdp, evaluate, waitFor } = browser;
const failures = [];
const check = (ok, msg) => { console.log(`${ok ? 'OK ' : 'KO '} ${msg}`); if (!ok) failures.push(msg); };
const near = (a, b, eps = 1e-6) => Math.abs(a - b) < eps;

async function convert(name, bytes, attach = true) {
  await evaluate(`(() => {
    window.__dl = [];
    if (!window.__hooked) {
      window.__hooked = true;
      const orig = URL.createObjectURL;
      URL.createObjectURL = (b) => { if (b?.type === 'application/zip') window.__dl.push(b); return orig(b); };
      HTMLAnchorElement.prototype.click = function () {};
    }
    document.querySelector('[data-role="attach"]').checked = ${attach};
    const input = document.querySelector('[data-dropzone="pdf"] input[type=file]');
    const dt = new DataTransfer();
    dt.items.add(new File([Uint8Array.from(atob('${bytes.toString('base64')}'), (c) => c.charCodeAt(0))], '${name}', { type: 'application/pdf' }));
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    document.querySelector('[data-role="convert"]').click();
  })()`);
  await waitFor(`document.querySelector('[data-role="convert"] span')?.textContent.startsWith('Convertir') && !document.querySelector('[data-role="convert"]').disabled`, 30000);
  const r = await evaluate(`(async () => ({
    zips: await Promise.all(window.__dl.map(async (b) => btoa(Array.from(new Uint8Array(await b.arrayBuffer()), (c) => String.fromCharCode(c)).join('')))),
    status: document.body.innerText,
  }))()`);
  return { zips: r.zips.map((z) => unzip(Buffer.from(z, 'base64'))), status: r.status };
}

// Talus : ligne HAUT (calque 6), 8 barbules accrochées + 1 isolée + 1 sur la grille (calque 7 BARB), grille (calque 8),
// 6 tirets posés sur la ligne HAUT (calque 9 TIRETS : pas des barbules).
const TALUS = makePdf([
  '<< /Type /Catalog /Pages 2 0 R /OCProperties << /OCGs [6 0 R 7 0 R 8 0 R 9 0 R] /D << /ON [6 0 R 7 0 R 8 0 R 9 0 R] >> >> >>',
  '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
  '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> /Properties << /H 6 0 R /B 7 0 R /G 8 0 R /T 9 0 R >> >> /Contents 4 0 R >>',
  stream([
    '/OC /H BDC 1 0 0 RG 1 w 100 100 m 400 100 l 400 300 l S EMC',
    `/OC /B BDC 0 G 0.7 w ${[110, 140, 170, 200, 230, 260, 290, 320].map((x) => `${x} 100 m ${x} 94 l S`).join(' ')} 50 600 m 50 594 l S 200 500 m 200 494 l S EMC`,
    '/OC /G BDC 0.5 G 0.3 w 0 500 m 595 500 l S EMC',
    `/OC /T BDC 0 0 1 RG 0.5 w ${[120, 160, 200, 240, 280, 320].map((x) => `${x} 100 m ${x + 8} 100 l S`).join(' ')} EMC`,
  ].join('\n')),
  FONT,
  '<< /Type /OCG /Name (HAUT) >>', '<< /Type /OCG /Name (BARB) >>', '<< /Type /OCG /Name (GRILLE) >>', '<< /Type /OCG /Name (TIRETS) >>',
]);

const TYPES = { points: 1, multipoints: 8, polylignes: 3, polygones: 5 };
/**
 * Couches du ZIP : { polylignes: { type, recs, rows, bbox } }, chaque jeu validé. Vérifie : seulement des noms de
 * couche attendus, jeu complet (.shp/.shx/.dbf/.cpg), type conforme, au moins un enregistrement, id_obj uniques.
 */
function layers(files) {
  const out = {};
  for (const n of Object.keys(files)) {
    const [b, ext] = n.split('.');
    if (!(b in TYPES) || !['shp', 'shx', 'dbf', 'cpg', 'prj'].includes(ext)) throw new Error(`fichier inattendu : ${n}`);
    if (ext !== 'shp') continue;
    if (!files[`${b}.cpg`] || files[`${b}.cpg`].toString() !== 'UTF-8') throw new Error(`${b}.cpg manquant`);
    const sf = readShapefile(files[`${b}.shp`], files[`${b}.shx`], files[`${b}.dbf`]);
    if (sf.type !== TYPES[b]) throw new Error(`${b} : type ${sf.type} ≠ ${TYPES[b]}`);
    if (!sf.recs.length) throw new Error(`${b} : couche vide écrite`);
    out[b] = sf;
  }
  const ids = Object.values(out).flatMap((l) => l.rows.map((r) => r.id_obj));
  if (new Set(ids).size !== ids.length || ids.some((v) => !(v > 0))) throw new Error('id_obj non uniques');
  return out;
}

// Calques OCG : objet 6 « Bâtiments » (2 traits de styles différents), objet 7 « Routes » (aplat + texte), un trait hors calque.
const OCG = makePdf([
  '<< /Type /Catalog /Pages 2 0 R /OCProperties << /OCGs [6 0 R 7 0 R] /D << /Order [6 0 R 7 0 R] /ON [6 0 R 7 0 R] >> >> >>',
  '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
  '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> /Properties << /OC1 6 0 R /OC2 7 0 R >> >> /Contents 4 0 R >>',
  stream([
    '/OC /OC1 BDC 1 0 0 RG 1 w 10 10 m 100 10 l S 0 0 1 RG 3 w [6 3] 0 d 10 20 m 100 20 l S [] 0 d EMC',
    '/OC /OC2 BDC 0 0 1 rg 200 200 50 50 re f BT /F1 12 Tf 0 0 0 rg 72 700 Td (Mur) Tj ET 0 G 1 w 10 600 m 10 600 l 30 600 m 30 600 l 50 600 m 50 600 l S EMC',
    '0 G 1 w 300 300 m 400 400 l S',
  ].join('\n')),
  FONT,
  '<< /Type /OCG /Name (B\xE2timents) >>',
  '<< /Type /OCG /Name (Routes) >>',
]);

try {
  await cdp('Page.navigate', { url: `${base}#pdf-to-shp` });
  check(await waitFor(`!!document.querySelector('[data-dropzone="pdf"] input[type=file]')`), 'outil ouvert');

  // 1. Sans géoréférencement.
  const p = await convert('plan.pdf', PLAIN);
  check(p.zips.length === 1, `PDF vectoriel : un ZIP (${p.zips.length})`);
  if (p.zips.length) {
    const f = p.zips[0];
    console.log('   fichiers :', Object.keys(f).join(' '));
    const L = layers(f);
    check(Object.keys(L).sort().join() === 'points,polygones,polylignes', `un fichier par type présent, pas de multipoints vide (${Object.keys(L)})`);
    check(L.polylignes.recs.length === 4, 'polylignes : 3 traits rouges + courbe');
    check(L.polygones.recs.length === 2, 'polygones : rectangle + aplat (blanc ignoré)');
    check(L.points.recs.length === 2, 'points : point + texte');
    const attr = (k) => L.polylignes.rows.map((r) => r[k]).sort().join(' ');
    check(attr('tirets') === 'plein plein pointilles tirets' && attr('couleur') === '#0000ff #ff0000 #ff0000 #ff0000', `attributs tirets et couleur (${attr('tirets')} / ${attr('couleur')})`);
    const dashed = L.polylignes.rows.find((r) => r.tirets === 'tirets');
    check(near(dashed.epaisseur, 2 * MM, 1e-3), 'attribut epaisseur en mm');
    check(dashed.categorie === 'trait #ff0000 0.71 mm tirets' && dashed.calque_src === '', `sans calque : categorie par style (${dashed.categorie})`);
    const red = L.polylignes.recs[L.polylignes.rows.findIndex((r) => r.couleur === '#ff0000' && r.tirets === 'plein')];
    check(red && near(red[0][0], 50 * MM, 1e-3) && near(red[0][1], 50 * MM, 1e-3), 'unités brutes : mm sur papier, Y vers le haut');
    const txt = L.points.rows.find((r) => r.texte_lbl);
    check(txt?.texte_lbl === 'Plan d\'étage' && txt.categorie === 'texte', `attribut texte_lbl en UTF-8 (${txt?.texte_lbl})`);
    check(!Object.keys(f).some((n) => n.endsWith('.prj')), 'pas de .prj');
    check(/millimètres sur le papier/.test(p.status), 'interface : absence de géoréférencement signalée');
    if (args.save) { mkdirSync(args.save, { recursive: true }); for (const [n, b] of Object.entries(f)) writeFileSync(join(args.save, n), b); writeFileSync(join(args.save, 'geo.pdf'), GEO); }
  }

  // 2. GeoPDF.
  const g = await convert('carte.pdf', GEO);
  check(g.zips.length === 1, 'GeoPDF : un ZIP');
  if (g.zips.length) {
    const f = g.zips[0], L = layers(f);
    const red = L.polylignes.recs[L.polylignes.rows.findIndex((r) => r.couleur === '#ff0000' && r.tirets === 'plein')];
    check(red && near(red[0][0], 2 + 50 / 595) && near(red[0][1], 48 + 50 / 842) && near(red[1][0], 2 + 300 / 595), `GeoPDF : lon/lat attendues (${red?.[0]})`);
    check(L.polylignes.bbox[0] > 2 && L.polylignes.bbox[2] < 3 && L.polylignes.bbox[1] > 48 && L.polylignes.bbox[3] < 49, 'GeoPDF : emprise dans [2,3]×[48,49]');
    check(['points', 'polylignes', 'polygones'].every((b) => /WGS_1984/.test(f[`${b}.prj`]?.toString() || '')), 'GeoPDF : .prj WGS 84 par couche');
    check(/Coordonnées réelles/.test(g.status), 'interface : géoréférencement signalé');
  }

  // 3. Deux pages : toujours un fichier par type.
  const t = await convert('deux.pdf', TWO);
  if (t.zips.length) {
    const L = layers(t.zips[0]);
    check(L.polylignes.recs.length === 8 && L.polylignes.rows.filter((r) => r.page === 2).length === 4, '2 pages : un seul polylignes.shp, attribut page');
  } else check(false, '2 pages : un ZIP');

  // 4. Calques OCG.
  const o = await convert('calques.pdf', OCG);
  if (o.zips.length) {
    const L = layers(o.zips[0]);
    console.log('   couches :', Object.keys(L).sort().join(' '));
    const cats = (b) => [...new Set(L[b]?.rows.map((r) => r.categorie))].sort().join('|');
    check(L.polylignes.recs.length === 3 && cats('polylignes') === 'Bâtiments|trait #000000 0.35 mm plein', `calques : categorie = calque, hors calque = style (${cats('polylignes')})`);
    check(L.polylignes.rows.filter((r) => r.calque_src === 'Bâtiments').length === 2 && L.polylignes.rows.some((r) => r.tirets === 'tirets'), 'attribut calque_src (accents) et tirets');
    check(cats('polygones') === 'Routes' && L.points.rows.find((r) => r.texte_lbl === 'Mur')?.categorie === 'Routes', 'aplat et texte du calque Routes');
    check(L.multipoints?.recs.length === 1 && L.multipoints.recs[0].length === 3 && L.multipoints.rows[0].categorie === 'Routes', 'trois points d\'un même trait → un MultiPoint');
    check(/calques du PDF/.test(o.status), 'interface : catégories par calque signalées');
  } else check(false, 'PDF à calques : un ZIP');

  // 5. Barbules.
  const k = await convert('talus.pdf', TALUS);
  if (k.zips.length) {
    const rows = layers(k.zips[0]).polylignes.rows;
    const n = (c) => rows.filter((r) => r.categorie === c).length;
    console.log('   polylignes par categorie :', [...new Set(rows.map((r) => r.categorie))].sort().map((c) => `${c}=${n(c)}`).join(' '));
    check(n('HAUT') === 9 && rows.filter((r) => r.categorie === 'HAUT' && r.calque_src === 'BARB').length === 8, '8 barbules classées en categorie HAUT, calque_src BARB gardé');
    check(n('BARB') === 2 && n('GRILLE') === 1, 'trait isolé et trait sur la grille restent en BARB');
    check(n('TIRETS') === 6, 'tirets posés le long de la ligne : pas rattachés');
    check(rows.find((r) => r.categorie === 'HAUT' && r.calque_src === 'BARB').couleur === '#000000', 'barbule : sa propre couleur');
    check(/8 barbules classées/.test(k.status), 'interface : barbules rattachées signalées');
  } else check(false, 'talus : un ZIP');
  const k2 = await convert('talus.pdf', TALUS, false);
  if (k2.zips.length) {
    const rows = layers(k2.zips[0]).polylignes.rows;
    check(rows.filter((r) => r.categorie === 'BARB').length === 10 && rows.filter((r) => r.categorie === 'HAUT').length === 1, 'option décochée : barbules dans leur calque');
  }
} catch (e) {
  failures.push(e.message); console.error('KO', e.message);
} finally {
  await sleep(200);
  await browser.close();
  server.close();
}
if (failures.length) { console.error(`\n${failures.length} échec(s)`); process.exit(1); }
console.log('\nPDF vers SHP : tout est OK');
