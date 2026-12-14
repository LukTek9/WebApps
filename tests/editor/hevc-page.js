/**
 * hevc-page.js — Import des vidéos H.265 (HEVC) sans décodage natif : scénarios exécutés DANS la page (hevc.mjs).
 * Vidéo de test : fixtures/hevc-1080p.mp4 (1920×1080, 30 i/s, ~2 s, hev1 avec images B, son AAC 440 Hz),
 * encodée par x265 (VLC 3.0.16) depuis une mire connue : 4 quadrants de couleur (permutés à 1 s) et un carré
 * noir 160×160 qui avance de 25 px par image (x = 100 + 25·i, y = 460).
 */
const ED = '/js/tools/video/editor/';
const results = [];
const ok = (name, cond, info = '') => { results.push({ name, ok: !!cond, info: String(info) }); return !!cond; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const editor = () => document.querySelector('.vedit').editor;

const A = [[220, 40, 40], [40, 200, 60], [40, 60, 220], [230, 230, 230]];
const QUADS = [[0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]];
const quadColor = (i, q) => A[(q + (i < 30 ? 0 : 1)) % 4];
const near = (px, rgb, tol = 40) => rgb.every((v, i) => Math.abs(px[i] - v) <= tol);
const black = (px) => Math.max(px[0], px[1], px[2]) < 50;
/** Points de part et d'autre des bords du carré à l'image i (marge m px à 1080p) : décalage d'une image = échec. */
const edges = (i, m) => { const x0 = 100 + 25 * i; return { inside: [x0 + m, x0 + 160 - m], outside: [x0 - m, x0 + 160 + m] }; };

async function fixture(name = 'VID_test_hevc.mp4') {
  const res = await fetch('/tests/editor/fixtures/hevc-1080p.mp4');
  return new File([await res.blob()], name, { type: 'video/mp4' });
}

async function sample(t, x, y) {
  const ed = editor();
  await ed.renderPreview(t);
  return ed.compositor.sample(x, y);
}

/** Vérifie l'aperçu (copie légère) à l'image i : couleurs des quadrants et bords du carré. */
async function checkPreview(i) {
  const t = (i + 0.5) / 30, bad = [];
  for (let q = 0; q < 4; q++) { const px = await sample(t, ...QUADS[q]); if (!near(px, quadColor(i, q))) bad.push(`q${q}=${px}`); }
  const e = edges(i, 20);
  for (const x of e.inside) { const px = await sample(t, x / 1920, 0.5); if (!black(px)) bad.push(`dedans ${x}=${px}`); }
  for (const x of e.outside) { const px = await sample(t, x / 1920, 0.5); if (black(px)) bad.push(`dehors ${x}=${px}`); }
  return bad;
}

/** Vérifie une image pleine résolution (VideoFrame) à l'image i. */
function checkFull(frame, i) {
  const c = new OffscreenCanvas(frame.displayWidth, frame.displayHeight), g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(frame, 0, 0);
  const px = (x, y) => [...g.getImageData(x, y, 1, 1).data];
  const bad = [];
  for (let q = 0; q < 4; q++) { const p = px(QUADS[q][0] * 1920, QUADS[q][1] * 1080); if (!near(p, quadColor(i, q))) bad.push(`q${q}=${p}`); }
  const e = edges(i, 6);
  for (const x of e.inside) if (!black(px(x, 540))) bad.push(`dedans ${x}=${px(x, 540)}`);
  for (const x of e.outside) if (black(px(x, 540))) bad.push(`dehors ${x}=${px(x, 540)}`);
  return bad;
}

/** Espions : requêtes vers le décodeur, Workers créés, notifications. */
function spies(ed) {
  const s = { cdn: 0, workers: 0, toasts: [] };
  const realFetch = window.fetch, RealWorker = window.Worker, realToast = ed.ui.toast;
  window.fetch = (u, ...a) => { if (String(u?.url || u).includes('@hevcjs')) s.cdn++; return realFetch(u, ...a); };
  window.Worker = class extends RealWorker { constructor(...a) { super(...a); s.workers++; } };
  ed.ui.toast = (m, k) => { s.toasts.push(m); realToast(m, k); };
  s.restore = () => { window.fetch = realFetch; window.Worker = RealWorker; ed.ui.toast = realToast; };
  s.reset = () => { s.cdn = 0; s.workers = 0; s.toasts.length = 0; };
  return s;
}

async function proxiesStored() {
  try {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('vedit-media');
    const out = [];
    for await (const n of dir.keys()) if (n.endsWith('.proxy')) out.push(n);
    return out;
  } catch { return []; }
}

async function decoderCached(files) {
  const c = await caches.open('vedit-models-v1');
  return (await Promise.all(files.map((f) => c.match(f.url)))).every(Boolean);
}

const state = (ed) => JSON.stringify({ media: ed.project.media, clips: ed.project.clips, undo: ed.history.undoStack.length });

export async function phase1() {
  results.length = 0;
  const ed = editor();
  const realConfirm = ed.ui.confirm;
  const origSupported = VideoDecoder.isConfigSupported.bind(VideoDecoder);
  const spy = spies(ed);
  try {
    await ed.newProject();
    const { openMedia } = await import(`${ED}engine/media.js`);
    const { canDecode } = await import(`${ED}engine/video-source.js`);
    const { demuxMp4 } = await import(`${ED}engine/demux-mp4.js`);
    const { HEVC_DECODER, HevcSource } = await import(`${ED}engine/hevc/index.js`);
    const file = await fixture();
    const src = (await demuxMp4(file)).video;
    ok('vidéo de test H.265 lue par le démux (hvcC, images B)', /^hev1|^hvc1/.test(src?.codec) && src.samples.some((s) => s.pts !== s.dts), `${src?.codec}, ${src?.width}×${src?.height}, ${src?.samples.length} images`);
    ok('ce navigateur de test ne décode pas le H.265 (comme Firefox)', !(await canDecode(src)));

    // 1. Navigateur qui décode le H.265 : chemin natif inchangé, rien téléchargé, aucun Worker.
    VideoDecoder.isConfigSupported = async (c) => (/^(hvc1|hev1)/.test(c.codec) ? { supported: true, config: c } : origSupported(c));
    let proxyAsked = false;
    const nat = await openMedia(file, 48000, { hevcProxy: async () => { proxyAsked = true; throw new Error('ne doit pas servir'); } });
    ok('décodage natif : VideoSource directe, sans copie légère ni téléchargement', !proxyAsked && !nat.hevc && nat.video?.track.codec === src.codec && spy.cdn === 0 && spy.workers === 0,
      `copie : ${proxyAsked}, requêtes : ${spy.cdn}, workers : ${spy.workers}`);
    nat.video?.close();
    // Pour la suite : refus forcé du H.265 (même si ce navigateur le décodait).
    VideoDecoder.isConfigSupported = async (c) => (/^(hvc1|hev1)/.test(c.codec) ? { supported: false, config: c } : origSupported(c));

    // 2. Refus du téléchargement : aucun réseau, message clair, projet intact.
    let asked = null;
    ed.ui.confirm = async (o) => { asked = o; return false; };
    spy.reset();
    let before = state(ed);
    let ids = await ed.importFiles([file]);
    ok('confirmation avec nom et taille du décodeur', /@hevcjs\/core 1\.9\.2/.test(asked?.body) && /384 Ko/.test(asked?.body) && /H\.265/.test(asked?.title), asked && `${asked.title} — ${asked.body}`);
    ok('refus : aucune requête réseau, message clair, projet intact', !ids.length && spy.cdn === 0 && spy.workers === 0 && state(ed) === before && /décodeur non téléchargé/.test(spy.toasts.at(-1)), spy.toasts.at(-1));

    // 3. Erreur réseau : message clair, rien en cache, projet intact.
    ed.ui.confirm = async () => true;
    const netFetch = window.fetch;
    window.fetch = (u, ...a) => (String(u?.url || u).includes('@hevcjs') ? Promise.reject(new TypeError('Failed to fetch')) : netFetch(u, ...a));
    spy.reset();
    ids = await ed.importFiles([file]);
    window.fetch = netFetch;
    ok('erreur réseau : message clair, rien en cache, projet intact', !ids.length && state(ed) === before && /téléchargement du décodeur H\.265 impossible/.test(spy.toasts.at(-1)) && !(await decoderCached(HEVC_DECODER.files)), spy.toasts.at(-1));

    // 3 bis. Fichier modifié sur le CDN (empreinte différente) : refusé, jamais exécuté ni mis en cache.
    const realHash = HEVC_DECODER.files[1].sha256;
    HEVC_DECODER.files[1].sha256 = '0'.repeat(64);
    spy.reset();
    ids = await ed.importFiles([file]);
    HEVC_DECODER.files[1].sha256 = realHash;
    ok('décodeur modifié : refusé (SHA-256), aucun Worker, rien en cache', !ids.length && spy.workers === 0 && /fichier différent de la version vérifiée/.test(spy.toasts.at(-1)) && !(await decoderCached(HEVC_DECODER.files)), spy.toasts.at(-1));

    // 4. Annulation pendant la conversion (bouton Annuler du panneau Médias, conversion en arrière-plan).
    spy.reset();
    ids = await ed.importFiles([file]);
    let cid = ids[0];
    const until = async (fn, ms = 60000) => { const t = performance.now(); while (performance.now() - t < ms) { if (fn()) return true; await sleep(20); } return false; };
    await until(() => ed.conversions.get(cid)?.state === 'running' && ed.conversions.get(cid).progress > 0);
    const row = document.querySelector(`.ve-media__item[data-media="${cid}"]`);
    const line = row?.querySelector('.ve-media__conv-line')?.textContent;
    row?.querySelector('.ve-media__conv-btn')?.click();
    await until(() => ed.conversions.get(cid)?.state === 'cancelled', 3000);
    await sleep(50);
    ok('annulation : sans dialogue, Worker arrêté, aucune copie stockée, média gardé sans copie',
      /^En cours de conversion · \d+ %/.test(line) && !document.querySelector('.ve-dialog[open]') && !(await proxiesStored()).length && ed.project.media.some((x) => x.id === cid) && !ed.pool.get(cid)?.video
      && document.querySelector(`.ve-media__item[data-media="${cid}"] .ve-media__conv-line`)?.textContent === 'Conversion annulée', `${line} — ${spy.workers} worker(s)`);
    ed.mutate('Retirer', (p) => { p.media = p.media.filter((x) => x.id !== cid); });
    ok('décodeur vérifié gardé en cache après accord', await decoderCached(HEVC_DECODER.files) && !ed.project.media.length);

    // 5. Acceptation : conversion en arrière-plan avec progression, sans bloquer l'interface.
    asked = null;
    ed.ui.confirm = async (o) => { asked = o; return true; };
    const progress = [];
    const offConv = ed.on('conversion', ({ id: cId, state: s }) => { const st = ed.conversions.get(cId); if (st && s === 'running' && st.msg) progress.push([st.progress, st.msg]); });
    let maxGap = 0, last = performance.now();
    const tick = setInterval(() => { const n = performance.now(); maxGap = Math.max(maxGap, n - last); last = n; }, 10);
    spy.reset();
    const t0 = performance.now();
    ids = await ed.importFiles([file]);
    await until(() => ed.pool.get(ids[0])?.video && !ed.conversions.has(ids[0]));
    await sleep(100);
    const sec = (performance.now() - t0) / 1000;
    clearInterval(tick);
    offConv();
    const id = ids[0], m = ed.project.media.find((x) => x.id === id), entry = ed.pool.get(id);
    ok('acceptation : décodeur repris du cache (pas de nouvelle question ni requête)', !asked && spy.cdn === 0);
    ok('progression affichée (croissante, « Image n / total »)', progress.length > 0 && progress.every((p, i) => !i || p[0] >= progress[i - 1][0]) && progress.at(-1)[0] === 1 && /Image \d+ \/ \d+/.test(progress.at(-1)[1]), `${progress.length} mises à jour, ${progress.at(-1)?.[1]}`);
    ok('interface fluide pendant la conversion (décodeur dans un Worker, en arrière-plan)', maxGap < 250, `pause max ${Math.round(maxGap)} ms`);
    ok('média importé : taille, codec et durée de l’original, son conservé', m && m.width === 1920 && m.height === 1080 && /^hev1|^hvc1/.test(m.codec) && m.hasAudio && Math.abs(m.duration - src.samples.reduce((a, s) => Math.max(a, s.pts + s.dur), 0) / 1e6) < 0.01,
      m && `${m.width}×${m.height}, ${m.codec}, ${m.duration.toFixed(3)} s, ${m.fps} i/s, son : ${m.hasAudio} — ${sec.toFixed(2)} s, ${Math.round(src.samples.length / sec)} i/s`);
    const pv = entry?.video?.track;
    const srcPts = src.samples.map((s) => s.pts).sort((a, b) => a - b), pPts = pv?.samples.map((s) => s.pts).sort((a, b) => a - b) || [];
    ok('copie légère : 1280×720 H.264 Baseline, mêmes images et mêmes instants (fps conservé)', pv && pv.width === 1280 && pv.height === 720 && /^avc1/.test(pv.codec) && pPts.length === srcPts.length && pPts.every((p, i) => Math.abs(p - (srcPts[i] - srcPts[0])) <= 1) && Math.abs(m.fps - 30) < 0.1,
      pv && `${pv.codec} ${pv.width}×${pv.height}, ${pPts.length}/${srcPts.length} images, ${m.fps} i/s`);
    ok('copie légère gardée dans le stockage local', (await proxiesStored()).includes(`${id}.proxy`));

    // 6. Rendu de la copie : pixels comparés à la mire source, image exacte (images B réordonnées).
    ed.addMediaToTimeline(id, 0);
    const bad = [];
    for (const i of [3, 15, 40, 55, 10]) bad.push(...(await checkPreview(i)).map((b) => `i${i} ${b}`));
    ok('aperçu de la copie : couleurs et position exactes (avant, puis retour arrière)', !bad.length, bad.join(' ; '));

    // 7. Source pleine qualité (sert à l'export) : 1920×1080, image exacte, sauts avant/arrière.
    const full = await new HevcSource(entry.hevc.file, entry.hevc.track, ed.ui.confirm).init();
    const fbad = [];
    let size = '';
    for (const i of [40, 6, 52]) {
      const f = await full.getFrame(full.startTime + (i + 0.5) / 30);
      size ||= `${f?.displayWidth}×${f?.displayHeight}`;
      if (!f) { fbad.push(`i${i} absente`); continue; }
      fbad.push(...checkFull(f, i).map((b) => `i${i} ${b}`));
      f.close();
    }
    full.close();
    ok('original pleine résolution (WASM) : image exacte, sauts avant et arrière', size === '1920×1080' && !fbad.length, `${size} ${fbad.join(' ; ')}`);

    // 8. Export : relit l'original en pleine qualité (pas d'avertissement « copie légère »).
    const { exportTimeline } = await import(`${ED}export/exporter.js`);
    spy.reset();
    const out = await exportTimeline({ project: ed.project, pool: ed.pool, registry: ed.registry, confirm: ed.ui.confirm }, { format: 'mp4', scale: 0.5, fps: 30, quality: 'low' });
    const v = document.createElement('video');
    v.muted = true; v.src = URL.createObjectURL(out.blob);
    await new Promise((r, j) => { v.onloadeddata = r; v.onerror = () => j(new Error('export illisible')); });
    v.currentTime = 1.5; await new Promise((r) => { v.onseeked = r; });
    const c = document.createElement('canvas'); c.width = 16; c.height = 16;
    const g = c.getContext('2d', { willReadFrequently: true });
    let px = [0, 0, 0, 0];
    for (let i = 0; i < 40 && !px[3]; i++) { g.drawImage(v, 0, 0, 16, 16); px = [...g.getImageData(12, 3, 1, 1).data]; if (!px[3]) await sleep(50); }
    URL.revokeObjectURL(v.src);
    ok('export MP4 depuis l’original (Worker pleine qualité), relisible, bonne image', spy.workers === 1 && !out.warnings.some((w) => /copie légère/.test(w)) && Math.abs(v.duration - ed.duration) < 0.15 && near(px, quadColor(45, 1), 50),
      `${out.blob.size} octets, ${v.duration.toFixed(2)} s, px ${px}, workers ${spy.workers} ${out.warnings.join(' ')}`);

    await sleep(1500);
    ok('sauvegarde automatique', ed.saveState === 'saved', ed.saveState);
    sessionStorage.setItem('vedit-hevc', JSON.stringify({ id, project: ed.project.id, clips: ed.project.clips.length }));
  } catch (err) {
    ok('exception', false, err.stack || err.message || err);
  } finally {
    VideoDecoder.isConfigSupported = origSupported;
    ed.ui.confirm = realConfirm;
    spy.restore();
  }
  return results;
}

export async function phase2() {
  results.length = 0;
  const ed = editor();
  try {
    const want = JSON.parse(sessionStorage.getItem('vedit-hevc') || '{}');
    const entry = ed.pool.get(want.id);
    ok('projet repris avec le média H.265', ed.project.id === want.project && ed.project.clips.length === want.clips && !ed.missing.size && !!entry?.hevc, `${ed.project.clips.length}/${want.clips} clips`);
    ok('copie légère relue du stockage : ni question, ni téléchargement, ni conversion', entry?.video?.track.width === 1280 && !document.querySelector('.ve-dialog[open]')
      && !performance.getEntriesByType('resource').some((r) => r.name.includes('@hevcjs')));
    const bad = [];
    for (const i of [45, 12]) bad.push(...(await checkPreview(i)).map((b) => `i${i} ${b}`));
    ok('rendu après reprise : image exacte', !bad.length, bad.join(' ; '));
    const { projectToBlob, projectFromFile } = await import(`${ED}storage/persist.js`);
    const p = await projectFromFile(new File([projectToBlob(ed.project)], 'p.json'));
    ok('fichier projet .json avec média H.265', p.media.some((m) => m.id === want.id && /^hev1|^hvc1/.test(m.codec)));
  } catch (err) {
    ok('exception', false, err.stack || err.message || err);
  }
  return results;
}
