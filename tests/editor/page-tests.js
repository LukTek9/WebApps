/**
 * page-tests.js — Scénarios exécutés DANS la page de l'outil (appelés par run.mjs).
 * Les vidéos de test sont générées ici : canvas + VideoEncoder (MP4) et canvas + MediaRecorder (WebM).
 */
const ED = '/js/tools/video/editor/';
const results = [];
const ok = (name, cond, info = '') => { results.push({ name, ok: !!cond, info: String(info) }); return !!cond; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const editor = () => document.querySelector('.vedit').editor;

/** Vidéo MP4 de 2 s, 320×240, 30 i/s : rouge pendant 1 s puis bleu ; son 440 Hz (AAC, ou Opus sous Firefox qui n'encode pas l'AAC). */
async function makeMp4() {
  const { Mp4Muxer } = await import(`${ED}export/mux-mp4.js`);
  const W = 320, H = 240, FPS = 30;
  const aac = (await AudioEncoder.isConfigSupported({ codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 2, bitrate: 128000 })).supported;
  const mux = new Mp4Muxer({ video: { width: W, height: H }, audio: { sampleRate: 48000, channels: 2, codec: aac ? 'aac' : 'opus' } });
  const cv = new OffscreenCanvas(W, H), g = cv.getContext('2d');
  let fail = null;
  const venc = new VideoEncoder({ output: (c, m) => mux.addVideoChunk(c, m), error: (e) => { fail = e; } });
  venc.configure({ codec: 'avc1.42001f', width: W, height: H, bitrate: 1e6, framerate: FPS, avc: { format: 'avc' } });
  for (let i = 0; i < 2 * FPS; i++) {
    g.fillStyle = i < FPS ? 'rgb(220,40,40)' : 'rgb(40,40,220)';
    g.fillRect(0, 0, W, H);
    g.fillStyle = '#fff'; g.font = '40px sans-serif'; g.fillText(String(i), 10, 50);
    const f = new VideoFrame(cv, { timestamp: Math.round((i * 1e6) / FPS), duration: Math.round(1e6 / FPS) });
    venc.encode(f, { keyFrame: i % 15 === 0 });
    f.close();
  }
  await venc.flush();
  const n = 48000 * 2, data = new Float32Array(n * 2);
  for (let i = 0; i < n; i++) data[i] = data[n + i] = 0.3 * Math.sin((2 * Math.PI * 440 * i) / 48000);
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
  return new File([mux.finalize()], 'test-rouge-bleu.mp4', { type: 'video/mp4' });
}

/** WebM de MediaRecorder (tailles inconnues, sans index) : vert, ~1,5 s, avec son. */
async function makeWebm(mimeType = 'video/webm;codecs=vp8,opus', name = 'test-vert.webm') {
  // Edge headless : le premier MediaRecorder d'une page rend parfois 0 octet ; les suivants enregistrent.
  for (let i = 0; i < 3; i++) { const f = await recordWebm(mimeType, name); if (f.size) return f; }
  throw new Error('MediaRecorder : enregistrement vide.');
}

async function recordWebm(mimeType, name) {
  const cv = document.createElement('canvas'); cv.width = 320; cv.height = 240;
  const g = cv.getContext('2d');
  const ac = new AudioContext();
  const osc = ac.createOscillator(); const dest = ac.createMediaStreamDestination(); osc.connect(dest); osc.start();
  const stream = new MediaStream([...cv.captureStream(30).getVideoTracks(), ...dest.stream.getAudioTracks()]);
  const rec = new MediaRecorder(stream, { mimeType });
  const parts = [];
  rec.ondataavailable = (e) => parts.push(e.data);
  let run = true;
  const draw = () => { g.fillStyle = 'rgb(40,200,60)'; g.fillRect(0, 0, 320, 240); g.fillStyle = '#000'; g.fillRect((performance.now() / 5) % 320, 100, 20, 20); if (run) requestAnimationFrame(draw); };
  draw();
  rec.start(250);
  await sleep(1500);
  const stopped = new Promise((r) => { rec.onstop = r; });
  rec.stop(); run = false;
  await stopped;
  osc.stop(); ac.close();
  return new File(parts, name, { type: mimeType.split(';')[0] });
}

const sample = async (t, x = 0.75, y = 0.75) => {
  const ed = editor();
  await ed.renderPreview(t);
  return ed.compositor.sample(x, y);
};
const near = (px, rgb, tol = 45) => rgb.every((v, i) => Math.abs(px[i] - v) <= tol);

/**
 * Mp4Muxer avec images B (ordre de décodage I0 P3 B1 B2 P6 B4 B5) et pts décalés d'une image, comme l'encodeur H.264
 * de Firefox en Main/High :
 * le démux maison doit retrouver les pts d'origine (première image à 0), dts strictement croissants, durée exacte.
 */
async function muxerReorderCheck() {
  const { Mp4Muxer } = await import(`${ED}export/mux-mp4.js`);
  const { demuxMp4 } = await import(`${ED}engine/demux-mp4.js`);
  const mux = new Mp4Muxer({ video: { width: 64, height: 48, start: 0 } });
  const order = [0, 3, 1, 2, 6, 4, 5, 8, 7], d = 33333;
  const chunk = (n) => ({ byteLength: 4, copyTo: (u) => u.set([0, 0, 0, n]), timestamp: (n + 1) * d, duration: d, type: n === 0 ? 'key' : 'delta' });
  const avcC = new Uint8Array([1, 0x64, 0, 0x1f, 0xff, 0xe0, 0]);
  order.forEach((n, i) => mux.addVideoChunk(chunk(n), i ? undefined : { decoderConfig: { description: avcC } }));
  const { video, duration } = await demuxMp4(mux.finalize());
  const s = video.samples, pts = s.map((x) => Math.round(x.pts / d));
  return { ok: pts.join() === order.join() && s.every((x, i) => !i || x.dts > s[i - 1].dts) && Math.abs(duration - 9 * d / 1e6) < 0.002, info: `pts ${pts.join(',')}, durée ${duration.toFixed(3)} s` };
}

/** Relit un fichier avec le lecteur natif du navigateur : durée + couleur à t. */
async function nativeCheck(blob, t) {
  const v = document.createElement('video');
  v.muted = true;
  v.src = URL.createObjectURL(blob);
  await new Promise((r, j) => { v.onloadeddata = r; v.onerror = () => j(new Error(v.error?.message || 'illisible')); });
  v.currentTime = t;
  await new Promise((r) => { v.onseeked = r; });
  const c = document.createElement('canvas'); c.width = 16; c.height = 16;
  const g = c.getContext('2d', { willReadFrequently: true });
  let px = [0, 0, 0, 0];
  for (let i = 0; i < 40 && px[3] === 0; i++) { g.drawImage(v, 0, 0, 16, 16); px = [...g.getImageData(12, 12, 1, 1).data]; if (!px[3]) await sleep(50); }
  const out = { duration: v.duration, px, width: v.videoWidth, height: v.videoHeight };
  URL.revokeObjectURL(v.src);
  return out;
}

export async function phase1() {
  results.length = 0;
  const ed = editor();
  try {
    ok('outil monté avec modules témoins', ed.registry.effects.has('base-adjust.adjust') && ed.registry.generators.has('simple-title.title'), ed.registry.modules.map((m) => m.id).join(', '));
    ok('panneaux présents', ['core.media', 'core.preview', 'core.timeline', 'core.inspector', 'simple-title.panel'].every((id) => ed.registry.panels.has(id)));
    await ed.newProject();

    const mp4 = await makeMp4();
    ok('vidéo de test MP4 générée', mp4.size > 1000, `${mp4.size} octets`);
    const [mid] = await ed.importFiles([mp4]);
    const m = ed.project.media.find((x) => x.id === mid);
    ok('import MP4 (démux + WebCodecs + audio)', m && m.hasVideo && m.hasAudio && Math.abs(m.duration - 2) < 0.1, m && `${m.width}×${m.height}, ${m.duration.toFixed(2)} s, ${m.fps} i/s`);

    const webm = await makeWebm();
    const [wid] = await ed.importFiles([webm]);
    const w = ed.project.media.find((x) => x.id === wid);
    ok('import WebM de MediaRecorder', w && w.hasVideo && w.duration > 1, w && `${w.duration.toFixed(2)} s, audio : ${w.hasAudio}`);
    const wframe = await ed.pool.get(wid).video.getFrame(0.5);
    ok('décodage WebM (image à 0,5 s)', !!wframe, wframe && `${wframe.displayWidth}×${wframe.displayHeight}`);
    wframe?.close();

    const fmp4Type = ['video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4'].find((t) => MediaRecorder.isTypeSupported(t));
    if (fmp4Type) {
      const [fid] = await ed.importFiles([await makeWebm(fmp4Type, 'test-fragmente.mp4')]);
      const fm = ed.project.media.find((x) => x.id === fid);
      const ff = fm && await ed.pool.get(fid).video?.getFrame(0.5);
      ok('import MP4 fragmenté de MediaRecorder', fm?.hasVideo && ff && fm.duration > 1, fm && `${fm.duration.toFixed(2)} s, ${fm.codec}`);
      ff?.close();
    } else ok('MP4 fragmenté : MediaRecorder MP4 indisponible ici (non testé)', true);

    ed.addMediaToTimeline(mid, 0);
    ok('ajout à la timeline (vidéo + son liés)', ed.project.clips.length === 2 && ed.project.clips[0].link && ed.project.clips[0].link === ed.project.clips[1].link);

    const red = await sample(0.5), blue = await sample(1.5), red2 = await sample(0.2);
    ok('aperçu image exacte (rouge à 0,5 s, bleu à 1,5 s, retour arrière)', near(red, [220, 40, 40]) && near(blue, [40, 40, 220]) && near(red2, [220, 40, 40]), `${red} / ${blue} / ${red2}`);

    ed.seek(0);
    ed.player.play();
    await sleep(800);
    ed.player.pause();
    ok('lecture (la tête de lecture avance)', ed.time > 0.3, `${ed.time.toFixed(2)} s`);

    ed.seek(1);
    ed.select([ed.project.clips.find((c) => ed.project.tracks.find((t) => t.id === c.trackId).kind === 'video').id]);
    ed.exec('core.split');
    ok('coupe à la tête de lecture (vidéo + son)', ed.project.clips.length === 4, `${ed.project.clips.length} clips`);
    ed.exec('core.undo');
    const afterUndo = ed.project.clips.length;
    ed.exec('core.redo');
    ok('annuler / rétablir', afterUndo === 2 && ed.project.clips.length === 4);

    // Raccourci clavier réel : Ctrl+Z puis Ctrl+Y.
    document.querySelector('.vedit').focus();
    document.querySelector('.vedit').dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }));
    const kUndo = ed.project.clips.length;
    document.querySelector('.vedit').dispatchEvent(new KeyboardEvent('keydown', { key: 'y', ctrlKey: true, bubbles: true }));
    ok('raccourcis clavier (Ctrl+Z, Ctrl+Y)', kUndo === 2 && ed.project.clips.length === 4);

    const first = ed.project.clips.find((c) => c.start === 0 && ed.project.tracks.find((t) => t.id === c.trackId).kind === 'video');
    ed.select([first.id], 'set', { linked: false });
    ed.exec('core.apply-effect', { kind: 'effect', type: 'base-adjust.adjust' });
    ed.mutate('test luminosité', (p) => { p.clips.find((c) => c.id === first.id).effects[0].params.brightness = 0.4; });
    const bright = await sample(0.5);
    ok('effet empilé visible en direct (luminosité +0,4)', bright[1] > red[1] + 60 && bright[2] > red[2] + 60, `${red} → ${bright}`);

    ed.mutate('test image clé', (p) => {
      const fx = p.clips.find((c) => c.id === first.id).effects[0];
      fx.keyframes = { brightness: [{ t: 0, v: 0 }, { t: 0.8, v: 0.8 }] };
    });
    const k1 = await sample(0.1), k2 = await sample(0.7);
    ok('images clés interpolées', k2[1] > k1[1] + 80, `${k1} → ${k2}`);
    ed.mutate('test fin', (p) => { p.clips.find((c) => c.id === first.id).effects[0].keyframes = {}; });

    const tid = ed.addGenerator('simple-title.title', 0.2);
    const titled = await sample(0.6, 0.5, 0.5);
    ok('titre (générateur) composé au-dessus', !!tid && titled.some((v) => v > 200), `${titled}`);

    // Exports
    const { exportTimeline, capabilities } = await import(`${ED}export/exporter.js`);
    const env = { project: ed.project, pool: ed.pool, registry: ed.registry };
    const caps = await capabilities();
    ok('formats disponibles détectés', caps.mp4 && caps.wav, JSON.stringify(caps));
    const mp4Out = await exportTimeline(env, { format: 'mp4', scale: 0.5, fps: 30, quality: 'low' });
    ok('export MP4 non vide', mp4Out.blob.size > 5000, `${mp4Out.blob.size} octets ${mp4Out.warnings.join(' ')}`);
    const nat = await nativeCheck(mp4Out.blob, 1.5);
    ok('MP4 relisible par le lecteur natif (durée, taille, image)', Math.abs(nat.duration - ed.duration) < 0.15 && nat.width === 960 && nat.height === 540 && near(nat.px, [40, 40, 220], 60), `${nat.duration.toFixed(2)} s, ${nat.width}×${nat.height}, px ${nat.px}`);
    const nat2 = await nativeCheck(mp4Out.blob, 0.5);
    ok('MP4 : images dans le bon ordre (rouge éclairci à 0,5 s)', near(nat2.px, [255, 161, 142], 60), `px ${nat2.px}`);
    const { demuxMp4 } = await import(`${ED}engine/demux-mp4.js`);
    const vs = (await demuxMp4(mp4Out.blob)).video.samples;
    const vEnd = Math.max(...vs.map((x) => x.pts + x.dur)) / 1e6, vMin = Math.min(...vs.map((x) => x.pts));
    ok('MP4 : première image à 0, fin de la vidéo à ± ½ image', vMin === 0 && Math.abs(vEnd - ed.duration) < 0.5 / 30, `${vs.length} images, ${vMin} µs → ${vEnd.toFixed(3)} s (timeline ${ed.duration.toFixed(3)} s)`);
    const mr = await muxerReorderCheck();
    ok('MP4 avec images B (ordre de décodage) : pts, dts et durée exacts', mr.ok, mr.info);
    const { openMedia } = await import(`${ED}engine/media.js`);
    const re = await openMedia(new File([mp4Out.blob], 'export.mp4'));
    const reFrame = await re.video?.getFrame(1.5);
    let rePx = [];
    if (reFrame) { const c = new OffscreenCanvas(16, 16).getContext('2d'); c.drawImage(reFrame, 0, 0, 16, 16); rePx = [...c.getImageData(12, 12, 1, 1).data]; reFrame.close(); }
    ok('MP4 réimportable (démux maison + audio + image décodée)', re.info.hasVideo && re.info.hasAudio && Math.abs(re.info.duration - ed.duration) < 0.15 && near(rePx, [40, 40, 220], 60), `${re.info.duration.toFixed(2)} s, ${re.info.codec}, px ${rePx}`);
    re.video?.close();

    if (caps.webm) {
      const webmOut = await exportTimeline(env, { format: 'webm', scale: 0.5, fps: 30, quality: 'low' });
      const nw = await nativeCheck(webmOut.blob, 0.5);
      ok('export WebM relisible', webmOut.blob.size > 5000 && Math.abs(nw.duration - ed.duration) < 0.2, `${webmOut.blob.size} octets, ${nw.duration.toFixed(2)} s`);
    }
    const wav = await exportTimeline(env, { format: 'wav' });
    const decoded = await new OfflineAudioContext(2, 1, 48000).decodeAudioData(await wav.blob.arrayBuffer());
    ok('export WAV', Math.abs(decoded.duration - ed.duration) < 0.05, `${decoded.duration.toFixed(2)} s`);
    if (caps.m4a) {
      const m4a = await exportTimeline(env, { format: 'm4a' });
      const d2 = await new OfflineAudioContext(2, 1, 48000).decodeAudioData(await m4a.blob.arrayBuffer());
      ok('export AAC (M4A)', Math.abs(d2.duration - ed.duration) < 0.1, `${d2.duration.toFixed(2)} s`);
    }
    const mp3 = await exportTimeline(env, { format: 'mp3' });
    const d3 = await new OfflineAudioContext(2, 1, 48000).decodeAudioData(await mp3.blob.arrayBuffer());
    ok('export MP3 (lamejs chargé à la demande)', mp3.blob.type === 'audio/mpeg' && Math.abs(d3.duration - ed.duration) < 0.15, `${mp3.blob.size} octets, ${d3.duration.toFixed(2)} s`);
    const gif = await exportTimeline(env, { format: 'gif', scale: 0.25, fps: 10 });
    const bmp = await createImageBitmap(gif.blob);
    ok('export GIF animé lisible', gif.blob.size > 500 && bmp.width === 480, `${gif.blob.size} octets, ${bmp.width}×${bmp.height}`);
    const zip = await exportTimeline(env, { format: 'png', scale: 0.25, fps: 5 });
    const zipBytes = new Uint8Array(await zip.blob.arrayBuffer());
    ok('export séquence PNG (ZIP)', zipBytes[0] === 0x50 && zipBytes[1] === 0x4b && zip.blob.size > 1000, `${zip.blob.size} octets`);

    // Point d'extension IA : refus → AbortError, rien n'est téléchargé.
    ed.registry.api('test').model({ id: 'fake', name: 'Modèle factice', url: '/favicon.svg', size: 1234 });
    const realConfirm = ed.ui.confirm;
    let asked = null;
    ed.ui.confirm = async (o) => { asked = o; return false; };
    const refused = await ed.models.ensure('test.fake').then(() => false, (e) => e.name === 'AbortError');
    ed.ui.confirm = async () => true;
    const bytes = await ed.models.ensure('test.fake');
    ed.ui.confirm = realConfirm;
    ok('modèle IA : confirmation avec taille, puis cache', refused && /Ko/.test(asked?.body || '') && bytes.byteLength > 0);

    // Panneaux : déplacer « Effets » vers la droite via le bouton accessible au clavier.
    document.querySelector('.vd-zone--left [data-tab="core.effects"]').click();
    document.querySelector('.vd-zone--left .vd-head .ve-icon-btn').click();
    [...document.querySelectorAll('.vd-menu-item')].find((b) => b.textContent.includes('Droite')).click();
    ok('déplacer un panneau (menu Déplacer)', !!document.querySelector('.vd-zone--right [data-tab="core.effects"]'));

    // Sauvegarde automatique (debounce) puis état attendu pour la phase 2.
    await sleep(1500);
    ok('sauvegarde automatique', ed.saveState === 'saved', ed.saveState);
    sessionStorage.setItem('vedit-test', JSON.stringify({ clips: ed.project.clips.length, media: ed.project.media.length, id: ed.project.id }));
    ed.select([first.id]);
    ed.seek(0.5);
  } catch (err) {
    ok('exception', false, err.stack || err.message || err);
  }
  return results;
}

export async function phase2() {
  results.length = 0;
  const ed = editor();
  try {
    const want = JSON.parse(sessionStorage.getItem('vedit-test') || '{}');
    ok('projet repris (même id, mêmes clips)', ed.project.id === want.id && ed.project.clips.length === want.clips, `${ed.project.clips.length}/${want.clips} clips`);
    ok('médias rechargés depuis le stockage local', ed.project.media.length === want.media && ed.missing.size === 0 && ed.project.media.every((m) => ed.pool.has(m.id)));
    ok('disposition des panneaux mémorisée', !!document.querySelector('.vd-zone--right [data-tab="core.effects"]'));
    localStorage.removeItem('vedit.layout.v1');
    const blue = await sample(1.5);
    ok('rendu après reprise (bleu à 1,5 s)', near(blue, [40, 40, 220]), `${blue}`);
    const fx = ed.project.clips.find((c) => c.effects.length);
    ok('effet sauvegardé', fx?.effects[0].params.brightness === 0.4);
    // Fichier projet : export puis réimport.
    const { projectToBlob, projectFromFile } = await import(`${ED}storage/persist.js`);
    const p = await projectFromFile(new File([projectToBlob(ed.project)], 'p.json'));
    ok('fichier projet .json (export / import)', p.clips.length === ed.project.clips.length && p.media.length === ed.project.media.length);
    let threw = false;
    try { await projectFromFile(new File(['{"x":1}'], 'bad.json')); } catch { threw = true; }
    ok('fichier projet invalide refusé', threw);
  } catch (err) {
    ok('exception', false, err.stack || err.message || err);
  }
  return results;
}
