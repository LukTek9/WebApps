/**
 * ia-page.js — Scénarios du module « ia » exécutés DANS la page (appelés par ia.mjs).
 * Aucun vrai modèle : moteurs factices (stubs) derrière la même interface, réseau simulé (fetch intercepté).
 */
const ED = '/js/tools/video/editor/';
const results = [];
const ok = (name, cond, info = '') => { results.push({ name, ok: !!cond, info: String(info) }); return !!cond; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const editor = () => document.querySelector('.vedit').editor;
const near = (a, b, tol = 40) => a.slice(0, 3).every((v, i) => Math.abs(v - b[i]) <= tol);
const STUB = 'https://stub.invalid/';

/** Vidéo 3 s 320×240 : fond gris puis bleu (coupe à 1,5 s), carré blanc qui avance ; son 440 Hz. */
async function makeVideo() {
  const { Mp4Muxer } = await import(`${ED}export/mux-mp4.js`);
  const W = 320, H = 240, FPS = 30;
  // Firefox n'encode pas l'AAC : Opus dans le MP4.
  const aac = (await AudioEncoder.isConfigSupported({ codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 2, bitrate: 128000 })).supported;
  const mux = new Mp4Muxer({ video: { width: W, height: H }, audio: { sampleRate: 48000, channels: 2, codec: aac ? 'aac' : 'opus' } });
  const cv = new OffscreenCanvas(W, H), g = cv.getContext('2d');
  let fail = null;
  const venc = new VideoEncoder({ output: (c, m) => mux.addVideoChunk(c, m), error: (e) => { fail = e; } });
  venc.configure({ codec: 'avc1.42001f', width: W, height: H, bitrate: 2e6, framerate: FPS, avc: { format: 'avc' } });
  for (let i = 0; i < 3 * FPS; i++) {
    g.fillStyle = i < 45 ? 'rgb(60,60,60)' : 'rgb(20,20,160)';
    g.fillRect(0, 0, W, H);
    g.fillStyle = '#fff';
    g.fillRect(40 + i * 2, 90, 60, 60);
    const f = new VideoFrame(cv, { timestamp: Math.round((i * 1e6) / FPS), duration: Math.round(1e6 / FPS) });
    venc.encode(f, { keyFrame: i % 15 === 0 });
    f.close();
  }
  await venc.flush();
  const n = 48000 * 3, data = new Float32Array(n * 2);
  for (let i = 0; i < n; i++) data[i] = data[n + i] = 0.4 * Math.sin((2 * Math.PI * 440 * i) / 48000);
  const aenc = new AudioEncoder({ output: (c, m) => mux.addAudioChunk(c, m), error: (e) => { fail = e; } });
  aenc.configure({ codec: aac ? 'mp4a.40.2' : 'opus', sampleRate: 48000, numberOfChannels: 2, bitrate: 128000 });
  for (let i = 0; i < n; i += 4800) {
    const len = Math.min(4800, n - i), buf = new Float32Array(len * 2);
    buf.set(data.subarray(i, i + len), 0); buf.set(data.subarray(n + i, n + i + len), len);
    const ad = new AudioData({ format: 'f32-planar', sampleRate: 48000, numberOfFrames: len, numberOfChannels: 2, timestamp: Math.round((i / 48000) * 1e6), data: buf });
    aenc.encode(ad); ad.close();
  }
  await aenc.flush();
  if (fail) throw fail;
  return new File([mux.finalize()], 'test-ia.mp4', { type: 'video/mp4' });
}

/** Réseau simulé : les URL https://stub.invalid/* sont servies par morceaux ; net.fail → erreur 500. */
const net = { calls: 0, fail: false };
function installFetch() {
  if (window.__iaFetch) return;
  window.__iaFetch = true;
  const real = window.fetch.bind(window);
  window.fetch = async (url, init) => {
    if (!String(url).startsWith(STUB)) return real(url, init);
    net.calls++;
    await sleep(20);
    if (net.fail) return new Response('erreur', { status: 500 });
    const chunk = new Uint8Array(2048).fill(7), total = chunk.length * 4;
    const stream = new ReadableStream({ async start(c) { for (let i = 0; i < 4; i++) { await sleep(15); c.enqueue(chunk); } c.close(); } });
    return new Response(stream, { status: 200, headers: { 'content-length': String(total) } });
  };
}

/* ---------- Moteurs factices (même interface que les vrais moteurs) ---------- */
const bright = (img, i) => img.data[i * 4] > 200 && img.data[i * 4 + 1] > 200;
const box = (img) => {
  let x0 = img.width, y0 = img.height, x1 = -1, y1 = -1;
  for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) if (bright(img, y * img.width + x)) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  return x1 < 0 ? null : { x: x0 / img.width, y: y0 / img.height, w: (x1 + 1 - x0) / img.width, h: (y1 + 1 - y0) / img.height };
};
const probe = { pcm: 0, slow: false };
const stubs = {
  transcribe: { model: { id: 'stt', name: 'Reconnaissance vocale (factice)', url: `${STUB}stt.bin`, size: 8192 }, create: async () => ({
    async transcribe(pcm, { onProgress, signal }) {
      probe.pcm = pcm.length;
      const out = [];
      for (let k = 0; k < Math.floor(pcm.length / 16000); k++) {
        if (probe.slow) await sleep(400);
        if (signal?.aborted) throw new DOMException('Annulé', 'AbortError');
        out.push({ start: k, end: k + 0.9, text: `Mot ${k}` }); onProgress?.((k + 1) / 3);
      }
      return out;
    } }) },
  segment: { model: { id: 'seg', name: 'Segmentation (factice)', url: `${STUB}seg.bin`, size: 8192 }, create: async () => ({
    async segment(img) { const mask = new Uint8Array(img.width * img.height); for (let i = 0; i < mask.length; i++) mask[i] = bright(img, i) ? 255 : 0; return { width: img.width, height: img.height, mask }; } }) },
  detect: { model: { id: 'det', name: 'Détection de visages (factice)', url: `${STUB}det.bin`, size: 8192 }, create: async () => ({
    async detect(img) { const b = box(img); return b ? [{ ...b, score: 0.9, label: 'face' }] : []; } }) },
  denoise: { model: { id: 'dns', name: 'Débruitage (factice)', url: `${STUB}dns.bin`, size: 8192 }, create: async () => ({
    async denoise(x, sr, { onProgress }) { onProgress?.(1); return x.map((v) => v * 0.5); } }) },
  upscale: { model: { id: 'up', name: 'Agrandissement (factice)', url: `${STUB}up.bin`, size: 8192 }, create: async () => ({
    async upscale(img) {
      const out = new ImageData(img.width * 2, img.height * 2);
      for (let y = 0; y < out.height; y++) for (let x = 0; x < out.width; x++) { const s = ((y >> 1) * img.width + (x >> 1)) * 4, d = (y * out.width + x) * 4; for (let k = 0; k < 4; k++) out.data[d + k] = img.data[s + k]; }
      return out;
    } }) },
};

const rms = (a) => Math.sqrt(a.reduce((s, v) => s + v * v, 0) / a.length);
const hasSeg = (c) => c.masks?.some((m) => m.type === 'ia.sujet') || c.effects.some((f) => f.masks?.some((m) => m.type === 'ia.sujet'));

/**
 * Détourage rendu à t : chaque pixel de l'aperçu est ramené au repère de la vidéo de test (carré blanc 60×60 en
 * x = 40 + 2i, y = 90, image i) par la géométrie du calque. kept = part du carré (marge 3 px) restée blanche ;
 * empty = part du fond (à plus de 4 px du carré) vide (noir du projet) ; green = part du fond verte.
 */
async function cutout(clipId, t) {
  const ed = editor();
  await ed.renderPreview(t);
  const cv = ed.compositor.canvas, W = cv.width, H = cv.height, k = W / ed.project.settings.width;
  const g = new OffscreenCanvas(W, H).getContext('2d', { willReadFrequently: true });
  g.drawImage(cv, 0, 0);
  const d = g.getImageData(0, 0, W, H).data, box = ed.compositor.boxes.get(clipId);
  const { projectToLayer } = await import(`${ED}engine/compositor.js`);
  const i = Math.round(t * 30), x0 = 40 + 2 * i;
  let sq = 0, kept = 0, bg = 0, empty = 0, green = 0;
  for (let y = 0; y < H; y += 2) for (let x = 0; x < W; x += 2) {
    const l = projectToLayer(box, (x + 0.5) / k, (y + 0.5) / k);
    if (l.u < 0.01 || l.v < 0.01 || l.u > 0.99 || l.v > 0.99) continue;
    const sx = l.u * 320, sy = l.v * 240, o = (y * W + x) * 4, luma = 0.299 * d[o] + 0.587 * d[o + 1] + 0.114 * d[o + 2];
    if (sx > x0 + 3 && sx < x0 + 57 && sy > 93 && sy < 147) { sq++; if (luma > 200) kept++; } else if (sx < x0 - 4 || sx > x0 + 64 || sy < 86 || sy > 154) { bg++; if (luma < 12) empty++; if (d[o + 1] > 200 && d[o] < 60 && d[o + 2] < 60) green++; }
  }
  return { kept: kept / Math.max(1, sq), empty: empty / Math.max(1, bg), green: green / Math.max(1, bg), n: [sq, bg] };
}
const dur = (p) => Math.max(...p.clips.map((c) => c.start + (c.out - c.in) / c.speed));

export async function phase1() {
  results.length = 0;
  const ed = editor();
  try {
    installFetch();
    const rt = (await import(`${ED}modules/ia/index.js`)).rtOf(ed);
    const feat = await import(`${ED}modules/ia/features.js`);
    const toasts = [];
    const realToast = ed.ui.toast;
    ed.ui.toast = (m, k) => { toasts.push([m, k]); realToast(m, k); };
    let answer = true; const asked = [];
    ed.ui.confirm = async (o) => { asked.push(o); return answer; };

    // Module chargé
    ok('module ia chargé (commandes, effet, panneau, schéma)', ['transcribe', 'segment', 'crop', 'denoise', 'upscale', 'scenes'].every((c) => ed.registry.commands.has(`ia.${c}`)) && ed.registry.effects.has('ia.subject') && ed.registry.masks.has('ia.sujet') && ed.registry.panels.has('ia.panel') && Array.isArray(ed.project.ext.ia?.subtitleTracks));
    const iaModels = [...ed.registry.models.values()].filter((m) => m.id.startsWith('ia.'));
    const HOSTS = ['cdn.jsdelivr.net', 'huggingface.co', 'storage.googleapis.com'];
    ok('vrais modèles branchés au démarrage (5 fonctions), hébergeurs publics autorisés, rien téléchargé', ['transcribe', 'segment', 'detect', 'denoise', 'upscale'].every((f) => rt.status(f) === 'ready' && rt.backends.get(f).pack?.files.every((x) => HOSTS.includes(new URL(x.url).host) && x.sha256.length === 44 && !/@latest/.test(x.url))) && rt.status('scenes') === 'local' && iaModels.length === 5 && (await (await caches.open('vedit-models-v1')).keys()).length === 0, iaModels.map((m) => m.name).join(', '));

    // Média de test
    const [mid] = await ed.importFiles([await makeVideo()]);
    const ids = ed.addMediaToTimeline(mid, 0);
    const vclip = ed.project.clips.find((c) => c.id === ids[0]), aclip = ed.project.clips.find((c) => c.id === ids[1]);
    ok('vidéo de test importée', !!vclip && !!aclip, `${ed.project.clips.length} clips`);

    // Panneau : cartes, boutons désactivés sans modèle
    document.querySelector('[data-tab="ia.panel"]')?.click();
    await sleep(100);
    const cards = document.querySelectorAll('.ia .ia-card');
    const btns = [...document.querySelectorAll('.ia .ia-card > .btn-primary')];
    ok('panneau IA : 6 fonctions actives, nom et taille de chaque modèle affichés', cards.length === 6 && btns.every((b) => !b.disabled) && [...document.querySelectorAll('.ia-card__model')].filter((p) => /Mo|Ko/.test(p.textContent)).length === 5, `${cards.length} cartes`);
    const realTranscribe = rt.backends.get('transcribe');
    rt.backends.delete('transcribe');

    // Fonction sans backend : erreur propre, projet intact
    const before = JSON.stringify(ed.project);
    const r0 = await feat.transcribe(ed, rt, {});
    ok('fonction sans modèle activé : message d’erreur, projet intact', r0 === undefined && toasts.some(([m, k]) => k === 'error' && /pas encore disponible/.test(m)) && JSON.stringify(ed.project) === before);
    rt.register('transcribe', realTranscribe);

    // Détection de scènes (réelle, sans modèle)
    ed.select([vclip.id]);
    const cuts = await feat.detectScenes(ed, rt, {});
    const mk = ed.project.markers.filter((m) => m.source?.startsWith('ia.scenes'));
    ok('scènes : coupe repérée à 1,5 s, marqueur posé', cuts?.length === 1 && Math.abs(cuts[0] - 1.5) < 0.15 && mk.length === 1, `${cuts?.map((c) => c.toFixed(2))}`);
    ed.undo();
    ok('scènes : annuler retire les marqueurs', ed.project.markers.filter((m) => m.source?.startsWith('ia.scenes')).length === 0);
    ed.redo();
    const n0 = ed.project.clips.length;
    await feat.detectScenes(ed, rt, { split: true });
    ok('scènes : couper aux scènes (vidéo + son)', ed.project.clips.length === n0 + 2 && new Set(ed.project.clips.filter((c) => c.mediaId === mid).map((c) => c.link)).size === 2, `${n0} → ${ed.project.clips.length} clips`);
    ed.undo();
    ok('scènes : annuler la coupe', ed.project.clips.length === n0);
    ed.select([vclip.id]);

    // Branchement des moteurs factices
    for (const [fn, b] of Object.entries(stubs)) rt.register(fn, b);
    ok('modèles factices inscrits au registre', ed.registry.models.has('ia.stt') && rt.status('transcribe') === 'ready');
    await sleep(50);
    ok('panneau : boutons activés après branchement', [...document.querySelectorAll('.ia .ia-card > .btn-primary')].every((b) => !b.disabled));

    // Confirmation : refus → rien téléchargé, rien dans le cache, projet intact
    asked.length = 0; answer = false; net.calls = 0;
    const snap = JSON.stringify(ed.project);
    const refused = await feat.transcribe(ed, rt, {});
    const cache = await caches.open('vedit-models-v1');
    ok('refus du téléchargement : aucun accès réseau, rien en cache, projet intact', refused === undefined && net.calls === 0 && !(await cache.match(`${STUB}stt.bin`)) && JSON.stringify(ed.project) === snap && asked.length === 1);
    ok('la confirmation affiche le nom et la taille du modèle', /Reconnaissance vocale/.test(asked[0].title) && /8 Ko/.test(asked[0].body), asked[0].body);

    // Erreur réseau : message, rien en cache, relançable
    answer = true; net.fail = true;
    toasts.length = 0;
    const failed = await feat.transcribe(ed, rt, {});
    ok('erreur réseau : message d’erreur, rien en cache, aucune tâche bloquée', failed === undefined && toasts.some(([m, k]) => k === 'error' && /Téléchargement impossible/.test(m)) && !(await cache.match(`${STUB}stt.bin`)) && !rt.job);
    net.fail = false;

    // Annulation pendant le traitement (modèle déjà confirmé)
    probe.slow = true;
    const jobs = []; const off = ed.on('ia-job', (j) => jobs.push(j));
    const before2 = JSON.stringify(ed.project);
    const pending = feat.transcribe(ed, rt, {});
    for (let i = 0; i < 100 && !(jobs.at(-1)?.phase === 'Transcription'); i++) await sleep(20);
    document.querySelector('.ia-job button')?.click();
    const cancelled = await pending;
    ok('annulation en cours de traitement : projet intact, état « annulé »', cancelled === undefined && jobs.at(-1)?.state === 'cancelled' && JSON.stringify(ed.project).replace(/"updatedAt":\d+/, '') === before2.replace(/"updatedAt":\d+/, ''));
    off(); probe.slow = false;
    ok('modèle téléchargé malgré l’annulation du traitement : en cache', !!(await cache.match(`${STUB}stt.bin`)));

    // Transcription complète : progression, cache, sous-titres
    const prog = []; const offp = ed.on('ia-job', (j) => prog.push(j.progress));
    asked.length = 0;
    const count = await feat.transcribe(ed, rt, {});
    offp();
    const tr = ed.project.ext.ia.subtitleTracks[0];
    ok('transcription : 3 sous-titres calés sur la timeline, source rattachée au clip', count === 3 && tr?.cues.length === 3 && Math.abs(tr.cues[1].start - 1) < 1e-6 && tr.clipId === aclip.id && tr.lang === 'fr', JSON.stringify(tr?.cues.map((c) => [c.start, c.end])));
    ok('audio envoyé au moteur : mono 16 kHz de la durée du clip', Math.abs(probe.pcm - 3 * 16000) < 400, `${probe.pcm} échantillons`);
    ok('progression croissante jusqu’à 100 %', prog.length > 3 && prog.every((v, i) => i === 0 || v >= prog[i - 1] || prog[i - 1] === 1) && prog.at(-1) === 1);
    ok('SRT et VTT valides', /^1\n00:00:00,000 --> 00:00:00,900\nMot 0/.test(feat.subtitlesToText(tr)) && /^WEBVTT\n\n00:00:00\.000 --> 00:00:00\.900/.test(feat.subtitlesToText(tr, true)));
    ed.undo();
    ok('sous-titres : annuler / refaire', ed.project.ext.ia.subtitleTracks.length === 0 && (ed.redo(), ed.project.ext.ia.subtitleTracks.length === 1));
    await sleep(100);
    ok('panneau : liste des sous-titres affichée et modifiable', document.querySelectorAll('.ia-cue input').length === 3);
    const inp = document.querySelector('.ia-cue input');
    inp.value = 'Bonjour'; inp.dispatchEvent(new Event('change'));
    ok('sous-titre modifié (annulable)', ed.project.ext.ia.subtitleTracks[0].cues[0].text === 'Bonjour');
    asked.length = 0;
    await feat.transcribe(ed, rt, {});
    ok('modèle en cache : plus de confirmation, remplace la piste existante', asked.length === 0 && ed.project.ext.ia.subtitleTracks.length === 1);

    // Détourage : VRAI masque par image (texture de masque du moteur), rendu réel comparé à la forme exacte du sujet
    ed.select([vclip.id]);
    const vc = () => ed.project.clips.find((c) => c.id === vclip.id);
    const n = await feat.isolateSubject(ed, rt, {});
    const seg = vc().ext.ia?.seg;
    ok('détourage : un masque par image du projet, masque de clip « Sujet (IA) », plus d’ellipse', n === 90 && seg?.n === 90 && vc().masks?.filter((m) => m.type === 'ia.sujet').length === 1 && !vc().effects.some((f) => f.type === 'ia.subject'), `${n} images, masque ${seg?.w}×${seg?.h}`);
    const c1 = await cutout(vclip.id, 0.5), c2 = await cutout(vclip.id, 2.5);
    ok('détourage : sujet plein (coins du carré compris), fond vide tout autour, à 0,5 s et 2,5 s', c1.kept > 0.97 && c1.empty > 0.995 && c2.kept > 0.97 && c2.empty > 0.995,
      `sujet gardé ${(c1.kept * 100).toFixed(1)} / ${(c2.kept * 100).toFixed(1)} %, fond vide ${(c1.empty * 100).toFixed(2)} / ${(c2.empty * 100).toFixed(2)} % (${c1.n.join(' + ')} points)`);
    await feat.isolateSubject(ed, rt, { mode: 'color' });
    const fond = vc().effects.find((f) => f.type === 'ia.fond');
    const c3 = await cutout(vclip.id, 1);
    ok('détourage fond vert : effet caché « ia.fond » limité au masque inversé, sujet intact', fond?.masks?.[0]?.invert === true && !vc().masks.some((m) => m.type === 'ia.sujet') && ed.registry.effects.get('ia.fond')?.hidden === true && c3.kept > 0.97 && c3.green > 0.98,
      `sujet ${(c3.kept * 100).toFixed(1)} %, fond vert ${(c3.green * 100).toFixed(2)} %`);
    ed.undo();
    ok('détourage : annuler revient au fond transparent', hasSeg(vc()) && vc().masks.some((m) => m.type === 'ia.sujet') && !vc().effects.some((f) => f.type === 'ia.fond'));
    ed.undo();
    ok('détourage : annuler retire le masque', !hasSeg(vc()));
    ed.redo();

    // Recadrage intelligent
    ed.select([vclip.id]);
    const nc = await feat.smartCrop(ed, rt, { step: 0.5, tight: 0.5 });
    const tf = ed.project.clips.find((c) => c.id === vclip.id).transform;
    const sc = tf.keyframes.scale?.map((k) => k.v) || [], xs = tf.keyframes.x?.map((k) => k.v) || [];
    ok('recadrage : images clés position/zoom bornées, image toujours couvrante', nc >= 6 && sc.length === nc && sc.every((s) => s >= 1.33 && s <= 3) && xs.every((x) => Math.abs(x) <= 960), `${nc} images, échelle ${sc[0]}, x ${xs[0]} → ${xs.at(-1)}`);
    ok('recadrage : suit le sujet qui avance vers la droite (l’image glisse vers la gauche)', xs.at(-1) < xs[0] - 50, `${xs[0]} → ${xs.at(-1)}`);
    ed.undo();
    ok('recadrage : annuler', !ed.project.clips.find((c) => c.id === vclip.id).transform.keyframes.scale);
    ed.redo();

    // Débruitage
    const origBuf = ed.pool.get(mid).audio;
    ed.select([aclip.id]);
    const newId = await feat.denoise(ed, rt, { strength: 1 });
    const ac2 = ed.project.clips.find((c) => c.id === aclip.id);
    const nb = ed.pool.get(newId)?.audio;
    const ratio = nb ? rms(nb.getChannelData(0).subarray(2000, 50000)) / rms(origBuf.getChannelData(0).subarray(2000, 50000)) : 0;
    ok('débruitage : nouveau son importé et substitué au clip, niveau divisé par 2 (moteur factice)', !!newId && ac2.mediaId === newId && ac2.ext.ia.originalMediaId === mid && Math.abs(ratio - 0.5) < 0.05, `rapport ${ratio.toFixed(3)}`);
    ok('débruitage : le clip vidéo garde l’original', ed.project.clips.find((c) => c.id === vclip.id).mediaId === mid);
    ed.undo();
    ok('débruitage : annuler ramène le son d’origine', ed.project.clips.find((c) => c.id === aclip.id).mediaId === mid);
    ed.redo();
    ed.select([aclip.id]);
    ok('débruitage : commande « son d’origine »', (ed.exec('ia.denoise-restore'), ed.project.clips.find((c) => c.id === aclip.id).mediaId === mid));
    ed.undo();

    // Amélioration de la résolution
    const m0 = ed.project.media.length;
    ed.select([vclip.id]);
    ed.seek(1);
    const up = await feat.upscale(ed, rt, {});
    const img = ed.project.media.at(-1);
    ok('upscale : image ×2 importée à la tête de lecture, sur une piste libre (la vidéo reste intacte)', up?.width === 640 && ed.project.media.length === m0 + 1 && img.type === 'image' && img.width === 640 && ed.project.clips.some((c) => c.mediaId === img.id && Math.abs(c.start - 1) < 0.04 && c.trackId !== vclip.trackId) && Math.abs(ed.project.clips.find((c) => c.id === vclip.id).out - vclip.out) < 1e-6, `${up?.width}×${up?.height}`);

    // Panneau et capture
    ed.select([vclip.id]);
    await sleep(100);
    await new Promise((r) => requestAnimationFrame(r));
    ok('une seule tâche à la fois', await (async () => { probe.slow = true; const a = feat.transcribe(ed, rt, {}); await sleep(50); const second = await feat.detectScenes(ed, rt, {}).then(() => false, () => true); rt.cancel(); await a; probe.slow = false; return second; })());

    await sleep(1500);
    ok('sauvegarde automatique', ed.saveState === 'saved', ed.saveState);
    sessionStorage.setItem('vedit-ia', JSON.stringify({ id: ed.project.id, cues: ed.project.ext.ia.subtitleTracks[0].cues.length, markers: ed.project.markers.filter((m) => m.source?.startsWith('ia.scenes')).length, media: ed.project.media.length, fxCount: ed.project.clips.filter(hasSeg).length, vclip: vclip.id, den: ed.project.clips.find((c) => c.id === aclip.id).mediaId }));
  } catch (err) {
    ok('exception', false, err.stack || err.message || err);
  }
  return results;
}

export async function phase2() {
  results.length = 0;
  const ed = editor();
  try {
    installFetch();
    const want = JSON.parse(sessionStorage.getItem('vedit-ia') || '{}');
    const p = ed.project;
    ok('reprise : sous-titres, marqueurs de scènes et effet conservés', p.id === want.id && p.ext.ia.subtitleTracks[0]?.cues.length === want.cues && p.markers.filter((m) => m.source?.startsWith('ia.scenes')).length === want.markers && p.clips.filter(hasSeg).length === want.fxCount);
    const c = await cutout(want.vclip, 0.5);
    ok('reprise : masque par image relu du stockage local, détourage identique', c.kept > 0.97 && c.empty > 0.995, `sujet ${(c.kept * 100).toFixed(1)} %, fond vide ${(c.empty * 100).toFixed(2)} %`);
    ok('reprise : son nettoyé et image améliorée rechargés depuis le stockage', p.media.length === want.media && ed.missing.size === 0 && p.media.every((m) => ed.pool.has(m.id)));
    const rt = (await import(`${ED}modules/ia/index.js`)).rtOf(ed);
    ok('reprise : vrais modèles rebranchés au démarrage', rt.status('transcribe') === 'ready' && !!rt.backends.get('transcribe').pack);
    rt.register('transcribe', stubs.transcribe);
    let asked = 0; const realConfirm = ed.ui.confirm; ed.ui.confirm = async () => { asked++; return true; };
    const net0 = net.calls;
    await rt.engine('transcribe');
    ed.ui.confirm = realConfirm;
    ok('reprise : modèle toujours en cache (aucune confirmation ni téléchargement)', asked === 0 && net.calls === net0);
    const a1 = p.clips.find((c) => c.mediaId === want.den);
    ok('reprise : clip audio sur le son débruité', !!a1);
  } catch (err) {
    ok('exception', false, err.stack || err.message || err);
  }
  return results;
}

/** Démonstration : demande un modèle non encore en cache via la vraie boîte de dialogue. Résout true si refusé sans réseau. */
export async function askDemo() {
  const ed = editor();
  const rt = (await import(`${ED}modules/ia/index.js`)).rtOf(ed);
  rt.register('upscale', { ...stubs.upscale, model: { id: 'up-demo', name: 'Agrandissement (factice)', url: `${STUB}up-demo.bin`, size: 4194304 } });
  document.querySelector('[data-tab="ia.panel"]')?.click();
  const calls = net.calls;
  const r = await rt.run('upscale', 'Démonstration', (job) => rt.engine('upscale', job));
  return r === undefined && net.calls === calls;
}
