/**
 * media.js — Analyse d'un fichier importé et sources prêtes au rendu (vidéo, image, audio).
 * Conteneurs vidéo : MP4/MOV et WebM/MKV (démultiplexeurs maison). Audio : tout ce que decodeAudioData lit.
 */
import { demuxMp4 } from './demux-mp4.js';
import { demuxWebm } from './demux-webm.js';
import { VideoSource, canDecode } from './video-source.js';

const IMAGE_DURATION = 5;

async function sniff(file) {
  const h = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const str = String.fromCharCode(...h.subarray(4, 8));
  if (str === 'ftyp' || str === 'moov' || str === 'mdat' || str === 'free' || str === 'wide') return 'mp4';
  if (h[0] === 0x1a && h[1] === 0x45 && h[2] === 0xdf && h[3] === 0xa3) return 'webm';
  if (file.type.startsWith('image/')) return 'image';
  return 'audio';
}

async function decodeAudio(file, sampleRate) {
  // shortcut: piste audio entièrement décodée en mémoire (~23 Mo par minute en stéréo 48 kHz) ; passer à AudioDecoder + demux si les longues sources posent problème.
  const ctx = new OfflineAudioContext(2, 1, sampleRate);
  return ctx.decodeAudioData(await file.arrayBuffer());
}

/**
 * Analyse un fichier → { info, video?, image?, audio? }.
 * info : { type: video|audio|image, duration, width, height, fps, hasVideo, hasAudio }.
 * opts.hevcProxy(track) → Blob | null : copie légère d'une vidéo H.265 que le navigateur ne décode pas (null : conversion en cours).
 */
export async function openMedia(file, sampleRate = 48000, opts = {}) {
  const kind = await sniff(file);
  if (kind === 'image') {
    const image = await createImageBitmap(file).catch(() => { throw new Error('Image illisible.'); });
    return { info: { type: 'image', duration: IMAGE_DURATION, width: image.width, height: image.height, fps: 0, hasVideo: true, hasAudio: false }, image };
  }
  if (kind === 'audio') {
    const audio = await decodeAudio(file, sampleRate).catch(() => { throw new Error('Format non reconnu (vidéo MP4/WebM, audio ou image attendus).'); });
    return { info: { type: 'audio', duration: audio.duration, width: 0, height: 0, fps: 0, hasVideo: false, hasAudio: true }, audio };
  }
  const demuxed = kind === 'mp4' ? await demuxMp4(file) : await demuxWebm(file);
  if (!demuxed.video) {
    if (demuxed.unsupportedVideo && !demuxed.audio) throw new Error(`Codec vidéo « ${demuxed.unsupportedVideo} » non pris en charge.`);
    if (!demuxed.audio) throw new Error('Aucune piste lisible dans ce fichier.');
  }
  let vfile = file, vtrack = demuxed.video, hevc = null;
  // H.265 que ce navigateur ne décode pas : copie légère fournie par opts.hevcProxy (voir engine/hevc/).
  // Copie pas encore prête (null) : média sans image d'aperçu jusqu'à la fin de la conversion en arrière-plan.
  let video = null, pending = false;
  if (vtrack && opts.hevcProxy && /^(hvc1|hev1)\b/.test(vtrack.codec) && !(await canDecode(vtrack))) {
    hevc = { file, track: vtrack };
    vfile = await opts.hevcProxy(vtrack);
    if (vfile) video = await openProxy(vfile);
    else pending = true;
  } else if (vtrack) video = await new VideoSource(vfile, vtrack).init();
  let audio = null;
  if (demuxed.audio) audio = await decodeAudio(file, sampleRate).catch(() => null);
  const duration = Math.max(demuxed.duration || 0, audio?.duration || 0);
  return {
    info: {
      type: video || pending ? 'video' : 'audio',
      duration,
      width: demuxed.video?.width || 0,
      height: demuxed.video?.height || 0,
      fps: video ? Math.round(1 / video.frameDuration * 100) / 100 : pending ? trackFps(vtrack) : 0,
      hasVideo: !!video || pending,
      hasAudio: !!audio,
      codec: demuxed.video?.codec || '',
    },
    video,
    audio,
    hevc, // { file, track } : original H.265 relu en pleine qualité à l'export ; video est alors la copie légère
  };
}

/** Copie légère (Blob MP4/WebM) → VideoSource prête. */
export async function openProxy(blob) {
  const proxy = (await sniff(blob)) === 'mp4' ? await demuxMp4(blob) : await demuxWebm(blob);
  if (!proxy.video) throw new Error('Copie légère illisible.');
  return new VideoSource(blob, proxy.video).init();
}

/** Images/s d'une piste démuxée (même calcul que VideoSource.frameDuration). */
function trackFps(track) {
  const pts = track.samples.map((x) => x.pts).sort((a, b) => a - b);
  return Math.round(1e8 / ((pts[1] - pts[0]) || track.samples[0]?.dur || 33333)) / 100;
}

/** Vignette (data URL JPEG ~160 px) : première image de la vidéo ou de l'image. */
export async function thumbnail(src) {
  let frame = null, w, h;
  try {
    if (src.video) { frame = await src.video.getFrame(src.video.startTime); if (!frame) return ''; w = frame.displayWidth; h = frame.displayHeight; }
    else if (src.image) { w = src.image.width; h = src.image.height; }
    else return '';
    const s = 160 / Math.max(w, h);
    const c = new OffscreenCanvas(Math.max(1, Math.round(w * s)), Math.max(1, Math.round(h * s)));
    c.getContext('2d').drawImage(frame || src.image, 0, 0, c.width, c.height);
    const blob = await c.convertToBlob({ type: 'image/jpeg', quality: 0.7 });
    return await new Promise((r) => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(blob); });
  } finally { frame?.close(); }
}

/** Crêtes audio (max absolu par tranche de 1/100 s) pour dessiner la forme d'onde. */
export function peaks(buffer, perSecond = 100) {
  const ch = buffer.getChannelData(0);
  const step = Math.max(1, Math.floor(buffer.sampleRate / perSecond));
  const out = new Float32Array(Math.ceil(ch.length / step));
  for (let i = 0; i < out.length; i++) {
    let m = 0;
    for (let j = i * step, e = Math.min(ch.length, j + step); j < e; j++) { const v = Math.abs(ch[j]); if (v > m) m = v; }
    out[i] = m;
  }
  return out;
}
