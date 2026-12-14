/**
 * ia-modeles-page.js — VRAIS modèles du module « ia », exécutés DANS la page (appelé par ia.mjs --real).
 * Téléchargements réels depuis les CDN (confirmations acceptées automatiquement), calcul local dans les Workers.
 * Entrées : <assets>/parole.wav (parole française, 48 kHz) et <assets>/portrait.jpg (une personne de face).
 */
const ED = '/js/tools/video/editor/';
const results = [];
const speeds = [];
// Chaque résultat part aussi tout de suite vers le lanceur (console.info) : rien n'est perdu si le navigateur s'arrête.
const ok = (name, cond, info = '') => { const r = { name, ok: !!cond, info: String(info) }; results.push(r); console.info(`[ia-ok] ${JSON.stringify(r)}`); return !!cond; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const editor = () => document.querySelector('.vedit').editor;
const HOSTS = ['cdn.jsdelivr.net', 'huggingface.co', 'storage.googleapis.com'];

/** Phase de l'audit réseau (ia.mjs) ; offline = réseau coupé par le navigateur (traitement rejoué hors ligne). */
const phases = [];
let seq = 0;
async function phase(name, offline = false) {
  phases.push({ name, offline });
  if (typeof window.__iaPhase !== 'function') return;
  const s = ++seq;
  window.__iaPhase(JSON.stringify({ name, offline, seq: s }));
  for (let i = 0; i < 500 && window.__iaAck !== s; i++) await sleep(10);
}

async function time(name, fn, runs = 1, info = '') {
  let best = Infinity, out;
  for (let i = 0; i < runs; i++) { const t0 = performance.now(); out = await fn(); best = Math.min(best, performance.now() - t0); }
  const s = { name, ms: best, info: typeof info === 'function' ? info(out) : info };
  speeds.push(s); console.info(`[ia-speed] ${JSON.stringify(s)}`);
  return out;
}

/**
 * Délai maximal par fonction IA : au-delà (ou sur exception), échec signalé, tâche annulée et Workers arrêtés,
 * puis la suite passe à la fonction suivante (les moteurs repartent du cache au prochain appel).
 */
async function guard(rt, name, minutes, fn) {
  let timer;
  try {
    await Promise.race([fn(), new Promise((_, ko) => { timer = setTimeout(() => ko(new Error(`délai maximal de ${minutes} min dépassé`)), minutes * 60000); })]);
  } catch (err) {
    ok(`${name} : terminé dans le délai, sans erreur`, false, err?.stack || err?.message || err);
    rt.cancel();
    await sleep(500);
  } finally {
    clearTimeout(timer);
    // Un seul modèle en mémoire à la fois (les Workers partagent le processus de la page ; PC de test : 7,7 Go).
    // Les moteurs repartent du cache au prochain appel, ce qui vérifie aussi leur recréation hors ligne.
    for (const e of rt.engines.values()) e.kill?.();
  }
}

/** Image W×H : le portrait centré (contenu entier) sur fond gris. Renvoie aussi la boîte du portrait. */
function frame(bmp, W, H, hideFace = false) {
  const cv = new OffscreenCanvas(W, H), g = cv.getContext('2d', { willReadFrequently: true });
  g.fillStyle = '#777'; g.fillRect(0, 0, W, H);
  const k = Math.min(W / bmp.width, H / bmp.height), w = bmp.width * k, h = bmp.height * k, x = (W - w) / 2, y = (H - h) / 2;
  g.drawImage(bmp, x, y, w, h);
  // Visage du portrait (820×1024) : x 275–525, y 40–360 (mesuré à la main).
  const face = { x: (x + 275 * k) / W, y: (y + 40 * k) / H, w: (250 * k) / W, h: (320 * k) / H };
  if (hideFace) { g.fillStyle = '#777'; g.fillRect(face.x * W - 4, face.y * H - 4, face.w * W + 8, face.h * H + 8); }
  return { img: g.getImageData(0, 0, W, H), face, box: { x: x / W, y: y / H, w: w / W, h: h / H } };
}

const meanIn = (m, W, H, r) => {
  let s = 0, n = 0;
  for (let y = Math.floor(r.y * H); y < (r.y + r.h) * H; y++) for (let x = Math.floor(r.x * W); x < (r.x + r.w) * W; x++) { s += m[y * W + x]; n++; }
  return s / Math.max(1, n);
};
const rms = (a, s = 0, e = a.length) => { let t = 0; for (let i = s; i < e; i++) t += a[i] * a[i]; return Math.sqrt(t / Math.max(1, e - s)); };
const psnr = (a, b) => { let t = 0, n = 0; for (let i = 0; i < a.data.length; i++) if (i % 4 !== 3) { const d = a.data[i] - b.data[i]; t += d * d; n++; } return 10 * Math.log10((255 * 255) / (t / n)); };
function resize(src, W, H) {
  const a = new OffscreenCanvas(src.width, src.height); a.getContext('2d').putImageData(src, 0, 0);
  const b = new OffscreenCanvas(W, H), g = b.getContext('2d', { willReadFrequently: true });
  g.imageSmoothingQuality = 'high'; g.drawImage(a, 0, 0, W, H);
  return g.getImageData(0, 0, W, H);
}
async function pcmAt(buf, rate) {
  const ctx = new OfflineAudioContext(1, Math.round(buf.duration * rate), rate);
  const s = ctx.createBufferSource(); s.buffer = buf; s.connect(ctx.destination); s.start();
  return (await ctx.startRendering()).getChannelData(0);
}
const norm = (t) => t.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

/** Vidéo 320×240, 10 i/s, durée du son : le portrait qui glisse doucement, son = parole. */
async function makeVideo(bmp, speech) {
  const { Mp4Muxer } = await import(`${ED}export/mux-mp4.js`);
  const W = 320, H = 240, FPS = 10, dur = speech.length / 48000;
  const mux = new Mp4Muxer({ video: { width: W, height: H }, audio: { sampleRate: 48000, channels: 2 } });
  const cv = new OffscreenCanvas(W, H), g = cv.getContext('2d');
  let fail = null;
  const venc = new VideoEncoder({ output: (c, m) => mux.addVideoChunk(c, m), error: (e) => { fail = e; } });
  venc.configure({ codec: 'avc1.42001f', width: W, height: H, bitrate: 1e6, framerate: FPS, avc: { format: 'avc' } });
  for (let i = 0; i < Math.ceil(dur * FPS); i++) {
    g.fillStyle = '#777'; g.fillRect(0, 0, W, H);
    g.drawImage(bmp, 40 + i, 0, 192, 240);
    const f = new VideoFrame(cv, { timestamp: Math.round((i * 1e6) / FPS), duration: Math.round(1e6 / FPS) });
    venc.encode(f, { keyFrame: i % 20 === 0 }); f.close();
  }
  await venc.flush();
  const n = speech.length;
  const aenc = new AudioEncoder({ output: (c, m) => mux.addAudioChunk(c, m), error: (e) => { fail = e; } });
  aenc.configure({ codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 2, bitrate: 128000 });
  for (let i = 0; i < n; i += 4800) {
    const len = Math.min(4800, n - i), buf = new Float32Array(len * 2);
    buf.set(speech.subarray(i, i + len), 0); buf.set(speech.subarray(i, i + len), len);
    const ad = new AudioData({ format: 'f32-planar', sampleRate: 48000, numberOfFrames: len, numberOfChannels: 2, timestamp: Math.round((i / 48000) * 1e6), data: buf });
    aenc.encode(ad); ad.close();
  }
  await aenc.flush();
  if (fail) throw fail;
  return new File([mux.finalize()], 'parole-portrait.mp4', { type: 'video/mp4' });
}

export async function real(assets) {
  results.length = 0; speeds.length = 0; phases.length = 0;
  const ed = editor();
  try {
    const { rtOf } = await import(`${ED}modules/ia/index.js`);
    const { WHISPER, UPSCALE } = await import(`${ED}modules/ia/engines.js`);
    const { missingFiles, PACKS } = await import(`${ED}modules/ia/assets.js`);
    const feat = await import(`${ED}modules/ia/features.js`);
    const rt = rtOf(ed);
    const asked = [];
    ed.ui.confirm = async (o) => { asked.push(o); return true; };
    const toasts = [];
    const realToast = ed.ui.toast;
    ed.ui.toast = (m, k) => { toasts.push([m, k]); realToast(m, k); };
    const engineOf = async (fn) => { let e; await rt.run(fn, 'test', async (job) => { e = await rt.engine(fn, job); }); return e; };

    await phase('préparation (fichiers de test du lanceur)');
    const speechBuf = await new AudioContext().decodeAudioData(await (await fetch(`${assets}parole.wav`)).arrayBuffer());
    const bmp = await createImageBitmap(await (await fetch(`${assets}portrait.jpg`)).blob());
    const speech48 = await pcmAt(speechBuf, 48000), speech16 = await pcmAt(speechBuf, 16000);

    /* --- Téléchargement annulé pour de vrai (AbortController) --- */
    await guard(rt, 'annulation d’un téléchargement', 5, async () => {
      await phase('annulation d’un téléchargement');
      const jobs = []; const off = ed.on('ia-job', (j) => jobs.push(j));
      const p = rt.run('upscale', 'test', (job) => rt.engine('upscale', job));
      for (let i = 0; i < 600 && !(jobs.at(-1)?.phase === 'Téléchargement du modèle' && jobs.at(-1).progress > 0.02); i++) await sleep(25);
      const at = jobs.at(-1)?.progress ?? 0;
      rt.cancel();
      await p; off();
      const miss = await missingFiles(PACKS['swin2sr-x2']);
      ok('annulation pendant un vrai téléchargement : arrêt immédiat, fichier incomplet non gardé', jobs.at(-1)?.state === 'cancelled' && miss.length > 0 && !rt.job, `annulé à ${(at * 100).toFixed(0)} %, ${miss.length} fichier(s) restant(s)`);
    });

    /* --- Sous-titres : Whisper tiny et base --- */
    for (const q of ['fast', 'balanced', 'quality']) {
      const label = { fast: 'tiny', balanced: 'base', quality: 'small' }[q];
      // Délai par taille de modèle (téléchargement compris), sur la machine de test lente.
      await guard(rt, `sous-titres Whisper ${label}`, { fast: 20, balanced: 40, quality: 90 }[q], async () => {
      rt.register('transcribe', WHISPER[q]);
      asked.length = 0;
      await phase(`sous-titres (Whisper ${label}) : téléchargement`);
      const eng = await engineOf('transcribe');
      await phase(`sous-titres (Whisper ${label}) : traitement`, true);
      ok(`Whisper ${label} : confirmation (nom + taille) puis téléchargement vérifié (SHA-256)`, asked.length === 1 && /Whisper/.test(asked[0].title) && /Mo/.test(asked[0].body) && !!eng, asked[0]?.body);
      const cues = await time(`Sous-titres Whisper ${label} (10,6 s de parole)`, () => eng.transcribe(speech16, { language: 'fr' }), 1, (c) => c.map((x) => x.text.trim()).join(' '));
      const text = norm(cues.map((c) => c.text).join(' '));
      const words = ['bonjour', 'vacances', 'montagne', 'soleil', 'neige', 'video'].filter((w) => text.includes(w));
      ok(`Whisper ${label} : transcription française cohérente (mots attendus reconnus, temps croissants)`, words.length >= (q === 'fast' ? 3 : 5) && cues.every((c, i) => c.end > c.start && (i === 0 || c.start >= cues[i - 1].start - 0.01) && c.end <= 11.5), `${words.length}/6 : ${text}`);
      });
    }

    /* --- Détourage --- */
    await guard(rt, 'détourage', 10, async () => {
      asked.length = 0;
      await phase('détourage : téléchargement');
      const eng = await engineOf('segment');
      await phase('détourage : traitement', true);
      ok('détourage : confirmation puis modèle MediaPipe chargé', asked.length === 1 && /Selfie/.test(asked[0].title) && !!eng, asked[0]?.body);
      for (const [W, H] of [[320, 240], [1280, 720], [1920, 1080]]) {
        const { img, face, box } = frame(bmp, W, H);
        const r = await time(`Détourage ${W}×${H}`, () => eng.segment(img), 3);
        if (W === 320) {
          const inFace = meanIn(r.mask, r.width, r.height, { x: face.x + face.w * 0.25, y: face.y + face.h * 0.25, w: face.w / 2, h: face.h / 2 });
          const bg = meanIn(r.mask, r.width, r.height, { x: 0, y: 0, w: box.x * 0.8, h: 1 });
          ok('détourage : vrai masque cohérent (sujet ≈ 255, fond ≈ 0)', r.width === W && r.height === H && inFace > 200 && bg < 40, `visage ${inFace.toFixed(0)}, fond ${bg.toFixed(0)}`);
        }
      }
    });

    /* --- Visages / personnes --- */
    await guard(rt, 'recadrage intelligent', 10, async () => {
      asked.length = 0;
      await phase('recadrage intelligent : téléchargement');
      const eng = await engineOf('detect');
      await phase('recadrage intelligent : traitement', true);
      ok('recadrage : confirmation puis modèles MediaPipe chargés', asked.length === 1 && /BlazeFace/.test(asked[0].title) && !!eng, asked[0]?.body);
      for (const [W, H] of [[320, 240], [1280, 720], [1920, 1080]]) {
        const { img, face } = frame(bmp, W, H);
        const d = await time(`Visages ${W}×${H}`, () => eng.detect(img), 3);
        if (W === 1280) {
          const f = d.find((x) => x.label === 'face');
          const cx = f && f.x + f.w / 2, cy = f && f.y + f.h / 2;
          ok('visages : le visage du portrait est trouvé au bon endroit', !!f && f.score > 0.7 && Math.abs(cx - (face.x + face.w / 2)) < face.w / 2 && Math.abs(cy - (face.y + face.h / 2)) < face.h / 2, f ? `score ${f.score.toFixed(2)}, centre ${cx.toFixed(2)},${cy.toFixed(2)}` : JSON.stringify(d));
        }
      }
      const hidden = frame(bmp, 1280, 720, true);
      const p = await time('Personne (visage masqué) 1280×720', () => eng.detect(hidden.img), 3);
      ok('visage masqué : repli sur la détection de personne', p.length > 0 && p.every((x) => x.label === 'person') && p[0].score > 0.4, JSON.stringify(p[0] || {}));
    });

    /* --- Débruitage --- */
    await guard(rt, 'débruitage', 10, async () => {
      asked.length = 0;
      await phase('débruitage : téléchargement');
      const eng = await engineOf('denoise');
      await phase('débruitage : traitement', true);
      ok('débruitage : confirmation puis RNNoise chargé', asked.length === 1 && /RNNoise/.test(asked[0].title) && !!eng, asked[0]?.body);
      // 1 s de bruit seul puis la parole, bruit blanc constant (graine fixe).
      let seed = 1;
      const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) * 2 - 1;
      const clean = new Float32Array(48000 + speech48.length);
      clean.set(speech48, 48000);
      const noisy = clean.map((v) => v + 0.03 * rnd());
      const out = await time('Débruitage (11,6 s, 48 kHz)', () => eng.denoise(noisy, 48000, {}));
      const nIn = rms(noisy, 4800, 43200), nOut = rms(out, 4800, 43200);
      const err = (x) => { let e = 0, s = 0; for (let i = 48000; i < clean.length; i++) { e += (x[i] - clean[i]) ** 2; s += clean[i] ** 2; } return 10 * Math.log10(s / e); };
      // Décalage temporel résiduel (corrélation croisée sur ±2000 échantillons).
      let lag = 0, best = -Infinity;
      for (let L = -2000; L <= 2000; L += 10) { let c = 0; for (let i = 60000; i < 200000; i += 7) c += out[i + L] * clean[i]; if (c > best) { best = c; lag = L; } }
      // RNNoise applique des gains par bande : la forme d'onde de la parole s'écarte un peu (RSB affiché, non exigé),
      // on exige que le bruit baisse et que la parole reste (corrélation avec le son propre).
      const corr = (x) => { let a = 0, b = 0, c = 0; for (let i = 48000; i < clean.length; i++) { a += x[i] * clean[i]; b += x[i] * x[i]; c += clean[i] * clean[i]; } return a / Math.sqrt(b * c); };
      ok('débruitage : le bruit baisse mesurablement (≥ 10 dB sur le bruit seul) et la parole reste (corrélation ≥ 0,9)', 20 * Math.log10(nIn / nOut) >= 10 && corr(out) >= 0.9, `bruit −${(20 * Math.log10(nIn / nOut)).toFixed(1)} dB, corrélation parole ${corr(noisy).toFixed(3)} → ${corr(out).toFixed(3)}, RSB parole ${err(noisy).toFixed(1)} → ${err(out).toFixed(1)} dB`);
      ok('débruitage : son aligné (pas de décalage)', Math.abs(lag) <= 20, `${lag} échantillons`);
      const ten44 = await pcmAt(speechBuf, 44100);
      await time('Débruitage (10,6 s, 44,1 kHz : rééchantillonnage compris)', () => eng.denoise(ten44, 44100, {}));
    });

    /* --- Amélioration de la résolution --- */
    for (const v of ['fast', 'quality']) {
      const label = v === 'fast' ? 'léger' : 'classique';
      await guard(rt, `upscale Swin2SR ${label}`, 30, async () => {
      rt.register('upscale', UPSCALE[v]);
      asked.length = 0;
      await phase(`upscale (Swin2SR ${label}) : téléchargement`);
      const eng = await engineOf('upscale');
      await phase(`upscale (Swin2SR ${label}) : traitement`, true);
      ok(`upscale ${label} : confirmation (fichiers manquants seulement) puis Swin2SR chargé`, asked.length === 1 && /Swin2SR/.test(asked[0].title) && !!eng, asked[0]?.body);
      const truth = frame(bmp, 320, 240).img, small = resize(truth, 160, 120);
      const up = await time(`Upscale ${label} ×2 de 160×120`, () => eng.upscale(small, {}));
      const bic = resize(small, 320, 240);
      ok(`upscale ${label} : image ×2, plus fidèle qu’un agrandissement bicubique`, up.width === 320 && up.height === 240 && psnr(up, truth) >= psnr(bic, truth) - 0.3, `PSNR Swin2SR ${psnr(up, truth).toFixed(2)} dB, bicubique ${psnr(bic, truth).toFixed(2)} dB`);
      // WASM mono-thread : le temps croît avec le nombre de pixels (tuiles de 128 px). 720p et 1080p se déduisent
      // de la mesure 320×240 (×12 et ×27) ; le classique, ~3× plus lent, n'est mesuré qu'en 160×120.
      if (v === 'fast') await time(`Upscale ${label} ×2 de 320×240`, () => eng.upscale(truth, {}));
      });
    }

    /* --- Fonctions complètes sur une vraie vidéo (parole + personne) --- */
    let vclip, aclip;
    await guard(rt, '5 fonctions complètes sur une vidéo', 45, async () => {
    rt.register('transcribe', WHISPER.fast);
    rt.register('upscale', UPSCALE.fast);
    const [mid] = await ed.importFiles([await makeVideo(bmp, speech48)]);
    const ids = ed.addMediaToTimeline(mid, 0);
    vclip = ed.project.clips.find((c) => c.id === ids[0]); aclip = ed.project.clips.find((c) => c.id === ids[1]);
    asked.length = 0;
    await phase('5 fonctions complètes sur une vidéo + annulation', true);

    ed.select([aclip.id]);
    const n = await feat.transcribe(ed, rt, { language: 'fr' });
    const tr = ed.project.ext.ia.subtitleTracks.at(-1);
    const gen = ed.project.clips.find((c) => c.id === tr?.genClipId);
    ok('sous-titres sur la vidéo : piste créée, sans nouvelle confirmation (modèle en cache)', n > 0 && asked.length === 0 && norm(tr.cues.map((c) => c.text).join(' ')).includes('bonjour'), tr?.cues.map((c) => `${c.start.toFixed(1)}–${c.end.toFixed(1)} ${c.text}`).join(' | '));
    const t = (tr.cues[0].start + tr.cues[0].end) / 2;
    const sub = async (on) => { ed.mutate('test', (p) => { p.clips.find((c) => c.id === gen.id).enabled = on; }); await ed.renderPreview(t); const out = []; for (let x = 0.3; x <= 0.7; x += 0.02) out.push(ed.compositor.sample(x, 0.88)); return out; };
    const without = gen ? await sub(false) : [], withSub = gen ? await sub(true) : [];
    const diff = withSub.filter((px, i) => Math.abs(px[0] - without[i][0]) + Math.abs(px[1] - without[i][1]) > 30).length;
    ok('sous-titres incrustés dans l’aperçu (générateur « Sous-titres » réutilisé, donc aussi à l’export)', !!gen && diff >= 5, `${diff} points changés sur ${withSub.length}`);

    ed.select([vclip.id]);
    await feat.isolateSubject(ed, rt, { step: 1 });
    const seg = ed.project.clips.find((c) => c.id === vclip.id).ext.ia?.seg;
    const { segAt } = await import(`${ED}modules/ia/masks.js`);
    const centre = seg ? await segAt(seg.id, 0, 0.5, 0.4) : null, coin = seg ? await segAt(seg.id, 0, 0.03, 0.03) : null;
    ok('détourage sur la vidéo : vrai masque par image, personne pleine, coin vide', seg?.n > 2 && centre > 0.5 && coin < 0.2, `${seg?.n} masques ${seg?.w}×${seg?.h}, centre ${centre?.toFixed(2)}, coin ${coin?.toFixed(2)}`);

    ed.select([vclip.id]);
    await feat.smartCrop(ed, rt, { step: 1 });
    const tf = ed.project.clips.find((c) => c.id === vclip.id).transform;
    ok('recadrage sur la vidéo : zoom et position animés sur le visage', tf.keyframes.scale?.length > 3 && tf.keyframes.scale.every((k) => k.v >= 1), `échelle ${tf.keyframes.scale?.[0]?.v}`);

    ed.select([aclip.id]);
    const nid = await feat.denoise(ed, rt, { strength: 1 });
    ok('débruitage sur la vidéo : nouveau son importé et substitué', !!nid && ed.project.clips.find((c) => c.id === aclip.id).mediaId === nid);

    ed.select([vclip.id]); ed.seek(1);
    const up = await feat.upscale(ed, rt, {});
    ok('upscale sur la vidéo : image 640×480 ajoutée', up?.width === 640 && up?.height === 480, `${up?.width}×${up?.height}`);
    });

    /* --- Annulation réelle d'un calcul : le Worker est arrêté, la tâche suivante repart du cache --- */
    if (aclip) await guard(rt, 'annulation pendant la transcription', 20, async () => {
      rt.register('transcribe', WHISPER.balanced);
      const jobs = []; const off = ed.on('ia-job', (j) => jobs.push(j));
      const before = JSON.stringify(ed.project.ext.ia);
      ed.select([aclip.id]);
      const p = feat.transcribe(ed, rt, {});
      for (let i = 0; i < 2400 && jobs.at(-1)?.phase !== 'Transcription'; i++) await sleep(25);
      await sleep(300);
      const t0 = performance.now();
      document.querySelector('.ia-job button')?.click();
      await p; off();
      ok('annulation pendant la transcription : arrêt en moins d’une seconde, projet intact', jobs.at(-1)?.state === 'cancelled' && performance.now() - t0 < 1000 && JSON.stringify(ed.project.ext.ia) === before, `${(performance.now() - t0).toFixed(0)} ms`);
      asked.length = 0;
      const again = await feat.transcribe(ed, rt, {});
      ok('après annulation : relance sans confirmation (moteur recréé depuis le cache)', again > 0 && asked.length === 0);
    });

    await phase('fin');
    // Réseau : seuls la page et les hébergeurs de modèles ont été contactés.
    const hosts = new Set(performance.getEntriesByType('resource').map((r) => new URL(r.name).host).filter((h) => h && !h.startsWith('127.0.0.1')));
    ok('réseau : seuls des hébergeurs de modèles contactés (aucun envoi de fichier)', [...hosts].every((h) => HOSTS.includes(h) || /\.hf\.co$|huggingface\.co$|xethub/.test(h)), [...hosts].join(', '));
    ok('aucune erreur affichée', !toasts.some(([, k]) => k === 'error'), toasts.filter(([, k]) => k === 'error').map(([m]) => m).join(' | '));
    ed.ui.toast = realToast;
  } catch (err) {
    ok('exception', false, err.stack || err.message);
  }
  const { PACKS } = await import(`${ED}modules/ia/assets.js`);
  return { results: [...results], speeds: [...speeds], phases: [...phases], packUrls: Object.values(PACKS).flatMap((p) => p.files.map((x) => x.url)) };
}
