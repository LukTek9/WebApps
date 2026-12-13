/**
 * compositor.js — Rendu WebGL2 temps réel de la timeline à un instant donné.
 *
 * Pour chaque piste vidéo (V1 en bas → Vn en haut), le clip actif passe par :
 *   1. « ajustement » : la source (VideoFrame, image, canvas de générateur) est mise à l'échelle du projet
 *      en conservant ses proportions → calque ;
 *   2. ses effets empilés (shaders des modules, multi-passes possibles), dans l'ordre ;
 *   3. la composition : transformation (position, échelle, rotation, opacité), mode de fusion,
 *      transition d'entrée/sortie, sur l'accumulateur.
 * Convention : textures en repère GL (origine en bas à gauche) après l'étape 1.
 */
import { clipAt, mediaTime, paramValues, clipDuration, clipEnd } from '../core/project.js';
import { clamp } from '../core/util.js';

const VS = `#version 300 es
in vec2 a_pos; out vec2 v_uv;
void main() { v_uv = a_pos * 0.5 + 0.5; gl_Position = vec4(a_pos, 0.0, 1.0); }`;

const HEAD = `#version 300 es
precision highp float;
in vec2 v_uv; out vec4 outColor;
`;

const FIT_FS = `${HEAD}uniform sampler2D u_src;
void main() { outColor = texture(u_src, vec2(v_uv.x, 1.0 - v_uv.y)); }`;

const COPY_FS = `${HEAD}uniform sampler2D u_src;
void main() { outColor = vec4(texture(u_src, v_uv).rgb, 1.0); }`;

/** Place un calque w×h (u_size) au décalage entier u_off dans un cadre plus grand ; transparent autour. */
const EXPAND_FS = `${HEAD}uniform sampler2D u_src; uniform vec2 u_off; uniform vec2 u_size;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy) - ivec2(u_off);
  outColor = (p.x < 0 || p.y < 0 || p.x >= int(u_size.x) || p.y >= int(u_size.y)) ? vec4(0.0) : texelFetch(u_src, p, 0);
}`;

/** Masque d'effet : entrée (u_a) hors masque, sortie de l'effet (u_b) dedans. */
const MIX_FS = `${HEAD}uniform sampler2D u_a; uniform sampler2D u_b; uniform sampler2D u_m;
void main() { outColor = mix(texture(u_a, v_uv), texture(u_b, v_uv), texture(u_m, v_uv).r); }`;

/** Masque de clip : multiplie l'alpha du calque. */
const ALPHA_FS = `${HEAD}uniform sampler2D u_src; uniform sampler2D u_m;
void main() { vec4 c = texture(u_src, v_uv); outColor = vec4(c.rgb, c.a * texture(u_m, v_uv).r); }`;

/** Comparaison avant/après : gauche = sans effets, droite = rendu, trait blanc d'un pixel. */
const SPLIT_FS = `${HEAD}uniform sampler2D u_a; uniform sampler2D u_b; uniform float u_pos; uniform vec2 u_res;
void main() {
  vec3 c = v_uv.x < u_pos ? texture(u_a, v_uv).rgb : texture(u_b, v_uv).rgb;
  if (abs(v_uv.x - u_pos) * u_res.x < 0.5) c = vec3(1.0);
  outColor = vec4(c, 1.0);
}`;

/** Transition par défaut d'un fondu croisé dont le module est absent. */
const DISSOLVE = { id: 'core.dissolve', params: [], glsl: 'vec4 transition(vec4 under, vec4 over, float p, vec2 uv) { return mix(under, over, p); }' };

/** Clip voisin qui finit pile au début de `clip` sur la même piste. */
const prevNeighbor = (p, clip) => p.clips.find((c) => c.trackId === clip.trackId && c !== clip && c.enabled && Math.abs(clipEnd(c) - clip.start) < 1e-3);
/** Le clip suivant entre-t-il en fondu croisé avec `clip` ? */
const nextCross = (p, clip) => p.clips.some((c) => c.trackId === clip.trackId && c !== clip && c.enabled && c.transitions?.in?.cross && Math.abs(c.start - clipEnd(clip)) < 1e-3);

/**
 * Fondu enchaîné sur une piste à t : un clip B dont transitions.in a `cross: true` et un voisin A qui finit pile à
 * son début. La transition (durée d) est centrée sur la coupe : A continue d/2 après sa fin (images au-delà du point
 * de sortie, ou dernière image figée), B commence d/2 avant son début. → { a, b, p, trans } ou null.
 */
export function crossAt(project, trackId, t) {
  for (const b of project.clips) {
    const tin = b.transitions?.in;
    if (b.trackId !== trackId || !b.enabled || !tin?.cross || !(tin.duration > 0)) continue;
    const half = tin.duration / 2;
    if (t < b.start - half - 1e-6 || t >= b.start + half - 1e-6) continue;
    const a = prevNeighbor(project, b);
    if (a && (a.mediaId || a.generator) && (b.mediaId || b.generator)) return { a, b, p: clamp((t - (b.start - half)) / tin.duration, 0, 1), trans: tin };
  }
  return null;
}

/** Échantillonne une LUT 3D (texture N×N×N) aux centres des texels : exacte pour une table linéaire. */
const LUT3D_GLSL = 'vec3 ve_lut3d(highp sampler3D t, vec3 c) { vec3 n = vec3(textureSize(t, 0)); return texture(t, (clamp(c, 0.0, 1.0) * (n - 1.0) + 0.5) / n).rgb; }';

/** Déclarations GLSL des textures d'une définition (u_<nom> : sampler2D ou sampler3D). */
function textureUniforms(def) {
  const list = Object.entries(def?.textures || {});
  if (!list.length) return '';
  const lines = list.map(([k, t]) => `uniform ${t?.type === '3d' ? 'highp sampler3D' : 'sampler2D'} u_${k};`);
  if (list.some(([, t]) => t?.type === '3d')) lines.push(LUT3D_GLSL);
  return `${lines.join('\n')}\n`;
}

/** Offsets d'images voisines d'un effet (frames: [-1, 1] ou { offsets, unit }). */
export const frameOffsets = (def) => (Array.isArray(def?.frames) ? def.frames : def?.frames?.offsets || []);
/** Nom GLSL de l'image voisine k : -1 → u_prev, 1 → u_next, -2 → u_prev2… */
export const frameName = (k) => `u_${k < 0 ? 'prev' : 'next'}${Math.abs(k) > 1 ? Math.abs(k) : ''}`;

/** Uniformes des extensions déclarées seulement si l'effet les demande (en-tête inchangé sinon). */
function extraUniforms(def) {
  let s = '';
  const ks = frameOffsets(def);
  if (ks.length) s += `${ks.map((k) => `uniform sampler2D ${frameName(k)};`).join('\n')}\nuniform float u_phase;\nuniform float u_frameDt;\n`;
  if (def?.canvas === 'project') s += 'uniform vec4 u_content;\n';
  return s;
}

/** Déclarations GLSL des paramètres d'une définition (range/checkbox/select → float, color → vec3). */
function paramUniforms(def) {
  return (def?.params || []).filter((p) => p.type !== 'text').map((p) => `uniform ${p.type === 'color' ? 'vec3' : 'float'} u_${p.key};`).join('\n');
}

export const hexToVec3 = (hex) => {
  const n = parseInt(String(hex || '#000000').slice(1), 16) || 0;
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
};

export class Compositor {
  /**
   * @param canvas HTMLCanvasElement ou OffscreenCanvas
   * @param env { registry, pool: Map mediaId → { video, image }, project: () => project }
   */
  constructor(canvas, env) {
    this.canvas = canvas;
    this.env = env;
    const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, premultipliedAlpha: false, preserveDrawingBuffer: true });
    if (!gl) throw new Error('WebGL2 indisponible : impossible d’afficher l’aperçu.');
    this.gl = gl;
    this.programs = new Map();
    this.free = new Map();       // cibles de rendu libres par taille
    this.used = [];
    this.imageTex = new Map();   // textures d'images fixes (par média)
    this.texCache = new WeakMap(); // descripteur de texture d'un module → { tex, version }
    this.dummies = {};
    this.texGc = typeof FinalizationRegistry === 'function' ? new FinalizationRegistry((tex) => { if (!gl.isContextLost()) gl.deleteTexture(tex); }) : null;
    this.srcTex = [];
    this.genCanvas = [];
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    this.width = 0; this.height = 0;
  }

  /** Taille de rendu (pixels réels) ; `scale` = rendu / projet, appliqué aux unités en pixels projet. */
  resize(w, h) {
    if (w === this.width && h === this.height) return;
    this.width = w; this.height = h;
    this.canvas.width = w; this.canvas.height = h;
  }

  program(fs) {
    let p = this.programs.get(fs);
    if (p) return p;
    const gl = this.gl;
    const sh = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(`Shader invalide : ${gl.getShaderInfoLog(s)}`);
      return s;
    };
    const prog = gl.createProgram();
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS));
    gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, fs));
    gl.bindAttribLocation(prog, 0, 'a_pos');
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(`Programme GL invalide : ${gl.getProgramInfoLog(prog)}`);
    p = { prog, loc: new Map() };
    this.programs.set(fs, p);
    return p;
  }

  #u(p, name) {
    if (!p.loc.has(name)) p.loc.set(name, this.gl.getUniformLocation(p.prog, name));
    return p.loc.get(name);
  }

  #newTex() {
    const gl = this.gl, t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  }

  #target(w, h) {
    const key = `${w}x${h}`;
    let t = this.free.get(key)?.pop();
    if (!t) {
      const gl = this.gl;
      const tex = this.#newTex();
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      const fb = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      t = { tex, fb, w, h, key };
    }
    this.used.push(t);
    return t;
  }

  #releaseAll(keep) {
    for (const t of this.used) if (t !== keep) { if (!this.free.has(t.key)) this.free.set(t.key, []); this.free.get(t.key).push(t); }
    this.used = keep ? [keep] : [];
  }

  /** Exécute un programme plein écran vers `dst` (null = canvas) avec des textures et des uniformes. */
  #draw(fs, dst, textures, uniforms = {}) {
    const gl = this.gl, p = this.program(fs);
    gl.useProgram(p.prog);
    gl.bindFramebuffer(gl.FRAMEBUFFER, dst ? dst.fb : null);
    gl.viewport(0, 0, dst ? dst.w : this.width, dst ? dst.h : this.height);
    let unit = 0;
    for (const [name, tex] of Object.entries(textures)) {
      gl.activeTexture(gl.TEXTURE0 + unit);
      if (tex?.target) gl.bindTexture(tex.target, tex.tex); else gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.uniform1i(this.#u(p, name), unit++);
    }
    for (const [name, v] of Object.entries(uniforms)) {
      const loc = this.#u(p, name);
      if (loc == null) continue;
      if (Array.isArray(v)) (v.length === 2 ? gl.uniform2fv : v.length === 3 ? gl.uniform3fv : gl.uniform4fv).call(gl, loc, v);
      else if (name === 'u_pass') gl.uniform1i(loc, v);
      else gl.uniform1f(loc, v);
    }
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  /** Uniformes u_<clé> pour les valeurs de paramètres d'une définition. */
  static paramUniformValues(def, values) {
    const u = {};
    for (const p of def?.params || []) {
      const v = values[p.key];
      if (p.type === 'text') continue;
      if (p.type === 'color') u[`u_${p.key}`] = hexToVec3(v);
      else if (p.type === 'checkbox') u[`u_${p.key}`] = v ? 1 : 0;
      else if (p.type === 'select') u[`u_${p.key}`] = Math.max(0, (p.options || []).findIndex((o) => (o.value ?? o) === v));
      else u[`u_${p.key}`] = Number(v) || 0;
    }
    return u;
  }

  effectShader(def, pass) {
    const src = Array.isArray(def.shader) ? def.shader[pass] : def.shader;
    return `${HEAD}uniform sampler2D u_src;\nuniform sampler2D u_orig;\nuniform vec2 u_res;\nuniform float u_time;\nuniform int u_pass;\n${paramUniforms(def)}\n${textureUniforms(def)}${extraUniforms(def)}${src}`;
  }

  /** Texture vide 1×1 : un sampler sans données ne doit pas retomber sur l'unité 0 (types de samplers mélangés). */
  #dummy(is3d) {
    const gl = this.gl, key = is3d ? '3d' : '2d';
    if (!this.dummies[key]) {
      const tex = gl.createTexture(), target = is3d ? gl.TEXTURE_3D : gl.TEXTURE_2D;
      gl.bindTexture(target, tex);
      if (is3d) gl.texImage3D(target, 0, gl.RGBA8, 1, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
      else gl.texImage2D(target, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
      gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      this.dummies[key] = tex;
    }
    return this.dummies[key];
  }

  /**
   * Texture GL d'un descripteur de module, envoyée une fois puis réutilisée tant que l'objet et sa `version`
   * ne changent pas. Descripteur : { data: Uint8Array | Float32Array, width, height, depth? (ou size : cube) }
   * ou { image: TexImageSource } (2D) ; filter?: 'linear' | 'nearest' ; wrap?: 'clamp' | 'repeat' ; version?.
   * Canaux = longueur / nombre de texels (1 à 4). Float32Array → flottant 16 bits (filtrable).
   * 2D : première ligne = haut de l'image (comme ImageData). 3D : index = r + g·N + b·N² (ordre .cube).
   */
  texture(d, is3d = false) {
    const gl = this.gl, target = is3d ? gl.TEXTURE_3D : gl.TEXTURE_2D;
    if (!d || typeof d !== 'object') return { tex: this.#dummy(is3d), target };
    const version = d.version ?? 0;
    const hit = this.texCache.get(d);
    if (hit && hit.version === version) return { tex: hit.tex, target };
    const tex = hit?.tex || gl.createTexture();
    gl.bindTexture(target, tex);
    const filter = d.filter === 'nearest' ? gl.NEAREST : gl.LINEAR, wrap = d.wrap === 'repeat' ? gl.REPEAT : gl.CLAMP_TO_EDGE;
    gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(target, gl.TEXTURE_WRAP_S, wrap);
    gl.texParameteri(target, gl.TEXTURE_WRAP_T, wrap);
    if (is3d) gl.texParameteri(target, gl.TEXTURE_WRAP_R, wrap);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, !is3d);
    try {
      if (d.data) {
        const w = d.width ?? d.size, h = d.height ?? d.size, z = is3d ? (d.depth ?? d.size) : 1;
        const ch = d.data.length / (w * h * z);
        if (![1, 2, 3, 4].includes(ch)) throw new Error(`Texture : ${d.data.length} valeurs pour ${w}×${h}${is3d ? `×${z}` : ''} texels.`);
        const float = d.data instanceof Float32Array;
        const fmt = [gl.RED, gl.RG, gl.RGB, gl.RGBA][ch - 1];
        const ifmt = (float ? [gl.R16F, gl.RG16F, gl.RGB16F, gl.RGBA16F] : [gl.R8, gl.RG8, gl.RGB8, gl.RGBA8])[ch - 1];
        const type = float ? gl.FLOAT : gl.UNSIGNED_BYTE;
        if (is3d) gl.texImage3D(target, 0, ifmt, w, h, z, 0, fmt, type, d.data);
        else gl.texImage2D(target, 0, ifmt, w, h, 0, fmt, type, d.data);
      } else if (d.image && !is3d) {
        gl.texImage2D(target, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, d.image);
      } else throw new Error('Texture : data (ou image en 2D) attendu.');
    } finally {
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    }
    if (!hit) this.texGc?.register(d, tex);
    this.texCache.set(d, { tex, version });
    return { tex, target };
  }

  /** Textures d'une définition pour un rendu : { u_<nom>: { tex, target } } ; `get(ctx)` peut être asynchrone. */
  async defTextures(def, ctx) {
    const out = {};
    for (const [k, t] of Object.entries(def?.textures || {})) {
      const d = typeof t?.get === 'function' ? await t.get(ctx) : t;
      out[`u_${k}`] = this.texture(d, t?.type === '3d');
    }
    return out;
  }

  compositeShader(blendDef, transDef) {
    const blend = blendDef?.glsl || 'vec3 blend(vec3 src, vec3 dst) { return src; }';
    const trans = transDef?.glsl || 'vec4 transition(vec4 under, vec4 over, float p, vec2 uv) { return over; }';
    return `${HEAD}uniform sampler2D u_layer; uniform sampler2D u_dst;
uniform vec2 u_res; uniform vec2 u_layerSize; uniform vec2 u_center; uniform float u_scale; uniform float u_rot; uniform float u_opacity; uniform float u_progress;
${paramUniforms(transDef)}
${blend}
${trans}
void main() {
  vec2 d = v_uv * u_res - u_center;
  float c = cos(u_rot), s = sin(u_rot);
  vec2 l = vec2(c * d.x - s * d.y, s * d.x + c * d.y) / max(u_scale, 1e-6);
  vec2 luv = l / u_layerSize + 0.5;
  vec4 src = (luv.x < 0.0 || luv.y < 0.0 || luv.x > 1.0 || luv.y > 1.0) ? vec4(0.0) : texture(u_layer, luv);
  vec4 dst = texture(u_dst, v_uv);
  vec4 over = vec4(mix(dst.rgb, blend(src.rgb, dst.rgb), clamp(src.a * u_opacity, 0.0, 1.0)), 1.0);
  outColor = transition(dst, over, u_progress, v_uv);
}`;
  }

  /** Source d'un clip à l'instant t : { tex, w, h, close? } ou null. */
  async #source(clip, t, project, slot) {
    const reg = this.env.registry;
    if (clip.generator) {
      const def = reg.generators.get(clip.generator.type);
      if (!def) return null;
      const { width: W, height: H } = project.settings;
      const w = Math.round(W * this.scale), h = Math.round(H * this.scale);
      let cv = this.genCanvas[slot];
      if (!cv) cv = this.genCanvas[slot] = new OffscreenCanvas(w, h);
      if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
      const ctx = cv.getContext('2d');
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, w, h);
      ctx.scale(this.scale, this.scale);
      def.draw(ctx, { params: paramValues(clip.generator, t - clip.start), time: t - clip.start, duration: clipDuration(clip), width: W, height: H });
      return { el: cv, w, h };
    }
    const src = this.env.pool.get(clip.mediaId);
    if (!src) return null;
    if (src.image) return { image: src.image, mediaId: clip.mediaId, w: src.image.width, h: src.image.height };
    if (!src.video) return null;
    const frame = await src.video.getFrame(Math.max(0, mediaTime(clip, t)) + src.video.startTime);
    return frame ? { el: frame, w: frame.displayWidth, h: frame.displayHeight, frame } : null;
  }

  /** Clips visuels actifs à t, de bas en haut. */
  layersAt(project, t) {
    const out = [];
    for (const tr of project.tracks) {
      if (tr.kind !== 'video' || tr.hidden) continue;
      const c = clipAt(project, tr.id, t);
      if (c && (c.mediaId || c.generator)) out.push(c);
    }
    return out;
  }

  /**
   * Plan de rendu à t, de bas en haut : { clip } ou { a, b, p, trans } (fondu enchaîné centré sur la coupe entre
   * deux clips voisins d'une même piste, voir crossAt).
   */
  plan(project, t) {
    const out = [];
    for (const tr of project.tracks) {
      if (tr.kind !== 'video' || tr.hidden) continue;
      const x = crossAt(project, tr.id, t);
      if (x) { out.push(x); continue; }
      const c = clipAt(project, tr.id, t);
      if (c && (c.mediaId || c.generator)) out.push({ clip: c });
    }
    return out;
  }

  /** Envoie la source au GPU (texture par emplacement ; images fixes gardées par média). */
  #upload(s, key) {
    const gl = this.gl;
    if (s.image) {
      let tex = this.imageTex.get(s.mediaId);
      if (!tex) { tex = this.#newTex(); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, s.image); this.imageTex.set(s.mediaId, tex); }
      return tex;
    }
    const tex = this.srcTex[key] ||= this.#newTex();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, s.el);
    return tex;
  }

  /** Source ajustée au cadre (proportions conservées), puis placée dans le cadre du projet si g.expanded. */
  #fitted(s, key, g) {
    let layer = this.#target(g.fw, g.fh);
    this.#draw(FIT_FS, layer, { u_src: this.#upload(s, key) });
    if (g.expanded) {
      const big = this.#target(g.RW, g.RH);
      this.#draw(EXPAND_FS, big, { u_src: layer.tex }, { u_off: g.off, u_size: [g.fw, g.fh] });
      layer = big;
    }
    return layer;
  }

  /** Images voisines d'un effet : { u_prev, u_next, u_prev2… } + u_phase (position entre deux images source). */
  async #neighbors(clip, t, frames, g, slot) {
    const offsets = frameOffsets({ frames });
    const unit = frames.unit === 'source' ? 'source' : 'timeline';
    const project = g.project, video = clip.mediaId ? this.env.pool.get(clip.mediaId)?.video : null;
    const texs = {};
    let phase = 0, base = null;
    if (unit === 'source' && video?.sampleAt) {
      const m = Math.max(0, mediaTime(clip, t)) + video.startTime;
      base = video.sampleAt(m).pts / 1e6;
      phase = clamp((m - base) / video.frameDuration, 0, 1);
      // Tampon du décodeur assez grand pour garder les voisines (lecture avant sans redécodage).
      if ('maxBuffer' in video) video.maxBuffer = Math.max(video.maxBuffer, 2 * Math.max(...offsets.map(Math.abs)) + 6);
    }
    const end = clipEnd(clip) - 1e-4;
    for (const k of offsets) {
      let tt = t + k / project.settings.fps;
      if (base != null) tt = clip.start + (base + (k + 0.5) * video.frameDuration - video.startTime - clip.in) / clip.speed;
      tt = clamp(tt, clip.start, end);
      const key = `n${slot}_${k}`;
      const s = await this.#source(clip, tt, project, key).catch(() => null);
      try {
        texs[frameName(k)] = s ? this.#fitted(s, key, g).tex : this.#dummy(false);
      } finally { s?.frame?.close(); }
    }
    return { texs, phase };
  }

  /** Masques combinés (R = couverture) à la taille w×h, ou null : clip.masks ou fx.masks. */
  async #mask(list, clip, local, w, h) {
    const reg = this.env.registry;
    const active = (list || []).filter((m) => m && m.enabled !== false && reg.masks?.get(m.type));
    if (!active.length) return null;
    const gl = this.gl;
    let acc = this.#target(w, h);
    gl.bindFramebuffer(gl.FRAMEBUFFER, acc.fb);
    gl.viewport(0, 0, w, h);
    const v0 = (active[0].mode || 'add') === 'add' ? 0 : 1;
    gl.clearColor(v0, v0, v0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    for (const m of active) {
      const def = reg.masks.get(m.type);
      const values = { ...Object.fromEntries((def.params || []).map((p) => [p.key, p.default])), ...paramValues(m, local) };
      const texs = def.textures ? await this.defTextures(def, { clip, mask: m, values, time: local, width: w, height: h, scale: this.scale }) : {};
      const out = this.#target(w, h);
      this.#draw(this.maskShader(def), out, { u_prevMask: acc.tex, ...texs }, {
        ...Compositor.paramUniformValues(def, values), u_res: [w, h], u_time: local,
        u_mode: { add: 0, subtract: 1, intersect: 2 }[m.mode || 'add'] ?? 0, u_invert: m.invert ? 1 : 0,
      });
      acc = out;
    }
    return acc;
  }

  maskShader(def) {
    return `${HEAD}uniform sampler2D u_prevMask; uniform vec2 u_res; uniform float u_time; uniform float u_mode; uniform float u_invert;
${paramUniforms(def)}
${textureUniforms(def)}${def.glsl}
void main() {
  float m = clamp(mask(v_uv), 0.0, 1.0);
  if (u_invert > 0.5) m = 1.0 - m;
  float a = texture(u_prevMask, v_uv).r;
  float r = u_mode < 0.5 ? max(a, m) : u_mode < 1.5 ? a * (1.0 - m) : min(a, m);
  outColor = vec4(r, r, r, 1.0);
}`;
  }

  /**
   * Un clip : source → ajustement → effets (textures, voisines, débordement, masques d'effet) → masques du clip
   * → composition sur acc. Renvoie le nouvel accumulateur. o : { bypass (sans effets), trans: { rec, progress } | null }.
   */
  async #layer(clip, s, t, slot, acc, o = {}) {
    const reg = this.env.registry, project = o.project, scale = this.scale;
    const RW = this.width, RH = this.height;
    const fit = Math.min(RW / s.w, RH / s.h);
    const fw = Math.max(1, Math.round(s.w * fit)), fh = Math.max(1, Math.round(s.h * fit));
    const off = [Math.floor((RW - fw) / 2), Math.floor((RH - fh) / 2)];
    const g = { project, RW, RH, fw, fh, off, expanded: false };
    let layer = this.#fitted(s, slot, g), lw = fw, lh = fh;
    const content = () => (g.expanded ? [off[0] / RW, off[1] / RH, (off[0] + fw) / RW, (off[1] + fh) / RH] : [0, 0, 1, 1]);
    const local = t - clip.start;
    for (const fx of o.bypass ? [] : clip.effects) {
      if (!fx.enabled) continue;
      const def = reg.effects.get(fx.type);
      if (!def) continue;
      if (def.canvas === 'project' && !g.expanded) {
        const big = this.#target(RW, RH);
        this.#draw(EXPAND_FS, big, { u_src: layer.tex }, { u_off: off, u_size: [fw, fh] });
        layer = big; lw = RW; lh = RH; g.expanded = true;
      }
      const values = paramValues(fx, local);
      const uniforms = { ...Compositor.paramUniformValues(def, values), u_res: [lw, lh], u_time: local, u_content: content() };
      let texs = def.textures ? await this.defTextures(def, { clip, fx, values, time: local, width: lw, height: lh, project, scale }) : {};
      if (def.frames) {
        const nb = await this.#neighbors(clip, t, def.frames, g, slot);
        texs = { ...texs, ...nb.texs };
        Object.assign(uniforms, { u_phase: nb.phase, u_frameDt: 1 / project.settings.fps });
      }
      const passes = Array.isArray(def.shader) ? def.shader.length : 1;
      const orig = layer;
      for (let pass = 0; pass < passes; pass++) {
        const out = this.#target(lw, lh);
        this.#draw(this.effectShader(def, pass), out, { u_src: layer.tex, u_orig: orig.tex, ...texs }, { ...uniforms, u_pass: pass });
        layer = out;
      }
      const m = await this.#mask(fx.masks, clip, local, lw, lh);
      if (m) { const out = this.#target(lw, lh); this.#draw(MIX_FS, out, { u_a: orig.tex, u_b: layer.tex, u_m: m.tex }); layer = out; }
    }
    const cm = await this.#mask(clip.masks, clip, local, lw, lh);
    if (cm) { const out = this.#target(lw, lh); this.#draw(ALPHA_FS, out, { u_src: layer.tex, u_m: cm.tex }); layer = out; }
    // Composition
    const tr = paramValues(clip.transform, local);
    const dur = clipDuration(clip);
    let trans = null, progress = 1;
    if (o.trans !== undefined) { if (o.trans) { trans = o.trans.rec; progress = o.trans.progress; } }
    else {
      const tin = clip.transitions?.in, tout = clip.transitions?.out;
      // Une entrée en fondu croisé se joue autour de la coupe (crossAt), pas au début du clip.
      if (tin && local < tin.duration && !(tin.cross && prevNeighbor(project, clip))) { trans = tin; progress = local / tin.duration; }
      else if (tout && local > dur - tout.duration && !nextCross(project, clip)) { trans = tout; progress = (dur - local) / tout.duration; }
    }
    const transDef = trans ? reg.transitions.get(trans.type) || (trans.cross ? DISSOLVE : null) : null;
    const blendDef = clip.blend && clip.blend !== 'normal' ? reg.blends.get(clip.blend) : null;
    const center = [RW / 2 + (Number(tr.x) || 0) * scale, RH / 2 - (Number(tr.y) || 0) * scale];
    const out = this.#target(RW, RH);
    this.#draw(this.compositeShader(blendDef, transDef), out, { u_layer: layer.tex, u_dst: acc.tex }, {
      ...(transDef ? Compositor.paramUniformValues(transDef, { ...Object.fromEntries((transDef.params || []).map((p) => [p.key, p.default])), ...(trans.params || {}) }) : {}),
      u_res: [RW, RH], u_layerSize: [lw, lh], u_center: center,
      u_scale: Number(tr.scale ?? 1), u_rot: ((Number(tr.rotation) || 0) * Math.PI) / 180,
      u_opacity: Number(tr.opacity ?? 1), u_progress: Math.min(1, Math.max(0, progress)),
    });
    // Géométrie du calque en pixels projet (poignées des modules sur l'aperçu).
    if (!o.bypass) this.boxes.set(clip.id, { w: lw / scale, h: lh / scale, x: center[0] / scale, y: (RH - center[1]) / scale, scale: Number(tr.scale ?? 1), rotation: Number(tr.rotation) || 0, content: content() });
    return out;
  }

  /** Accumulateur complet de la timeline à t (fond + plan). */
  async #composite(project, t, plan, sources, bypass) {
    const gl = this.gl, { RW, RH } = { RW: this.width, RH: this.height };
    let acc = this.#target(RW, RH);
    gl.bindFramebuffer(gl.FRAMEBUFFER, acc.fb);
    gl.viewport(0, 0, RW, RH);
    const bg = hexToVec3(project.settings.background);
    gl.clearColor(bg[0], bg[1], bg[2], 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    let k = 0;
    for (const it of plan) {
      if (it.clip) { const s = sources[k++]; if (s) acc = await this.#layer(it.clip, s, t, k - 1, acc, { project, bypass }); continue; }
      const sa = sources[k++], sb = sources[k++];
      if (sa) acc = await this.#layer(it.a, sa, t, k - 2, acc, { project, bypass, trans: null });
      if (sb) acc = await this.#layer(it.b, sb, t, k - 1, acc, { project, bypass, trans: { rec: it.trans, progress: it.p } });
    }
    return acc;
  }

  /**
   * Rend la timeline à t (secondes) dans le canvas.
   * @param scale rendu / projet (1 = pleine résolution)
   * @param opts { compare: { position } } : moitié gauche sans effets, moitié droite avec (aperçu seulement)
   */
  render(project, t, scale = 1, opts = {}) {
    // Un rendu à la fois : ils partagent cibles, canvas de générateurs et état GL, et attendent en cours de route.
    const run = (this.queue || Promise.resolve()).then(() => this.#render(project, t, scale, opts));
    this.queue = run.catch(() => {});
    return run;
  }

  async #render(project, t, scale, opts) {
    const { width: W, height: H } = project.settings;
    this.scale = scale;
    const RW = Math.max(2, Math.round(W * scale)), RH = Math.max(2, Math.round(H * scale));
    this.resize(RW, RH);
    const plan = this.plan(project, t);
    const clips = plan.flatMap((it) => (it.clip ? [it.clip] : [it.a, it.b]));
    const sources = await Promise.all(clips.map((c, i) => this.#source(c, t, project, i).catch((e) => { console.warn('[montage] source', e); return null; })));
    this.boxes = new Map();
    try {
      const acc = await this.#composite(project, t, plan, sources, false);
      if (opts.compare) {
        const before = await this.#composite(project, t, plan, sources, true);
        this.#draw(SPLIT_FS, null, { u_a: before.tex, u_b: acc.tex }, { u_pos: clamp(Number(opts.compare.position ?? 0.5), 0, 1), u_res: [RW, RH] });
      } else this.#draw(COPY_FS, null, { u_src: acc.tex });
      this.last = acc;
      this.#releaseAll(acc);
    } finally {
      for (const s of sources) s?.frame?.close();
    }
  }

  /** Couleur RGBA (0-255) au point normalisé (x, y depuis le haut à gauche) du dernier rendu. */
  sample(x, y) {
    const gl = this.gl, px = new Uint8Array(4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.readPixels(Math.floor(x * (this.width - 1)), Math.floor((1 - y) * (this.height - 1)), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    return [...px];
  }

  dispose() {
    const ext = this.gl.getExtension('WEBGL_lose_context');
    ext?.loseContext();
  }
}

/**
 * Géométrie d'un clip au dernier rendu (compositor.boxes.get(clipId)) : { w, h (calque, px projet), x, y (centre,
 * px projet depuis le haut à gauche), scale, rotation (degrés), content }. Conversions entre un point du calque
 * (u, v de 0 à 1 depuis le haut à gauche, repère des masques du cœur) et un point du projet.
 */
export function layerToProject(box, u, v) {
  const r = (box.rotation * Math.PI) / 180, c = Math.cos(r), s = Math.sin(r);
  const lx = (u - 0.5) * box.w * box.scale, ly = (0.5 - v) * box.h * box.scale;
  return { x: box.x + c * lx + s * ly, y: box.y - (-s * lx + c * ly) };
}
export function projectToLayer(box, x, y) {
  const r = (box.rotation * Math.PI) / 180, c = Math.cos(r), s = Math.sin(r);
  const dx = x - box.x, dy = box.y - y, k = Math.max(box.scale, 1e-6);
  return { u: (c * dx - s * dy) / k / box.w + 0.5, v: 0.5 - (s * dx + c * dy) / k / box.h };
}
