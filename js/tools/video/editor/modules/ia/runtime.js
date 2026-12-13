/**
 * runtime.js — Couche d'abstraction IA du module « ia » : fonctions, moteurs (backends), tâches.
 *
 * Une FONCTION (transcribe, segment, detect, denoise, upscale) s'appuie sur un BACKEND :
 *   { model: { id, name, url, size, ... }, create(bytes, { signal }) → engine }
 * Le modèle est déclaré au registre (api model) puis obtenu par editor.models.ensure : confirmation
 * explicite (nom + taille) avant CHAQUE téléchargement, mise en cache dans le navigateur ensuite.
 * Un backend peut aussi porter `pack` (plusieurs fichiers vérifiés par SHA-256, voir assets.js) : ses
 * fichiers sont alors obtenus par ensurePack (même confirmation, même cache, téléchargement annulable).
 * Les vrais moteurs (engines.js) sont branchés au démarrage ; une fonction sans backend reste « indisponible ».
 *
 * Interfaces des moteurs (coordonnées normalisées 0..1, origine en haut à gauche) :
 *   transcribe : transcribe(pcm16k: Float32Array, { language, onProgress, signal }) → [{ start, end, text }] (secondes)
 *   segment    : segment(frame: ImageData) → { width, height, mask: Uint8Array } (255 = sujet)
 *   detect     : detect(frame: ImageData) → [{ x, y, w, h, score, label: 'face' | 'person' }]
 *   denoise    : denoise(samples: Float32Array, sampleRate, { onProgress, signal }) → Float32Array (même longueur)
 *   upscale    : { scale }, upscale(frame: ImageData, { signal }) → ImageData
 */
import { abortError, isAbort } from '../../core/util.js';
import { ensurePack } from './assets.js';

export const FUNCTIONS = {
  transcribe: { name: 'Sous-titres automatiques' },
  segment: { name: 'Détourage du sujet' },
  detect: { name: 'Recadrage intelligent' },
  denoise: { name: 'Débruitage de la voix' },
  upscale: { name: 'Amélioration de la résolution' },
  scenes: { name: 'Détection de scènes', local: true }, // calcul local : aucun modèle
};

export class IaRuntime {
  constructor(editor) {
    this.editor = editor;
    this.backends = new Map(); // fonction → { model, create }
    this.engines = new Map();  // fonction → moteur déjà créé
    this.job = null;           // tâche en cours { fn, label, progress, phase, state, controller }
  }

  /** Branche un backend pour une fonction (déclare aussi son modèle au registre). */
  register(fn, backend) {
    if (!FUNCTIONS[fn] || FUNCTIONS[fn].local) throw new Error(`Fonction IA inconnue : ${fn}`);
    if (typeof backend?.create !== 'function' || !backend.model?.id) throw new Error('Backend invalide : { model, create } attendu.');
    this.backends.set(fn, backend);
    // L'ancien moteur est arrêté (son Worker et sa mémoire libérés), pas seulement oublié.
    this.engines.get(fn)?.kill?.();
    this.engines.delete(fn);
    const reg = this.editor.registry;
    if (!reg.models.has(`ia.${backend.model.id}`)) reg.api('ia').model(backend.model);
    this.editor.emit('ia-backends', fn);
  }

  /** « local » (sans modèle), « ready » (backend branché) ou « missing » (rien de branché). */
  status(fn) {
    if (FUNCTIONS[fn]?.local) return 'local';
    return this.backends.has(fn) ? 'ready' : 'missing';
  }

  modelOf(fn) {
    const b = this.backends.get(fn);
    return b ? this.editor.registry.models.get(`ia.${b.model.id}`) : null;
  }

  /** Moteur de la fonction : confirme + télécharge le modèle si besoin, puis crée le moteur (une fois). */
  async engine(fn, job) {
    const b = this.backends.get(fn);
    if (!b) throw new Error(`« ${FUNCTIONS[fn]?.name || fn} » n’est pas encore disponible : le modèle n’est pas activé dans cette version.`);
    if (this.engines.has(fn)) return this.engines.get(fn);
    job?.phase('Téléchargement du modèle');
    let bytes;
    if (b.pack) {
      // Paquet de plusieurs fichiers vérifiés (SHA-256), téléchargement annulable (assets.js).
      bytes = await ensurePack(this.editor, b.pack, { signal: job?.signal, onProgress: job?.progress });
    } else {
      const off = this.editor.on('model-progress', (e) => { if (e.id === `ia.${b.model.id}`) job?.progress(e.progress); });
      try { bytes = await this.editor.models.ensure(`ia.${b.model.id}`); } finally { off(); }
    }
    job?.throwIfCancelled();
    job?.phase('Chargement du modèle');
    const engine = await b.create(bytes, { signal: job?.signal, editor: this.editor });
    this.engines.set(fn, engine);
    return engine;
  }

  /**
   * Lance une tâche (une seule à la fois). fn(job) → résultat.
   * job : { signal, progress(0..1), phase(texte), throwIfCancelled() }. Événement « ia-job » à chaque changement.
   * Un refus de téléchargement ou une annulation ne sont pas des erreurs (renvoie undefined).
   */
  async run(fn, label, work) {
    if (this.job) throw new Error('Une tâche IA est déjà en cours.');
    const controller = new AbortController();
    const state = { fn, label, progress: 0, phase: 'Préparation', state: 'running', controller };
    const emit = () => this.editor.emit('ia-job', { ...state });
    const job = {
      signal: controller.signal,
      progress: (p) => { state.progress = Math.max(0, Math.min(1, p)); emit(); },
      phase: (t) => { state.phase = t; state.progress = 0; emit(); },
      throwIfCancelled: () => { if (controller.signal.aborted) throw abortError(); },
    };
    this.job = state;
    emit();
    try {
      const result = await work(job);
      job.throwIfCancelled();
      state.state = 'done';
      state.progress = 1;
      return result;
    } catch (err) {
      if (isAbort(err)) { state.state = 'cancelled'; return undefined; }
      state.state = 'error';
      state.error = err.message || String(err);
      this.editor.ui.toast(`${FUNCTIONS[fn]?.name || fn} : ${state.error}`, 'error');
      return undefined;
    } finally {
      this.job = null;
      emit();
    }
  }

  cancel() { this.job?.controller.abort(); }
}
