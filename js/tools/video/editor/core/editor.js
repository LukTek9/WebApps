/**
 * editor.js — État central de l'éditeur : projet, historique, sélection, tête de lecture, médias chargés,
 * lecture, sauvegarde automatique. C'est l'objet `editor` que reçoivent les panneaux et commandes des modules.
 *
 * Événements (editor.on) : change, selection, time, media, play, perf, history, saved.
 */
import { Emitter, uid, clamp, debounce, isAbort } from './util.js';
import { History } from './history.js';
import { Registry } from './registry.js';
import {
  createProject, normalizeProject, findClip, findMedia, clipEnd, clearRange, makeClip, timelineDuration, snapFrame,
} from './project.js';
import { openMedia, openProxy, thumbnail, peaks } from '../engine/media.js';
import { AudioPlayer } from '../engine/audio.js';
import { Player, measureScreenHz } from '../engine/player.js';
import * as store from '../storage/persist.js';

export class Editor extends Emitter {
  constructor(registry) {
    super();
    this.registry = registry;
    this.project = createProject();
    this.history = new History();
    this.selection = new Set();
    this.time = 0;
    this.pool = new Map();        // mediaId → { file, info, video, image, audio, thumb, peaks }
    this.missing = new Set();     // médias introuvables (à relier)
    this.conversions = new Map(); // mediaId → conversion en arrière-plan (voir convert)
    this.audio = new AudioPlayer(this);
    this.player = new Player(this);
    this.compositor = null;       // aperçu (fourni par le panneau Aperçu)
    this.previewScale = 1;
    this.view = { pps: 60, tool: 'select', snap: true, ripple: false, compare: null }; // affichage (hors projet) ; compare : { position }
    this.ui = { toast: (m) => console.info(m), confirm: async () => true }; // remplacés par l'interface
    this.saveState = 'saved';
    this.autosave = debounce(() => this.save(), 600);
    measureScreenHz().then((hz) => { this.screenHz = hz; });
    // Déclaration tardive d'un module (LUT importée…) : panneaux et inspecteur se mettent à jour.
    this.onRegistry = (kind, id) => this.emit('registry', { kind, id });
    registry.listeners?.add(this.onRegistry);
    this.models = { ensure: (id, opts) => import('./models.js').then((m) => m.ensureModel(this, id, opts)) };
  }

  /* ---------- Projet et historique ---------- */

  #changed(reason) {
    this.project.updatedAt = Date.now();
    this.emit('change', { reason });
    this.emit('history');
    if (!this.player.playing) this.player.requestRender();
    this.saveState = 'pending';
    this.emit('saved', this.saveState);
    this.autosave();
  }

  /** Modification annulable : fn(project) modifie le projet ; une entrée d'historique « label ». */
  mutate(label, fn) {
    if (this.txn) { fn(this.project); this.#changed(label); return; }
    const before = JSON.stringify(this.project);
    const result = fn(this.project);
    if (this.history.record(label, before, JSON.stringify(this.project))) this.#changed(label);
    return result;
  }

  /** Geste continu (glisser, curseur) : begin() → modifications + touch() → commit(label) ou cancel(). */
  begin() { if (!this.txn) this.txn = JSON.stringify(this.project); }
  touch() { this.emit('change', { reason: 'live' }); if (!this.player.playing) this.player.requestRender(); }
  commit(label) {
    if (!this.txn) return;
    const before = this.txn;
    this.txn = null;
    if (this.history.record(label, before, JSON.stringify(this.project))) this.#changed(label);
    else this.emit('change', { reason: 'commit' });
  }
  cancel() {
    if (!this.txn) return;
    this.project = JSON.parse(this.txn);
    this.txn = null;
    this.emit('change', { reason: 'cancel' });
    this.player.requestRender();
  }

  #restore(json) {
    this.project = JSON.parse(json);
    const ids = new Set(this.project.clips.map((c) => c.id));
    for (const id of [...this.selection]) if (!ids.has(id)) this.selection.delete(id);
    this.emit('selection');
    this.#changed('history');
  }
  undo() { const e = this.history.undo(); if (e) { this.#restore(e.before); this.ui.toast(`Annulé : ${e.label}`); } }
  redo() { const e = this.history.redo(); if (e) { this.#restore(e.after); this.ui.toast(`Rétabli : ${e.label}`); } }

  /** Exécute une commande enregistrée (cœur ou module). */
  exec(id, args) {
    const cmd = this.registry.commands.get(id);
    if (!cmd) { console.warn(`[montage] commande inconnue : ${id}`); return; }
    if (cmd.enabled && !cmd.enabled(this)) return;
    try {
      const r = cmd.run(this, args);
      if (r?.catch) r.catch((err) => { if (!isAbort(err)) this.ui.toast(err.message || String(err), 'error'); });
      return r;
    } catch (err) {
      this.ui.toast(err.message || String(err), 'error');
    }
  }

  /* ---------- Sélection et temps ---------- */

  /** mode : 'set' | 'add' | 'toggle'. Les clips liés (vidéo + son) suivent sauf linked: false. */
  select(ids, mode = 'set', { linked = true } = {}) {
    if (mode === 'set') this.selection.clear();
    const all = new Set(ids);
    if (linked) for (const id of ids) {
      const c = findClip(this.project, id);
      if (c?.link) for (const o of this.project.clips) if (o.link === c.link) all.add(o.id);
    }
    for (const id of all) {
      if (mode === 'toggle' && this.selection.has(id)) this.selection.delete(id);
      else this.selection.add(id);
    }
    this.emit('selection');
  }
  selectedClips() { return this.project.clips.filter((c) => this.selection.has(c.id)); }

  get duration() { return timelineDuration(this.project); }

  setTime(t, { fromPlayer = false } = {}) {
    this.time = Math.max(0, t);
    this.emit('time', { fromPlayer });
  }
  /** Déplace la tête de lecture (calée sur l'image) et rafraîchit l'aperçu. */
  seek(t) {
    const wasPlaying = this.player.playing ? this.player.rate : 0;
    if (wasPlaying) this.player.stop(false);
    this.setTime(clamp(snapFrame(this.project, t), 0, Math.max(this.duration, 0)));
    if (wasPlaying) this.player.play(wasPlaying);
    else this.player.requestRender();
  }
  step(frames) { this.seek(this.time + frames / this.project.settings.fps); }

  /** Rendu de l'aperçu (appelé par le lecteur). */
  async renderPreview(t) {
    if (!this.compositor) return;
    await this.compositor.render(this.project, t, this.previewScale, { compare: this.view.compare });
    this.emit('rendered', t);
  }

  /* ---------- Médias ---------- */

  async #load(meta, file) {
    // H.265 non décodé ici : copie déjà stockée, sinon accord pour le décodeur puis conversion en arrière-plan.
    const hevcProxy = async () => {
      const m = await import('../engine/hevc/index.js');
      const saved = await m.storedProxy(meta.id);
      if (saved) return saved;
      await m.loadDecoder(this.ui.confirm);
      return null;
    };
    const src = await openMedia(file, this.project.settings.sampleRate, { hevcProxy });
    const entry = { file, ...src, thumb: '', peaks: src.audio ? peaks(src.audio) : null };
    this.pool.set(meta.id, entry);
    this.missing.delete(meta.id);
    entry.thumb = await thumbnail(src).catch(() => '');
    this.emit('media');
    if (entry.hevc && !entry.video) this.convert(meta.id);
    return entry;
  }

  /**
   * Copie légère d'un média H.265 en arrière-plan (file d'attente, voir engine/hevc/) : le montage continue ;
   * ses clips restent posables, sans image d'aperçu (son et export depuis l'original) jusqu'à la fin.
   * Annulation : média gardé sans copie (« Convertir » le relance). Renvoie une promesse (true si prête).
   */
  async convert(id) {
    const entry = this.pool.get(id);
    if (!entry?.hevc || entry.video) return false;
    const m = await import('../engine/hevc/index.js');
    try {
      const blob = await m.queueProxy(this, id, entry.hevc.file, entry.hevc.track);
      const video = await openProxy(blob);
      if (this.pool.get(id) !== entry) { video.close(); return false; } // projet rouvert entre-temps
      entry.video = video;
      entry.thumb = await thumbnail(entry).catch(() => '');
      this.emit('media');
      this.player.requestRender();
      return true;
    } catch (err) {
      if (!isAbort(err) && this.pool.get(id) === entry) this.ui.toast(`${entry.hevc.file.name} : ${err.message || err}`, 'error');
      this.emit('media');
      return false;
    }
  }

  /** Arrête toutes les conversions (Workers terminés) et oublie leur état. */
  #stopConversions() {
    for (const c of this.conversions.values()) c.cancel();
    this.conversions.clear();
  }

  /** Importe des fichiers : analyse, copie locale, ajout au projet. Renvoie les ids des médias. */
  async importFiles(files) {
    const ids = [];
    for (const file of files) {
      const id = uid('med');
      const meta = { id, name: file.name, mime: file.type, size: file.size, lastModified: file.lastModified };
      try {
        const entry = await this.#load(meta, file);
        Object.assign(meta, entry.info);
        this.mutate(`Importer ${file.name}`, (p) => p.media.push(meta));
        ids.push(id);
        await store.storeMedia(id, file).catch((err) => this.ui.toast(err.message, 'error'));
      } catch (err) {
        this.pool.delete(id);
        this.ui.toast(`${file.name} : ${isAbort(err) ? 'import annulé.' : err.message || err}`, 'error');
      }
    }
    return ids;
  }

  /** Relie un média manquant à un fichier choisi par l'utilisateur. */
  async relink(mediaId, file) {
    const meta = findMedia(this.project, mediaId);
    if (!meta) return;
    await this.#load(meta, file);
    await store.storeMedia(mediaId, file);
    this.player.requestRender();
  }

  /** Ajoute un média à la timeline à t (vidéo sur une piste vidéo, son sur une piste audio, liés). */
  addMediaToTimeline(mediaId, t = this.time, { videoTrack, audioTrack } = {}) {
    const meta = findMedia(this.project, mediaId);
    if (!meta) return [];
    const ids = [];
    this.mutate(`Ajouter ${meta.name}`, (p) => {
      const link = meta.hasVideo && meta.hasAudio ? uid('lnk') : null;
      const dur = meta.duration;
      const place = (kind, trackId) => {
        const tr = p.tracks.find((x) => x.id === trackId) || p.tracks.find((x) => x.kind === kind);
        if (!tr) return;
        const c = makeClip(tr.id, t, { mediaId, name: meta.name, in: 0, out: dur, link });
        clearRange(p, tr.id, t, t + dur);
        p.clips.push(c);
        ids.push(c.id);
      };
      if (meta.hasVideo) place('video', videoTrack);
      if (meta.hasAudio) place('audio', audioTrack);
    });
    this.select(ids);
    return ids;
  }

  /** Ajoute un clip générateur (titre…) au-dessus des autres, à la tête de lecture. */
  addGenerator(type, t = this.time) {
    const def = this.registry.generators.get(type);
    if (!def) return null;
    let id = null;
    this.mutate(`Ajouter ${def.name}`, (p) => {
      const dur = def.duration || 5;
      const videoTracks = p.tracks.filter((x) => x.kind === 'video');
      let tr = [...videoTracks].reverse().find((x) => !p.clips.some((c) => c.trackId === x.id && c.start < t + dur && clipEnd(c) > t));
      if (!tr) { tr = { id: uid('trk'), kind: 'video', name: `V${videoTracks.length + 1}`, muted: false, hidden: false, locked: false }; p.tracks.splice(p.tracks.indexOf(videoTracks.at(-1)) + 1, 0, tr); }
      const c = makeClip(tr.id, t, { name: def.name, in: 0, out: dur, generator: { type, params: Registry.defaults(def), keyframes: {} } });
      p.clips.push(c);
      id = c.id;
    });
    this.select([id]);
    return id;
  }

  /* ---------- Sauvegarde ---------- */

  async save() {
    this.saveState = 'saving';
    this.emit('saved', this.saveState);
    try {
      await store.saveProject(this.project);
      this.saveState = 'saved';
    } catch (err) {
      this.saveState = 'error';
      console.error('[montage] sauvegarde', err);
    }
    this.emit('saved', this.saveState);
  }

  /** Charge un projet (objet déjà normalisé) et ses médias depuis le stockage local. */
  async open(project, { resetHistory = true } = {}) {
    this.player.stop(false);
    this.#stopConversions();
    for (const e of this.pool.values()) e.video?.close();
    this.pool.clear();
    this.missing.clear();
    this.project = this.registry.migrateProject(normalizeProject(project));
    if (resetHistory) this.history.clear();
    this.selection.clear();
    this.time = 0;
    this.emit('change', { reason: 'open' });
    this.emit('selection');
    this.emit('history');
    await Promise.all(this.project.media.map(async (m) => {
      const file = await store.readMedia(m).catch(() => null);
      if (!file) { this.missing.add(m.id); return; }
      await this.#load(m, file).catch(() => this.missing.add(m.id));
    }));
    this.emit('media');
    this.emit('time', {});
    this.player.requestRender();
  }

  /** Reprise au chargement : projet courant d'IndexedDB, sinon projet vide. */
  async restore() {
    const saved = await store.loadProject().catch(() => null);
    if (saved) {
      try { await this.open(saved); return true; } catch (err) { console.warn('[montage] reprise impossible', err); }
    }
    this.project = this.registry.migrateProject(this.project);
    return false;
  }

  async newProject() {
    await this.open(createProject());
    await this.save();
    store.pruneMedia([]).catch(() => {});
  }

  destroy() {
    this.registry.listeners?.delete(this.onRegistry);
    this.autosave.flush();
    this.player.stop(false);
    this.audio.close();
    this.#stopConversions();
    for (const e of this.pool.values()) e.video?.close();
    this.pool.clear();
    this.compositor?.dispose();
  }
}
