/**
 * formats.js — Écrivains de fichiers simples, sans dépendance : WAV (PCM 16 bits), GIF animé, ZIP (stocké).
 */

/** AudioBuffer → WAV PCM 16 bits entrelacé. */
export function encodeWav(buffer) {
  const ch = buffer.numberOfChannels, n = buffer.length, rate = buffer.sampleRate;
  const out = new DataView(new ArrayBuffer(44 + n * ch * 2));
  const w = (o, s) => { for (let i = 0; i < s.length; i++) out.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); out.setUint32(4, 36 + n * ch * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  out.setUint32(16, 16, true); out.setUint16(20, 1, true); out.setUint16(22, ch, true);
  out.setUint32(24, rate, true); out.setUint32(28, rate * ch * 2, true); out.setUint16(32, ch * 2, true); out.setUint16(34, 16, true);
  w(36, 'data'); out.setUint32(40, n * ch * 2, true);
  const data = Array.from({ length: ch }, (_, c) => buffer.getChannelData(c));
  for (let i = 0, o = 44; i < n; i++) for (let c = 0; c < ch; c++, o += 2) {
    const v = Math.max(-1, Math.min(1, data[c][i]));
    out.setInt16(o, v < 0 ? v * 0x8000 : v * 0x7fff, true);
  }
  return new Blob([out.buffer], { type: 'audio/wav' });
}

/* ---------- GIF ---------- */

/**
 * Palette 256 couleurs par médiane (« median cut ») sur l'histogramme RGB 5 bits,
 * puis table de correspondance exacte histogramme → index.
 */
function quantize(rgba) {
  const hist = new Uint32Array(32768);
  for (let i = 0; i < rgba.length; i += 4) hist[((rgba[i] >> 3) << 10) | ((rgba[i + 1] >> 3) << 5) | (rgba[i + 2] >> 3)]++;
  const colors = [];
  for (let k = 0; k < 32768; k++) if (hist[k]) colors.push(k);
  const comp = (k, c) => (c === 0 ? k >> 10 : c === 1 ? (k >> 5) & 31 : k & 31);
  let boxes = [colors];
  while (boxes.length < 256) {
    // Coupe la boîte la plus peuplée qui a encore plusieurs couleurs.
    let bi = -1, best = 0;
    boxes.forEach((b, i) => { if (b.length > 1) { const w = b.reduce((n, k) => n + hist[k], 0); if (w > best) { best = w; bi = i; } } });
    if (bi < 0) break;
    const b = boxes[bi];
    const range = [0, 1, 2].map((c) => { let lo = 31, hi = 0; for (const k of b) { const v = comp(k, c); if (v < lo) lo = v; if (v > hi) hi = v; } return hi - lo; });
    const c = range.indexOf(Math.max(...range));
    b.sort((x, y) => comp(x, c) - comp(y, c));
    let half = best / 2, acc = 0, cut = 1;
    for (let i = 0; i < b.length - 1; i++) { acc += hist[b[i]]; if (acc >= half) { cut = i + 1; break; } }
    boxes.splice(bi, 1, b.slice(0, cut), b.slice(cut));
  }
  const palette = new Uint8Array(256 * 3);
  const lut = new Uint8Array(32768);
  boxes.forEach((b, i) => {
    let r = 0, g = 0, bl = 0, n = 0;
    for (const k of b) { const w = hist[k]; r += comp(k, 0) * w; g += comp(k, 1) * w; bl += comp(k, 2) * w; n += w; lut[k] = i; }
    palette.set([Math.round((r / n) * 8.2), Math.round((g / n) * 8.2), Math.round((bl / n) * 8.2)].map((v) => Math.min(255, v)), i * 3);
  });
  const idx = new Uint8Array(rgba.length / 4);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j++) idx[j] = lut[((rgba[i] >> 3) << 10) | ((rgba[i + 1] >> 3) << 5) | (rgba[i + 2] >> 3)];
  return { palette, idx };
}

/** Compression LZW GIF (taille de code minimale 8) → sous-blocs de 255 octets. */
function lzw(idx) {
  const out = [], CLEAR = 256, END = 257;
  let size = 9, next = 258, cur = 0, bits = 0;
  const bytes = [];
  const emit = (code) => { cur |= code << bits; bits += size; while (bits >= 8) { bytes.push(cur & 255); cur >>= 8; bits -= 8; } };
  let dict = new Map();
  emit(CLEAR);
  let prefix = idx[0];
  for (let i = 1; i < idx.length; i++) {
    const k = idx[i], key = prefix * 256 + k;
    const hit = dict.get(key);
    if (hit !== undefined) { prefix = hit; continue; }
    emit(prefix);
    if (next < 4096) { dict.set(key, next++); if (next > (1 << size) && size < 12) size++; }
    else { emit(CLEAR); dict = new Map(); size = 9; next = 258; }
    prefix = k;
  }
  emit(prefix); emit(END);
  if (bits > 0) bytes.push(cur & 255);
  for (let i = 0; i < bytes.length; i += 255) { const part = bytes.slice(i, i + 255); out.push(part.length, ...part); }
  out.push(0);
  return out;
}

/** Encodeur GIF animé incrémental : addFrame(ImageData-like {data, width, height}, delayMs) puis finish(). */
export class GifWriter {
  constructor(width, height) {
    this.w = width; this.h = height;
    this.parts = [new Uint8Array([...'GIF89a'].map((c) => c.charCodeAt(0)).concat([width & 255, width >> 8, height & 255, height >> 8, 0x70, 0, 0,
      0x21, 0xff, 11, ...[...'NETSCAPE2.0'].map((c) => c.charCodeAt(0)), 3, 1, 0, 0, 0]))];
  }
  addFrame(rgba, delayMs) {
    const { palette, idx } = quantize(rgba);
    const d = Math.max(2, Math.round(delayMs / 10));
    this.parts.push(new Uint8Array([0x21, 0xf9, 4, 0, d & 255, d >> 8, 0, 0,
      0x2c, 0, 0, 0, 0, this.w & 255, this.w >> 8, this.h & 255, this.h >> 8, 0x87]), palette, new Uint8Array([8, ...lzw(idx)]));
  }
  finish() { this.parts.push(new Uint8Array([0x3b])); return new Blob(this.parts, { type: 'image/gif' }); }
}

/* ---------- ZIP (« stocké » par défaut : images déjà compressées ; deflate sur demande) ---------- */
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crcStep = (c, u8) => { for (let i = 0; i < u8.length; i++) c = CRC[(c ^ u8[i]) & 255] ^ (c >>> 8); return c; };
const MAX32 = 0xffffffff;

/** Les entrées restent des Blob (jamais lues en entier en mémoire) ; ZIP64 au-delà de 4 Go ou 65 535 fichiers. */
export class ZipWriter {
  constructor() {
    this.parts = []; this.central = []; this.offset = 0; this.count = 0;
    const d = new Date();
    this.time = ((d.getDate() | ((d.getMonth() + 1) << 5) | ((d.getFullYear() - 1980) << 9)) << 16 | (d.getSeconds() >> 1) | (d.getMinutes() << 5) | (d.getHours() << 11)) >>> 0;
  }
  async add(name, blob, deflate = false) {
    let crc = MAX32;
    const reader = blob.stream().getReader();
    for (let r = await reader.read(); !r.done; r = await reader.read()) crc = crcStep(crc, r.value);
    crc = (crc ^ MAX32) >>> 0;
    const data = deflate ? await new Response(blob.stream().pipeThrough(new CompressionStream('deflate-raw'))).blob() : blob;
    const nameBytes = new TextEncoder().encode(name), method = deflate ? 8 : 0;
    const bigSize = data.size >= MAX32 || blob.size >= MAX32, bigOffset = this.offset >= MAX32;
    const version = bigSize || bigOffset ? 45 : 20;
    const extra = (values) => {
      if (!values.length) return new Uint8Array(0);
      const x = new DataView(new ArrayBuffer(4 + values.length * 8));
      x.setUint16(0, 1, true); x.setUint16(2, values.length * 8, true);
      values.forEach((v, i) => x.setBigUint64(4 + i * 8, BigInt(v), true));
      return new Uint8Array(x.buffer);
    };
    const sizes = bigSize ? [blob.size, data.size] : [];
    const headExtra = extra(sizes), cdExtra = extra(bigOffset ? [...sizes, this.offset] : sizes);
    const head = new DataView(new ArrayBuffer(30));
    head.setUint32(0, 0x04034b50, true); head.setUint16(4, version, true); head.setUint16(6, 0x800, true); head.setUint16(8, method, true); head.setUint32(10, this.time, true);
    head.setUint32(14, crc, true); head.setUint32(18, bigSize ? MAX32 : data.size, true); head.setUint32(22, bigSize ? MAX32 : blob.size, true);
    head.setUint16(26, nameBytes.length, true); head.setUint16(28, headExtra.length, true);
    const cd = new DataView(new ArrayBuffer(46));
    cd.setUint32(0, 0x02014b50, true); cd.setUint16(4, version, true); cd.setUint16(6, version, true); cd.setUint16(8, 0x800, true); cd.setUint16(10, method, true); cd.setUint32(12, this.time, true);
    cd.setUint32(16, crc, true); cd.setUint32(20, bigSize ? MAX32 : data.size, true); cd.setUint32(24, bigSize ? MAX32 : blob.size, true);
    cd.setUint16(28, nameBytes.length, true); cd.setUint16(30, cdExtra.length, true); cd.setUint32(42, bigOffset ? MAX32 : this.offset, true);
    this.parts.push(new Uint8Array(head.buffer), nameBytes, headExtra, data);
    this.central.push(new Uint8Array(cd.buffer), nameBytes, cdExtra);
    this.offset += 30 + nameBytes.length + headExtra.length + data.size;
    this.count += 1;
  }
  finish() {
    const size = this.central.reduce((n, p) => n + p.length, 0);
    const end = new DataView(new ArrayBuffer(98)); // fin ZIP64 (56) + localisateur (20) + fin classique (22)
    end.setUint32(0, 0x06064b50, true); end.setBigUint64(4, 44n, true); end.setUint16(12, 45, true); end.setUint16(14, 45, true);
    end.setBigUint64(24, BigInt(this.count), true); end.setBigUint64(32, BigInt(this.count), true);
    end.setBigUint64(40, BigInt(size), true); end.setBigUint64(48, BigInt(this.offset), true);
    end.setUint32(56, 0x07064b50, true); end.setBigUint64(64, BigInt(this.offset + size), true); end.setUint32(72, 1, true);
    const count = Math.min(this.count, 0xffff);
    end.setUint32(76, 0x06054b50, true); end.setUint16(84, count, true); end.setUint16(86, count, true);
    end.setUint32(88, Math.min(size, MAX32), true); end.setUint32(92, Math.min(this.offset, MAX32), true);
    const zip64 = this.count >= 0xffff || size >= MAX32 || this.offset >= MAX32;
    return new Blob([...this.parts, ...this.central, new Uint8Array(end.buffer, zip64 ? 0 : 76)], { type: 'application/zip' });
  }
}
