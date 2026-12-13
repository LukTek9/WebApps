/**
 * frames.js — Accès aux images et à l'audio d'un clip pour les fonctions IA (échantillonnage, rééchantillonnage, WAV).
 */
import { clipDuration } from '../../core/project.js';

/** Image du clip à l'instant local `local` (secondes de timeline depuis son début), réduite à maxSide px. → ImageData. */
export async function clipFrame(editor, clip, local, maxSide = 256) {
  const e = clip.mediaId ? editor.pool.get(clip.mediaId) : null;
  if (!e) throw new Error('Média introuvable : reliez-le depuis le panneau Médias.');
  let src, w, h, frame = null;
  if (e.image) { src = e.image; w = e.image.width; h = e.image.height; }
  else if (e.video) {
    frame = await e.video.getFrame(clip.in + local * clip.speed);
    src = frame; w = frame.displayWidth; h = frame.displayHeight;
  } else throw new Error('Ce clip n’a pas d’image.');
  try {
    const k = maxSide ? Math.min(1, maxSide / Math.max(w, h)) : 1;
    const cw = Math.max(1, Math.round(w * k)), ch = Math.max(1, Math.round(h * k));
    const cv = new OffscreenCanvas(cw, ch);
    const g = cv.getContext('2d', { willReadFrequently: true });
    g.drawImage(src, 0, 0, cw, ch);
    return g.getImageData(0, 0, cw, ch);
  } finally { frame?.close(); }
}

/** Instants locaux échantillonnés : 0, step, 2·step… (+ un point près de la fin). */
export function sampleTimes(clip, step) {
  const dur = clipDuration(clip), out = [];
  for (let t = 0; t < dur - 1e-6; t += step) out.push(+t.toFixed(4));
  if (!out.length) out.push(0);
  return out;
}

/** Audio du clip (de `in` à `out`) en mono rééchantillonné → Float32Array. */
export async function clipPcm(editor, clip, rate = 16000) {
  const buf = editor.pool.get(clip.mediaId)?.audio;
  if (!buf) throw new Error('Ce clip n’a pas de son.');
  const len = Math.max(1, Math.round((clip.out - clip.in) * rate));
  const ctx = new OfflineAudioContext(1, len, rate);
  const src = ctx.createBufferSource();
  src.buffer = buf;
  src.connect(ctx.destination);
  src.start(0, clip.in, clip.out - clip.in);
  return (await ctx.startRendering()).getChannelData(0);
}

/** WAV PCM 16 bits entrelacé (canaux : tableaux Float32Array de même longueur). */
export function encodeWav(channels, sampleRate) {
  const n = channels[0].length, nc = channels.length;
  const view = new DataView(new ArrayBuffer(44 + n * nc * 2));
  const str = (o, s) => { for (let i = 0; i < s.length; i++) view.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); view.setUint32(4, 36 + n * nc * 2, true); str(8, 'WAVE'); str(12, 'fmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, nc, true);
  view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * nc * 2, true); view.setUint16(32, nc * 2, true); view.setUint16(34, 16, true);
  str(36, 'data'); view.setUint32(40, n * nc * 2, true);
  let o = 44;
  for (let i = 0; i < n; i++) for (let c = 0; c < nc; c++) { const v = Math.max(-1, Math.min(1, channels[c][i])); view.setInt16(o, v < 0 ? v * 0x8000 : v * 0x7fff, true); o += 2; }
  return new Blob([view], { type: 'audio/wav' });
}

export const lerp = (a, b, k) => a + (b - a) * k;
