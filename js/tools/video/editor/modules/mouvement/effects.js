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

export function registerEffects(api) {
  api.effect({
    id: 'stabilisation',
    name: 'Stabilisation',
    category: 'Mouvement',
    params: [
      { key: 'dx', label: 'Décalage X (%)', type: 'range', min: -50, max: 50, step: 0.01, default: 0 },
      { key: 'dy', label: 'Décalage Y (%)', type: 'range', min: -50, max: 50, step: 0.01, default: 0 },
      { key: 'rot', label: 'Rotation (°)', type: 'range', min: -45, max: 45, step: 0.01, default: 0 },
      { key: 'zoom', label: 'Zoom', type: 'range', min: 0.5, max: 3, step: 0.001, default: 1 },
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
      { key: 'vx', label: 'Mouvement X (%/image)', type: 'range', min: -30, max: 30, step: 0.01, default: 0 },
      { key: 'vy', label: 'Mouvement Y (%/image)', type: 'range', min: -30, max: 30, step: 0.01, default: 0 },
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
      { key: 'field', label: 'Trame gardée', type: 'select', options: [{ value: 'haut', label: 'Haute (paire)' }, { value: 'bas', label: 'Basse (impaire)' }], default: 'haut' },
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
      { key: 'cx', label: 'Centre X', type: 'range', min: 0, max: 1, step: 0.001, default: 0.5 },
      { key: 'cy', label: 'Centre Y', type: 'range', min: 0, max: 1, step: 0.001, default: 0.5 },
      { key: 'zoom', label: 'Zoom', type: 'range', min: 1, max: 4, step: 0.01, default: 1 },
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
}
