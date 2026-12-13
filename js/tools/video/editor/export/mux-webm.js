/**
 * mux-webm.js — Multiplexeur WebM (Matroska) écrit à la main : VP9/VP8 + Opus.
 * Fichier complet en mémoire : tailles connues, index (Cues) en fin de fichier référencé par un SeekHead.
 */

const enc = new TextEncoder();
function concat(parts) {
  const flat = parts.flat(Infinity);
  const out = new Uint8Array(flat.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of flat) { out.set(p, o); o += p.length; }
  return out;
}
const idBytes = (id) => { const b = []; while (id > 0) { b.unshift(id & 255); id = Math.floor(id / 256); } return new Uint8Array(b); };
/** Taille sur 8 octets (marqueur 0x01). */
const size8 = (n) => { const b = new Uint8Array(8); b[0] = 1; for (let i = 7, v = n; i >= 1; i--) { b[i] = v % 256; v = Math.floor(v / 256); } return b; };
const el = (id, ...body) => { const data = concat(body); return concat([idBytes(id), size8(data.length), data]); };
const uintBytes = (v, len) => { const b = new Uint8Array(len || Math.max(1, Math.ceil(Math.log2(v + 1) / 8))); for (let i = b.length - 1; i >= 0; i--) { b[i] = v % 256; v = Math.floor(v / 256); } return b; };
const uint = (id, v, len) => el(id, uintBytes(v, len));
const float = (id, v) => { const b = new Uint8Array(8); new DataView(b.buffer).setFloat64(0, v); return el(id, b); };
const string = (id, s) => el(id, enc.encode(s));

const E = {
  EBML: 0x1a45dfa3, Segment: 0x18538067, SeekHead: 0x114d9b74, Seek: 0x4dbb, SeekID: 0x53ab, SeekPosition: 0x53ac,
  Info: 0x1549a966, Tracks: 0x1654ae6b, Cluster: 0x1f43b675, Cues: 0x1c53bb6b,
};

function opusHead(channels, sampleRate) {
  const b = new Uint8Array(19);
  b.set(enc.encode('OpusHead'));
  const dv = new DataView(b.buffer);
  b[8] = 1; b[9] = channels; dv.setUint16(10, 3840, true); dv.setUint32(12, sampleRate, true);
  return b;
}

export class WebmMuxer {
  /** @param video { width, height, codec: 'V_VP9'|'V_VP8' } | null ; audio { sampleRate, channels } | null */
  constructor({ video = null, audio = null }) {
    this.video = video; this.audio = audio;
    this.blocks = [];
    this.audioPrivate = null;
  }
  #add(track, chunk, meta) {
    const data = new Uint8Array(chunk.byteLength);
    chunk.copyTo(data);
    if (track === 2 && meta?.decoderConfig?.description && !this.audioPrivate) {
      const d = meta.decoderConfig.description;
      this.audioPrivate = new Uint8Array(d instanceof ArrayBuffer ? d.slice(0) : d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength));
    }
    this.blocks.push({ track, ts: chunk.timestamp / 1000, key: chunk.type === 'key', data });
  }
  addVideoChunk(chunk, meta) { this.#add(1, chunk, meta); }
  addAudioChunk(chunk, meta) { this.#add(2, chunk, meta); }

  finalize() {
    const vTrack = this.video ? 1 : 0;
    const aTrack = this.audio ? (vTrack ? 2 : 1) : 0;
    this.blocks.sort((a, b) => a.ts - b.ts || a.track - b.track);
    const durationMs = this.blocks.reduce((m, b) => Math.max(m, b.ts), 0) + 33;
    const tracks = [];
    if (this.video) tracks.push(el(0xae, uint(0xd7, vTrack), uint(0x73c5, vTrack), uint(0x83, 1), string(0x86, this.video.codec || 'V_VP9'),
      el(0xe0, uint(0xb0, this.video.width), uint(0xba, this.video.height))));
    if (this.audio) tracks.push(el(0xae, uint(0xd7, aTrack), uint(0x73c5, aTrack), uint(0x83, 2), string(0x86, 'A_OPUS'),
      el(0x63a2, this.audioPrivate || opusHead(this.audio.channels, this.audio.sampleRate)),
      uint(0x56aa, 6500000), uint(0x56bb, 80000000),
      el(0xe1, float(0xb5, this.audio.sampleRate), uint(0x9f, this.audio.channels))));
    const info = el(E.Info, uint(0x2ad7b1, 1000000), string(0x4d80, 'WebApps Montage'), string(0x5741, 'WebApps Montage'), float(0x4489, durationMs));
    const tracksEl = el(E.Tracks, ...tracks);
    // Clusters : nouveau cluster à chaque image clé vidéo (ou tous les 5 s / débordement du décalage int16).
    const clusters = [];
    let cur = null;
    for (const b of this.blocks) {
      const tn = b.track === 1 ? vTrack || aTrack : aTrack;
      const ts = Math.round(b.ts);
      const newCluster = !cur || (b.key && tn === vTrack && ts !== cur.time) || ts - cur.time > 5000 || ts - cur.time < 0;
      if (newCluster) { cur = { time: ts, key: b.key && tn === vTrack, parts: [] }; clusters.push(cur); }
      const head = new Uint8Array(4);
      head[0] = 0x80 | tn;
      new DataView(head.buffer).setInt16(1, ts - cur.time);
      head[3] = b.key ? 0x80 : 0;
      cur.parts.push(el(0xa3, head, b.data));
    }
    const clusterBytes = clusters.map((c) => el(E.Cluster, uint(0xe7, c.time), ...c.parts));
    // SeekHead de taille fixe (positions sur 8 octets) → calcul direct des positions.
    const seek = (id, pos) => el(E.Seek, el(E.SeekID, idBytes(id)), uint(E.SeekPosition, pos, 8));
    const seekLen = el(E.SeekHead, seek(E.Cues, 0)).length;
    let pos = seekLen + info.length + tracksEl.length;
    const cuePoints = [];
    clusters.forEach((c, i) => {
      if (c.key || !vTrack) cuePoints.push(el(0xbb, uint(0xb3, c.time), el(0xb7, uint(0xf7, vTrack || aTrack), uint(0xf1, pos, 8))));
      pos += clusterBytes[i].length;
    });
    const cues = el(E.Cues, ...cuePoints);
    const seekHead = el(E.SeekHead, seek(E.Cues, pos));
    const segmentBody = [seekHead, info, tracksEl, ...clusterBytes, cues];
    const header = el(E.EBML, uint(0x4286, 1), uint(0x42f7, 1), uint(0x42f2, 4), uint(0x42f3, 8), string(0x4282, 'webm'), uint(0x4287, 4), uint(0x4285, 2));
    const segLen = segmentBody.reduce((n, p) => n + p.length, 0);
    return new Blob([header, idBytes(E.Segment), size8(segLen), ...segmentBody], { type: this.video ? 'video/webm' : 'audio/webm' });
  }
}
