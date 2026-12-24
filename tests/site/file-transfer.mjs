/**
 * tests/site/file-transfer.mjs — outil « Transfert de fichiers par code » : gros volumes, de bout en bout.
 * Usage : node tests/site/file-transfer.mjs
 * Expéditeur et destinataire dans deux cadres de la même page, vrai transfert WebRTC.
 * 1. 2500 petits fichiers et 2 gros : lignes ajoutées au défilement, retrait et aperçu du bon fichier.
 * 2. Réception sur disque (OPFS) puis en mémoire : contenus identiques, `done` après la dernière écriture, ZIP relu.
 * 3. Écriture impossible (quota) : message clair ; annulation ; dossiers temporaires supprimés, celui d'un onglet actif gardé.
 * 4. Dossier de réception choisi avant ou après, « Enregistrer sous » : sélecteurs natifs simulés (non automatisables), dossiers et écritures réels (OPFS).
 * 5. Anti-veille : `navigator.wakeLock` et visibilité de la page simulés.
 * Nécessite le réseau (bibliothèque PeerJS sur CDN) ; signalisation relayée dans la page. Échec : code 1.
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
  // Signalisation relayée ici : le serveur public PeerJS bloque l'adresse IP (429) après trop d'essais. WebRTC reste réel.
  const peers = new Map();
  const Relay = class {
    constructor(url) {
      this.id = new URL(url).searchParams.get('id'); this.readyState = 0;
      setTimeout(() => { this.readyState = 1; peers.set(this.id, this); this.onopen?.({}); this.say({ type: 'OPEN' }); });
    }
    say(m) { setTimeout(() => this.onmessage?.({ data: JSON.stringify(m) })); }
    send(data) {
      const m = JSON.parse(data);
      if (!m.dst) return; // HEARTBEAT
      if (peers.has(m.dst)) peers.get(m.dst).say({ ...m, src: this.id }); else this.say({ type: 'EXPIRE', src: m.dst, dst: this.id });
    }
    close() { this.readyState = 3; if (peers.get(this.id) === this) peers.delete(this.id); }
  };
  T.open = async (name, url) => {
    document.getElementById(name)?.remove();
    const el = Object.assign(document.createElement('iframe'), { id: name, src: url, width: 390, height: 844 });
    document.body.append(el);
    const w = await wait(() => el.contentDocument.querySelector('[data-dropzone="send"] input') && el.contentWindow);
    w.HTMLAnchorElement.prototype.click = function () { (w.saved ??= []).push(this.download); }; // pas de vrai téléchargement
    for (const k of ['showDirectoryPicker', 'showSaveFilePicker']) w[k] = undefined; // vraie fenêtre système : bloquerait le test
    const orig = w.URL.createObjectURL;
    w.URL.createObjectURL = (b) => { if (b.type === 'application/zip') w.zip = b; return orig(b); };
    w.WebSocket = Relay;
    T[name] = w;
    T[`${name}$`] = (sel) => w.document.querySelector(sel);
    return true;
  };
  /** Remplace les sélecteurs natifs de B ; le « dossier de l'utilisateur » est un vrai dossier OPFS, vidé à chaque appel. */
  T.pickers = async () => {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry('Mes photos', { recursive: true }).catch(() => {});
    T.folder = await root.getDirectoryHandle('Mes photos', { create: true });
    T.picked = [];
    T.cancelPick = false;
    const answer = (make) => async (o) => { T.picked.push(o.suggestedName ?? 'dossier'); if (T.cancelPick) throw new T.B.DOMException('annulé', 'AbortError'); return make(o); };
    T.B.showDirectoryPicker = answer(() => T.folder);
    T.B.showSaveFilePicker = answer((o) => T.folder.getFileHandle(o.suggestedName, { create: true }));
  };
  T.put = async (path, text) => { const segs = path.split('/'), name = segs.pop(); let d = T.folder; for (const x of segs) d = await d.getDirectoryHandle(x, { create: true }); const w = await (await d.getFileHandle(name, { create: true })).createWritable(); await w.write(text); await w.close(); };
  T.tree = async (dir = T.folder, at = '') => { const out = {}; for await (const [k, h] of dir.entries()) { if (h.kind === 'directory') Object.assign(out, await T.tree(h, `${at}${k}/`)); else try { out[at + k] = await h.getFile(); } catch { /* supprimé entre-temps */ } } return out; };
  T.same = async (a, b) => { if (a?.size !== b?.size) return false; const [x, y] = await Promise.all([a, b].map(async (z) => new Uint8Array(await z.arrayBuffer()))); return x.every((v, i) => v === y[i]); };
  T.visible = () => [...T.B.document.querySelectorAll('[data-action]')].filter((b) => !b.hidden && /accept|save|zip/.test(b.dataset.action)).map((b) => b.dataset.action).join();
  T.click = (action) => T.B$(`[data-action="${action}"]`).click();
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

    // Téléphone : chaque lecture de fichier coûte cher, quelle que soit sa taille.
    const reads = await run(async () => {
      await T.reset();
      T.files = [T.make(1, 40e6 + 3, 'film.mp4'), T.make(0, 0, 'vide.txt'), ...Array.from({ length: 10 }, (_, i) => T.make(i, 4e6 + i, `IMG_${i}.jpg`))];
      let n = 0;
      for (const f of T.files) {
        const slice = f.slice;
        f.slice = function (...a) { const b = slice.apply(this, a), read = b.arrayBuffer; b.arrayBuffer = async () => { n += 1; await new Promise((r) => setTimeout(r, 300)); return read.call(b); }; return b; };
      }
      T.add(T.files);
      await T.join(await T.share());
      const t = performance.now();
      T.accept();
      await T.wait(() => T.A$('[data-receivers]').textContent.includes('Tout reçu'), 30000);
      const out = { ms: Math.round(performance.now() - t), reads: n };
      T.files.forEach((f) => { delete f.slice; });
      return { ...out, ...(await T.zipDiff(T.files)) };
    });
    check(reads.reads < 30 && reads.bad === 0 && reads.entries === 12, `lectures lentes : peu de lectures, contenus identiques (${JSON.stringify(reads)})`);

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

    const space = await run(async () => {
      const out = [], GB = 1024 ** 3, block = new Blob([new Uint8Array(2 ** 26)]);
      for (const granted of [false, true]) { // stockage persistant refusé, puis accordé
        await T.reset();
        let free = 10 * GB;
        T.B.navigator.storage.estimate = async () => ({ quota: free + 5, usage: 5 });
        T.B.navigator.storage.persist = async () => { if (granted) free = 100 * GB; return granted; };
        T.add([new File(Array(170).fill(block), 'gros.bin')]);
        await T.join(await T.share());
        T.accept();
        await T.wait(() => /en cours/.test(T.status('B')));
        out.push(T.status('B'));
        T.click('cancel');
      }
      return out;
    });
    check(/10 Go libres/.test(space[0]) && !/libres/.test(space[1]), `aucune limite de taille : réception lancée même au-delà de l'espace annoncé (${JSON.stringify(space)})`);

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

    const folder = await run(async () => {
      await T.reset(); await T.pickers();
      await T.put('photos/a.jpg', 'déjà là');
      T.files = [...Array.from({ length: 60 }, (_, i) => T.make(i, 2000 + i, `photos/${i % 2}/IMG_${i}.jpg`)), T.make(1, 3000, 'photos/a.jpg'), T.make(2, 3001, 'photos/A.jpg'), T.make(3, 0, 'photos/vide.txt'), T.make(4, 30e6 + 5, 'film.mp4')];
      T.add(T.files);
      await T.join(await T.share());
      const out = { offered: T.visible() };
      T.cancelPick = true; T.click('accept-folder');
      await T.wait(() => /Aucun dossier/.test(T.status('B')));
      out.afterCancel = T.visible();
      T.cancelPick = false; T.click('accept-folder');
      await T.wait(() => /Tout reçu.*enregistré : tout/.test(T.A$('[data-receivers]').textContent));
      Object.assign(out, { status: T.status('B'), done: T.visible(), saveButtons: T.B.document.querySelectorAll('[data-save]').length, temp: (await T.dirs()).length });
      const tree = await T.tree();
      out.count = Object.keys(tree).length;
      out.kept = await tree['photos/a.jpg'].text();
      out.bad = 0;
      for (const f of T.files) if (!(await T.same(f, tree[f.relativePath.replace(/a\.jpg$/i, (x) => `${x[0]} (1).jpg`)]))) out.bad += 1;
      T.B$('[data-recv-files]').children[3].querySelector('[data-preview]').click();
      await T.wait(() => T.B$('[data-preview-body] img, [data-preview-body] p'));
      out.preview = T.B$('[data-preview-name]').textContent;
      T.B.location.hash = '#';
      await new Promise((r) => setTimeout(r, 500));
      out.afterUnmount = Object.keys(await T.tree()).length;
      return out;
    });
    check(folder.offered === 'accept,accept-folder' && folder.afterCancel === folder.offered && folder.done === '' && folder.saveButtons === 0, `dossier choisi avant : boutons, annulation du sélecteur (${JSON.stringify(folder)})`);
    check(folder.count === 65 && folder.kept === 'déjà là' && folder.bad === 0 && folder.temp === 0 && folder.afterUnmount === 65, 'dossier choisi avant : contenus identiques, rien d\'écrasé ni de supprimé');

    const partial = await run(async () => {
      const out = {};
      for (const how of ['cancel', 'stop', 'unmount']) {
        await T.reset(); await T.pickers();
        await T.put('gros.bin', 'à moi');
        T.files = [T.make(1, 4000, 'un.jpg'), T.make(2, 200e6, 'gros.bin')];
        T.add(T.files);
        await T.join(await T.share());
        T.click('accept-folder');
        await T.wait(() => /[1-9]\d* %/.test(T.B$('[data-recv-summary]').textContent));
        const during = Object.keys(await T.tree()).sort().join();
        if (how === 'cancel') T.click('cancel'); else if (how === 'stop') T.A$('[data-action="stop"]').click(); else T.B.location.hash = '#';
        let tree;
        for (let i = 0; i < 100; i++) { tree = await T.tree(); if (Object.keys(tree).length === 2) break; await new Promise((r) => setTimeout(r, 50)); }
        out[how] = [during, Object.keys(tree).sort().join(), await tree['gros.bin'].text(), await T.same(T.files[0], tree['un.jpg']), how === 'unmount' ? '' : T.status('B')];
      }
      return out;
    });
    check(Object.values(partial).every((x) => x[0].includes('gros (1).bin') && x[1] === 'gros.bin,un.jpg' && x[2] === 'à moi' && x[3]), `dossier : fichier partiel retiré, le reste gardé (${JSON.stringify(partial)})`);

    const denied = await run(async () => {
      const out = {};
      for (const name of ['NotAllowedError', 'QuotaExceededError']) {
        await T.reset(); await T.pickers();
        const proto = T.folder.constructor.prototype, get = proto.getFileHandle; // OPFS partagé par les cadres : prototype de cette page
        let n = 0;
        T.folder.getFileHandle = function (k, o) { if (o?.create && (n += 1) > 1) return Promise.reject(new DOMException('x', name)); return get.call(this, k, o); };
        T.files = [T.make(1, 4000, 'un.jpg'), T.make(2, 5000, 'deux.jpg'), T.make(3, 5000, 'trois.jpg')];
        T.add(T.files);
        await T.join(await T.share());
        T.click('accept-folder');
        await T.wait(() => /arrêtée/.test(T.status('B')));
        out[name] = [T.status('B'), Object.keys(await T.tree()).join()];
      }
      return out;
    });
    check(/accès refusé/.test(denied.NotAllowedError[0]) && /plein/.test(denied.QuotaExceededError[0]) && Object.values(denied).every((x) => x[1] === 'un.jpg'), `dossier : accès refusé et disque plein signalés (${JSON.stringify(denied)})`);

    const after = await run(async () => {
      await T.reset(); await T.pickers();
      await T.put('seul.jpg', 'ancien');
      T.files = [T.make(1, 4000, 'seul.jpg')];
      T.add(T.files);
      await T.join(await T.share());
      T.accept();
      await T.wait(() => T.A$('[data-receivers]').textContent.includes('Tout reçu'));
      const out = { one: T.visible() };
      T.cancelPick = true; T.click('save-folder');
      await T.wait(() => /annulé/.test(T.status('B')));
      T.cancelPick = false; T.click('save-folder');
      await T.wait(() => /enregistré\(s\) dans/.test(T.status('B')));
      let tree = await T.tree();
      out.folder = [Object.keys(tree).sort().join(), await tree['seul.jpg'].text(), await T.same(T.files[0], tree['seul (1).jpg'])];
      // Plusieurs fichiers : « Enregistrer sous » pour un fichier et le ZIP, aucune fenêtre pour « Tout enregistrer ».
      await T.reset(); await T.pickers();
      T.files = Array.from({ length: 5 }, (_, i) => T.make(i, 1e6 + i, `IMG_${i}.jpg`));
      T.add(T.files);
      await T.join(await T.share());
      T.accept();
      await T.wait(() => T.A$('[data-receivers]').textContent.includes('Tout reçu'));
      out.many = T.visible();
      T.cancelPick = true; T.click('zip');
      await T.wait(() => /annulé/.test(T.status('B')));
      T.cancelPick = false; T.picked = [];
      T.B$('[data-recv-files]').children[2].querySelector('[data-save]').click();
      await T.wait(() => /IMG_2.*enregistré/.test(T.status('B')));
      T.click('zip');
      T.B.location.hash = '#'; // outil quitté pendant l'écriture : le ZIP demandé est quand même terminé
      let zip;
      for (let i = 0; i < 100 && !zip?.size; i++) { await new Promise((r) => setTimeout(r, 50)); zip = (await T.tree())['transfert.zip']; }
      tree = await T.tree();
      const entries = await T.unzip(zip);
      out.picked = T.picked.join();
      out.saveAs = [await T.same(T.files[2], tree['IMG_2.jpg']), entries.size, (await Promise.all(T.files.map((f) => T.same(f, entries.get(f.name))))).every(Boolean)];
      return out;
    });
    check(after.one === 'save-folder' && after.many === 'save-all,zip,save-folder', `à la fin : dossier toujours proposé (${after.one} ; ${after.many})`);
    check(after.folder.join('|') === 'seul (1).jpg,seul.jpg|ancien|true' && after.picked === 'IMG_2.jpg,transfert.zip' && after.saveAs.join() === 'true,5,true', `enregistrement dans un dossier et « Enregistrer sous » (${JSON.stringify(after)})`);

    const all = await run(async () => {
      await T.reset(); await T.pickers();
      T.files = [T.make(1, 4000, 'a.jpg'), T.make(2, 5000, 'b.jpg')];
      T.add(T.files);
      await T.join(await T.share());
      T.accept();
      await T.wait(() => T.A$('[data-receivers]').textContent.includes('Tout reçu'));
      T.click('save-all');
      await T.wait(() => T.B.saved?.length === 2);
      return { picked: T.picked.length, saved: T.B.saved.join() };
    });
    check(all.picked === 0 && all.saved === 'a.jpg,b.jpg', `« Tout enregistrer » sans fenêtre (${JSON.stringify(all)})`);

    const awake = await run(async () => {
      const out = [], tick = () => new Promise((r) => setTimeout(r, 30));
      const setup = async (request) => {
        await T.reset();
        T.B.location.hash = '#';
        await T.wait(() => !T.B$('[data-dropzone="send"]'));
        T.held = 0; T.asked = 0; T.hidden = false;
        Object.defineProperty(T.B.document, 'hidden', { get: () => T.hidden, configurable: true });
        Object.defineProperty(T.B.navigator, 'wakeLock', { value: request && { request: (type) => { T.asked += 1; return request(type); } }, configurable: true });
      };
      const lock = () => { const l = new EventTarget(); T.held += 1; l.released = false; l.release = async () => { if (l.released) return; l.released = true; T.held -= 1; l.dispatchEvent(new Event('release')); }; T.last = l; return l; };
      const show = async (visible) => { T.hidden = !visible; if (!visible) await T.last?.release(); T.B.document.dispatchEvent(new T.B.Event('visibilitychange')); await tick(); };
      const open = async () => { T.B.location.hash = '#file-transfer'; await T.wait(() => T.B$('[data-dropzone="send"] input')); await tick(); };
      const leave = async () => { T.B.location.hash = '#'; await T.wait(() => !T.B$('[data-dropzone="send"]')); await tick(); };
      const click = async () => { T.B$('[data-status]').click(); await tick(); };

      await setup(async (type) => (type === 'screen' ? lock() : null));
      await open(); out.push(['ouvert', T.asked, T.held]);
      await click(); out.push(['clic, déjà actif', T.asked, T.held]);
      await show(false); out.push(['masqué', T.asked, T.held]);
      await show(true); out.push(['retour', T.asked, T.held]);
      await leave(); await show(true); await T.B.document.body.click(); await tick(); out.push(['quitté', T.asked, T.held]);

      let refuse = true;
      await setup(async () => { if (refuse) throw new DOMException('économie', 'NotAllowedError'); return lock(); });
      await open(); out.push(['refusé', T.asked, T.held, T.status('B').slice(0, 7)]);
      refuse = false; await click(); out.push(['geste', T.asked, T.held]);

      let grant;
      await setup(() => new Promise((ok) => { grant = () => ok(lock()); }));
      await open(); await leave(); grant(); await tick(); out.push(['accordé trop tard', T.asked, T.held]);

      await setup(undefined);
      await open(); await click(); out.push(['absent', T.asked, T.held, T.status('B').slice(0, 7)]);
      return out.map((x) => x.join(' ')).join(' | ');
    });
    check(awake === 'ouvert 1 1 | clic, déjà actif 1 1 | masqué 1 0 | retour 2 1 | quitté 2 0 | refusé 1 0 Envoyez | geste 2 1 | accordé trop tard 1 0 | absent 0 0 Envoyez', `anti-veille (${awake})`);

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
      return { buttons: T.visible(), save: T.B.saved.at(-1), ...(await T.zipDiff(T.files)) };
    });
    check(memory.bad === 0 && memory.entries === 121 && memory.save === 'IMG_77.jpg' && memory.buttons === 'save-all,zip', `repli en mémoire (${JSON.stringify(memory)})`);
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
