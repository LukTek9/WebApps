/**
 * exporter.js — Export de la timeline : MP4 (H.264 + AAC, ou Opus si le navigateur n'encode pas l'AAC : Firefox), WebM (VP9 + Opus), audio seul (WAV, AAC/M4A,
 * MP3 si le navigateur sait l'encoder), GIF animé, séquence d'images PNG/JPG (archive ZIP).
 * Rendu image par image hors temps réel avec le même compositeur que l'aperçu.
 */
import { Compositor } from '../engine/compositor.js';
import { renderMix } from '../engine/audio.js';
import { timelineDuration } from '../core/project.js';
import { Mp4Muxer } from './mux-mp4.js';
import { WebmMuxer } from './mux-webm.js';
import { encodeWav, GifWriter, ZipWriter } from './formats.js';
import { avcCandidates } from './codecs.js';
import { abortError } from '../core/util.js';

export const FORMATS = {
  mp4: { label: 'MP4 (H.264)', ext: 'mp4', kind: 'video' },
  webm: { label: 'WebM (VP9)', ext: 'webm', kind: 'video' },
  wav: { label: 'WAV', ext: 'wav', kind: 'audio' },
  m4a: { label: 'AAC (M4A)', ext: 'm4a', kind: 'audio' },
  mp3: { label: 'MP3', ext: 'mp3', kind: 'audio' },
  gif: { label: 'GIF animé', ext: 'gif', kind: 'gif' },
  png: { label: 'Images PNG (ZIP)', ext: 'zip', kind: 'images' },
  jpeg: { label: 'Images JPG (ZIP)', ext: 'zip', kind: 'images' },
};

/** Débit visé à 1080p 30 i/s (bit/s), adapté à la taille et à la fréquence : exposants < 1, les grandes images et les hautes fréquences se compressent mieux. */
const QUALITY = { high: 20e6, medium: 12e6, low: 6e6 };
export const videoBitrate = (w, h, fps, quality) => Math.round((QUALITY[quality] || QUALITY.medium) * ((w * h) / (1920 * 1080)) ** 0.75 * (fps / 30) ** 0.6);
/**
 * Surcoût de débit des encodeurs de secours pour garder la qualité de l'encodeur préféré (mesuré en PSNR sur Chrome/Edge, Intel UHD) :
 * H.264 logiciel (OpenH264, Baseline seulement) ≈ 2,25× le H.264 matériel ; VP8 ≈ 1,4× le VP9.
 */
const BOOST = { avcSoftware: 2.25, vp8: 1.4 };
const even = (n) => Math.max(2, Math.round(n / 2) * 2);

async function supported(cfg, Enc = VideoEncoder) {
  try { return (await Enc.isConfigSupported(cfg)).supported; } catch { return false; }
}

/** Configurations VideoEncoder possibles, de la préférée à la dernière solution de secours ; `fallback` : avertissement à afficher si elle est retenue. */
export function videoEncoderConfigs(format, w, h, fps, quality) {
  const base = videoBitrate(w, h, fps, quality);
  const cfg = (codec, hardwareAcceleration, bitrate) => ({ codec, width: w, height: h, bitrate, framerate: fps, latencyMode: 'quality', hardwareAcceleration, ...(format === 'mp4' ? { avc: { format: 'avc' } } : {}) });
  const mbps = (b) => `${(b / 1e6).toFixed(1).replace('.', ',')} Mbit/s`;
  if (format === 'mp4') {
    const soft = Math.round(base * BOOST.avcSoftware);
    const softNote = `Pas d’encodeur H.264 matériel utilisable : encodeur logiciel, débit porté à ${mbps(soft)} (au lieu de ${mbps(base)}) pour garder la qualité.`;
    return [
      ...avcCandidates(w, h, fps, undefined, base).map((c) => ({ label: 'H.264 matériel', config: cfg(c, 'prefer-hardware', base) })),
      ...avcCandidates(w, h, fps, undefined, soft).map((c) => ({ label: 'H.264 logiciel', fallback: softNote, config: cfg(c, 'prefer-software', soft) })),
      // Navigateur qui ignore la préférence matérielle : encodeur inconnu, on suppose le moins efficace.
      ...avcCandidates(w, h, fps, undefined, soft).map((c) => ({ label: 'H.264', fallback: softNote, config: cfg(c, 'no-preference', soft) })),
    ];
  }
  const vp9 = ['vp09.00.41.08', 'vp09.00.51.08', 'vp09.00.61.08'];
  const vp8 = Math.round(base * BOOST.vp8);
  return [
    ...vp9.map((c) => ({ label: 'VP9 matériel', config: cfg(c, 'prefer-hardware', base) })),
    ...vp9.map((c) => ({ label: 'VP9 logiciel', fallback: 'Pas d’encodeur VP9 matériel utilisable : encodeur logiciel (même qualité, export plus lent).', config: cfg(c, 'prefer-software', base) })),
    ...vp9.map((c) => ({ label: 'VP9', config: cfg(c, 'no-preference', base) })),
    { label: 'VP8', fallback: `VP9 indisponible : vidéo encodée en VP8, débit porté à ${mbps(vp8)} pour garder la qualité.`, config: cfg('vp8', 'no-preference', vp8) },
  ];
}

/** Essai réel d'une image : un encodeur annoncé « pris en charge » peut échouer à l'ouverture (matériel occupé, pilote). */
async function works(config) {
  let out = false, err = null;
  const enc = new VideoEncoder({ output: () => { out = true; }, error: (e) => { err = e; } });
  try {
    enc.configure(config);
    const c = new OffscreenCanvas(config.width, config.height);
    c.getContext('2d').fillRect(0, 0, 1, 1); // un canvas sans contexte ne donne pas d'image
    const f = new VideoFrame(c, { timestamp: 0 });
    enc.encode(f, { keyFrame: true });
    f.close();
    await enc.flush();
  } catch (e) { err = e; } finally { if (enc.state !== 'closed') enc.close(); }
  return out && !err;
}

/** Premier encodeur utilisable : { label, config, fallback?, skipped (encodeurs annoncés mais en échec) }, ou null. */
async function pickVideo(format, width, height, fps, quality, probe = true) {
  const skipped = [];
  for (const c of videoEncoderConfigs(format, width, height, fps, quality)) {
    if (!(await supported(c.config))) continue;
    if (!probe || await works(c.config)) return { ...c, skipped };
    skipped.push(c.label);
  }
  return null;
}

const AUDIO_CODECS = { mp4: 'mp4a.40.2', m4a: 'mp4a.40.2', webm: 'opus', mp3: 'mp3' };
const audioSupported = (codec) => typeof AudioEncoder !== 'undefined' && supported({ codec, sampleRate: 48000, numberOfChannels: 2, bitrate: 192000 }, AudioEncoder);

/** Formats réellement disponibles dans ce navigateur (pour griser les options). */
export async function capabilities() {
  const has = typeof VideoEncoder !== 'undefined';
  const audio = async (codec) => typeof AudioEncoder !== 'undefined' && supported({ codec, sampleRate: 48000, numberOfChannels: 2, bitrate: 128000 }, AudioEncoder);
  return {
    mp4: has && !!(await pickVideo('mp4', 1280, 720, 30, 'medium', false)),
    webm: has && !!(await pickVideo('webm', 1280, 720, 30, 'medium', false)),
    wav: true,
    m4a: await audio('mp4a.40.2'),
    mp3: true, // WebCodecs si possible, sinon lamejs chargé à la demande
    gif: true,
    png: true,
    jpeg: true,
  };
}

/** Encode un AudioBuffer avec AudioEncoder ; chaque chunk est passé à onChunk(chunk, meta). */
async function encodeAudio(buffer, codec, onChunk, signal) {
  let fail = null;
  const encoder = new AudioEncoder({ output: onChunk, error: (e) => { fail = e; } });
  const ch = buffer.numberOfChannels, rate = buffer.sampleRate;
  encoder.configure({ codec, sampleRate: rate, numberOfChannels: ch, bitrate: 192000 });
  const step = 1024 * 8;
  for (let i = 0; i < buffer.length; i += step) {
    if (signal?.aborted) { encoder.close(); throw abortError(); }
    if (fail) throw fail;
    const n = Math.min(step, buffer.length - i);
    const data = new Float32Array(n * ch);
    for (let c = 0; c < ch; c++) data.set(buffer.getChannelData(c).subarray(i, i + n), c * n);
    const ad = new AudioData({ format: 'f32-planar', sampleRate: rate, numberOfFrames: n, numberOfChannels: ch, timestamp: Math.round((i / rate) * 1e6), data });
    encoder.encode(ad);
    ad.close();
  }
  await encoder.flush();
  encoder.close();
  if (fail) throw fail;
}

/** Encodeur MP3 de secours (aucun navigateur n'encode le MP3 en WebCodecs) : lamejs, chargé depuis un CDN au premier export MP3. */
const LAMEJS_LIB = {
  key: 'lamejs',
  global: () => window.lamejs?.Mp3Encoder && window.lamejs,
  sources: ['https://cdn.jsdelivr.net/npm/lamejs@1.2.1/lame.min.js', 'https://unpkg.com/lamejs@1.2.1/lame.min.js'],
};

async function encodeMp3Lame(buffer, parts, onProgress, signal) {
  const { loadScriptLib } = await import('../../../shared/dom-to-pdf.js');
  const lame = await loadScriptLib(LAMEJS_LIB);
  const enc = new lame.Mp3Encoder(2, buffer.sampleRate, 192);
  const toI16 = (f) => { const o = new Int16Array(f.length); for (let i = 0; i < f.length; i++) { const v = Math.max(-1, Math.min(1, f[i])); o[i] = v < 0 ? v * 0x8000 : v * 0x7fff; } return o; };
  const L = toI16(buffer.getChannelData(0)), R = toI16(buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : buffer.getChannelData(0));
  const block = 1152 * 64;
  for (let i = 0; i < L.length; i += block) {
    if (signal?.aborted) throw abortError();
    const out = enc.encodeBuffer(L.subarray(i, i + block), R.subarray(i, i + block));
    if (out.length) parts.push(new Uint8Array(out));
    onProgress(Math.min(1, (i + block) / L.length));
    await new Promise((r) => setTimeout(r, 0)); // laisse respirer l'interface
  }
  const end = enc.flush();
  if (end.length) parts.push(new Uint8Array(end));
}

/** File d'attente de l'encodeur vidéo : évite de saturer la mémoire. */
const drain = (enc, max) => (enc.encodeQueueSize <= max ? null : new Promise((r) => {
  const check = () => (enc.encodeQueueSize <= max ? r() : setTimeout(check, 4));
  check();
}));

/**
 * Exporte la timeline.
 * @param env { project, pool, registry }
 * @param opts { format, scale (0-1, taille relative au projet), fps, quality: high|medium|low, from?, to? }
 * @returns { blob, ext, warnings[] }
 */
export async function exportTimeline(env, opts, onProgress = () => {}, signal) {
  const project = structuredClone(env.project);
  const fmt = FORMATS[opts.format];
  if (!fmt) throw new Error('Format d’export inconnu.');
  const from = Math.max(0, opts.from ?? 0);
  const to = Math.min(opts.to ?? Infinity, timelineDuration(project));
  if (!(to > from)) throw new Error('La timeline est vide : rien à exporter.');
  const warnings = [];
  const fps = Math.max(1, Math.min(240, Number(opts.fps) || project.settings.fps));
  const scale = Math.min(4, Math.max(0.05, Number(opts.scale) || 1));
  const W = even(project.settings.width * scale), H = even(project.settings.height * scale);
  const check = () => { if (signal?.aborted) throw abortError(); };

  if (fmt.kind === 'audio') {
    const rate = opts.format === 'mp3' || opts.format === 'wav' ? project.settings.sampleRate : 48000;
    onProgress(0.05, 'Mixage audio…');
    const mix = await renderMix(project, env.pool, env.registry, from, to, rate);
    check();
    if (opts.format === 'wav') return { blob: encodeWav(mix), ext: 'wav', warnings };
    if (opts.format === 'mp3') {
      const parts = [];
      if (await supported({ codec: 'mp3', sampleRate: rate, numberOfChannels: 2, bitrate: 192000 }, globalThis.AudioEncoder)) {
        await encodeAudio(mix, 'mp3', (c) => { const d = new Uint8Array(c.byteLength); c.copyTo(d); parts.push(d); }, signal);
      } else {
        onProgress(0.1, 'Chargement de l’encodeur MP3…');
        await encodeMp3Lame(mix, parts, (p) => onProgress(0.1 + p * 0.9, 'Encodage MP3…'), signal);
      }
      return { blob: new Blob(parts, { type: 'audio/mpeg' }), ext: 'mp3', warnings };
    }
    const mux = new Mp4Muxer({ audio: { sampleRate: rate, channels: 2 } });
    await encodeAudio(mix, AUDIO_CODECS.m4a, (c, m) => mux.addAudioChunk(c, m), signal);
    return { blob: mux.finalize(), ext: 'm4a', warnings };
  }

  const full = await fullQuality(env, project, warnings);
  const canvas = new OffscreenCanvas(W, H);
  const comp = new Compositor(canvas, { ...env, pool: full.pool });
  const total = Math.max(1, Math.round((to - from) * fps));
  const renderScale = W / project.settings.width;
  try {
    if (fmt.kind === 'gif' || fmt.kind === 'images') {
      const out = fmt.kind === 'gif' ? new GifWriter(W, H) : new ZipWriter();
      const c2d = fmt.kind === 'gif' ? new OffscreenCanvas(W, H).getContext('2d', { willReadFrequently: true }) : null;
      for (let i = 0; i < total; i++) {
        check();
        await comp.render(project, from + i / fps, renderScale);
        if (c2d) { c2d.drawImage(canvas, 0, 0); out.addFrame(c2d.getImageData(0, 0, W, H).data, 1000 / fps); }
        else await out.add(`image_${String(i + 1).padStart(6, '0')}.${opts.format === 'png' ? 'png' : 'jpg'}`, await canvas.convertToBlob({ type: `image/${opts.format}`, quality: 0.92 }));
        onProgress((i + 1) / total, `Image ${i + 1} / ${total}`);
      }
      return { blob: out.finish(), ext: fmt.ext, warnings };
    }

    // Vidéo : MP4 ou WebM
    onProgress(0, 'Choix de l’encodeur…');
    const picked = await pickVideo(opts.format, W, H, fps, opts.quality);
    if (!picked) throw new Error(`Encodage ${fmt.label} en ${W}×${H} à ${fps} i/s non pris en charge par ce navigateur.`);
    const vcfg = picked.config;
    if (picked.skipped.length) warnings.push(`Encodeur ${[...new Set(picked.skipped)].join(', ')} en échec à l’ouverture : remplacé par ${picked.label}.`);
    if (picked.fallback) warnings.push(picked.fallback);
    let acodec = AUDIO_CODECS[opts.format];
    const hasAudio = project.clips.some((c) => env.pool.get(c.mediaId)?.audio && project.tracks.find((t) => t.id === c.trackId)?.kind === 'audio');
    let audioOk = hasAudio && await audioSupported(acodec);
    if (hasAudio && !audioOk && opts.format === 'mp4' && await audioSupported('opus')) {
      acodec = 'opus'; audioOk = true;
      warnings.push('Son encodé en Opus (ce navigateur n’encode pas l’AAC) : lu par les navigateurs et VLC, pas par certains lecteurs anciens.');
    }
    if (hasAudio && !audioOk) warnings.push('Audio non exporté : encodeur audio indisponible dans ce navigateur.');
    const mux = opts.format === 'mp4'
      ? new Mp4Muxer({ video: { width: W, height: H, start: 0 }, audio: audioOk ? { sampleRate: 48000, channels: 2, codec: acodec === 'opus' ? 'opus' : 'aac' } : null })
      : new WebmMuxer({ video: { width: W, height: H, codec: vcfg.codec === 'vp8' ? 'V_VP8' : 'V_VP9' }, audio: audioOk ? { sampleRate: 48000, channels: 2 } : null });
    if (audioOk) {
      onProgress(0, 'Mixage audio…');
      const mix = await renderMix(project, env.pool, env.registry, from, to, 48000);
      check();
      await encodeAudio(mix, acodec, (c, m) => mux.addAudioChunk(c, m), signal);
    }
    let fail = null;
    const encoder = new VideoEncoder({ output: (c, m) => mux.addVideoChunk(c, m), error: (e) => { fail = e; } });
    encoder.configure(vcfg);
    const gop = Math.max(1, Math.round(fps * 2));
    const t0 = performance.now();
    try {
      for (let i = 0; i < total; i++) {
        check();
        if (fail) throw fail;
        await comp.render(project, from + i / fps, renderScale);
        const frame = new VideoFrame(canvas, { timestamp: Math.round((i * 1e6) / fps), duration: Math.round(1e6 / fps) });
        encoder.encode(frame, { keyFrame: i % gop === 0 });
        frame.close();
        await drain(encoder, 6);
        onProgress((i + 1) / total, `Image ${i + 1} / ${total} · ${picked.label}${picked.fallback ? ' (secours)' : ''}`);
      }
      await encoder.flush();
      if (fail) throw fail;
    } finally { if (encoder.state !== 'closed') encoder.close(); }
    const speed = total / ((performance.now() - t0) / 1000);
    if (speed < fps) warnings.push(`Export plus lent que le temps réel (${Math.round(speed)} i/s pour ${fps} i/s demandées) : cette machine ne suit pas en direct à cette fréquence.`);
    return { blob: mux.finalize(), ext: fmt.ext, warnings };
  } finally {
    comp.dispose();
    full.close();
  }
}

/** Vidéos H.265 montées sur leur copie légère : l'export relit l'original en pleine qualité (décodeur WASM). */
async function fullQuality(env, project, warnings) {
  const pool = new Map(env.pool), opened = [];
  const used = new Set(project.clips.map((c) => c.mediaId));
  for (const [id, e] of env.pool) {
    if (!e.hevc || !used.has(id)) continue;
    try {
      const { HevcSource } = await import('../engine/hevc/index.js');
      const src = await new HevcSource(e.hevc.file, e.hevc.track, env.confirm).init();
      opened.push(src);
      pool.set(id, { ...e, video: src });
    } catch (err) {
      warnings.push(`${project.media.find((m) => m.id === id)?.name || 'Vidéo H.265'} : exportée depuis la copie légère (${err.message || err}).`);
    }
  }
  return { pool, close: () => opened.forEach((s) => s.close()) };
}
