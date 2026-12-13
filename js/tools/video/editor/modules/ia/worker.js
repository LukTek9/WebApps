/**
 * worker.js — Worker (module) des fonctions IA : charge une bibliothèque et un modèle à partir des octets
 * vérifiés reçus de la page (URL blob:, aucun accès réseau ici) et calcule hors du fil de l'interface.
 * Mono-thread (pas de SharedArrayBuffer : site sans COOP/COEP).
 *
 * Messages : { id, op: 'init', kind, files } puis { id, op, args } → { id, progress } … { id, result } | { id, error }.
 */
const blobUrl = (buf, type = 'text/javascript') => URL.createObjectURL(new Blob([buf], { type }));
let engine = null;

/* Garde-fou : ce Worker ne parle jamais au réseau (seules les URL blob:/data: locales passent), quoi que fasse
   une bibliothèque. Les fichiers de l'utilisateur ne peuvent donc pas en sortir. Posé avant tout import. */
const local = (u) => /^(blob|data):/.test(String(u?.url ?? u));
const denied = (u) => new Error(`Accès réseau bloqué dans le Worker IA : ${String(u?.url ?? u).slice(0, 80)}`);
const realFetch = self.fetch.bind(self);
self.fetch = (u, init) => (local(u) ? realFetch(u, init) : Promise.reject(denied(u)));
const xhrOpen = XMLHttpRequest.prototype.open;
XMLHttpRequest.prototype.open = function open(method, u, ...rest) { if (!local(u)) throw denied(u); return xhrOpen.call(this, method, u, ...rest); };
for (const k of ['WebSocket', 'EventSource', 'WebTransport']) if (self[k]) self[k] = function blocked() { throw new Error(`${k} bloqué dans le Worker IA.`); };

/* ---------- transformers.js (Whisper, Swin2SR) ---------- */

async function transformers(files, pack) {
  const T = await import(blobUrl(files['transformers.js']));
  const { env } = T;
  env.allowLocalModels = false;
  env.useBrowserCache = false;
  env.useFSCache = false;
  // Les fichiers du modèle viennent de la page (déjà vérifiés) : servis par ce « cache », jamais téléchargés ici.
  env.useCustomCache = true;
  env.customCache = {
    match: async (key) => {
      const k = String(key?.url ?? key);
      const name = k.includes('/resolve/') ? k.split('/resolve/')[1].split('/').slice(1).join('/') : k;
      return files[name] ? new Response(files[name]) : undefined;
    },
    put: async () => {},
  };
  const wasm = env.backends.onnx.wasm;
  wasm.numThreads = 1;
  wasm.proxy = false;
  wasm.wasmPaths = { mjs: blobUrl(files['ort.mjs']), wasm: blobUrl(files['ort.wasm'], 'application/wasm') };
  return { T, opts: { revision: pack.rev, device: 'wasm' } };
}

/** Découpe le son en fenêtres ≤ 30 s, coupées au passage le plus calme entre 22 et 30 s. */
function windows(pcm, rate = 16000) {
  const out = [];
  let s = 0;
  while (s < pcm.length) {
    let e = Math.min(pcm.length, s + 30 * rate);
    if (e < pcm.length) {
      let best = e, low = Infinity;
      for (let a = s + 22 * rate; a + 1600 <= e; a += 800) {
        let en = 0;
        for (let i = a; i < a + 1600; i++) en += pcm[i] * pcm[i];
        if (en < low) { low = en; best = a + 800; }
      }
      e = best;
    }
    out.push([s, e]);
    s = e;
  }
  return out;
}

/** Chargeur MediaPipe : une URL neuve par tâche (le module chargeur doit être réévalué à chaque création). */
const fileset = (files) => ({ wasmLoaderPath: blobUrl(files['vision-loader.mjs']), wasmBinaryPath: blobUrl(files['vision.wasm'], 'application/wasm') });

const KINDS = {
  async whisper(files, pack) {
    const { T, opts } = await transformers(files, pack);
    const asr = await T.pipeline('automatic-speech-recognition', pack.repo, { ...opts, dtype: { encoder_model: 'q8', decoder_model_merged: 'q8' } });
    return {
      async transcribe([pcm, { language }], progress) {
        const cues = [];
        const parts = windows(pcm);
        for (let i = 0; i < parts.length; i++) {
          const [s, e] = parts[i];
          const r = await asr(pcm.subarray(s, e), { language: language === 'auto' ? null : language, task: 'transcribe', return_timestamps: true });
          const off = s / 16000, len = (e - s) / 16000;
          for (const c of r.chunks || [{ timestamp: [0, len], text: r.text }]) {
            const a = c.timestamp?.[0] ?? 0, b = c.timestamp?.[1] ?? len;
            cues.push({ start: off + a, end: off + Math.min(len, Math.max(b, a + 0.3)), text: c.text });
          }
          progress((i + 1) / parts.length);
        }
        return { result: cues };
      },
    };
  },

  async swin2sr(files, pack) {
    const { T, opts } = await transformers(files, pack);
    const up = await T.pipeline('image-to-image', pack.repo, { ...opts, dtype: 'fp32' });
    const TILE = 128, PAD = 8; // tuiles avec recouvrement : mémoire bornée, progression, coutures invisibles
    return {
      async upscale([img], progress) {
        const { width: W, height: H, data } = img;
        const out = new ImageData(W * 2, H * 2);
        const nx = Math.ceil(W / TILE), ny = Math.ceil(H / TILE);
        for (let ty = 0; ty < ny; ty++) for (let tx = 0; tx < nx; tx++) {
          const x0 = tx * TILE, y0 = ty * TILE, x1 = Math.min(W, x0 + TILE), y1 = Math.min(H, y0 + TILE);
          const px0 = Math.max(0, x0 - PAD), py0 = Math.max(0, y0 - PAD), px1 = Math.min(W, x1 + PAD), py1 = Math.min(H, y1 + PAD);
          const tw = px1 - px0, th = py1 - py0, rgb = new Uint8ClampedArray(tw * th * 3);
          for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++) {
            const s = ((py0 + y) * W + px0 + x) * 4, d = (y * tw + x) * 3;
            rgb[d] = data[s]; rgb[d + 1] = data[s + 1]; rgb[d + 2] = data[s + 2];
          }
          const r = await up(new T.RawImage(rgb, tw, th, 3));
          const ch = r.channels, rw = r.width;
          for (let y = (y0 - py0) * 2; y < (y1 - py0) * 2; y++) for (let x = (x0 - px0) * 2; x < (x1 - px0) * 2; x++) {
            const s = (y * rw + x) * ch, ox = px0 * 2 + x, oy = py0 * 2 + y, d = (oy * W * 2 + ox) * 4;
            out.data[d] = r.data[s]; out.data[d + 1] = r.data[s + 1]; out.data[d + 2] = r.data[s + 2];
            out.data[d + 3] = data[(((oy >> 1) * W) + (ox >> 1)) * 4 + 3];
          }
          progress((ty * nx + tx + 1) / (nx * ny));
        }
        return { result: out, transfer: [out.data.buffer] };
      },
    };
  },

  async segment(files) {
    const V = await import(blobUrl(files['vision.mjs']));
    const seg = await V.ImageSegmenter.createFromOptions(fileset(files), {
      baseOptions: { modelAssetBuffer: new Uint8Array(files['model.tflite']), delegate: 'CPU' },
      runningMode: 'IMAGE', outputCategoryMask: false, outputConfidenceMasks: true,
    });
    return {
      async segment([img]) {
        const r = seg.segment(img);
        const m = r.confidenceMasks[0];
        const conf = m.getAsFloat32Array(), mask = new Uint8Array(conf.length);
        for (let i = 0; i < conf.length; i++) mask[i] = Math.round(Math.min(1, Math.max(0, conf[i])) * 255);
        const res = { width: m.width, height: m.height, mask };
        r.close();
        return { result: res, transfer: [mask.buffer] };
      },
    };
  },

  async detect(files) {
    const V = await import(blobUrl(files['vision.mjs']));
    const face = await V.FaceDetector.createFromOptions(fileset(files), { baseOptions: { modelAssetBuffer: new Uint8Array(files['face.tflite']), delegate: 'CPU' }, runningMode: 'IMAGE', minDetectionConfidence: 0.5 });
    const person = await V.ObjectDetector.createFromOptions(fileset(files), { baseOptions: { modelAssetBuffer: new Uint8Array(files['person.tflite']), delegate: 'CPU' }, runningMode: 'IMAGE', categoryAllowlist: ['person'], scoreThreshold: 0.4, maxResults: 5 });
    const norm = (d, img, label) => ({ x: d.boundingBox.originX / img.width, y: d.boundingBox.originY / img.height, w: d.boundingBox.width / img.width, h: d.boundingBox.height / img.height, score: d.categories?.[0]?.score ?? 0, label });
    return {
      async detect([img]) {
        const faces = face.detect(img).detections.map((d) => norm(d, img, 'face'));
        // Personne seulement s'il n'y a pas de visage (dos tourné, plan large).
        const people = faces.length ? [] : person.detect(img).detections.map((d) => norm(d, img, 'person'));
        return { result: [...faces, ...people] };
      },
    };
  },

  async rnnoise(files) {
    const create = (await import(blobUrl(files['rnnoise.mjs']))).default;
    const M = create();
    await M.ready;
    const N = 480; // RNNoise : trames de 10 ms à 48 kHz, échelle PCM 16 bits
    return {
      async denoise([x], progress) {
        const st = M._rnnoise_create(0), ptr = M._malloc(N * 4);
        const out = new Float32Array(x.length);
        try {
          // Le filtre retarde le signal de 2 trames (mesuré par corrélation, test --real) : on lit plus loin et on décale.
          const D = 2 * N;
          for (let i = 0; i < x.length + D; i += N) {
            const heap = M.HEAPF32.subarray(ptr >> 2, (ptr >> 2) + N);
            for (let k = 0; k < N; k++) heap[k] = (x[i + k] || 0) * 32768;
            M._rnnoise_process_frame(st, ptr, ptr);
            const res = M.HEAPF32.subarray(ptr >> 2, (ptr >> 2) + N);
            for (let k = 0; k < N; k++) { const o = i + k - D; if (o >= 0 && o < x.length) out[o] = res[k] / 32768; }
            if ((i / N) % 500 === 0) progress(Math.min(1, i / x.length));
          }
        } finally { M._free(ptr); M._rnnoise_destroy(st); }
        progress(1);
        return { result: out, transfer: [out.buffer] };
      },
    };
  },
};

self.onmessage = async ({ data: { id, op, kind, files, pack, args } }) => {
  try {
    if (op === 'init') { engine = await KINDS[kind](files, pack); self.postMessage({ id, result: true }); return; }
    if (!engine?.[op]) throw new Error(`Opération inconnue : ${op}`);
    const { result, transfer = [] } = await engine[op](args, (p) => self.postMessage({ id, progress: p }));
    self.postMessage({ id, result }, transfer);
  } catch (err) {
    self.postMessage({ id, error: err?.message || String(err) });
  }
};
