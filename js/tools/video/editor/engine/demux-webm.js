/**
 * demux-webm.js — Démultiplexeur Matroska/WebM écrit à la main (piste vidéo seulement ; l'audio est
 * décodé à part via decodeAudioData). Gère les tailles inconnues (fichiers de MediaRecorder, sans index).
 * Sortie : même forme que demux-mp4.js.
 */
import { BlobReader, hex2 } from './reader.js';

const ID = {
  Segment: 0x18538067, Info: 0x1549a966, TimecodeScale: 0x2ad7b1, Duration: 0x4489,
  Tracks: 0x1654ae6b, TrackEntry: 0xae, TrackNumber: 0xd7, TrackType: 0x83, CodecID: 0x86, CodecPrivate: 0x63a2,
  Video: 0xe0, PixelWidth: 0xb0, PixelHeight: 0xba, DefaultDuration: 0x23e383,
  Cluster: 0x1f43b675, Timecode: 0xe7, SimpleBlock: 0xa3, BlockGroup: 0xa0, Block: 0xa1, BlockDuration: 0x9b, ReferenceBlock: 0xfb,
};
/** Éléments de niveau 1 : leur rencontre termine un Cluster de taille inconnue. */
const LEVEL1 = new Set([0x114d9b74, ID.Info, ID.Tracks, 0x1c53bb6b, ID.Cluster, 0x1254c367, 0x1043a770, 0x1941a469]);

/** Lit un VINT (identifiant si keepMarker, taille sinon) ; renvoie [valeur, longueur, inconnue]. */
function vint(u8, p, keepMarker) {
  const b = u8[p];
  let len = 1, mask = 0x80;
  while (len <= 8 && !(b & mask)) { len++; mask >>= 1; }
  if (len > 8) throw new Error('WebM : entier variable invalide.');
  let v = keepMarker ? b : b & (mask - 1), allOnes = v === mask - 1;
  for (let i = 1; i < len; i++) { v = v * 256 + u8[p + i]; if (u8[p + i] !== 0xff) allOnes = false; }
  return [v, len, !keepMarker && allOnes];
}
const uint = (u8, s, e) => { let v = 0; for (let i = s; i < e; i++) v = v * 256 + u8[i]; return v; };
const float = (u8, s, e) => { const dv = new DataView(u8.buffer, u8.byteOffset + s, e - s); return e - s === 4 ? dv.getFloat32(0) : dv.getFloat64(0); };

/** Enfants d'un élément déjà en mémoire. */
function* elements(u8, start, end) {
  let p = start;
  while (p < end) {
    const [id, il] = vint(u8, p, true);
    const [size, sl, unknown] = vint(u8, p + il, false);
    const s = p + il + sl, e = unknown ? end : Math.min(end, s + size);
    yield { id, start: s, end: e };
    p = e;
  }
}

function codecOf(codecId, priv) {
  if (codecId === 'V_VP8') return { codec: 'vp8' };
  if (codecId === 'V_VP9') return { codec: 'vp09.00.10.08' };
  if (codecId === 'V_AV1') {
    if (!priv || priv.length < 4) return { codec: 'av01.0.08M.08' };
    const a = priv[1], b = priv[2];
    return { codec: `av01.${a >> 5}.${String(a & 31).padStart(2, '0')}${b & 0x80 ? 'H' : 'M'}.${b & 0x40 ? (b & 0x20 ? '12' : '10') : '08'}`, description: priv };
  }
  if (codecId === 'V_MPEG4/ISO/AVC' && priv?.length > 3) return { codec: `avc1.${hex2(priv[1])}${hex2(priv[2])}${hex2(priv[3])}`, description: priv };
  return null;
}

export async function demuxWebm(blob) {
  const rd = new BlobReader(blob);
  /** En-tête d'élément à la position absolue p. */
  const header = async (p) => {
    const u8 = await rd.read(p, 12);
    const [id, il] = vint(u8, 0, true);
    const [size, sl, unknown] = vint(u8, il, false);
    return { id, dataPos: p + il + sl, size: unknown ? Infinity : size };
  };
  let p = 0;
  const ebml = await header(0);
  p = ebml.dataPos + ebml.size;
  const seg = await header(p);
  if (seg.id !== ID.Segment) throw new Error('WebM : segment introuvable.');
  const segEnd = Math.min(rd.size, seg.dataPos + seg.size);
  let scale = 1e6, duration = 0, video = null, videoTrack = 0, hasAudio = false, defaultDur = 0;
  const samples = [];
  p = seg.dataPos;
  while (p < segEnd) {
    let el;
    try { el = await header(p); } catch { break; }
    if (el.id === ID.Cluster) {
      // Parcours incrémental des blocs : seule la tête de chaque bloc est lue.
      const end = Math.min(segEnd, el.dataPos + el.size);
      let q = el.dataPos, clusterTime = 0;
      while (q < end) {
        let c;
        try { c = await header(q); } catch { q = end; break; }
        if (el.size === Infinity && LEVEL1.has(c.id)) break;
        const cEnd = Math.min(end, c.dataPos + c.size);
        if (c.id === ID.Timecode) clusterTime = uint(await rd.read(c.dataPos, c.size), 0, c.size);
        else if (c.id === ID.SimpleBlock || c.id === ID.BlockGroup) {
          let blockPos = c.dataPos, blockEnd = cEnd, key = false;
          if (c.id === ID.BlockGroup) {
            const g = (await rd.read(c.dataPos, c.size)).slice();
            let ref = false, found = null;
            for (const e of elements(g, 0, g.length)) {
              if (e.id === ID.Block) found = e;
              if (e.id === ID.ReferenceBlock) ref = true;
            }
            if (!found) { q = cEnd; continue; }
            blockPos = c.dataPos + found.start; blockEnd = c.dataPos + found.end; key = !ref;
          }
          const b = await rd.read(blockPos, 12);
          const [track, tl] = vint(b, 0, false);
          if (track === videoTrack) {
            const rel = (b[tl] << 24 >> 16) | b[tl + 1]; // int16 signé
            const flags = b[tl + 2];
            if (c.id === ID.SimpleBlock) key = !!(flags & 0x80);
            const head = tl + 3;
            const ts = Math.round((clusterTime + rel) * scale / 1000);
            samples.push({ pts: ts, dts: ts, dur: 0, key, offset: blockPos + head, size: blockEnd - blockPos - head });
          }
        }
        q = cEnd;
      }
      p = el.size === Infinity ? q : el.dataPos + el.size;
      continue;
    }
    if (el.id === ID.Info || el.id === ID.Tracks) {
      const u8 = (await rd.read(el.dataPos, el.size)).slice();
      if (el.id === ID.Info) {
        let dur = 0;
        for (const e of elements(u8, 0, u8.length)) {
          if (e.id === ID.TimecodeScale) scale = uint(u8, e.start, e.end);
          if (e.id === ID.Duration) dur = float(u8, e.start, e.end);
        }
        duration = (dur * scale) / 1e9;
      } else {
        for (const t of elements(u8, 0, u8.length)) {
          if (t.id !== ID.TrackEntry) continue;
          let num = 0, type = 0, codecId = '', priv = null, w = 0, h = 0, dd = 0;
          for (const e of elements(u8, t.start, t.end)) {
            if (e.id === ID.TrackNumber) num = uint(u8, e.start, e.end);
            else if (e.id === ID.TrackType) type = uint(u8, e.start, e.end);
            else if (e.id === ID.CodecID) codecId = new TextDecoder().decode(u8.subarray(e.start, e.end)).replace(/\0+$/, '');
            else if (e.id === ID.CodecPrivate) priv = u8.slice(e.start, e.end);
            else if (e.id === ID.DefaultDuration) dd = uint(u8, e.start, e.end);
            else if (e.id === ID.Video) for (const v of elements(u8, e.start, e.end)) {
              if (v.id === ID.PixelWidth) w = uint(u8, v.start, v.end);
              if (v.id === ID.PixelHeight) h = uint(u8, v.start, v.end);
            }
          }
          if (type === 1 && !video) {
            const cfg = codecOf(codecId, priv);
            if (!cfg) { video = { unsupported: codecId }; continue; }
            video = { ...cfg, width: w, height: h };
            videoTrack = num; defaultDur = dd / 1000;
          } else if (type === 2) hasAudio = true;
        }
      }
    }
    if (el.size === Infinity) break;
    p = el.dataPos + el.size;
  }
  if (video?.unsupported) return { video: null, unsupportedVideo: video.unsupported, audio: hasAudio ? { codec: 'webm' } : null, duration };
  if (video) {
    samples.sort((a, b) => a.pts - b.pts);
    const avg = samples.length > 1 ? (samples.at(-1).pts - samples[0].pts) / (samples.length - 1) : defaultDur || 33333;
    for (let i = 0; i < samples.length; i++) samples[i].dur = i + 1 < samples.length ? samples[i + 1].pts - samples[i].pts : Math.round(defaultDur || avg);
    video.samples = samples;
    if (samples.length) duration = Math.max(duration, (samples.at(-1).pts + samples.at(-1).dur) / 1e6);
  }
  return { video, audio: hasAudio ? { codec: 'webm' } : null, duration };
}

