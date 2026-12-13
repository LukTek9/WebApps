/**
 * mux-mp4.js — Multiplexeur MP4 (ISO BMFF) écrit à la main pour les sorties de WebCodecs.
 * H.264 (avcC) + AAC (esds) ou Opus (dOps), un échantillon par « chunk », moov placé avant mdat (lecture progressive).
 * Images B (Firefox en profil Main/High) : les chunks arrivent dans l'ordre de décodage avec leur pts ;
 * dts = pts triés, décalage de composition dans ctts et liste d'éditions pour que la première image soit à 0.
 */

const enc = new TextEncoder();
const u8 = (...a) => new Uint8Array(a);
const u16 = (v) => u8((v >> 8) & 255, v & 255);
const u32 = (v) => u8((v >>> 24) & 255, (v >> 16) & 255, (v >> 8) & 255, v & 255);
const u64 = (v) => { const hi = Math.floor(v / 4294967296), lo = v >>> 0; return concat([u32(hi), u32(lo)]); };
const str = (s) => enc.encode(s);
const zeros = (n) => new Uint8Array(n);

function concat(parts) {
  const len = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(len);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
/** Durée d'image habituelle (écart le plus courant entre dts) quand le dernier chunk n'annonce pas la sienne. */
function durs0(dts) {
  const n = new Map();
  for (let i = 1; i < dts.length; i++) n.set(dts[i] - dts[i - 1], (n.get(dts[i] - dts[i - 1]) || 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1])[0]?.[0];
}

/** OpusHead (description WebCodecs, petit-boutiste) → champs de dOps ; libopus amorce 312 échantillons à 48 kHz par défaut. */
function opusHead(d) {
  const ok = d?.length >= 19 && String.fromCharCode(...d.subarray(0, 8)) === 'OpusHead';
  const v = ok ? new DataView(d.buffer, d.byteOffset, d.byteLength) : null;
  return { preSkip: v ? v.getUint16(10, true) : 312, rate: v ? v.getUint32(12, true) : 48000, gain: v ? v.getInt16(16, true) & 0xffff : 0 };
}
const box = (type, ...parts) => { const body = concat(parts.flat(Infinity)); return concat([u32(body.length + 8), str(type), body]); };
const fullbox = (type, version, flags, ...parts) => box(type, u8(version, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255), ...parts);
const MATRIX = [u32(0x10000), u32(0), u32(0), u32(0), u32(0x10000), u32(0), u32(0), u32(0), u32(0x40000000)];

/** Descripteur MPEG-4 (tag + taille sur 4 octets). */
const desc = (tag, ...parts) => { const body = concat(parts.flat(Infinity)); const n = body.length; return concat([u8(tag, 0x80 | ((n >> 21) & 127), 0x80 | ((n >> 14) & 127), 0x80 | ((n >> 7) & 127), n & 127), body]); };

export class Mp4Muxer {
  /**
   * @param video { width, height, start? } | null — start : horodatage (µs) de la première image donnée à l'encodeur.
   *   Firefox (Main/High) rend des pts décalés d'une image : le premier chunk (image clé, présentée en premier) est recalé sur start.
   * @param audio { sampleRate, channels, codec?: 'aac' | 'opus' } | null
   */
  constructor({ video = null, audio = null }) {
    this.tracks = [];
    if (video) this.tracks.push({ kind: 'video', ...video, timescale: 90000, samples: [], config: null });
    if (audio) this.tracks.push({ kind: 'audio', codec: 'aac', ...audio, timescale: audio.sampleRate, samples: [], config: null });
  }

  #add(kind, chunk, meta) {
    const t = this.tracks.find((x) => x.kind === kind);
    if (meta?.decoderConfig?.description && !t.config) t.config = new Uint8Array(meta.decoderConfig.description instanceof ArrayBuffer ? meta.decoderConfig.description : meta.decoderConfig.description.buffer.slice(meta.decoderConfig.description.byteOffset, meta.decoderConfig.description.byteOffset + meta.decoderConfig.description.byteLength));
    const data = new Uint8Array(chunk.byteLength);
    chunk.copyTo(data);
    if (t.offset === undefined) t.offset = t.start === undefined ? 0 : chunk.timestamp - t.start;
    t.samples.push({ data, ts: chunk.timestamp - t.offset, dur: chunk.duration || 0, key: chunk.type === 'key' });
  }
  addVideoChunk(chunk, meta) { this.#add('video', chunk, meta); }
  addAudioChunk(chunk, meta) { this.#add('audio', chunk, meta); }

  #stsd(t) {
    if (t.kind === 'video') {
      if (!t.config) throw new Error('MP4 : configuration H.264 (avcC) absente.');
      return fullbox('stsd', 0, 0, u32(1), box('avc1', zeros(6), u16(1), zeros(16), u16(t.width), u16(t.height),
        u32(0x480000), u32(0x480000), u32(0), u16(1), zeros(32), u16(0x18), u16(0xffff), box('avcC', t.config)));
    }
    const entry = (type, ...ext) => fullbox('stsd', 0, 0, u32(1), box(type, zeros(6), u16(1), zeros(8), u16(t.channels), u16(16), u16(0), u16(0), u32(t.sampleRate * 65536), ...ext));
    if (t.codec === 'opus') {
      const o = opusHead(t.config);
      return entry('Opus', box('dOps', u8(0, t.channels), u16(o.preSkip), u32(o.rate), u16(o.gain), u8(0)));
    }
    const asc = t.config || u8(0x11, 0x90); // AAC-LC 48 kHz stéréo par défaut
    const esds = fullbox('esds', 0, 0, desc(3, u16(t.id), u8(0),
      desc(4, u8(0x40, 0x15), u8(0, 0, 0), u32(0), u32(0), desc(5, asc)),
      desc(6, u8(2))));
    return entry('mp4a', esds);
  }

  /**
   * Horloge d'une piste (unités de piste) : dts = pts triés (ordre de décodage), durées entre dts successifs
   * (dernière = durée annoncée), décalages de composition cto = pts − dts + shift (≥ 0, ctts version 0).
   */
  #timing(t) {
    const sc = t.timescale / 1e6;
    const pts = t.samples.map((x) => Math.round(x.ts * sc));
    const dts = [...pts].sort((a, b) => a - b);
    const shift = pts.reduce((m, p, i) => Math.max(m, dts[i] - p), 0); // pas de Math.max(...) : des centaines de milliers d'images
    const last = t.samples.at(-1);
    const durs = dts.map((d, i) => Math.max(0, i + 1 < dts.length ? dts[i + 1] - d : Math.round(((last?.dur) || 0) * sc) || (durs0(dts) ?? 0)));
    return { durs, cto: pts.map((p, i) => p - dts[i] + shift), shift, first: dts[0] || 0 };
  }

  #trak(t, offsets, movieScale) {
    const { durs, cto, shift, first } = this.#timing(t);
    const total = durs.reduce((a, b) => a + b, 0);
    const ctts = [];
    if (shift) for (const o of cto) { const last = ctts.at(-1); if (last && last[1] === o) last[0]++; else ctts.push([1, o]); }
    const stts = [];
    for (const d of durs) { const last = stts.at(-1); if (last && last[1] === d) last[0]++; else stts.push([1, d]); }
    const isV = t.kind === 'video';
    const keys = isV ? t.samples.map((s, i) => (s.key ? i + 1 : 0)).filter(Boolean) : null;
    const big = offsets.at(-1) > 0xffffffff;
    const stbl = box('stbl',
      this.#stsd(t),
      fullbox('stts', 0, 0, u32(stts.length), stts.map(([c, d]) => [u32(c), u32(d)])),
      ctts.length ? fullbox('ctts', 0, 0, u32(ctts.length), ctts.map(([c, o]) => [u32(c), u32(o)])) : [],
      isV ? fullbox('stss', 0, 0, u32(keys.length), keys.map(u32)) : [],
      fullbox('stsc', 0, 0, u32(1), u32(1), u32(1), u32(1)),
      fullbox('stsz', 0, 0, u32(0), u32(t.samples.length), t.samples.map((s) => u32(s.data.length))),
      big ? fullbox('co64', 0, 0, u32(offsets.length), offsets.map(u64)) : fullbox('stco', 0, 0, u32(offsets.length), offsets.map(u32)));
    // Début du média présenté : décalage des images B, ou échantillons d'amorçage Opus (pre-skip).
    const start = shift || (t.codec === 'opus' ? opusHead(t.config).preSkip * t.timescale / 48000 : 0);
    const movieDur = Math.round((Math.max(0, total - (shift ? 0 : start)) / t.timescale) * movieScale);
    // Liste d'éditions : segment vide si le premier horodatage est > 0, puis le média à partir de start.
    const empty = first > 0 ? [u32(Math.round((first / t.timescale) * movieScale)), u32(0xffffffff), u32(0x10000)] : [];
    const edts = first > 0 || start ? box('edts', fullbox('elst', 0, 0, u32(first > 0 ? 2 : 1), empty, u32(movieDur), u32(Math.round(start)), u32(0x10000))) : [];
    return box('trak',
      fullbox('tkhd', 0, 3, u32(0), u32(0), u32(t.id), u32(0), u32(movieDur), zeros(8), u16(0), u16(0), u16(isV ? 0 : 0x100), u16(0), MATRIX,
        u32(isV ? t.width * 65536 : 0), u32(isV ? t.height * 65536 : 0)),
      edts,
      box('mdia',
        fullbox('mdhd', 0, 0, u32(0), u32(0), u32(t.timescale), u32(total), u16(0x55c4), u16(0)),
        fullbox('hdlr', 0, 0, u32(0), str(isV ? 'vide' : 'soun'), zeros(12), str(isV ? 'VideoHandler\0' : 'SoundHandler\0')),
        box('minf',
          isV ? fullbox('vmhd', 0, 1, zeros(8)) : fullbox('smhd', 0, 0, zeros(4)),
          box('dinf', fullbox('dref', 0, 0, u32(1), fullbox('url ', 0, 1))),
          stbl)));
  }

  #moov(offsetsPerTrack) {
    const movieScale = 1000;
    const dur = Math.max(...this.tracks.map((t) => {
      const end = t.samples.reduce((m, s) => Math.max(m, s.ts + s.dur), 0); // dernière image présentée, pas décodée
      return Math.round((end / 1e6) * movieScale);
    }));
    return box('moov',
      fullbox('mvhd', 0, 0, u32(0), u32(0), u32(movieScale), u32(dur), u32(0x10000), u16(0x100), zeros(10), MATRIX, zeros(24), u32(this.tracks.length + 1)),
      this.tracks.map((t, i) => this.#trak(t, offsetsPerTrack[i], movieScale)));
  }

  /** Assemble le fichier → Blob video/mp4 (ou audio/mp4 sans vidéo). */
  finalize() {
    this.tracks.forEach((t, i) => { t.id = i + 1; });
    const video = this.tracks.some((t) => t.kind === 'video');
    const ftyp = box('ftyp', str(video ? 'isom' : 'M4A '), u32(0x200), str('isom'), str('iso2'), str(video ? 'avc1' : 'M4A '), str('mp41'));
    // Échantillons entrelacés par instant de décodage.
    const order = [];
    this.tracks.forEach((t, ti) => { const d = t.samples.map((x) => x.ts).sort((a, b) => a - b); t.samples.forEach((s, si) => order.push([d[si], ti, si])); });
    order.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const dataLen = order.reduce((n, [, ti, si]) => n + this.tracks[ti].samples[si].data.length, 0);
    const mdatHead = dataLen + 8 > 0xffffffff ? 16 : 8;
    const layout = (base) => {
      const offs = this.tracks.map(() => []);
      let o = base + mdatHead;
      for (const [, ti, si] of order) { offs[ti][si] = o; o += this.tracks[ti].samples[si].data.length; }
      return offs;
    };
    // Deux passes : la taille du moov dépend des offsets (stco/co64), qui dépendent de la taille du moov.
    let moov = this.#moov(layout(ftyp.length));
    moov = this.#moov(layout(ftyp.length + moov.length));
    const mdatHeader = mdatHead === 16 ? concat([u32(1), str('mdat'), u64(dataLen + 16)]) : concat([u32(dataLen + 8), str('mdat')]);
    const parts = [ftyp, moov, mdatHeader];
    for (const [, ti, si] of order) parts.push(this.tracks[ti].samples[si].data);
    return new Blob(parts, { type: video ? 'video/mp4' : 'audio/mp4' });
  }
}
