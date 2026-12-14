/**
 * effects.js — Effets GLSL en direct du module « Mouvement ».
 * Les paramètres animés (stabilisation, obturateur, recadrage) sont remplis par les analyses sous forme d'images clés.
 * Repère : `img` = coordonnées image normalisées (y vers le bas) ; la texture est en repère GL (y vers le haut).
 */
const IMG = 'vec2 img = vec2(v_uv.x, 1.0 - v_uv.y);';
const OUT = (s) => `if (${s}.x < 0.0 || ${s}.y < 0.0 || ${s}.x > 1.0 || ${s}.y > 1.0) { outColor = vec4(0.0); return; }
  outColor = texture(u_src, vec2(${s}.x, 1.0 - ${s}.y));`;

export const ASPECTS = [
  { value: '9:16', label: '9:16 (vertical)', ratio: 9 / 16 },
  { value: '4:5', label: '4:5', ratio: 4 / 5 },
  { value: '1:1', label: '1:1 (carré)', ratio: 1 },
  { value: '4:3', label: '4:3', ratio: 4 / 3 },
];

import { flowTexture, rawTexture } from './live.js';

export function registerEffects(api) {
  api.effect({
    id: 'stabilisation',
    name: 'Stabilisation',
    category: 'Mouvement',
    params: [
      { key: 'dx', label: 'Décalage X (%)', type: 'range', min: -50, max: 50, step: 0.01, default: 0, group: 'Correction calculée' },
      { key: 'dy', label: 'Décalage Y (%)', type: 'range', min: -50, max: 50, step: 0.01, default: 0, group: 'Correction calculée' },
      { key: 'rot', label: 'Rotation (°)', type: 'range', min: -45, max: 45, step: 0.01, default: 0, group: 'Correction calculée' },
      { key: 'zoom', label: 'Zoom', type: 'range', min: 0.5, max: 3, step: 0.001, default: 1, group: 'Correction calculée' },
    ],
    shader: `
void main() {
  ${IMG}
  vec2 c = 0.5 * u_res;
  vec2 q = img * u_res - c - vec2(u_dx * 0.01 * u_res.x, u_dy * 0.01 * u_res.y);
  float a = radians(u_rot), cs = cos(a), sn = sin(a);
  vec2 s = (c + vec2(cs * q.x + sn * q.y, -sn * q.x + cs * q.y) / max(u_zoom, 0.01)) / u_res;
  ${OUT('s')}
}`,
  });

  api.effect({
    id: 'obturateur',
    name: 'Correction du rolling shutter',
    category: 'Mouvement',
    params: [
      { key: 'vx', label: 'Mouvement X (%/image)', type: 'range', min: -30, max: 30, step: 0.01, default: 0, group: 'Vitesse calculée' },
      { key: 'vy', label: 'Mouvement Y (%/image)', type: 'range', min: -30, max: 30, step: 0.01, default: 0, group: 'Vitesse calculée' },
      { key: 'readout', label: 'Durée de lecture', type: 'range', min: 0, max: 1, step: 0.01, default: 0.6 },
    ],
    // Chaque ligne a été lue plus tard que la précédente : on la recale à l'instant du centre de l'image.
    shader: `
void main() {
  ${IMG}
  float k = (img.y - 0.5) * u_readout * 0.01;
  vec2 s = img + vec2(u_vx, u_vy) * k;
  ${OUT('s')}
}`,
  });

  api.effect({
    id: 'objectif',
    name: 'Correction d’objectif',
    category: 'Mouvement',
    params: [
      { key: 'k1', label: 'Barillet − / coussinet +', type: 'range', min: -1, max: 1, step: 0.01, default: 0 },
      { key: 'k2', label: 'Ordre 2', type: 'range', min: -1, max: 1, step: 0.01, default: 0 },
      { key: 'zoom', label: 'Zoom', type: 'range', min: 0.5, max: 2, step: 0.01, default: 1 },
    ],
    shader: `
void main() {
  ${IMG}
  vec2 p = img - 0.5;
  vec2 asp = vec2(u_res.x / u_res.y, 1.0);
  float r2 = dot(p * asp, p * asp) / dot(0.5 * asp, 0.5 * asp);
  vec2 s = 0.5 + p * (1.0 + u_k1 * r2 + u_k2 * r2 * r2) / max(u_zoom, 0.01);
  ${OUT('s')}
}`,
  });

  api.effect({
    id: 'debruitage',
    name: 'Réduction du bruit (spatiale)',
    category: 'Mouvement',
    params: [
      { key: 'strength', label: 'Force', type: 'range', min: 0, max: 1, step: 0.01, default: 0.5 },
      { key: 'radius', label: 'Rayon', type: 'range', min: 1, max: 4, step: 1, default: 2 },
    ],
    // Filtre bilatéral : moyenne des voisins proches en couleur (les contours sont préservés).
    shader: `
void main() {
  vec2 px = 1.0 / u_res;
  vec4 c0 = texture(u_src, v_uv);
  if (u_strength <= 0.0) { outColor = c0; return; }
  int R = int(clamp(u_radius, 1.0, 4.0));
  float sr = 0.02 + 0.2 * u_strength, ss = max(1.0, float(R * R)) * 0.5;
  vec3 acc = vec3(0.0); float tot = 0.0;
  for (int j = -4; j <= 4; j++) for (int i = -4; i <= 4; i++) {
    if (abs(i) > R || abs(j) > R) continue;
    vec3 c = texture(u_src, v_uv + vec2(float(i), float(j)) * px).rgb;
    vec3 d = c - c0.rgb;
    float w = exp(-float(i * i + j * j) / (2.0 * ss)) * exp(-dot(d, d) / (2.0 * sr * sr));
    acc += c * w; tot += w;
  }
  outColor = vec4(acc / tot, c0.a);
}`,
  });

  api.effect({
    id: 'desentrelacement',
    name: 'Désentrelacement',
    category: 'Mouvement',
    params: [
      { key: 'mode', label: 'Méthode', type: 'select', options: [{ value: 'interpoler', label: 'Interpolation' }, { value: 'directionnel', label: 'Directionnelle' }, { value: 'melange', label: 'Mélange' }], default: 'directionnel' },
      { key: 'field', label: 'Trame gardée', type: 'select', options: [{ value: 'haut', label: 'Haute (paire)' }, { value: 'bas', label: 'Basse (impaire)' }], default: 'haut', hidden: (v) => v.mode === 'melange' },
    ],
    shader: `
void main() {
  vec2 up = vec2(0.0, 1.0 / u_res.y), dx = vec2(1.0 / u_res.x, 0.0);
  vec4 c = texture(u_src, v_uv);
  vec4 a = texture(u_src, v_uv + up), b = texture(u_src, v_uv - up);
  if (u_mode > 1.5) { outColor = 0.5 * c + 0.25 * (a + b); return; }
  float row = floor((1.0 - v_uv.y) * u_res.y);
  if (mod(row, 2.0) == u_field) { outColor = c; return; }
  vec4 best = 0.5 * (a + b);
  if (u_mode > 0.5) {
    // Interpolation selon le contour (ELA) : direction où les lignes voisines se ressemblent le plus.
    float bd = length(a.rgb - b.rgb);
    for (int k = -1; k <= 1; k += 2) {
      vec4 p = texture(u_src, v_uv + up + float(k) * dx), q = texture(u_src, v_uv - up - float(k) * dx);
      float d = length(p.rgb - q.rgb);
      if (d < bd) { bd = d; best = 0.5 * (p + q); }
    }
  }
  outColor = best;
}`,
  });

  api.effect({
    id: 'recadrage',
    name: 'Recadrage intelligent',
    category: 'Mouvement',
    params: [
      { key: 'aspect', label: 'Format', type: 'select', options: ASPECTS.map(({ value, label }) => ({ value, label })), default: '9:16' },
      { key: 'cx', label: 'Centre X', type: 'range', min: 0, max: 1, step: 0.001, default: 0.5, group: 'Fenêtre' },
      { key: 'cy', label: 'Centre Y', type: 'range', min: 0, max: 1, step: 0.001, default: 0.5, group: 'Fenêtre' },
      { key: 'zoom', label: 'Zoom', type: 'range', min: 1, max: 4, step: 0.01, default: 1, group: 'Fenêtre' },
    ],
    // Fenêtre du format choisi, découpée dans la source autour du centre, posée au milieu du calque (le reste est transparent).
    shader: `
void main() {
  ${IMG}
  float asp = u_aspect < 0.5 ? 9.0 / 16.0 : u_aspect < 1.5 ? 0.8 : u_aspect < 2.5 ? 1.0 : 4.0 / 3.0;
  float ow = min(1.0, asp / (u_res.x / u_res.y));
  float z = max(u_zoom, 1.0);
  float s = (img.x - 0.5) / ow;
  if (abs(s) > 0.5) { outColor = vec4(0.0); return; }
  float hw = 0.5 * ow / z, hh = 0.5 / z;
  vec2 cen = vec2(clamp(u_cx, hw, 1.0 - hw), clamp(u_cy, hh, 1.0 - hh));
  vec2 src = cen + vec2(s * ow, img.y - 0.5) / z;
  ${OUT('src')}
}`,
  });

  /* ---------- En direct, avec les images voisines (le recalcul en fichier reste proposé pour l'export lourd) ---------- */

  api.effect({
    id: 'ralenti',
    name: 'Ralenti fluide (flux optique)',
    category: 'Mouvement',
    // Image affichée (u_src) et suivante de la source (u_next) ; u_phase = position entre les deux (vitesse < 1).
    frames: { offsets: [1], unit: 'source' },
    textures: { flow: { type: '2d', get: flowTexture } },
    params: [],
    // Flux déjà ramené à l'instant u_phase (live.js) : déformation des deux images, retour au fondu là où elles
    // divergent (occlusions). Même calcul que le recalcul en fichier (interpolateFrame).
    shader: `
void main() {
  vec4 a0 = texture(u_src, v_uv);
  float al = u_phase;
  if (al < 1e-3) { outColor = a0; return; }
  vec4 b0 = texture(u_next, v_uv);
  vec2 f = texture(u_flow, v_uv).rg * vec2(1.0, -1.0);
  vec4 pa = texture(u_src, v_uv - al * f), pb = texture(u_next, v_uv + (1.0 - al) * f);
  float err = dot(abs(pa.rgb - pb.rgb), vec3(85.0));
  float conf = 1.0 / (1.0 + (err / 28.0) * (err / 28.0));
  outColor = mix(mix(a0, b0, al), mix(pa, pb, al), conf);
}`,
  });

  api.effect({
    id: 'debruitage-temporel',
    name: 'Réduction du bruit (temporelle)',
    category: 'Mouvement',
    frames: { offsets: [-2, -1, 1, 2], unit: 'source' },
    params: [
      { key: 'strength', label: 'Force', type: 'range', min: 0, max: 1, step: 0.01, default: 0.6 },
      { key: 'range', label: 'Images voisines', type: 'select', options: [{ value: '1', label: '1 de chaque côté' }, { value: '2', label: '2 de chaque côté' }], default: '2' },
      { key: 'search', label: 'Compensation du mouvement (px)', type: 'range', min: 0, max: 4, step: 1, default: 2, group: 'Avancé' },
    ],
    // Chaque voisine est recalée (recherche de bloc 5×5 dans ±search px) puis moyennée selon sa ressemblance.
    shader: `
vec3 SP[25];
float patchDist(sampler2D t, vec2 off, vec2 px) {
  float d = 0.0;
  for (int k = 0; k < 25; k++) d += dot(abs(SP[k] - texture(t, v_uv + off + vec2(float(k % 5 - 2), float(k / 5 - 2)) * px).rgb), vec3(1.0));
  return d / 75.0;
}
vec3 matched(sampler2D t, vec2 px, out float dist) {
  int R = int(clamp(u_search, 0.0, 4.0));
  float d0 = patchDist(t, vec2(0.0), px), bd = 1e9; vec2 bo = vec2(0.0);
  for (int j = -4; j <= 4; j++) for (int i = -4; i <= 4; i++) {
    if (abs(i) > R || abs(j) > R) continue;
    vec2 o = vec2(float(i), float(j)) * px;
    float d = patchDist(t, o, px);
    if (d < bd) { bd = d; bo = o; }
  }
  // Recalage gardé seulement s'il gagne nettement : sur du bruit seul, le meilleur bloc n'est qu'un hasard
  // corrélé au pixel central, et le moyenner retirerait moins de bruit.
  if (bd > 0.5 * d0) { bd = d0; bo = vec2(0.0); }
  dist = bd;
  return texture(t, v_uv + bo).rgb;
}
void main() {
  vec4 c = texture(u_src, v_uv);
  if (u_strength <= 0.0) { outColor = c; return; }
  vec2 px = 1.0 / u_res;
  for (int k = 0; k < 25; k++) SP[k] = texture(u_src, v_uv + vec2(float(k % 5 - 2), float(k / 5 - 2)) * px).rgb;
  float thr = (4.0 + 60.0 * u_strength) / 255.0, d, w;
  vec3 acc = c.rgb, s; float tot = 1.0;
  s = matched(u_prev, px, d); w = exp(-(d / thr) * (d / thr)); acc += s * w; tot += w;
  s = matched(u_next, px, d); w = exp(-(d / thr) * (d / thr)); acc += s * w; tot += w;
  if (u_range > 0.5) {
    s = matched(u_prev2, px, d); w = exp(-(d / thr) * (d / thr)); acc += s * w; tot += w;
    s = matched(u_next2, px, d); w = exp(-(d / thr) * (d / thr)); acc += s * w; tot += w;
  }
  outColor = vec4(acc / tot, c.a);
}`,
  });

  api.effect({
    id: 'echelle',
    name: 'Mise à l’échelle de qualité',
    category: 'Mouvement',
    // Les vrais pixels de la source (u_raw, résolution d'origine) au lieu de l'agrandissement bilinéaire du moteur.
    textures: { raw: { type: '2d', get: rawTexture } },
    params: [
      { key: 'kernel', label: 'Filtre', type: 'select', options: [{ value: 'lanczos', label: 'Lanczos 3' }, { value: 'bicubique', label: 'Bicubique' }], default: 'lanczos' },
    ],
    shader: `
float lz(float x) { x = abs(x); if (x < 1e-5) return 1.0; if (x >= 3.0) return 0.0; float p = 3.14159265 * x; return 3.0 * sin(p) * sin(p / 3.0) / (p * p); }
float cub(float x) { x = abs(x); return x < 1.0 ? 1.5 * x * x * x - 2.5 * x * x + 1.0 : x < 2.0 ? -0.5 * x * x * x + 2.5 * x * x - 4.0 * x + 2.0 : 0.0; }
void main() {
  vec4 base = texture(u_src, v_uv);
  ivec2 n = textureSize(u_raw, 0);
  vec2 sz = vec2(n);
  if (n.x <= 1 || sz.x >= u_res.x - 0.5) { outColor = base; return; }
  vec2 p = v_uv * sz - 0.5, b = floor(p), f = p - b;
  bool lanczos = u_kernel < 0.5;
  vec4 acc = vec4(0.0); float tot = 0.0;
  for (int j = -2; j <= 3; j++) for (int i = -2; i <= 3; i++) {
    if (!lanczos && (i == -2 || j == -2 || i == 3 || j == 3)) continue;
    float w = lanczos ? lz(float(i) - f.x) * lz(float(j) - f.y) : cub(float(i) - f.x) * cub(float(j) - f.y);
    acc += w * texelFetch(u_raw, clamp(ivec2(b) + ivec2(i, j), ivec2(0), n - 1), 0);
    tot += w;
  }
  outColor = vec4(clamp(acc.rgb / tot, 0.0, 1.0), base.a);
}`,
  });
}
