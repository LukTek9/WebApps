/**
 * demux-mp4.js — Démultiplexeur ISO BMFF (MP4/MOV, classique ou fragmenté) écrit à la main.
 * Ne lit que les métadonnées (moov, moof) : les échantillons restent dans le fichier, lus à la demande.
 * Sortie : { video: { codec, description, width, height, samples[] } | null, audio: { codec } | null, duration }
 * Échantillon : { pts, dts, dur (µs), key, offset, size }.
 */
import { BlobReader, Bytes, hex2 } from './reader.js';

const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'mvex', 'moof', 'traf', 'dinf']);

/** Boîtes enfants dans u8[start, end). */
function* boxes(u8, start = 0, end = u8.length) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let p = start;
  while (p + 8 <= end) {
    let size = dv.getUint32(p);
    const type = String.fromCharCode(u8[p + 4], u8[p + 5], u8[p + 6], u8[p + 7]);
    let head = 8;
    if (size === 1) { size = dv.getUint32(p + 8) * 4294967296 + dv.getUint32(p + 12); head = 16; }
    else if (size === 0) size = end - p;
    if (size < head || p + size > end) break;
    yield { type, start: p + head, end: p + size, u8 };
    p += size;
  }
}
const child = (u8, b, type) => { for (const c of boxes(u8, b.start, b.end)) if (c.type === type) return c; return null; };
const path = (u8, b, ...types) => types.reduce((cur, t) => (cur ? child(u8, cur, t) : null), b);

function reverseBits32(v) { let r = 0; for (let i = 0; i < 32; i++) { r = (r << 1) | (v & 1); v >>>= 1; } return r >>> 0; }

/** Chaîne codec WebCodecs depuis l'entrée d'échantillon vidéo (avc1/hvc1/vp09/av01). */
function videoCodec(u8, entry) {
  const cfgOf = (t) => { for (const c of boxes(u8, entry.start + 78, entry.end)) if (c.type === t) return c; return null; };
  const t = entry.type;
  if (t === 'avc1' || t === 'avc3') {
    const c = cfgOf('avcC'); if (!c) return null;
    return { codec: `${t}.${hex2(u8[c.start + 1])}${hex2(u8[c.start + 2])}${hex2(u8[c.start + 3])}`, description: u8.slice(c.start, c.end) };
  }
  if (t === 'hvc1' || t === 'hev1') {
    const c = cfgOf('hvcC'); if (!c) return null;
    const b = new Bytes(u8, c.start + 1);
    const x = b.u8_(), compat = b.u32(), cons = b.bytes(6), level = b.u8_();
    let s = `${t}.${['', 'A', 'B', 'C'][x >> 6]}${x & 31}.${reverseBits32(compat).toString(16)}.${x & 32 ? 'H' : 'L'}${level}`;
    let last = 6; while (last > 0 && !cons[last - 1]) last--;
    for (let i = 0; i < last; i++) s += `.${cons[i].toString(16)}`;
    return { codec: s, description: u8.slice(c.start, c.end) };
  }
  if (t === 'vp09') {
    const c = cfgOf('vpcC'); if (!c) return { codec: 'vp09.00.10.08' };
    const b = new Bytes(u8, c.start + 4);
    const profile = b.u8_(), level = b.u8_(), depth = b.u8_() >> 4;
    return { codec: `vp09.${String(profile).padStart(2, '0')}.${String(level).padStart(2, '0')}.${String(depth).padStart(2, '0')}` };
  }
  if (t === 'av01') {
    const c = cfgOf('av1C'); if (!c) return null;
    const a = u8[c.start + 1], b = u8[c.start + 2];
    const depth = b & 0x40 ? (b & 0x20 ? 12 : 10) : 8;
    return { codec: `av01.${a >> 5}.${String(a & 31).padStart(2, '0')}${b & 0x80 ? 'H' : 'M'}.${String(depth).padStart(2, '0')}`, description: u8.slice(c.start, c.end) };
  }
  return null;
}

/** Table d'échantillons d'une piste classique (stbl). */
function sampleTable(u8, stbl, timescale, shift) {
  const read = (type) => { const b = child(u8, stbl, type); return b ? new Bytes(u8, b.start + 4) : null; };
  const stts = read('stts'), ctts = read('ctts'), stsz = read('stsz'), stsc = read('stsc'), stss = read('stss');
  const stco = read('stco'), co64 = read('co64');
  if (!stts || !stsz || !stsc || !(stco || co64)) return [];
  const fixed = stsz.u32(), count = stsz.u32();
  const sizes = new Array(count);
  for (let i = 0; i < count; i++) sizes[i] = fixed || stsz.u32();
  const dts = new Array(count), durs = new Array(count);
  for (let n = stts.u32(), i = 0, t = 0; n--;) { const c = stts.u32(), d = stts.u32(); for (let k = 0; k < c && i < count; k++, i++) { dts[i] = t; durs[i] = d; t += d; } }
  const cto = new Array(count).fill(0);
  if (ctts) {
    const signed = u8[child(u8, stbl, 'ctts').start] === 1;
    for (let n = ctts.u32(), i = 0; n--;) { const c = ctts.u32(), o = signed ? ctts.i32() : ctts.u32(); for (let k = 0; k < c && i < count; k++) cto[i++] = o; }
  }
  let sync = null;
  if (stss) { sync = new Set(); for (let n = stss.u32(); n--;) sync.add(stss.u32() - 1); }
  const chunkOffsets = [];
  if (co64) for (let n = co64.u32(); n--;) chunkOffsets.push(co64.u64());
  else for (let n = stco.u32(); n--;) chunkOffsets.push(stco.u32());
  const sc = [];
  for (let n = stsc.u32(); n--;) { sc.push([stsc.u32(), stsc.u32()]); stsc.skip(4); }
  const samples = [];
  let s = 0;
  for (let ci = 0; ci < chunkOffsets.length && s < count; ci++) {
    let e = sc.length - 1; while (e > 0 && sc[e][0] > ci + 1) e--;
    let off = chunkOffsets[ci];
    for (let k = 0; k < sc[e][1] && s < count; k++, s++) {
      samples.push({
        dts: Math.round((dts[s] / timescale) * 1e6),
        pts: Math.round(((dts[s] + cto[s] - shift) / timescale) * 1e6),
        dur: Math.round((durs[s] / timescale) * 1e6),
        key: sync ? sync.has(s) : true,
        offset: off,
        size: sizes[s],
      });
      off += sizes[s];
    }
  }
  return samples;
}

/** Échantillons d'un fragment (moof/traf/trun) pour une piste donnée. */
function fragmentSamples(u8, moof, moofPos, trackId, trex, timescale, shift, out) {
  for (const traf of boxes(u8, moof.start, moof.end)) {
    if (traf.type !== 'traf') continue;
    const tfhd = child(u8, traf, 'tfhd'); if (!tfhd) continue;
    const h = new Bytes(u8, tfhd.start);
    const flags = h.u32() & 0xffffff;
    if (h.u32() !== trackId) continue;
    let base = moofPos;
    if (flags & 1) base = h.u64();
    if (flags & 2) h.skip(4);
    const defDur = flags & 8 ? h.u32() : trex.dur;
    const defSize = flags & 0x10 ? h.u32() : trex.size;
    const defFlags = flags & 0x20 ? h.u32() : trex.flags;
    const tfdt = child(u8, traf, 'tfdt');
    let t = 0;
    if (tfdt) { const b = new Bytes(u8, tfdt.start); t = b.u8_() === 1 ? (b.skip(3), b.u64()) : (b.skip(3), b.u32()); }
    else if (out.length) t = out.nextDts;
    for (const trun of boxes(u8, traf.start, traf.end)) {
      if (trun.type !== 'trun') continue;
      const r = new Bytes(u8, trun.start);
      const vf = r.u32(), version = vf >>> 24, f = vf & 0xffffff;
      const n = r.u32();
      let off = base + (f & 1 ? r.i32() : 0);
      const firstFlags = f & 4 ? r.u32() : null;
      for (let i = 0; i < n; i++) {
        const dur = f & 0x100 ? r.u32() : defDur;
        const size = f & 0x200 ? r.u32() : defSize;
        const sf = f & 0x400 ? r.u32() : (i === 0 && firstFlags != null ? firstFlags : defFlags);
        const c = f & 0x800 ? (version ? r.i32() : r.u32()) : 0;
        out.push({
          dts: Math.round((t / timescale) * 1e6),
          pts: Math.round(((t + c - shift) / timescale) * 1e6),
          dur: Math.round((dur / timescale) * 1e6),
          key: !((sf >> 16) & 1),
          offset: off,
          size,
        });
        off += size; t += dur;
      }
      out.nextDts = t;
    }
  }
}

export async function demuxMp4(blob) {
  const rd = new BlobReader(blob);
  const top = [];
  for (let p = 0; p + 8 <= rd.size;) {
    const h = await rd.read(p, 16);
    const dv = new DataView(h.buffer, h.byteOffset, h.byteLength);
    let size = dv.getUint32(0);
    const type = String.fromCharCode(h[4], h[5], h[6], h[7]);
    if (size === 1) size = dv.getUint32(8) * 4294967296 + dv.getUint32(12);
    else if (size === 0) size = rd.size - p;
    if (size < 8) break;
    top.push({ type, pos: p, size });
    p += size;
  }
  const moovBox = top.find((b) => b.type === 'moov');
  if (!moovBox) throw new Error('MP4 sans en-tête « moov » (fichier incomplet ?).');
  const moovU8 = (await rd.read(moovBox.pos, moovBox.size)).slice();
  const moov = [...boxes(moovU8)][0];
  const mvhd = child(moovU8, moov, 'mvhd');
  const mv = new Bytes(moovU8, mvhd.start);
  const mvVer = mv.u8_(); mv.skip(3 + (mvVer ? 16 : 8));
  const movieScale = mv.u32();
  const movieDur = mvVer ? mv.u64() : mv.u32();
  const trex = new Map();
  const mvex = child(moovU8, moov, 'mvex');
  if (mvex) for (const b of boxes(moovU8, mvex.start, mvex.end)) if (b.type === 'trex') {
    const r = new Bytes(moovU8, b.start + 4); const id = r.u32(); r.skip(4);
    trex.set(id, { dur: r.u32(), size: r.u32(), flags: r.u32() });
  }

  const result = { video: null, audio: null, duration: movieScale ? movieDur / movieScale : 0 };
  for (const trak of boxes(moovU8, moov.start, moov.end)) {
    if (trak.type !== 'trak') continue;
    const tk = new Bytes(moovU8, child(moovU8, trak, 'tkhd').start);
    const tkVer = tk.u8_(); tk.skip(3 + (tkVer ? 16 : 8));
    const trackId = tk.u32();
    const mdhd = path(moovU8, trak, 'mdia', 'mdhd');
    const md = new Bytes(moovU8, mdhd.start);
    const mdVer = md.u8_(); md.skip(3 + (mdVer ? 16 : 8));
    const timescale = md.u32();
    const handler = new Bytes(moovU8, path(moovU8, trak, 'mdia', 'hdlr').start + 8).str(4);
    const stbl = path(moovU8, trak, 'mdia', 'minf', 'stbl');
    const stsd = child(moovU8, stbl, 'stsd');
    const entry = [...boxes(moovU8, stsd.start + 8, stsd.end)][0];
    if (!entry) continue;
    // Liste d'éditions : décalage de présentation (B-frames) et éventuel délai initial.
    let shift = 0;
    const elst = path(moovU8, trak, 'edts', 'elst');
    if (elst) {
      const e = new Bytes(moovU8, elst.start); const v = e.u8_(); e.skip(3);
      for (let n = e.u32(); n--;) {
        const segDur = v ? e.u64() : e.u32(); const mt = v ? e.u64() : e.i32(); e.skip(4);
        if (mt === -1 || mt === 18446744073709552000) { shift -= (segDur / movieScale) * timescale; continue; }
        shift += mt; break;
      }
    }
    if (handler === 'vide' && !result.video) {
      const cfg = videoCodec(moovU8, entry);
      if (!cfg) { result.unsupportedVideo = entry.type; continue; }
      const ve = new Bytes(moovU8, entry.start + 24);
      let samples = sampleTable(moovU8, stbl, timescale, shift);
      if (!samples.length && trex.has(trackId)) {
        samples = [];
        for (const b of top) if (b.type === 'moof') {
          const u8 = (await rd.read(b.pos, b.size)).slice();
          fragmentSamples(u8, [...boxes(u8)][0], b.pos, trackId, trex.get(trackId), timescale, shift, samples);
        }
      }
      result.video = { ...cfg, width: ve.u16(), height: ve.u16(), samples };
    } else if (handler === 'soun' && !result.audio) {
      result.audio = { codec: entry.type };
    }
  }
  if (result.video?.samples.length) {
    const s = result.video.samples;
    const end = s.reduce((m, x) => Math.max(m, x.pts + x.dur), 0) / 1e6;
    result.duration = Math.max(result.duration || 0, end);
  }
  return result;
}
