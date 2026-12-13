/**
 * assets.js — Fichiers des vrais modèles (versions figées, taille, SHA-256) et téléchargement vérifié.
 *
 * Seuls ces fichiers (code des bibliothèques + poids des modèles) sont téléchargés, depuis des hébergeurs
 * publics (jsDelivr, Hugging Face, Google Storage MediaPipe), après confirmation explicite (nom + taille),
 * puis gardés dans le Cache Storage du navigateur. Aucun fichier de l'utilisateur n'est envoyé : les calculs
 * tournent dans des Workers de la page.
 */
import { fmtBytes, abortError } from '../../core/util.js';

export const CACHE = 'vedit-models-v1'; // même cache que editor.models.ensure
const STALL_MS = 60000; // téléchargement arrêté si aucune donnée n'arrive pendant ce délai

const JSD = 'https://cdn.jsdelivr.net/npm/';
const HF = 'https://huggingface.co/';
const MP = 'https://storage.googleapis.com/mediapipe-models/';
const f = (name, url, size, sha256) => ({ name, url, size, sha256 });

/* Bibliothèques (code exécuté dans les Workers). */
const TRANSFORMERS = [
  f('transformers.js', `${JSD}@huggingface/transformers@4.3.2/dist/transformers.min.js`, 587917, 'i1oxcfiHa6srGCCn1l64dijj0wu16oW53TmOdus03ss='),
  // Moteur ONNX Runtime CPU (sans WebGPU), version exigée par transformers.js 4.3.2.
  f('ort.mjs', `${JSD}onnxruntime-web@1.31.0-dev.20260914-8d85527a0/dist/ort-wasm-simd-threaded.mjs`, 24381, 'xXylYyiHc1OldeUbvKbxhFACfWyb8jB6LLLEE2O03p8='),
  f('ort.wasm', `${JSD}onnxruntime-web@1.31.0-dev.20260914-8d85527a0/dist/ort-wasm-simd-threaded.wasm`, 14264838, 'BroFd1PaOEfkwk8C2RqxM0VbCBfGmkSZOppTohRt+eM='),
];
const MEDIAPIPE = [
  // 0.10.35 et non 1.x : les versions 1.x envoient des statistiques d'usage à odml.pa.googleapis.com (télémétrie).
  f('vision.mjs', `${JSD}@mediapipe/tasks-vision@0.10.35/vision_bundle.mjs`, 136993, 'VderYk+7cNzFrcSubX6pz8tWkTnT2/vysd6vy5ZrwP4='),
  f('vision-loader.mjs', `${JSD}@mediapipe/tasks-vision@0.10.35/wasm/vision_wasm_module_internal.js`, 322082, 'Hx1iFTJKH+YvZ0LUmj25ERcJh8oYrYwbdfGhyCrPK0Q='),
  f('vision.wasm', `${JSD}@mediapipe/tasks-vision@0.10.35/wasm/vision_wasm_module_internal.wasm`, 11153641, 'YXuOAkjb0n6dfs5CGABOrkzvtJkZbRu0+g4/7yFwh1Y='),
];

/** Fichiers d'un dépôt Hugging Face à une révision (commit) figée. */
const hf = (repo, rev, list) => list.map(([name, size, sha]) => ({ ...f(name, `${HF}${repo}/resolve/${rev}/${name}`, size, sha), repo }));
const WHISPER_JSON = (cfg, gen, tokcfg) => [
  ['config.json', 2243, cfg], ['generation_config.json', gen[0], gen[1]], ['preprocessor_config.json', 339, 'pqdtKMk+2yc2aeueCwY2or3bsScsMmHke3ym39usG40='],
  ['tokenizer.json', 2480466, 'J/xHa/5/FymUgL4ic/wGCOTVqZq6KrXexTdLRILRpWY='], ['tokenizer_config.json', tokcfg[0], tokcfg[1]],
];

/** Paquets (un par moteur) : { id, name, files, repo?, rev? }. Taille affichée = somme des fichiers. */
export const PACKS = {
  'whisper-tiny': {
    id: 'whisper-tiny', name: 'Whisper tiny (sous-titres rapides)', repo: 'onnx-community/whisper-tiny', rev: 'ff4177021cc41f7db950912b73ea4fdf7d01d8e7',
    files: [...TRANSFORMERS, ...hf('onnx-community/whisper-tiny', 'ff4177021cc41f7db950912b73ea4fdf7d01d8e7', [
      ...WHISPER_JSON('Rq7qCkBq++tWP8jlnKEGCSA99Cma9qg/c3Uv7zae/S0=', [3772, '9cZ+Wk9xAvjLTQWLyV2idrvBnu7JlyZ8O7DyXvaPrNE='], [282683, 'KkxCgc+fUaxszEBv3HEaCHr+ZTD2cfp7gJU+3EmCdc4=']),
      ['onnx/encoder_model_quantized.onnx', 10124990, 'KvSkFMpHqjD2EkYBfl/oKwqNIpKB0SVbpmaip/a4TRk='],
      ['onnx/decoder_model_merged_quantized.onnx', 30719241, 'JegHqWK2NJNW0OpdDf5TC35b8OKkhK7KA1nQMUP63dM='],
    ])],
  },
  'whisper-base': {
    id: 'whisper-base', name: 'Whisper base (sous-titres équilibrés)', repo: 'onnx-community/whisper-base', rev: '27a07b4b52b3a4c5886134bb4320e93e1a4bbc7c',
    files: [...TRANSFORMERS, ...hf('onnx-community/whisper-base', '27a07b4b52b3a4c5886134bb4320e93e1a4bbc7c', [
      ...WHISPER_JSON('9NBgj32RgWbafts+GI3l7xv+cNmALnhdJx/YgRHpz0s=', [3832, 'YQcM+N4lseklbo4QLe1J2NJKg2ntNu+E/fIVSeaBJaA='], [282682, 'LgNuTbrP3rckLH1OxBSfShboYCYEj5TRY346junGpXM=']),
      ['onnx/encoder_model_quantized.onnx', 23201314, 'WGKZMza/M6zSNzYHGq4rMiYdOxsvN3gBlEYNTvl03UY='],
      ['onnx/decoder_model_merged_quantized.onnx', 53693315, '+j75kCc0zlrm+e8r2yuppsS1eFsJ9PQgzgNlc9ydCQs='],
    ])],
  },
  'whisper-small': {
    id: 'whisper-small', name: 'Whisper small (sous-titres haute qualité)', repo: 'onnx-community/whisper-small', rev: '36050c46d777d46dc4b5f43f6d90574fc38f8732',
    files: [...TRANSFORMERS, ...hf('onnx-community/whisper-small', '36050c46d777d46dc4b5f43f6d90574fc38f8732', [
      ['config.json', 2227, 'RXhU1FLxdmHhl9dK7hK450+3W6MOv6p0JtDWHqHgihg='], ['generation_config.json', 3893, '9TiygiDGptbxrxRY1BQcrLTvSWPfPemKGUkEQMQS3fA='],
      ['preprocessor_config.json', 339, 'pqdtKMk+2yc2aeueCwY2or3bsScsMmHke3ym39usG40='], ['tokenizer.json', 2480466, 'J/xHa/5/FymUgL4ic/wGCOTVqZq6KrXexTdLRILRpWY='],
      ['tokenizer_config.json', 282683, 'KkxCgc+fUaxszEBv3HEaCHr+ZTD2cfp7gJU+3EmCdc4='],
      ['onnx/encoder_model_quantized.onnx', 92326160, 'pDqD88U2HNWRz6fDbxS0PPfLIvR6QVzBSo1Ve+gA+pI='],
      ['onnx/decoder_model_merged_quantized.onnx', 156750845, '7AfDy7ZBcsOXkeJu6HCmWsIrRYw2civ+J3az2/dB4Mk='],
    ])],
  },
  'swin2sr-classical-x2': {
    id: 'swin2sr-classical-x2', name: 'Swin2SR classique ×2 (résolution, haute qualité)', repo: 'Xenova/swin2SR-classical-sr-x2-64', rev: '71e28a83cfb61f5dc95bafdeebf2815167914f2b',
    files: [...TRANSFORMERS, ...hf('Xenova/swin2SR-classical-sr-x2-64', '71e28a83cfb61f5dc95bafdeebf2815167914f2b', [
      ['config.json', 825, '6f+HsnJyxSgjIzL5ydRU2JmUDe+JPTtT47du8LSGpZ8='],
      ['preprocessor_config.json', 152, 'y8NiZvzJPVvB6cppvMZIrp0miRitFM01ByFnQPEpzE0='],
      ['onnx/model.onnx', 54428699, 'bd4/4kQFQ8yufEDRdWCfg8GK6qPYRWdFxDKe+XrnRL0='],
    ])],
  },
  'swin2sr-x2': {
    id: 'swin2sr-x2', name: 'Swin2SR léger ×2 (résolution, rapide)', repo: 'Xenova/swin2SR-lightweight-x2-64', rev: '92a21aca5713f20faf9a87590cdfbdce2e34112c',
    files: [...TRANSFORMERS, ...hf('Xenova/swin2SR-lightweight-x2-64', '92a21aca5713f20faf9a87590cdfbdce2e34112c', [
      ['config.json', 801, 'TSQCg7VaUXjIlVWuzeWGzzrGpaSiOGUVzSwUWqL1vfg='],
      ['preprocessor_config.json', 152, 'y8NiZvzJPVvB6cppvMZIrp0miRitFM01ByFnQPEpzE0='],
      ['onnx/model.onnx', 8078888, 'wqu/4MyOaFteEZZJcPjr49JAcukE/VVFowrDHsHhENs='],
    ])],
  },
  'selfie-segmenter': {
    id: 'selfie-segmenter', name: 'MediaPipe Selfie Segmenter (détourage)',
    files: [...MEDIAPIPE, f('model.tflite', `${MP}image_segmenter/selfie_segmenter/float16/1/selfie_segmenter.tflite`, 249537, 'GRrJUprlBu4L7vprLJRaFy2rnQfR6AKikKTkA4ImZYs=')],
  },
  'face-person': {
    id: 'face-person', name: 'MediaPipe BlazeFace + EfficientDet-Lite2 (visages, personnes)',
    files: [...MEDIAPIPE,
      f('face.tflite', `${MP}face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite`, 229746, 'tFePNZQL9aGmVSFKHM5cqxPrpzwSl8144aBMI4CwFS8='),
      f('person.tflite', `${MP}object_detector/efficientdet_lite2/float16/1/efficientdet_lite2.tflite`, 12138859, 'XU6+wQKbyZB66tuee0rJyx2moZ0BrTdSEKmuGLoXMwI=')],
  },
  rnnoise: {
    id: 'rnnoise', name: 'RNNoise (débruitage de la voix)',
    files: [f('rnnoise.mjs', `${JSD}@jitsi/rnnoise-wasm@0.2.1/dist/rnnoise-sync.js`, 1933102, 'BaVT9SPVlQLRM6bQXb8YeBN8nnvP8G7fVWH3ABti+V8=')],
  },
};

export const packSize = (pack) => pack.files.reduce((s, x) => s + x.size, 0);

async function sha256(buf) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
  let s = '';
  for (const b of d) s += String.fromCharCode(b);
  return btoa(s);
}

/** Fichiers absents du cache. */
export async function missingFiles(pack) {
  const cache = await caches.open(CACHE);
  const hits = await Promise.all(pack.files.map((x) => cache.match(x.url)));
  return pack.files.filter((_, i) => !hits[i]);
}

/**
 * Renvoie { nom: ArrayBuffer } pour tous les fichiers du paquet. Les fichiers absents du cache sont
 * téléchargés après UNE confirmation (nom + taille restante), vérifiés (taille + SHA-256) puis mis en cache.
 * Refus ou annulation (signal) : AbortError, rien d'incomplet n'est gardé.
 */
export async function ensurePack(editor, pack, { signal, onProgress } = {}) {
  const cache = await caches.open(CACHE);
  const missing = await missingFiles(pack);
  if (missing.length) {
    const total = missing.reduce((s, x) => s + x.size, 0);
    const ok = await editor.ui.confirm({
      title: `Télécharger « ${pack.name} » ?`,
      body: `Taille : ${fmtBytes(total)}. Téléchargé une seule fois (jsDelivr, Hugging Face ou Google), puis gardé dans ce navigateur. Vos fichiers ne quittent jamais votre appareil : le calcul est fait ici.`,
      ok: 'Télécharger',
    });
    if (!ok) throw abortError();
    let got = 0;
    for (const file of missing) {
      if (signal?.aborted) throw abortError();
      // Délai maximal sans données : un téléchargement bloqué échoue au lieu d'attendre sans fin.
      const ctl = new AbortController(), stop = () => ctl.abort();
      signal?.addEventListener('abort', stop, { once: true });
      let stalled = false, timer;
      const arm = () => { clearTimeout(timer); timer = setTimeout(() => { stalled = true; ctl.abort(); }, STALL_MS); };
      const parts = [];
      try {
        arm();
        const res = await fetch(file.url, { signal: ctl.signal, credentials: 'omit' });
        if (!res.ok || !res.body) throw new Error(`Téléchargement impossible (${res.status}) : ${file.name}.`);
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          arm();
          parts.push(value);
          got += value.length;
          onProgress?.(Math.min(1, got / total));
        }
      } catch (err) {
        if (stalled) throw new Error(`Téléchargement bloqué : aucune donnée reçue depuis ${STALL_MS / 1000} s (${file.name}). Vérifiez la connexion, puis relancez.`);
        throw err;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', stop);
      }
      const buf = await new Blob(parts).arrayBuffer();
      if (buf.byteLength !== file.size || (await sha256(buf)) !== file.sha256) throw new Error(`Fichier altéré ou inattendu : ${file.name} (empreinte SHA-256 différente).`);
      await cache.put(file.url, new Response(buf, { headers: { 'content-type': 'application/octet-stream' } }));
    }
  }
  const out = {};
  for (const file of pack.files) {
    const hit = await cache.match(file.url);
    if (!hit) throw new Error(`Fichier absent du cache : ${file.name}.`);
    out[file.name] = await hit.arrayBuffer();
  }
  return out;
}
