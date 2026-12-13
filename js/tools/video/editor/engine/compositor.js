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
import { clipAt, mediaTime, paramValues, clipDuration } from '../core/project.js';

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
    return `${HEAD}uniform sampler2D u_src;\nuniform sampler2D u_orig;\nuniform vec2 u_res;\nuniform float u_time;\nuniform int u_pass;\n${paramUniforms(def)}\n${textureUniforms(def)}${src}`;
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
   * Rend la timeline à t (secondes) dans le canvas.
   * @param scale rendu / projet (1 = pleine résolution)
   */
  async render(project, t, scale = 1) {
    const { width: W, height: H, background } = project.settings;
    this.scale = scale;
    const RW = Math.max(2, Math.round(W * scale)), RH = Math.max(2, Math.round(H * scale));
    this.resize(RW, RH);
    const layers = this.layersAt(project, t);
    const sources = await Promise.all(layers.map((c, i) => this.#source(c, t, project, i).catch((e) => { console.warn('[montage] source', e); return null; })));
    const gl = this.gl, reg = this.env.registry;
    try {
      let acc = this.#target(RW, RH);
      gl.bindFramebuffer(gl.FRAMEBUFFER, acc.fb);
      gl.viewport(0, 0, RW, RH);
      const bg = hexToVec3(background);
      gl.clearColor(bg[0], bg[1], bg[2], 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      for (let i = 0; i < layers.length; i++) {
        const clip = layers[i], s = sources[i];
        if (!s) continue;
        // 1. Source → texture
        let tex;
        if (s.image) {
          tex = this.imageTex.get(s.mediaId);
          if (!tex) { tex = this.#newTex(); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, s.image); this.imageTex.set(s.mediaId, tex); }
        } else {
          tex = this.srcTex[i] ||= this.#newTex();
          gl.bindTexture(gl.TEXTURE_2D, tex);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, s.el);
        }
        // 2. Ajustement au cadre du projet (proportions conservées)
        const fit = Math.min(RW / s.w, RH / s.h);
        const lw = Math.max(1, Math.round(s.w * fit)), lh = Math.max(1, Math.round(s.h * fit));
        let layer = this.#target(lw, lh);
        this.#draw(FIT_FS, layer, { u_src: tex });
        // 3. Effets empilés
        const local = t - clip.start;
        for (const fx of clip.effects) {
          if (!fx.enabled) continue;
          const def = reg.effects.get(fx.type);
          if (!def) continue;
          const values = paramValues(fx, local);
          const uniforms = { ...Compositor.paramUniformValues(def, values), u_res: [lw, lh], u_time: local };
          const texs = def.textures ? await this.defTextures(def, { clip, fx, values, time: local, width: lw, height: lh, project, scale }) : {};
          const passes = Array.isArray(def.shader) ? def.shader.length : 1;
          const orig = layer;
          for (let pass = 0; pass < passes; pass++) {
            const out = this.#target(lw, lh);
            this.#draw(this.effectShader(def, pass), out, { u_src: layer.tex, u_orig: orig.tex, ...texs }, { ...uniforms, u_pass: pass });
            layer = out;
          }
        }
        // 4. Composition
        const tr = paramValues(clip.transform, local);
        const dur = clipDuration(clip);
        let trans = null, progress = 1;
        const tin = clip.transitions?.in, tout = clip.transitions?.out;
        if (tin && local < tin.duration) { trans = tin; progress = local / tin.duration; }
        else if (tout && local > dur - tout.duration) { trans = tout; progress = (dur - local) / tout.duration; }
        const transDef = trans ? reg.transitions.get(trans.type) : null;
        const blendDef = clip.blend && clip.blend !== 'normal' ? reg.blends.get(clip.blend) : null;
        const out = this.#target(RW, RH);
        this.#draw(this.compositeShader(blendDef, transDef), out, { u_layer: layer.tex, u_dst: acc.tex }, {
          ...(transDef ? Compositor.paramUniformValues(transDef, { ...Object.fromEntries((transDef.params || []).map((p) => [p.key, p.default])), ...(trans.params || {}) }) : {}),
          u_res: [RW, RH], u_layerSize: [lw, lh],
          u_center: [RW / 2 + (Number(tr.x) || 0) * scale, RH / 2 - (Number(tr.y) || 0) * scale],
          u_scale: Number(tr.scale ?? 1), u_rot: ((Number(tr.rotation) || 0) * Math.PI) / 180,
          u_opacity: Number(tr.opacity ?? 1), u_progress: Math.min(1, Math.max(0, progress)),
        });
        acc = out;
      }
      this.#draw(COPY_FS, null, { u_src: acc.tex });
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
