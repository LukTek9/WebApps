/**
 * Incrustation (chroma key, luma key) et masques.
 * Masques : déclarés au moteur (api.mask) → clip.masks (détourage) et fx.masks (effet limité à une zone), réglés dans
 * l'inspecteur. Les anciens effets « Masque … » restent rendus pour les projets existants (cachés de la bibliothèque).
 */
import { R, S, C, K } from './params.js';
import { PM, MASK_TAIL } from './glsl.js';

const MODES = ['Garder l’intérieur', 'Ajouter à la zone visible', 'Retirer l’intérieur'];
const maskCommon = (cx = 50, cy = 50) => [
  S('mode', 'Opération', MODES), C('invert', 'Inverser'),
  R('feather', 'Adoucissement (% de la hauteur)', 0, 30, 0, 0.1), R('expand', 'Expansion (% de la hauteur)', -50, 50, 0, 0.1), C('show', 'Afficher la zone'),
];

export function registerKeyMask(api) {
  api.effect({
    id: 'chroma-key', name: 'Incrustation chroma (vert / bleu)', category: 'Incrustation',
    params: [S('target', 'Couleur à retirer', ['Vert', 'Bleu', 'Personnalisée']), K('keyColor', 'Couleur personnalisée', '#00ff00'),
      R('tolerance', 'Tolérance', 0, 1, 0.35), R('softness', 'Adoucissement', 0, 1, 0.1), R('spill', 'Suppression des reflets', 0, 1, 0.5)],
    shader: `
vec2 cbcr(vec3 c) { return vec2(-0.168736 * c.r - 0.331264 * c.g + 0.5 * c.b, 0.5 * c.r - 0.418688 * c.g - 0.081312 * c.b); }
void main() {
  vec4 c = texture(u_src, v_uv);
  vec3 key = u_target < 0.5 ? vec3(0.0, 1.0, 0.0) : (u_target < 1.5 ? vec3(0.0, 0.0, 1.0) : u_keyColor);
  float d = distance(cbcr(c.rgb), cbcr(key));
  float a = smoothstep(u_tolerance, u_tolerance + max(u_softness, 0.002), d);
  // reflets : le canal dominant de la clé est ramené à la moyenne des deux autres
  float mx = max(key.r, max(key.g, key.b));
  vec3 m = step(vec3(mx - 1e-4), key);
  vec3 o = vec3(1.0) - m;
  float other = dot(c.rgb, o) / max(dot(o, vec3(1.0)), 1.0);
  float own = dot(c.rgb, m) / max(dot(m, vec3(1.0)), 1.0);
  // clé neutre (gris) : pas de canal dominant, pas de reflet à retirer
  float neutral = 1.0 - step(0.05, mx - min(key.r, min(key.g, key.b)));
  vec3 rgb = c.rgb - m * max(0.0, own - other) * u_spill * (1.0 - neutral);
  outColor = vec4(rgb, c.a * a);
}`,
  });

  api.effect({
    id: 'luma-key', name: 'Incrustation sur la luminance', category: 'Incrustation',
    params: [S('mode', 'Retirer', ['Les zones sombres', 'Les zones claires']), R('threshold', 'Seuil', 0, 1, 0.3), R('softness', 'Adoucissement', 0, 1, 0.1)],
    shader: `${PM}
void main() {
  vec4 c = texture(u_src, v_uv);
  float l = luma(c.rgb);
  float a = u_mode < 0.5 ? smoothstep(u_threshold, u_threshold + max(u_softness, 0.002), l) : 1.0 - smoothstep(u_threshold, u_threshold + max(u_softness, 0.002), l);
  outColor = vec4(c.rgb, c.a * a);
}`,
  });

  /** Rotation de p (pixels) autour de l'origine, sens horaire pour un angle positif (Y vers le haut). */
  const ROT = 'vec2 rotP(vec2 p, float deg) { float a = radians(deg), c = cos(a), s = sin(a); return vec2(c * p.x + s * p.y, -s * p.x + c * p.y); }';

  api.effect({
    id: 'masque-rectangle', name: 'Masque rectangle (ancien effet)', category: 'Masque', hidden: true,
    params: [R('cx', 'Centre X (%)', -50, 150, 50, 0.1), R('cy', 'Centre Y (%)', -50, 150, 50, 0.1), R('w', 'Largeur (%)', 0, 200, 50, 0.1), R('h', 'Hauteur (%)', 0, 200, 50, 0.1),
      R('rotation', 'Rotation (°)', -180, 180, 0, 0.5), R('round', 'Coins arrondis (%)', 0, 100, 0, 0.5), ...maskCommon()],
    shader: `${ROT}${MASK_TAIL}
void main() {
  vec2 p = rotP((v_uv - vec2(u_cx * 0.01, 1.0 - u_cy * 0.01)) * u_res, u_rotation);
  vec2 b = vec2(u_w, u_h) * 0.01 * u_res * 0.5;
  float r = u_round * 0.01 * min(b.x, b.y);
  vec2 q = abs(p) - b + r;
  applyMask(length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r);
}`,
  });

  api.effect({
    id: 'masque-ellipse', name: 'Masque ellipse (ancien effet)', category: 'Masque', hidden: true,
    params: [R('cx', 'Centre X (%)', -50, 150, 50, 0.1), R('cy', 'Centre Y (%)', -50, 150, 50, 0.1), R('w', 'Largeur (%)', 0, 200, 50, 0.1), R('h', 'Hauteur (%)', 0, 200, 50, 0.1),
      R('rotation', 'Rotation (°)', -180, 180, 0, 0.5), ...maskCommon()],
    shader: `${ROT}${MASK_TAIL}
void main() {
  vec2 p = rotP((v_uv - vec2(u_cx * 0.01, 1.0 - u_cy * 0.01)) * u_res, u_rotation);
  vec2 b = max(vec2(u_w, u_h) * 0.01 * u_res * 0.5, vec2(0.5));
  applyMask((length(p / b) - 1.0) * min(b.x, b.y));
}`,
  });

  // Polygone jusqu'à 8 points ; « courbure » 0 = segments droits, 1 = courbe de Catmull-Rom passant par les points.
  const octagon = (i) => [50 + 25 * Math.sin((i * Math.PI) / 4), 50 - 25 * Math.cos((i * Math.PI) / 4)].map((v) => Math.round(v * 10) / 10);
  const pts = [];
  for (let i = 0; i < 8; i++) {
    const [x, y] = octagon(i);
    // Points au-delà du nombre choisi masqués ; tous rangés dans un bloc repliable.
    const more = (v) => i >= Number(v.count);
    pts.push(...[R(`p${i + 1}x`, `Point ${i + 1} X (%)`, -50, 150, x, 0.1), R(`p${i + 1}y`, `Point ${i + 1} Y (%)`, -50, 150, y, 0.1)].map((p) => ({ ...p, group: 'Points', hidden: more })));
  }
  api.effect({
    id: 'masque-polygone', name: 'Masque polygone / courbe (ancien effet)', category: 'Masque', hidden: true,
    params: [R('count', 'Nombre de points', 3, 8, 8, 1), R('curve', 'Courbure', 0, 1, 0), ...maskCommon(), ...pts],
    shader: `${MASK_TAIL}${POLY}
void main() { applyMask(polyDist(v_uv)); }`,
  });

  /* ---------- Masques du moteur (clip.masks, fx.masks) : mêmes réglages, distances exactes ---------- */
  const COVER = `
float cover(float d) {
  float w = max(u_feather * 0.01 * u_res.y, 0.75);
  return 1.0 - smoothstep(-w, w, d - u_expand * 0.01 * u_res.y);
}`;
  const edge = [R('feather', 'Adoucissement (% de la hauteur)', 0, 30, 0, 0.1), R('expand', 'Expansion (% de la hauteur)', -50, 50, 0, 0.1)];
  const box = [R('cx', 'Centre X (%)', -50, 150, 50, 0.1), R('cy', 'Centre Y (%)', -50, 150, 50, 0.1), R('w', 'Largeur (%)', 0, 200, 50, 0.1), R('h', 'Hauteur (%)', 0, 200, 50, 0.1), R('rotation', 'Rotation (°)', -180, 180, 0, 0.5)];
  api.mask({
    id: 'rectangle', name: 'Rectangle (arrondi, pivoté)', params: [...box, R('round', 'Coins arrondis (%)', 0, 100, 0, 0.5), ...edge],
    glsl: `${ROT}${COVER}
float mask(vec2 uv) {
  vec2 p = rotP((uv - vec2(u_cx * 0.01, 1.0 - u_cy * 0.01)) * u_res, u_rotation);
  vec2 b = vec2(u_w, u_h) * 0.01 * u_res * 0.5;
  float r = u_round * 0.01 * min(b.x, b.y);
  vec2 q = abs(p) - b + r;
  return cover(length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r);
}`,
  });
  api.mask({
    id: 'ellipse', name: 'Ellipse (pivotée)', params: [...box, ...edge],
    // Distance exacte au bord (point le plus proche, itérations) : adoucissement régulier tout autour.
    glsl: `${ROT}${COVER}
float sdEllipse(vec2 p, vec2 ab) {
  vec2 q = abs(p), t = vec2(0.70710678);
  vec2 k = vec2(ab.x * ab.x - ab.y * ab.y, ab.y * ab.y - ab.x * ab.x) / ab;
  for (int i = 0; i < 6; i++) {
    vec2 e = k * t * t * t, r = ab * t - e, qq = q - e;
    t = clamp((qq * length(r) / max(length(qq), 1e-6) + e) / ab, 0.0, 1.0);
    t /= max(length(t), 1e-6);
  }
  return length(ab * t - q) * (dot(q / ab, q / ab) < 1.0 ? -1.0 : 1.0);
}
float mask(vec2 uv) {
  vec2 p = rotP((uv - vec2(u_cx * 0.01, 1.0 - u_cy * 0.01)) * u_res, u_rotation);
  return cover(sdEllipse(p, max(vec2(u_w, u_h) * 0.01 * u_res * 0.5, vec2(0.5))));
}`,
  });
  api.mask({
    id: 'polygone', name: 'Polygone / courbe', params: [R('count', 'Nombre de points', 3, 8, 8, 1), R('curve', 'Courbure', 0, 1, 0), ...edge, ...pts],
    glsl: `${COVER}${POLY}
float mask(vec2 uv) { return cover(polyDist(uv)); }`,
  });
}

/** Polygone jusqu'à 8 points (« % » depuis le haut à gauche) : distance signée en pixels, négative dedans. */
const POLY = `
float segDist(vec2 p, vec2 a, vec2 b) { vec2 pa = p - a, ba = b - a; return length(pa - ba * clamp(dot(pa, ba) / max(dot(ba, ba), 1e-6), 0.0, 1.0)); }
float polyDist(vec2 uv) {
  vec2 P[8];
  P[0] = vec2(u_p1x, u_p1y); P[1] = vec2(u_p2x, u_p2y); P[2] = vec2(u_p3x, u_p3y); P[3] = vec2(u_p4x, u_p4y);
  P[4] = vec2(u_p5x, u_p5y); P[5] = vec2(u_p6x, u_p6y); P[6] = vec2(u_p7x, u_p7y); P[7] = vec2(u_p8x, u_p8y);
  int n = int(u_count + 0.5);
  for (int i = 0; i < 8; i++) P[i] = vec2(P[i].x * 0.01, 1.0 - P[i].y * 0.01) * u_res;
  vec2 p = uv * u_res;
  float dmin = 1e9; bool inside = false;
  for (int i = 0; i < 8; i++) {
    if (i >= n) break;
    vec2 p0 = P[i], p1 = P[(i + 1) % n];
    vec2 m0 = u_curve * 0.5 * (p1 - P[(i + n - 1) % n]), m1 = u_curve * 0.5 * (P[(i + 2) % n] - p0);
    vec2 a = p0;
    for (int k = 1; k <= 8; k++) {
      float t = float(k) / 8.0, t2 = t * t, t3 = t2 * t;
      vec2 b = (2.0 * t3 - 3.0 * t2 + 1.0) * p0 + (t3 - 2.0 * t2 + t) * m0 + (-2.0 * t3 + 3.0 * t2) * p1 + (t3 - t2) * m1;
      dmin = min(dmin, segDist(p, a, b));
      if ((a.y > p.y) != (b.y > p.y) && p.x < (b.x - a.x) * (p.y - a.y) / (b.y - a.y) + a.x) inside = !inside;
      a = b;
    }
  }
  return inside ? -dmin : dmin;
}`;
