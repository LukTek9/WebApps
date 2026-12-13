/**
 * engines.js — Vrais moteurs des cinq fonctions IA : chaque moteur vit dans son Worker (worker.js).
 * Annuler une tâche termine le Worker (arrêt immédiat du calcul) ; il est recréé à la prochaine utilisation
 * à partir du cache (aucune nouvelle confirmation).
 */
import { abortError } from '../../core/util.js';
import { PACKS, packSize, ensurePack } from './assets.js';

/** Script du Worker lu une fois puis servi en blob: : un Worker recréé (après annulation) ne touche pas le réseau. */
let workerUrl = null;
const workerScript = () => (workerUrl ||= fetch(new URL('./worker.js', import.meta.url))
  .then((r) => { if (!r.ok) throw new Error(`worker.js : ${r.status}`); return r.blob(); })
  .then((b) => URL.createObjectURL(new Blob([b], { type: 'text/javascript' })))
  .catch((err) => { workerUrl = null; throw err; }));

class WorkerEngine {
  constructor(editor, kind, pack) {
    Object.assign(this, { editor, kind, pack, worker: null, ready: null, seq: 0, pending: new Map(), files: null });
  }

  kill(err = abortError()) {
    this.worker?.terminate();
    this.worker = null;
    this.ready = null;
    for (const p of this.pending.values()) p.ko(err);
    this.pending.clear();
  }

  #rpc(msg, transfer, { signal, onProgress } = {}) {
    if (signal?.aborted) return Promise.reject(abortError());
    const id = ++this.seq;
    return new Promise((ok, ko) => {
      const onAbort = () => this.kill();
      signal?.addEventListener('abort', onAbort, { once: true });
      const done = (fn) => (v) => { signal?.removeEventListener('abort', onAbort); this.pending.delete(id); fn(v); };
      this.pending.set(id, { ok: done(ok), ko: done(ko), onProgress });
      this.worker.postMessage({ id, ...msg }, transfer);
    });
  }

  async start(signal) {
    if (!this.ready) {
      this.ready = (async () => {
        const files = this.files || await ensurePack(this.editor, this.pack, { signal }); // déjà en cache : pas de confirmation
        this.files = null;
        const w = new Worker(await workerScript(), { type: 'module', name: `ia-${this.kind}` });
        this.worker = w;
        w.onmessage = ({ data }) => {
          const p = this.pending.get(data.id);
          if (!p) return;
          if ('progress' in data) p.onProgress?.(data.progress);
          else if (data.error) p.ko(new Error(data.error));
          else p.ok(data.result);
        };
        w.onerror = (e) => { e.preventDefault?.(); this.kill(new Error(`Le moteur ${this.pack.name} n’a pas pu démarrer${e.message ? ` : ${e.message}` : ''}.`)); };
        await this.#rpc({ op: 'init', kind: this.kind, files, pack: { repo: this.pack.repo, rev: this.pack.rev } }, Object.values(files), { signal });
      })();
    }
    try { await this.ready; } catch (err) { this.kill(err); throw err; }
  }

  async call(op, args, { signal, onProgress } = {}) {
    await this.start(signal);
    return this.#rpc({ op, args }, [], { signal, onProgress });
  }
}

/** Rééchantillonne un signal mono (OfflineAudioContext, qualité du navigateur). */
async function resample(x, from, to) {
  if (from === to) return x;
  const ctx = new OfflineAudioContext(1, Math.max(1, Math.round((x.length * to) / from)), to);
  const buf = ctx.createBuffer(1, x.length, from);
  buf.copyToChannel(x, 0);
  const src = ctx.createBufferSource();
  src.buffer = buf;
  src.connect(ctx.destination);
  src.start();
  return (await ctx.startRendering()).getChannelData(0);
}

const model = (pack) => ({ id: pack.id, name: pack.name, url: pack.files.at(-1).url, size: packSize(pack) });
/** create() démarre le Worker tout de suite : les erreurs de chargement apparaissent à l'étape « Chargement du modèle ». */
const backend = (pack, kind, make) => ({ model: model(pack), pack, create: async (files, ctx) => { const e = new WorkerEngine(ctx.editor, kind, pack); e.files = files; await e.start(ctx.signal); return make(e); } });
const whisper = (pack) => backend(pack, 'whisper', (e) => ({ transcribe: (pcm, { language, onProgress, signal }) => e.call('transcribe', [pcm, { language }], { onProgress, signal }), kill: () => e.kill() }));
const swin2sr = (pack) => backend(pack, 'swin2sr', (e) => ({ scale: 2, upscale: (img, { signal, onProgress } = {}) => e.call('upscale', [img], { signal, onProgress }), kill: () => e.kill() }));

/** Variantes au choix dans le panneau : qualité (par défaut, machine de montage puissante), équilibrée, rapide. */
export const WHISPER = { quality: whisper(PACKS['whisper-small']), balanced: whisper(PACKS['whisper-base']), fast: whisper(PACKS['whisper-tiny']) };
export const UPSCALE = { quality: swin2sr(PACKS['swin2sr-classical-x2']), fast: swin2sr(PACKS['swin2sr-x2']) };

export const BACKENDS = {
  segment: backend(PACKS['selfie-segmenter'], 'segment', (e) => ({ segment: (img, { signal } = {}) => e.call('segment', [img], { signal }), kill: () => e.kill() })),
  detect: backend(PACKS['face-person'], 'detect', (e) => ({ detect: (img, { signal } = {}) => e.call('detect', [img], { signal }), kill: () => e.kill() })),
  denoise: backend(PACKS.rnnoise, 'rnnoise', (e) => ({
    async denoise(x, sampleRate, { onProgress, signal } = {}) {
      const at48 = await resample(x, sampleRate, 48000); // RNNoise ne travaille qu'à 48 kHz
      const out = await e.call('denoise', [at48], { onProgress, signal });
      const back = await resample(out, 48000, sampleRate);
      return back.length === x.length ? back : Float32Array.from({ length: x.length }, (_, i) => back[i] || 0);
    },
    kill: () => e.kill(),
  })),
};

/** Branche les vrais moteurs sur le runtime, aux variantes choisies ('quality' | 'balanced' | 'fast'). */
export function installEngines(rt, { stt = 'quality', upscale = 'quality' } = {}) {
  for (const [fn, b] of Object.entries(BACKENDS)) rt.register(fn, b);
  rt.register('transcribe', WHISPER[stt] || WHISPER.quality);
  rt.register('upscale', UPSCALE[upscale] || UPSCALE.quality);
}
