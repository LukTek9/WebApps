/**
 * registry.js — Registre des extensions (cœur + modules). Contrat détaillé : ../README.md
 *
 * Chaque module reçoit une API « scopée » : les ids qu'il déclare sont préfixés par l'id du module
 * (`base-adjust` + `adjust` → `base-adjust.adjust`), ce qui évite toute collision entre modules.
 */

const KINDS = ['effects', 'audioEffects', 'generators', 'transitions', 'blends', 'panels', 'commands', 'models', 'masks'];
const ZONES = ['left', 'center', 'right', 'bottom'];
const PARAM_TYPES = ['range', 'checkbox', 'color', 'select', 'text'];

const NAME = /^[a-z][a-zA-Z0-9]*$/;

/** Extensions d'un effet vidéo : textures, images voisines, débordement (README, « Extensions du moteur »). */
function checkEffect(d, id) {
  if (d.frames !== undefined) {
    const ks = Array.isArray(d.frames) ? d.frames : d.frames?.offsets;
    if (!Array.isArray(ks) || !ks.length || ks.some((k) => !Number.isInteger(k) || k === 0 || Math.abs(k) > 8)) throw new Error(`${id} : frames attend des décalages entiers non nuls (−8 à 8).`);
    if (!Array.isArray(d.frames) && d.frames.unit && !['timeline', 'source'].includes(d.frames.unit)) throw new Error(`${id} : frames.unit = timeline ou source.`);
  }
  if (d.canvas !== undefined && !['layer', 'project'].includes(d.canvas)) throw new Error(`${id} : canvas = layer ou project.`);
  for (const [k, t] of Object.entries(d.textures || {})) {
    if (!NAME.test(k)) throw new Error(`${id} : nom de texture invalide « ${k} » (lettres et chiffres).`);
    if (!['2d', '3d'].includes(t?.type || '2d')) throw new Error(`${id} : texture « ${k} » de type inconnu (2d ou 3d).`);
  }
}

function checkParams(params, where) {
  for (const p of params || []) {
    if (!p.key || !/^[a-z][a-zA-Z0-9]*$/.test(p.key)) throw new Error(`${where} : clé de paramètre invalide « ${p.key} » (lettres et chiffres).`);
    if (!PARAM_TYPES.includes(p.type)) throw new Error(`${where} : type de paramètre « ${p.type} » inconnu.`);
    if (p.default === undefined) throw new Error(`${where} : paramètre « ${p.key} » sans valeur par défaut.`);
  }
}

export class Registry {
  constructor() {
    for (const k of KINDS) this[k] = new Map();
    this.shortcuts = [];   // { keys, command, label }
    this.menus = [];       // { menu, label, command, order }
    this.schemas = new Map(); // moduleId → { version, defaults, migrate }
    this.modules = [];     // { id, name, version, error? }
    this.setups = [];      // fonctions (editor) => cleanup, appelées au montage de l'éditeur
    this.clipDecorations = [];  // { id, render(clip, el, editor, track) → cleanup? } : timeline
    this.timelineOverlays = []; // { id, mount(layer, ctx) → cleanup?, pointerdown?(e, hit, ctx) → true si consommé }
    this.previewOverlays = [];  // { id, mount(layer, ctx) → cleanup? } : au-dessus de l'aperçu
    this.audioWorklets = [];    // URL de modules AudioWorklet chargés avant tout mixage
    this.listeners = new Set(); // (kind, id) → void : déclaration après le montage (LUT importée…)
  }

  /** API d'un module : toutes les déclarations passent par ici. */
  api(moduleId) {
    const full = (id) => (String(id).includes('.') ? id : `${moduleId}.${id}`);
    const add = (kind, def, extra) => {
      if (!def || !def.id) throw new Error(`${moduleId} : ${kind} sans id.`);
      const id = full(def.id);
      if (this[kind].has(id)) throw new Error(`${moduleId} : « ${id} » déjà déclaré.`);
      checkParams(def.params, id);
      extra?.(def, id);
      this[kind].set(id, { ...def, id, module: moduleId });
      this.changed(kind, id);
      return id;
    };
    return {
      moduleId,
      /** Effet vidéo : { id, name, category?, params, shader (string | string[] multi-passes), textures? }. */
      effect: (def) => add('effects', def, (d, id) => {
        if (!d.shader) throw new Error(`${id} : shader GLSL manquant.`);
        checkEffect(d, id);
      }),
      /** Effet audio : { id, name, params, create(ctx, values) → { input, output, set(values) } }. */
      audioEffect: (def) => add('audioEffects', def, (d, id) => { if (typeof d.create !== 'function') throw new Error(`${id} : create() manquant.`); }),
      /** Générateur (titre, mire…) : { id, name, params, duration?, draw(ctx2d, { params, time, width, height }) }. */
      generator: (def) => add('generators', def, (d, id) => { if (typeof d.draw !== 'function') throw new Error(`${id} : draw() manquant.`); }),
      /** Transition d'entrée/sortie : { id, name, duration?, params?, glsl: 'vec4 transition(vec4 under, vec4 over, float p, vec2 uv)' }. */
      transition: (def) => add('transitions', def, (d, id) => { if (!d.glsl) throw new Error(`${id} : glsl manquant.`); }),
      /** Mode de fusion : { id, name, glsl: 'vec3 blend(vec3 src, vec3 dst)' }. */
      blend: (def) => add('blends', def, (d, id) => { if (!d.glsl) throw new Error(`${id} : glsl manquant.`); }),
      /** Panneau : { id, title, icon?, zone: left|center|right|bottom, mount(el, editor) → cleanup? }. */
      panel: (def) => add('panels', def, (d, id) => {
        if (!ZONES.includes(d.zone)) throw new Error(`${id} : zone « ${d.zone} » invalide (${ZONES.join(', ')}).`);
        if (typeof d.mount !== 'function') throw new Error(`${id} : mount() manquant.`);
      }),
      /** Commande annulable ou non : { id, label, run(editor, args), enabled?(editor) }. */
      command: (def) => add('commands', def, (d, id) => { if (typeof d.run !== 'function') throw new Error(`${id} : run() manquant.`); }),
      /** Raccourci : { keys: 'Ctrl+Shift+K' | 'K' | 'Alt+ArrowLeft', command, label? }. */
      shortcut: (def) => { this.shortcuts.push({ ...def, command: full(def.command), module: moduleId }); },
      /** Entrée de menu : { menu: 'Fichier'|'Édition'|'Lecture'|'Timeline'|'Effets'|'Affichage'|autre, label, command, order? }. */
      menu: (def) => { this.menus.push({ order: 100, ...def, command: full(def.command), module: moduleId }); },
      /** Modèle IA téléchargé à la demande : { id, name, url, size (octets) }. Voir editor.models.ensure(id). */
      model: (def) => add('models', def, (d, id) => { if (!d.url || !(d.size > 0)) throw new Error(`${id} : url et size requis.`); }),
      /** Données projet du module (project.ext[moduleId]) : { version, defaults() , migrate?(data, fromVersion) }. */
      schema: (def) => { this.schemas.set(moduleId, def); },
      /**
       * Masque (clip.masks[] ou fx.masks[]) : { id, name, params, glsl: 'float mask(vec2 uv)', textures? } ;
       * uv : repère GL du calque (origine en bas à gauche), 1 = visible.
       */
      mask: (def) => add('masks', def, (d, id) => { if (!d.glsl) throw new Error(`${id} : glsl manquant.`); checkEffect(d, id); }),
      /** Décoration de clip dans la timeline : { id, render(clip, el, editor, track) → cleanup? } (à chaque rendu). */
      clipDecoration: (def) => { this.clipDecorations.push({ ...def, id: full(def.id), module: moduleId }); this.changed('clipDecorations', full(def.id)); },
      /** Calque sur la timeline : { id, mount(layer, ctx) → cleanup?, pointerdown?(e, hit, ctx) → true si consommé }. */
      timelineOverlay: (def) => { this.timelineOverlays.push({ ...def, id: full(def.id), module: moduleId }); this.changed('timelineOverlays', full(def.id)); },
      /** Calque sur l'aperçu (poignées, points, coins) : { id, mount(layer, ctx) → cleanup? }. */
      previewOverlay: (def) => { this.previewOverlays.push({ ...def, id: full(def.id), module: moduleId }); this.changed('previewOverlays', full(def.id)); },
      /** Module AudioWorklet (URL absolue) chargé dans chaque contexte audio avant le mixage. */
      audioWorklet: (url) => { const u = String(url); if (!this.audioWorklets.includes(u)) this.audioWorklets.push(u); },
      /** Code lancé au montage de l'éditeur (écouteurs…) : (editor) => cleanup?. */
      onMount: (fn) => { this.setups.push(fn); },
    };
  }

  /** Prévient les abonnés (éditeur → événement 'registry') d'une déclaration. */
  changed(kind, id) { for (const fn of this.listeners) { try { fn(kind, id); } catch (err) { console.error('[montage] registre', err); } } }

  /** Charge un module ({ id, name, version, setup(api) }) ; une erreur n'empêche pas les autres de se charger. */
  install(mod) {
    if (!mod?.id || typeof mod.setup !== 'function') throw new Error('Module invalide : { id, setup(api) } attendu.');
    if (this.modules.some((m) => m.id === mod.id)) throw new Error(`Module « ${mod.id} » chargé deux fois.`);
    mod.setup(this.api(mod.id));
    this.modules.push({ id: mod.id, name: mod.name || mod.id, version: mod.version || 1 });
  }

  /** Applique schémas et migrations des modules aux données projet (project.ext). */
  migrateProject(project) {
    for (const [id, s] of this.schemas) {
      const cur = project.ext[id];
      if (!cur) project.ext[id] = { v: s.version, ...(s.defaults?.() || {}) };
      else if ((cur.v || 0) < s.version) project.ext[id] = { ...(s.migrate ? s.migrate(cur, cur.v || 0) : cur), v: s.version };
    }
    return project;
  }

  /** Valeurs par défaut des paramètres d'une définition. */
  static defaults(def) {
    return Object.fromEntries((def?.params || []).map((p) => [p.key, p.default]));
  }
}
