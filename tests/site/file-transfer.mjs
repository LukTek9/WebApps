/**
 * tests/site/file-transfer.mjs — outil « Transfert de fichiers par code » : gros volumes, de bout en bout.
 * Usage : node tests/site/file-transfer.mjs
 * Expéditeur et destinataire dans deux cadres de la même page, vrai transfert WebRTC.
 * 1. 2500 petits fichiers et 2 gros : lignes ajoutées au défilement, retrait et aperçu du bon fichier.
 * 2. Réception sur disque (OPFS) puis en mémoire : contenus identiques, `done` après la dernière écriture, ZIP relu.
 * 3. Écriture impossible (quota) : message clair ; annulation ; dossiers temporaires supprimés, celui d'un onglet actif gardé.
 * Nécessite le réseau (PeerJS, comme dans l'outil). Échec : code 1.
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, serve, sleep } from './browser.mjs';

const ROOT = resolve(fileURLToPath(import.meta.url), '../../..');
const failures = [];
const check = (ok, msg) => { console.log(`${ok ? 'OK ' : 'KO '} ${msg}`); if (!ok) failures.push(msg); };

/** Exécuté dans la page. */
function pageHelpers(sendUrl, recvUrl) {
  const wait = async (fn, ms = 60000) => { const end = Date.now() + ms; while (Date.now() < end) { try { const v = fn(); if (v) return v; } catch { /* pas prêt */ } await new Promise((r) => setTimeout(r, 50)); } throw new Error(`délai dépassé : ${fn}`); };
  const T = window.T = { wait };
  T.open = async (name, url) => {
    document.getElementById(name)?.remove();
    const el = Object.assign(document.createElement('iframe'), { id: name, src: url, width: 390, height: 844 });
    document.body.append(el);
    const w = await wait(() => el.contentDocument.querySelector('[data-dropzone="send"] input') && el.contentWindow);
    w.HTMLAnchorElement.prototype.click = function () { (w.saved ??= []).push(this.download); }; // pas de vrai téléchargement
    const orig = w.URL.createObjectURL;
    w.URL.createObjectURL = (b) => { if (b.type === 'application/zip') w.zip = b; return orig(b); };
    T[name] = w;
    T[`${name}$`] = (sel) => w.document.querySelector(sel);
    return true;
  };
  T.reset = async () => { document.body.replaceChildren(); await T.open('A', sendUrl); await T.open('B', recvUrl); return true; };
  T.make = (n, size, name) => { const u = new Uint8Array(size); for (let i = 0; i < size; i += 997) u[i] = (i / 997 + n * 31) & 255; const f = new File([u], name.split('/').pop(), { type: 'image/jpeg' }); Object.defineProperty(f, 'relativePath', { value: name }); return f; };
  T.add = (files) => { const input = T.A$('[data-folder-input]'); Object.defineProperty(input, 'files', { value: files, configurable: true }); input.dispatchEvent(new Event('change', { bubbles: true })); };
  T.share = async () => { T.A$('[data-action="start"]').click(); await wait(() => T.A$('[data-code]').textContent); return T.A$('[data-code]').textContent; };
  T.join = async (code) => { T.B$('[data-join]').value = code; T.B$('[data-action="connect"]').click(); await wait(() => !T.B$('[data-action="accept"]').hidden); };
  T.accept = () => T.B$('[data-action="accept"]').click();
  T.status = (n) => T[`${n}$`]('[data-status]').textContent;
  T.dirs = async () => { const out = []; for await (const k of (await navigator.storage.getDirectory()).keys()) if (k.startsWith('wat-transfer-')) out.push(k); return out; };
  /** Relit le ZIP « stocké » par son répertoire central : nom → Blob. */
  T.unzip = async (blob) => {
    const end = new DataView(await blob.slice(-22).arrayBuffer());
    const at = end.getUint32(16, true), cd = new DataView(await blob.slice(at, at + end.getUint32(12, true)).arrayBuffer());
    const out = new Map();
    for (let o = 0; o < cd.byteLength;) {
      const size = cd.getUint32(o + 24, true), nl = cd.getUint16(o + 28, true), off = cd.getUint32(o + 42, true);
      const name = new TextDecoder().decode(new Uint8Array(cd.buffer, o + 46, nl));
      if (!name.endsWith('/')) out.set(name, blob.slice(off + 30 + nl, off + 30 + nl + size)); // JSZip (ancienne version) ajoute les dossiers
      o += 46 + nl + cd.getUint16(o + 30, true);
    }
    return out;
  };
  T.zipDiff = async (files) => {
    T.B.zip = null;
    T.B$('[data-action="zip"]').click();
    const zip = await T.unzip(await wait(() => T.B.zip));
    let bad = 0;
    for (const f of files) {
      const got = zip.get(f.relativePath);
      if (got?.size !== f.size) { bad += 1; continue; }
      const [a, b] = await Promise.all([f, got].map(async (x) => new Uint8Array(await x.arrayBuffer())));
      for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) { bad += 1; break; }
    }
    return { entries: zip.size, bad };
  };
}

const { base, server } = await serve(ROOT);
const browser = await launch();
const { cdp, evaluate, waitFor } = browser;
const run = (fn, ...args) => evaluate(`(${fn})(${args.map((a) => JSON.stringify(a)).join(',')})`);
const url = (prefix = '') => `${base}${prefix}index.html#file-transfer`;

try {
  await cdp('Page.navigate', { url: `${base}robots.txt` });
  await waitFor('document.readyState === "complete"');
  await run(pageHelpers, url(process.env.SENDER), url(process.env.RECEIVER)); // SENDER / RECEIVER : dossier d'une autre version du site
  await run(() => T.reset());

  if (!process.env.SENDER) {
    const list = await run(async () => {
      T.files = Array.from({ length: 2500 }, (_, i) => T.make(i, 1000 + i, `photos/${i % 3}/IMG_${i}.jpg`));
      T.files.push(T.make(1, 60e6, 'photos/film.mp4'), T.make(2, 25e6 + 7, 'photos/film2.mp4'), T.make(3, 0, 'photos/vide.txt'));
      T.add(T.files);
      const box = T.A$('[data-send-files]'), out = { first: box.children.length, summary: T.A$('[data-send-summary]').textContent };
      box.scrollTop = box.scrollHeight;
      await T.wait(() => box.children.length > 50);
      const top = box.scrollTop, row = box.children[60];
      out.next = box.children.length;
      row.querySelector('[data-remove]').click();
      out.removed = row.querySelector('strong').textContent;
      out.left = T.A$('[data-send-summary]').textContent;
      out.jump = Math.abs(box.scrollTop - top);
      T.files.splice(60, 1);
      box.children[60].querySelector('[data-preview]').click();
      out.preview = T.A$('[data-preview-name]').textContent;
      T.A$('[data-preview-dialog]').close();
      return out;
    });
    check(list.first === 50 && list.next === 100, `50 lignes, puis 100 au défilement (${list.first}, ${list.next})`);
    check(list.summary.startsWith('2503 fichier(s)') && list.left.startsWith('2502 fichier(s)'), `totaux sur tous les fichiers (${list.left})`);
    check(list.removed === 'IMG_60.jpg' && list.preview === 'IMG_61.jpg' && list.jump < 2, `retrait et aperçu du bon fichier, défilement stable (${JSON.stringify(list)})`);
  } else await run(() => { T.files = [...Array.from({ length: 300 }, (_, i) => T.make(i, 1000 + i, `photos/IMG_${i}.jpg`)), T.make(1, 60e6, 'photos/film.mp4')]; T.add(T.files); });

  const disk = await run(async () => {
    const n = T.files.length, out = {};
    await T.join(await T.share());
    const t = performance.now();
    let rebuilt = 0;
    T.accept();
    await T.wait(() => T.B$('[data-recv-files] .fcmp-progress'));
    const last = T.B$('[data-recv-files]').children[49];
    await T.wait(() => T.A$('[data-receivers]').textContent.includes('Tout reçu'), 120000);
    out.ms = Math.round(performance.now() - t);
    out.rows = T.B$('[data-recv-files]').children.length;
    out.status = T.status('B');
    out.dirs = (await T.dirs()).length;
    return Object.assign(out, await T.zipDiff(T.files), { n });
  });
  check(disk.bad === 0 && disk.entries === disk.n, `réception sur disque : ${disk.n} fichiers identiques dans le ZIP (${JSON.stringify(disk)})`);
  if (!process.env.RECEIVER) check(disk.dirs === 1, 'un dossier temporaire pendant la réception');

  if (!process.env.SENDER && !process.env.RECEIVER) {
    // Écriture lente : l'expéditeur doit attendre, « Tout reçu » seulement après la dernière écriture.
    const slow = await run(async () => {
      await T.reset();
      const proto = T.B.FileSystemWritableFileStream.prototype, write = proto.write;
      let written = 0, sent = 0, ahead = 0;
      proto.write = async function (d) { await new Promise((r) => setTimeout(r, 150)); await write.call(this, d); written += d.byteLength; };
      const dc = T.A.RTCDataChannel.prototype, send = dc.send;
      dc.send = function (d) { if (d.byteLength) { sent += d.byteLength; ahead = Math.max(ahead, sent - written); } return send.call(this, d); };
      T.files = [T.make(5, 60e6, 'film.mp4'), T.make(6, 5000, 'a.jpg'), T.make(7, 5001, 'b.jpg')];
      T.add(T.files);
      await T.join(await T.share());
      T.accept();
      await T.wait(() => T.A$('[data-receivers]').textContent.includes('Tout reçu'), 120000);
      return { ahead, written, left: (await T.dirs()).length, ...(await T.zipDiff(T.files)) };
    });
    check(slow.ahead < 34e6 && slow.written === 60010001 && slow.bad === 0, `disque lent : avance de l'expéditeur bornée (${JSON.stringify(slow)})`);

    const quota = await run(async () => {
      await T.reset();
      let n = 0;
      const proto = T.B.FileSystemWritableFileStream.prototype, write = proto.write;
      proto.write = function (d) { n += 1; return n > 20 ? Promise.reject(new DOMException('plein', 'QuotaExceededError')) : write.call(this, d); };
      T.files = [T.make(8, 17e6, 'ok.jpg'), T.make(9, 20e6, 'film.mp4')];
      T.add(T.files);
      await T.join(await T.share());
      T.accept();
      await T.wait(() => /plein/.test(T.status('B')));
      const out = { status: T.status('B'), kept: [...T.B$('[data-recv-files]').querySelectorAll('strong')].map((x) => x.textContent).join() };
      await T.wait(() => /Déconnecté/.test(T.A$('[data-receivers]').textContent));
      return out;
    });
    check(quota.kept === 'ok.jpg', `espace plein signalé, fichier complet gardé (${JSON.stringify(quota)})`);

    const cut = await run(async () => {
      await T.reset();
      T.files = [T.make(1, 3000, 'un.jpg'), T.make(2, 4000, 'deux.jpg'), T.make(3, 200e6, 'gros.bin')];
      T.add(T.files);
      await T.join(await T.share());
      T.accept();
      await T.wait(() => /[1-9]\d* %/.test(T.B$('[data-recv-summary]').textContent));
      T.A$('[data-action="stop"]').click();
      await T.wait(() => /interrompu/.test(T.status('B')));
      const { bad } = await T.zipDiff(T.files.slice(0, 2));
      return { bad, rows: T.B$('[data-recv-files]').children.length };
    });
    check(cut.bad === 0 && cut.rows === 2, `expéditeur parti : fichiers complets gardés (${JSON.stringify(cut)})`);

    const cancel = await run(async () => {
      await T.reset();
      T.files = [T.make(1, 200e6, 'gros.bin')];
      T.add(T.files);
      const code = await T.share();
      await T.join(code);
      T.accept();
      await T.wait(() => /[1-9]\d* %/.test(T.B$('[data-recv-summary]').textContent));
      T.B$('[data-action="cancel"]').click();
      const out = { status: T.status('B'), rows: T.B$('[data-recv-files]').children.length };
      T.B.location.hash = '#'; // démontage de l'outil
      // Reste d'un onglet fermé, et dossier d'un onglet encore actif (verrou pris).
      const root = await navigator.storage.getDirectory();
      for (const d of ['wat-transfer-mort', 'wat-transfer-actif']) await root.getDirectoryHandle(d, { create: true });
      let free;
      await new Promise((ok) => { navigator.locks.request('wat-transfer-actif', () => { ok(); return new Promise((r) => { free = r; }); }); });
      await T.open('B', T.B.location.href.replace(/#.*/, '#file-transfer'));
      let dirs;
      for (let i = 0; i < 60; i++) { dirs = await T.dirs(); if (dirs.length === 1) break; await new Promise((r) => setTimeout(r, 100)); }
      free(); await root.removeEntry('wat-transfer-actif', { recursive: true });
      return { ...out, dirs: dirs.join() };
    });
    check(cancel.status === 'Réception annulée.' && cancel.rows === 0 && cancel.dirs === 'wat-transfer-actif', `annulation et ménage du disque (${JSON.stringify(cancel)})`);

    const memory = await run(async () => {
      await T.reset();
      T.B.navigator.storage.getDirectory = () => Promise.reject(new DOMException('refusé', 'SecurityError')); // navigation privée
      T.files = [...Array.from({ length: 120 }, (_, i) => T.make(i, 3000 + i, `d/IMG_${i}.jpg`)), T.make(4, 5e6, 'x.bin')];
      T.add(T.files);
      await T.join(await T.share());
      T.accept();
      await T.wait(() => T.A$('[data-receivers]').textContent.includes('Tout reçu'));
      const box = T.B$('[data-recv-files]');
      box.scrollTop = box.scrollHeight;
      await T.wait(() => box.children.length === 100);
      box.children[77].querySelector('[data-save]').click();
      return { save: T.B.saved.at(-1), ...(await T.zipDiff(T.files)) };
    });
    check(memory.bad === 0 && memory.entries === 121 && memory.save === 'IMG_77.jpg', `repli en mémoire (${JSON.stringify(memory)})`);
  }
} catch (e) {
  check(false, e.message);
  console.log(await run(() => [T.status('A'), T.status('B'), T.A$('[data-receivers]').textContent]).catch(() => ''));
} finally {
  await sleep(200);
  await browser.close();
  server.close();
}
if (failures.length) { console.error(`\n${failures.length} échec(s)`); process.exit(1); }
console.log('\nTransfert de fichiers : tout est OK');
