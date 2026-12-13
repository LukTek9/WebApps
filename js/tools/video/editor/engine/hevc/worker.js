/**
 * worker.js — Décodage HEVC (H.265) en WebAssembly, hors du fil principal (Worker classique : le module
 * Emscripten de @hevcjs/core n'est pas un module ES). Les octets du décodeur arrivent du fil principal,
 * déjà vérifiés (SHA-256) ; rien n'est téléchargé ici.
 *
 * Messages (traités un par un, dans l'ordre) :
 *  - init  { js, wasm, file, samples (ordre de décodage), description (hvcC) } → ready
 *  - proxy { width, height } → start { codec, container }, chunk*, progress*, done
 *  - frame { id, pts } → frame { id, data (I420), width, height, pts } (image pleine résolution)
 */
'use strict';

let M = null, api = null, at = null, frameSize = 0, dec = 0;
let file = null, samples = [], byPts = [], diByPts = new Map(), paramSets = null, lenSize = 4, fps = 30;
let cursor = 0, pending = [], outFrames = [], lastOut = -Infinity, primed = false, ended = false;

const post = (m, transfer) => self.postMessage(m, transfer || []);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
const START = new Uint8Array([0, 0, 0, 1]);

/** hvcC → paramètres VPS/SPS/PPS en Annex B + taille des préfixes de longueur. */
function parseHvcc(b) {
  if (!b || b.length < 23) throw new Error('configuration HEVC (hvcC) absente');
  const nals = [];
  let p = 23;
  for (let a = b[22]; a--;) {
    const n = (b[p + 1] << 8) | b[p + 2]; // b[p] : type de NAL du tableau
    p += 3;
    for (let q = 0; q < n; q++) {
      const len = (b[p] << 8) | b[p + 1];
      nals.push(START, b.subarray(p + 2, p + 2 + len));
      p += 2 + len;
    }
  }
  return { lenSize: (b[21] & 3) + 1, ps: concat(nals) };
}

/** Échantillon MP4 (NAL préfixées par leur longueur) → Annex B (codes de début). */
function toAnnexB(u8) {
  const parts = [];
  for (let p = 0; p + lenSize <= u8.length;) {
    let len = 0;
    for (let k = 0; k < lenSize; k++) len = len * 256 + u8[p + k];
    p += lenSize;
    if (len <= 0 || p + len > u8.length) break;
    parts.push(START, u8.subarray(p, p + len));
    p += len;
  }
  return concat(parts);
}

async function init(m) {
  importScripts(URL.createObjectURL(new Blob([m.js], { type: 'text/javascript' })));
  // Le module n'accepte pas wasmBinary : on lui désigne les octets vérifiés par une URL blob.
  const wasmUrl = URL.createObjectURL(new Blob([m.wasm], { type: 'application/wasm' }));
  try { M = await self.HEVCDecoderModule({ locateFile: () => wasmUrl }); } finally { URL.revokeObjectURL(wasmUrl); }
  const w = (name, ret, args) => M.cwrap(name, ret, args);
  api = {
    create: w('hevc_decoder_create', 'number', []),
    destroy: w('hevc_decoder_destroy', null, ['number']),
    feed: w('hevc_decoder_feed', 'number', ['number', 'number', 'number']),
    drain: w('hevc_decoder_drain', 'number', ['number', 'number']),
    drained: w('hevc_decoder_get_drained_frame', 'number', ['number', 'number', 'number']),
    flush: w('hevc_decoder_flush', 'number', ['number']),
    suppressedCount: w('hevc_decoder_get_suppressed_picture_count', 'number', ['number']),
    takeSuppressed: w('hevc_decoder_take_suppressed_pictures', 'number', ['number', 'number', 'number']),
  };
  // Positions des champs de la structure HEVCFrame, telles que le module les annonce (« nom:offset,… »).
  at = {};
  for (const f of w('hevc_frame_layout', 'string', [])().split(',')) { const [k, v] = f.split(':'); at[k] = Number(v); }
  frameSize = at._size;
  for (const k of ['y', 'cb', 'cr', 'width', 'height', 'stride_y', 'stride_c', 'chroma_width', 'chroma_height', 'bit_depth', 'bytes_per_sample']) {
    if (!Number.isInteger(at[k])) throw new Error(`décodeur incompatible (champ ${k} absent)`);
  }
  file = m.file;
  samples = m.samples;
  byPts = samples.map((s) => s.pts).sort((a, b) => a - b);
  samples.forEach((s, i) => diByPts.set(s.pts, i));
  ({ lenSize, ps: paramSets } = parseHvcc(new Uint8Array(m.description)));
  fps = byPts.length > 1 ? 1e6 / ((byPts.at(-1) - byPts[0]) / (byPts.length - 1)) : 30;
}

function restart(k) {
  if (dec) api.destroy(dec);
  dec = api.create();
  if (!dec) throw new Error('décodeur H.265 : création impossible');
  cursor = k; pending = []; outFrames = []; lastOut = -Infinity; primed = false; ended = false;
}

function plane(out, o, ptr, w, h, stride, bps, shift) {
  if (bps === 1) {
    const H = M.HEAPU8;
    for (let y = 0; y < h; y++) out.set(H.subarray(ptr + y * stride, ptr + y * stride + w), o + y * w);
    return;
  }
  const H = M.HEAPU16, base = ptr >> 1;
  for (let y = 0; y < h; y++) { const r = base + y * stride, d = o + y * w; for (let x = 0; x < w; x++) out[d + x] = H[r + x] >> shift; }
}

/** Image sortie n° i → { data (I420 8 bits), w, h, cw, ch } ; 10 bits ramenés à 8 bits. */
function readDrained(i) {
  const fp = M._malloc(frameSize);
  try {
    if (api.drained(dec, i, fp) !== 0) return null;
    const g = (k, t = 'i32') => M.getValue(fp + at[k], t);
    const w = g('width'), h = g('height'), cw = g('chroma_width'), ch = g('chroma_height');
    if (cw !== (w + 1) >> 1 || ch !== (h + 1) >> 1) throw new Error('format de couleur non pris en charge (4:2:0 attendu)');
    const bps = g('bytes_per_sample'), shift = Math.max(0, g('bit_depth') - 8), sc = g('stride_c');
    const data = new Uint8Array(w * h + 2 * cw * ch);
    plane(data, 0, g('y', '*'), w, h, g('stride_y'), bps, shift);
    plane(data, w * h, g('cb', '*'), cw, ch, sc, bps, shift);
    plane(data, w * h + cw * ch, g('cr', '*'), cw, ch, sc, bps, shift);
    return { data, w, h, cw, ch };
  } finally { M._free(fp); }
}

/**
 * Images prêtes, dans l'ordre d'affichage, avec leur horodatage : le décodeur sort les images par ordre
 * de présentation, chacune prend donc le plus petit horodatage encore en attente.
 * shortcut: une image jamais affichée (RASL après un saut sur une CRA) retire le plus petit horodatage en attente, approximation exacte pour les GOP fermés des téléphones.
 */
function take(flushing) {
  const ns = api.suppressedCount(dec);
  if (ns > 0) { const p = M._malloc(ns * 8); const n = api.takeSuppressed(dec, p, ns); M._free(p); pending.splice(0, Math.max(0, n)); }
  const frames = [];
  if (flushing) {
    if (api.flush(dec) === 0) for (let i = 0; ; i++) { const f = readDrained(i); if (!f) break; frames.push(f); }
  } else {
    const cp = M._malloc(4);
    try {
      if (api.drain(dec, cp) === 0) for (let i = 0, n = M.getValue(cp, 'i32'); i < n; i++) { const f = readDrained(i); if (f) frames.push(f); }
    } finally { M._free(cp); }
  }
  for (const f of frames) f.pts = pending.shift();
  return frames.filter((f) => f.pts !== undefined);
}

async function feedNext() {
  const s = samples[cursor++];
  const raw = new Uint8Array(await file.slice(s.offset, s.offset + s.size).arrayBuffer());
  const au = primed ? toAnnexB(raw) : concat([paramSets, toAnnexB(raw)]);
  primed = true;
  const p = M._malloc(au.length);
  try {
    M.HEAPU8.set(au, p);
    const r = api.feed(dec, p, au.length);
    if (r !== 0) throw new Error(`flux H.265 illisible (code ${r})`);
  } finally { M._free(p); }
  let i = pending.length;
  while (i > 0 && pending[i - 1] > s.pts) i--;
  pending.splice(i, 0, s.pts);
  return take(false);
}

const colorSpace = (h) => ({ primaries: h >= 720 ? 'bt709' : 'smpte170m', transfer: 'bt709', matrix: h >= 720 ? 'bt709' : 'smpte170m', fullRange: false });
function i420(f, timestamp, duration) {
  return new VideoFrame(f.data, {
    format: 'I420', codedWidth: f.w, codedHeight: f.h, timestamp, duration, colorSpace: colorSpace(f.h),
    layout: [{ offset: 0, stride: f.w }, { offset: f.w * f.h, stride: f.cw }, { offset: f.w * f.h + f.cw * f.ch, stride: f.cw }],
  });
}

/**
 * Premier encodeur disponible : H.264 Baseline (MP4), sinon VP9 ou VP8 (WebM), Main/High en dernier.
 * Baseline d'abord : copie sans images B (Firefox en produit en Main/High), plus légère à décoder et à parcourir.
 */
async function pickEncoder(width, height) {
  const bitrate = Math.round(width * height * Math.min(fps, 60) * 0.12);
  for (const [codec, container] of [['avc1.42e028', 'mp4'], ['avc1.42e01f', 'mp4'], ['vp09.00.31.08', 'webm'], ['vp8', 'webm'], ['avc1.4d0028', 'mp4'], ['avc1.640028', 'mp4']]) {
    const cfg = { codec, width, height, bitrate, framerate: fps, ...(container === 'mp4' ? { avc: { format: 'avc' } } : {}) };
    if (typeof VideoEncoder !== 'undefined' && (await VideoEncoder.isConfigSupported(cfg).catch(() => ({}))).supported) return { cfg, container };
  }
  return null;
}

async function proxy({ width, height }) {
  const pick = await pickEncoder(width, height);
  if (!pick) throw new Error('aucun encodeur vidéo disponible pour la copie légère');
  post({ type: 'start', codec: pick.cfg.codec, container: pick.container });
  let fail = null, n = 0, lastPost = 0;
  const enc = new VideoEncoder({
    output: (c, meta) => {
      const data = new ArrayBuffer(c.byteLength);
      c.copyTo(data);
      const d = meta?.decoderConfig?.description;
      const description = d ? new Uint8Array(d instanceof ArrayBuffer ? d : d.buffer, d.byteOffset || 0, d.byteLength).slice().buffer : undefined;
      post({ type: 'chunk', data, ts: c.timestamp, dur: c.duration ?? undefined, key: c.type === 'key', description }, [data]);
    },
    error: (e) => { fail = e; },
  });
  enc.configure(pick.cfg);
  restart(0);
  const first = byPts[0], total = samples.length, gop = Math.max(1, Math.round(fps / 2));
  const cv = new OffscreenCanvas(width, height), g = cv.getContext('2d');
  g.imageSmoothingQuality = 'high';
  const emit = async (frames) => {
    for (const f of frames) {
      if (fail) throw fail;
      const ts = f.pts - first, dur = samples[diByPts.get(f.pts)]?.dur || undefined;
      let vf = i420(f, ts, dur);
      if (f.w !== width || f.h !== height) { g.drawImage(vf, 0, 0, width, height); vf.close(); vf = new VideoFrame(cv, { timestamp: ts, duration: dur, alpha: 'discard' }); }
      enc.encode(vf, { keyFrame: n % gop === 0 });
      vf.close();
      n++;
      while (enc.encodeQueueSize > 3) await sleep(1);
      const now = performance.now();
      if (now - lastPost > 150) { lastPost = now; post({ type: 'progress', done: n, total }); }
    }
  };
  while (cursor < samples.length) await emit(await feedNext());
  await emit(take(true));
  await enc.flush();
  enc.close();
  if (fail) throw fail;
  post({ type: 'progress', done: n, total });
  post({ type: 'done', frames: n });
}

/** Image affichée à pts (µs), décodée depuis l'image clé précédente si besoin. */
async function frameAt(pts) {
  const hit = () => outFrames.find((f) => f.pts === pts);
  let f = hit();
  if (f) return f;
  const di = diByPts.get(pts);
  if (di === undefined) return outFrames.at(-1) || null;
  let k = di;
  while (k > 0 && !samples[k].key) k--;
  if (!dec || pts <= lastOut || k > cursor) restart(k);
  while (!(f = hit()) && lastOut <= pts) {
    let frames;
    if (cursor < samples.length) frames = await feedNext();
    else if (!ended) { ended = true; frames = take(true); } else break;
    for (const x of frames) { outFrames.push(x); lastOut = Math.max(lastOut, x.pts); }
    while (outFrames.length > 3) outFrames.shift();
  }
  return f || outFrames.filter((x) => x.pts <= pts).at(-1) || outFrames[0] || null;
}

async function handle(m) {
  try {
    if (m.type === 'init') { await init(m); post({ type: 'ready' }); }
    else if (m.type === 'proxy') await proxy(m);
    else if (m.type === 'frame') {
      const f = await frameAt(m.pts);
      if (!f) { post({ type: 'frame', id: m.id, data: null }); return; }
      const data = f.data.slice().buffer;
      post({ type: 'frame', id: m.id, data, width: f.w, height: f.h, cw: f.cw, ch: f.ch, pts: f.pts }, [data]);
    }
  } catch (err) {
    post({ type: 'error', id: m.id, message: err?.message || String(err) });
  }
}

let queue = Promise.resolve();
self.onmessage = (e) => { queue = queue.then(() => handle(e.data)); };
