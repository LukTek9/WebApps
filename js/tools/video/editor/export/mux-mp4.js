/**
 * mux-mp4.js — Multiplexeur MP4 (ISO BMFF) écrit à la main pour les sorties de WebCodecs.
 * H.264 (avcC) + AAC (esds), un échantillon par « chunk », moov placé avant mdat (lecture progressive).
 * Les encodeurs WebCodecs ne produisent pas de B-frames : pts = dts (pas de ctts).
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
const box = (type, ...parts) => { const body = concat(parts.flat(Infinity)); return concat([u32(body.length + 8), str(type), body]); };
const fullbox = (type, version, flags, ...parts) => box(type, u8(version, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255), ...parts);
const MATRIX = [u32(0x10000), u32(0), u32(0), u32(0), u32(0x10000), u32(0), u32(0), u32(0), u32(0x40000000)];

/** Descripteur MPEG-4 (tag + taille sur 4 octets). */
const desc = (tag, ...parts) => { const body = concat(parts.flat(Infinity)); const n = body.length; return concat([u8(tag, 0x80 | ((n >> 21) & 127), 0x80 | ((n >> 14) & 127), 0x80 | ((n >> 7) & 127), n & 127), body]); };

export class Mp4Muxer {
  /**
   * @param video { width, height } | null
   * @param audio { sampleRate, channels } | null
   */
  constructor({ video = null, audio = null }) {
    this.tracks = [];
    if (video) this.tracks.push({ kind: 'video', ...video, timescale: 90000, samples: [], config: null });
    if (audio) this.tracks.push({ kind: 'audio', ...audio, timescale: audio.sampleRate, samples: [], config: null });
  }

  #add(kind, chunk, meta) {
    const t = this.tracks.find((x) => x.kind === kind);
    if (meta?.decoderConfig?.description && !t.config) t.config = new Uint8Array(meta.decoderConfig.description instanceof ArrayBuffer ? meta.decoderConfig.description : meta.decoderConfig.description.buffer.slice(meta.decoderConfig.description.byteOffset, meta.decoderConfig.description.byteOffset + meta.decoderConfig.description.byteLength));
    const data = new Uint8Array(chunk.byteLength);
    chunk.copyTo(data);
    t.samples.push({ data, ts: chunk.timestamp, dur: chunk.duration || 0, key: chunk.type === 'key' });
  }
  addVideoChunk(chunk, meta) { this.#add('video', chunk, meta); }
  addAudioChunk(chunk, meta) { this.#add('audio', chunk, meta); }

  #stsd(t) {
    if (t.kind === 'video') {
      if (!t.config) throw new Error('MP4 : configuration H.264 (avcC) absente.');
      return fullbox('stsd', 0, 0, u32(1), box('avc1', zeros(6), u16(1), zeros(16), u16(t.width), u16(t.height),
        u32(0x480000), u32(0x480000), u32(0), u16(1), zeros(32), u16(0x18), u16(0xffff), box('avcC', t.config)));
    }
    const asc = t.config || u8(0x11, 0x90); // AAC-LC 48 kHz stéréo par défaut
    const esds = fullbox('esds', 0, 0, desc(3, u16(t.id), u8(0),
      desc(4, u8(0x40, 0x15), u8(0, 0, 0), u32(0), u32(0), desc(5, asc)),
      desc(6, u8(2))));
    return fullbox('stsd', 0, 0, u32(1), box('mp4a', zeros(6), u16(1), zeros(8), u16(t.channels), u16(16), u16(0), u16(0), u32(t.sampleRate * 65536), esds));
  }

  /** Durées (en unités de piste) dérivées des horodatages ; dernière = durée annoncée. */
  #durations(t) {
    const s = t.samples, sc = t.timescale / 1e6;
    return s.map((x, i) => Math.max(0, Math.round(((i + 1 < s.length ? s[i + 1].ts : x.ts + x.dur) - x.ts) * sc)));
  }

  #trak(t, offsets, movieScale) {
    const durs = this.#durations(t);
    const total = durs.reduce((a, b) => a + b, 0);
    const stts = [];
    for (const d of durs) { const last = stts.at(-1); if (last && last[1] === d) last[0]++; else stts.push([1, d]); }
    const isV = t.kind === 'video';
    const keys = isV ? t.samples.map((s, i) => (s.key ? i + 1 : 0)).filter(Boolean) : null;
    const big = offsets.at(-1) > 0xffffffff;
    const stbl = box('stbl',
      this.#stsd(t),
      fullbox('stts', 0, 0, u32(stts.length), stts.map(([c, d]) => [u32(c), u32(d)])),
      isV ? fullbox('stss', 0, 0, u32(keys.length), keys.map(u32)) : [],
      fullbox('stsc', 0, 0, u32(1), u32(1), u32(1), u32(1)),
      fullbox('stsz', 0, 0, u32(0), u32(t.samples.length), t.samples.map((s) => u32(s.data.length))),
      big ? fullbox('co64', 0, 0, u32(offsets.length), offsets.map(u64)) : fullbox('stco', 0, 0, u32(offsets.length), offsets.map(u32)));
    const movieDur = Math.round((total / t.timescale) * movieScale);
    // Décalage initial (premier horodatage > 0) : liste d'éditions avec un segment vide.
    const first = t.samples[0]?.ts || 0;
    const edts = first > 0 ? box('edts', fullbox('elst', 0, 0, u32(2), u32(Math.round(first / 1e6 * movieScale)), u32(0xffffffff), u32(0x10000), u32(movieDur), u32(0), u32(0x10000))) : [];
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
      const s = t.samples.at(-1);
      return s ? Math.round(((s.ts + s.dur) / 1e6) * movieScale) : 0;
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
    // Échantillons entrelacés par horodatage.
    const order = [];
    this.tracks.forEach((t, ti) => t.samples.forEach((s, si) => order.push([s.ts, ti, si])));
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
