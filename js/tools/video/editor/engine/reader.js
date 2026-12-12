/**
 * reader.js — Lecture aléatoire d'un Blob/File par fenêtres (les gros fichiers ne sont jamais chargés en entier).
 */
const WINDOW = 4 * 1048576;

export class BlobReader {
  constructor(blob) {
    this.blob = blob;
    this.size = blob.size;
    this.pos = 0;
    this.buf = new Uint8Array(0);
  }
  /** Octets [pos, pos + len) ; la vue renvoyée est valable jusqu'au prochain appel. */
  async read(pos, len) {
    if (pos >= this.pos && pos + len <= this.pos + this.buf.length) return this.buf.subarray(pos - this.pos, pos - this.pos + len);
    const end = Math.min(this.size, pos + Math.max(len, WINDOW));
    this.buf = new Uint8Array(await this.blob.slice(pos, end).arrayBuffer());
    this.pos = pos;
    return this.buf.subarray(0, Math.min(len, this.buf.length));
  }
}

/** Lecteur binaire big-endian sur un Uint8Array. */
export class Bytes {
  constructor(u8, pos = 0) { this.u8 = u8; this.dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength); this.p = pos; }
  u8_() { return this.u8[this.p++]; }
  u16() { const v = this.dv.getUint16(this.p); this.p += 2; return v; }
  u24() { const v = (this.u8[this.p] << 16) | (this.u8[this.p + 1] << 8) | this.u8[this.p + 2]; this.p += 3; return v; }
  u32() { const v = this.dv.getUint32(this.p); this.p += 4; return v; }
  i32() { const v = this.dv.getInt32(this.p); this.p += 4; return v; }
  u64() { const hi = this.u32(), lo = this.u32(); return hi * 4294967296 + lo; }
  str(n) { let s = ''; for (let i = 0; i < n; i++) s += String.fromCharCode(this.u8[this.p + i]); this.p += n; return s; }
  bytes(n) { const v = this.u8.subarray(this.p, this.p + n); this.p += n; return v; }
  skip(n) { this.p += n; }
}

export const hex2 = (n) => n.toString(16).padStart(2, '0');
