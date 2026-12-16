/**
 * tests/site/pdf-to-dxf.mjs — outil « PDF vers DXF » de bout en bout dans le navigateur.
 * Usage : node tests/site/pdf-to-dxf.mjs [--save=dossier]
 * 1. PDF vectoriel généré ici (trait, rectangle, courbe, aplat, texte accentué) → DXF téléchargé,
 *    relu : structure en paires code/valeur, sections, handles uniques, entités comptées.
 * 2. PDF « scanné » (une image seule) → refusé, aucun téléchargement.
 * Nécessite le réseau (pdf.js chargé depuis le CDN, comme dans l'outil). Échec : code 1.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, serve, sleep } from './browser.mjs';

const ROOT = resolve(fileURLToPath(import.meta.url), '../../..');
const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, '').split('=')).map(([k, v]) => [k, v ?? true]));

/** PDF minimal (latin1) à partir d'objets ; xref calculée. */
function makePdf(objects) {
  let out = '%PDF-1.4\n';
  const offsets = [];
  objects.forEach((body, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${body}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}
const stream = (s) => `<< /Length ${Buffer.byteLength(s, 'latin1')} >>\nstream\n${s}\nendstream`;

const VECTOR = makePdf([
  '<< /Type /Catalog /Pages 2 0 R >>',
  '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
  '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
  stream([
    '1 0 0 RG 2 w 50 50 m 300 50 l S', // trait rouge → LINE
    '0 0 1 RG 0.5 w 60 100 200 120 re S', // rectangle bleu → LWPOLYLINE fermée
    '0 g 1 w 100 400 m 150 500 250 500 300 400 c S', // courbe de Bézier → LWPOLYLINE
    '0 0.5 0 rg 350 300 100 80 re f', // aplat vert → HATCH
    '1 1 1 rg 0 0 595 842 re f', // aplat blanc → ignoré
    'BT /F1 18 Tf 0 0 0 rg 72 700 Td (Plan d\'\xE9tage) Tj ET', // texte accentué → TEXT
  ].join('\n')),
  '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
]);

const SCAN = makePdf([
  '<< /Type /Catalog /Pages 2 0 R >>',
  '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
  '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /Im1 5 0 R >> >> /Contents 4 0 R >>',
  stream('q 595 0 0 842 0 0 cm /Im1 Do Q'),
  `<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceGray /BitsPerComponent 8 /Length 4 >>\nstream\n\x00\xFF\xFF\x00\nendstream`,
]);

/** Relit un DXF texte : paires, sections, handles, entités. */
function readDxf(text) {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  if (lines.length % 2) throw new Error('nombre de lignes impair');
  const pairs = [];
  for (let i = 0; i < lines.length; i += 2) {
    const code = Number(lines[i].trim());
    if (!Number.isInteger(lines[i].trim() === '' ? NaN : code)) throw new Error(`code de groupe invalide ligne ${i + 1} : ${lines[i]}`);
    pairs.push([code, lines[i + 1]]);
  }
  const sections = [], entities = {}, handles = new Set();
  let section = null;
  for (let i = 0; i < pairs.length; i++) {
    const [c, v] = pairs[i];
    if (c === 0 && v === 'SECTION') { section = pairs[i + 1][1]; sections.push(section); }
    else if (c === 0 && section === 'ENTITIES' && v !== 'ENDSEC') entities[v] = (entities[v] || 0) + 1;
    if ((c === 5 || c === 105) && section !== 'HEADER') {
      if (handles.has(v)) throw new Error(`handle en double : ${v}`);
      handles.add(v);
    }
    if (c === 0 && v === 'ENDSEC') section = null;
  }
  if (pairs.at(-1)[1] !== 'EOF') throw new Error('EOF manquant');
  const seed = parseInt(pairs[pairs.findIndex(([c, v]) => c === 9 && v === '$HANDSEED') + 1][1], 16);
  if (!([...handles].every((h) => parseInt(h, 16) < seed))) throw new Error('$HANDSEED trop petit');
  return { sections, entities, text };
}

const { base, server } = await serve(ROOT);
const browser = await launch();
const { cdp, evaluate, waitFor } = browser;
const failures = [];
const check = (ok, msg) => { console.log(`${ok ? 'OK ' : 'KO '} ${msg}`); if (!ok) failures.push(msg); };

async function convert(name, bytes) {
  await evaluate(`(() => {
    window.__dl = [];
    if (!window.__hooked) {
      window.__hooked = true;
      const orig = URL.createObjectURL;
      URL.createObjectURL = (b) => { if (b?.type === 'application/dxf') window.__dl.push(b); return orig(b); };
      HTMLAnchorElement.prototype.click = function () {}; // pas de vrai téléchargement
    }
    const input = document.querySelector('[data-dropzone="pdf"] input[type=file]');
    const dt = new DataTransfer();
    dt.items.add(new File([Uint8Array.from(atob('${bytes.toString('base64')}'), (c) => c.charCodeAt(0))], '${name}', { type: 'application/pdf' }));
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    document.querySelector('[data-role="convert"]').click();
  })()`);
  await waitFor(`document.querySelector('[data-role="convert"] span')?.textContent.startsWith('Convertir') && !document.querySelector('[data-role="convert"]').disabled`, 30000);
  return evaluate(`(async () => ({
    files: await Promise.all(window.__dl.map((b) => b.text())),
    svg: document.querySelectorAll('[data-role="preview"] svg').length,
  }))()`);
}

try {
  await cdp('Page.navigate', { url: `${base}#pdf-to-dxf` });
  check(await waitFor(`!!document.querySelector('[data-dropzone="pdf"] input[type=file]')`), 'outil ouvert');

  const v = await convert('plan.pdf', VECTOR);
  check(v.files.length === 1, `PDF vectoriel : un fichier téléchargé (${v.files.length})`);
  if (v.files.length) {
    const dxf = readDxf(v.files[0]);
    console.log('   entités :', JSON.stringify(dxf.entities));
    check(['HEADER', 'CLASSES', 'TABLES', 'BLOCKS', 'ENTITIES', 'OBJECTS'].every((s) => dxf.sections.includes(s)), 'sections DXF complètes');
    check(dxf.entities.LINE === 1, 'trait → 1 LINE');
    check(dxf.entities.LWPOLYLINE === 2, 'rectangle + courbe → 2 LWPOLYLINE');
    check(dxf.entities.HATCH === 1, 'aplat vert → 1 HATCH (aplat blanc ignoré)');
    check(dxf.entities.TEXT === 1 && dxf.text.includes('Plan d\'\\U+00E9tage'), 'texte accentué → TEXT avec \\U+00E9');
    check(/\n420\r?\n16711680\r?\n/.test(dxf.text), 'couleur rouge en vraie couleur (420)');
    check(v.svg === 1, 'aperçu SVG affiché');
    if (args.save) { mkdirSync(args.save, { recursive: true }); writeFileSync(join(args.save, 'plan.dxf'), v.files[0]); writeFileSync(join(args.save, 'plan.pdf'), VECTOR); writeFileSync(join(args.save, 'scan.pdf'), SCAN); }
  }

  const s = await convert('scan.pdf', SCAN);
  const text = await evaluate('document.querySelector(".doc2pdf")?.closest("section, div")?.parentElement?.innerText ?? document.body.innerText');
  check(s.files.length === 0, 'PDF scanné : aucun fichier');
  check(/scanné/.test(text), 'PDF scanné : message de refus affiché');
} finally {
  await sleep(200);
  await browser.close();
  server.close();
}
if (failures.length) { console.error(`\n${failures.length} échec(s)`); process.exit(1); }
console.log('\nPDF vers DXF : tout est OK');
