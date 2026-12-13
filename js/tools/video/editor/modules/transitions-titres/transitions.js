/**
 * transitions.js — Bibliothèque de transitions GLSL (WebGL2, rendu direct dans l'aperçu et l'export).
 *
 * Contrat du cœur : `vec4 transition(vec4 under, vec4 over, float p, vec2 uv)`.
 *   under = ce qui est déjà dessiné sous le clip, over = le clip posé sur under,
 *   p = progression 0 → 1 (entrée) ou 1 → 0 (sortie : l'effet se joue à l'envers).
 * Les uniformes u_layer, u_dst, u_res, u_center… du compositeur sont visibles : on s'en sert pour
 * ré-échantillonner le clip et le fond à d'autres positions (glissement, flou, mosaïque…).
 */

/** Fonctions communes (préfixe vt_) ajoutées devant le corps de chaque transition. */
const COMMON = `
float vt_bounce(float x) {
  if (x < 0.36364) return 7.5625 * x * x;
  if (x < 0.72727) { x -= 0.54545; return 7.5625 * x * x + 0.75; }
  if (x < 0.90909) { x -= 0.81818; return 7.5625 * x * x + 0.9375; }
  x -= 0.95455; return 7.5625 * x * x + 0.984375;
}
float vt_ease(float x) {
  x = clamp(x, 0.0, 1.0);
  int m = int(u_ease + 0.5);
  if (m == 1) return x * x * x;
  if (m == 2) return 1.0 - pow(1.0 - x, 3.0);
  if (m == 3) return x * x * x * (x * (x * 6.0 - 15.0) + 10.0);
  if (m == 4) return vt_bounce(x);
  return x;
}
bool vt_in(vec2 q) { return q.x >= 0.0 && q.y >= 0.0 && q.x <= 1.0 && q.y <= 1.0; }
vec4 vt_layer(vec2 q) {
  vec2 d = q * u_res - u_center;
  float c = cos(u_rot), s = sin(u_rot);
  vec2 l = vec2(c * d.x - s * d.y, s * d.x + c * d.y) / max(u_scale, 1e-6);
  vec2 luv = l / u_layerSize + 0.5;
  if (luv.x < 0.0 || luv.y < 0.0 || luv.x > 1.0 || luv.y > 1.0) return vec4(0.0);
  return texture(u_layer, luv);
}
vec3 vt_under(vec2 q) { return texture(u_dst, q).rgb; }
vec3 vt_over(vec2 q) {
  vec4 s = vt_layer(q);
  return mix(vt_under(q), s.rgb, clamp(s.a * u_opacity, 0.0, 1.0));
}
vec2 vt_dir(float i) {
  int k = int(i + 0.5);
  if (k == 0) return vec2(1.0, 0.0);
  if (k == 1) return vec2(-1.0, 0.0);
  if (k == 2) return vec2(0.0, 1.0);
  if (k == 3) return vec2(0.0, -1.0);
  if (k == 4) return vec2(1.0, 1.0);
  if (k == 5) return vec2(-1.0, 1.0);
  if (k == 6) return vec2(1.0, -1.0);
  return vec2(-1.0, -1.0);
}
float vt_hash(vec2 p) { p = fract(p * vec2(443.897, 441.423)); p += dot(p, p.yx + 19.19); return fract((p.x + p.y) * p.x); }
// 1 = clip visible. s : coordonnée 0..1 qui se découvre quand e passe de 0 à 1.
float vt_reveal(float s, float e, float soft) {
  soft = max(soft, 0.002);
  float t = e * (1.0 + 2.0 * soft) - soft;
  return 1.0 - smoothstep(t - soft, t + soft, s);
}
float vt_aspect() { return u_res.x / u_res.y; }
`;

const EASE = {
  key: 'ease', label: 'Accélération', type: 'select', default: 'linear',
  options: [
    { value: 'linear', label: 'Linéaire' }, { value: 'in', label: 'Départ lent' }, { value: 'out', label: 'Arrivée lente' },
    { value: 'inout', label: 'Douce' }, { value: 'bounce', label: 'Rebond' },
  ],
};
const DIRS8 = [
  { value: 'right', label: 'Vers la droite' }, { value: 'left', label: 'Vers la gauche' }, { value: 'up', label: 'Vers le haut' }, { value: 'down', label: 'Vers le bas' },
  { value: 'ne', label: 'Diagonale ↗' }, { value: 'nw', label: 'Diagonale ↖' }, { value: 'se', label: 'Diagonale ↘' }, { value: 'sw', label: 'Diagonale ↙' },
];
const dir = (n = 8, def = 'right') => ({ key: 'dir', label: 'Direction', type: 'select', default: def, options: DIRS8.slice(0, n) });
const range = (key, label, min, max, step, def) => ({ key, label, type: 'range', min, max, step, default: def });

/** [id, nom, paramètres propres, corps GLSL (e = progression adoucie), durée par défaut]. */
const DEFS = [
  ['fade', 'Fondu', [], 'return vec4(mix(under.rgb, over.rgb, e), 1.0);', 1],
  ['dissolve-linear', 'Fondu enchaîné (lumière linéaire)', [], `
    vec3 a = pow(under.rgb, vec3(2.2)), b = pow(over.rgb, vec3(2.2));
    return vec4(pow(mix(a, b, e), vec3(1.0 / 2.2)), 1.0);`, 1],
  ['dip-black', 'Fondu au noir', [], 'vec3 c = vec3(0.0); return vec4(e < 0.5 ? mix(under.rgb, c, e * 2.0) : mix(c, over.rgb, e * 2.0 - 1.0), 1.0);', 1.5],
  ['dip-white', 'Fondu au blanc', [], 'vec3 c = vec3(1.0); return vec4(e < 0.5 ? mix(under.rgb, c, e * 2.0) : mix(c, over.rgb, e * 2.0 - 1.0), 1.0);', 1.5],
  ['dip-color', 'Fondu vers une couleur', [{ key: 'color', label: 'Couleur', type: 'color', default: '#1e3a8a' }],
    'vec3 c = u_color; return vec4(e < 0.5 ? mix(under.rgb, c, e * 2.0) : mix(c, over.rgb, e * 2.0 - 1.0), 1.0);', 1.5],
  ['wipe', 'Volet', [dir(8), range('soft', 'Bord adouci', 0, 0.5, 0.01, 0.02)], `
    vec2 d = vt_dir(u_dir);
    float s = dot(uv - 0.5, d) / (abs(d.x) + abs(d.y)) + 0.5;
    return vec4(mix(under.rgb, over.rgb, vt_reveal(s, e, u_soft)), 1.0);`, 1],
  ['blinds', 'Volets multiples', [dir(4), range('count', 'Nombre de barres', 2, 40, 1, 8), range('soft', 'Bord adouci', 0, 0.5, 0.01, 0.05)], `
    vec2 d = vt_dir(u_dir);
    bool horiz = abs(d.x) > 0.5;
    float along = horiz ? uv.y : uv.x;
    float f = fract(along * u_count);
    float s = (horiz ? d.x : d.y) > 0.0 ? f : 1.0 - f;
    float m = 1.0 - smoothstep(e - u_soft, e + u_soft + 0.001, s);
    m = e >= 1.0 ? 1.0 : (e <= 0.0 ? 0.0 : m);
    return vec4(mix(under.rgb, over.rgb, m), 1.0);`, 1],
  ['slide', 'Glissement', [dir(4)], `
    vec2 q = uv + vt_dir(u_dir) * (1.0 - e);
    vec4 L = vt_in(q) ? vt_layer(q) : vec4(0.0);
    return vec4(mix(under.rgb, L.rgb, clamp(L.a * u_opacity, 0.0, 1.0)), 1.0);`, 0.8],
  ['push', 'Poussée', [dir(4)], `
    vec2 d = vt_dir(u_dir);
    vec2 qo = uv + d * (1.0 - e), qu = uv - d * e;
    if (vt_in(qo)) return vec4(vt_over(qo), 1.0);
    return vec4(vt_under(clamp(qu, 0.0, 1.0)), 1.0);`, 0.8],
  ['zoom-in', 'Zoom avant', [range('amount', 'Amplitude', 0.1, 4, 0.05, 1.5)], `
    float s = mix(1.0 + u_amount, 1.0, e);
    vec2 q = (uv - 0.5) / s + 0.5;
    vec4 L = vt_in(q) ? vt_layer(q) : vec4(0.0);
    vec3 o = mix(under.rgb, L.rgb, clamp(L.a * u_opacity, 0.0, 1.0));
    return vec4(mix(under.rgb, o, e), 1.0);`, 1],
  ['zoom-out', 'Zoom arrière', [range('amount', 'Amplitude', 0.1, 4, 0.05, 1.5)], `
    float s = mix(1.0 / (1.0 + u_amount), 1.0, e);
    vec2 q = (uv - 0.5) / s + 0.5;
    vec4 L = vt_in(q) ? vt_layer(q) : vec4(0.0);
    vec3 o = mix(under.rgb, L.rgb, clamp(L.a * u_opacity, 0.0, 1.0));
    return vec4(mix(under.rgb, o, e), 1.0);`, 1],
  ['spin', 'Rotation', [
    { key: 'way', label: 'Sens', type: 'select', default: 'cw', options: [{ value: 'cw', label: 'Horaire' }, { value: 'ccw', label: 'Anti-horaire' }] },
    range('turns', 'Tours', 0.1, 3, 0.05, 0.5)], `
    float a = (1.0 - e) * u_turns * 6.2831853 * (u_way > 0.5 ? -1.0 : 1.0);
    float s = mix(0.15, 1.0, e);
    float asp = vt_aspect();
    vec2 d = (uv - 0.5) * vec2(asp, 1.0);
    float c = cos(a), sn = sin(a);
    d = vec2(c * d.x - sn * d.y, sn * d.x + c * d.y) / s;
    vec2 q = d / vec2(asp, 1.0) + 0.5;
    vec4 L = vt_in(q) ? vt_layer(q) : vec4(0.0);
    vec3 o = mix(under.rgb, L.rgb, clamp(L.a * u_opacity, 0.0, 1.0));
    return vec4(mix(under.rgb, o, smoothstep(0.0, 0.6, e)), 1.0);`, 1.2],
  ['iris', 'Iris', [
    { key: 'shape', label: 'Forme', type: 'select', default: 'circle', options: [{ value: 'circle', label: 'Cercle' }, { value: 'rect', label: 'Rectangle' }, { value: 'diamond', label: 'Losange' }] },
    { key: 'invert', label: 'Fermer vers le centre', type: 'checkbox', default: false },
    range('soft', 'Bord adouci', 0, 0.5, 0.01, 0.03)], `
    vec2 d = uv - 0.5;
    float r;
    if (u_shape < 0.5) r = length(d * vec2(vt_aspect(), 1.0)) / (0.5 * length(vec2(vt_aspect(), 1.0)));
    else if (u_shape < 1.5) r = max(abs(d.x), abs(d.y)) * 2.0;
    else r = (abs(d.x) + abs(d.y)) * 1.0;
    r = u_invert > 0.5 ? 1.0 - r : r;
    return vec4(mix(under.rgb, over.rgb, vt_reveal(r, e, u_soft)), 1.0);`, 1],
  ['clock', 'Horloge', [
    { key: 'way', label: 'Sens', type: 'select', default: 'cw', options: [{ value: 'cw', label: 'Horaire' }, { value: 'ccw', label: 'Anti-horaire' }] },
    range('soft', 'Bord adouci', 0, 0.3, 0.01, 0.01)], `
    vec2 d = uv - 0.5;
    float a = fract(atan(d.x, d.y) / 6.2831853);
    a = u_way > 0.5 ? 1.0 - a : a;
    return vec4(mix(under.rgb, over.rgb, vt_reveal(a, e, u_soft)), 1.0);`, 1],
  ['mosaic', 'Mosaïque', [range('blocks', 'Blocs (largeur)', 4, 128, 1, 24)], `
    float k = sin(3.14159265 * e);
    float cells = mix(2000.0, u_blocks, min(1.0, k * 3.0));
    vec2 grid = vec2(cells, cells / vt_aspect());
    vec2 q = (floor(uv * grid) + 0.5) / grid;
    return vec4(mix(vt_under(q), vt_over(q), e), 1.0);`, 1],
  ['dissolve', 'Dissolution', [range('grain', 'Finesse du grain', 10, 400, 1, 120), range('soft', 'Bord adouci', 0, 0.3, 0.01, 0.04)], `
    vec2 cell = floor(uv * vec2(u_grain, u_grain / vt_aspect()));
    float n = vt_hash(cell);
    return vec4(mix(under.rgb, over.rgb, vt_reveal(n, e, u_soft)), 1.0);`, 1],
  ['blur', 'Flou', [range('amount', 'Intensité', 0, 0.2, 0.005, 0.05)], `
    float rad = u_amount * sin(3.14159265 * e);
    vec3 a = vec3(0.0), b = vec3(0.0);
    for (int i = 0; i < 20; i++) {
      float fi = float(i) + 0.5;
      float ang = fi * 2.399963;
      vec2 o = vec2(cos(ang), sin(ang)) * sqrt(fi / 20.0) * rad * vec2(1.0, vt_aspect());
      vec2 q = clamp(uv + o, 0.0, 1.0);
      a += vt_under(q); b += vt_over(q);
    }
    return vec4(mix(a, b, e) / 20.0, 1.0);`, 1],
  ['glitch', 'Glitch', [range('intensity', 'Intensité', 0.1, 1, 0.05, 0.6), range('bands', 'Bandes', 4, 60, 1, 18)], `
    float k = sin(3.14159265 * e);
    float step_ = floor(p * 24.0);
    float band = floor(uv.y * u_bands);
    float r = vt_hash(vec2(band, step_));
    float sh = (r > 0.55 ? (r - 0.55) : 0.0) * u_intensity * 0.5 * k * (vt_hash(vec2(band, step_ + 3.0)) > 0.5 ? 1.0 : -1.0);
    float off = 0.012 * u_intensity * k;
    float pick = step(vt_hash(vec2(band, 7.0)), e);
    vec3 col;
    for (int c = 0; c < 3; c++) {
      vec2 q = clamp(uv + vec2(sh + (float(c) - 1.0) * off, 0.0), 0.0, 1.0);
      vec3 s = pick > 0.5 ? vt_over(q) : vt_under(q);
      col[c] = s[c];
    }
    return vec4(col, 1.0);`, 0.8],
  ['cube', 'Cube', [dir(2, 'left')], `
    bool flip = u_dir < 0.5;
    vec2 w = uv; if (flip) w.x = 1.0 - w.x;
    float xb = 1.0 - e;
    vec3 col = vec3(0.0);
    if (w.x < xb) {
      float ux = w.x / max(xb, 1e-4);
      float hs = 1.0 - 0.3 * e * (1.0 - ux);
      vec2 q = vec2(ux, (w.y - 0.5) / hs + 0.5);
      if (q.y >= 0.0 && q.y <= 1.0) { if (flip) q.x = 1.0 - q.x; col = vt_under(q) * (1.0 - 0.45 * e); }
    } else {
      float ux = (w.x - xb) / max(e, 1e-4);
      float hs = 1.0 - 0.3 * (1.0 - e) * ux;
      vec2 q = vec2(ux, (w.y - 0.5) / hs + 0.5);
      if (q.y >= 0.0 && q.y <= 1.0) { if (flip) q.x = 1.0 - q.x; col = vt_over(q) * (0.55 + 0.45 * e); }
    }
    return vec4(col, 1.0);`, 1.2],
  ['page', 'Page tournée', [dir(2, 'left')], `
    bool flip = u_dir < 0.5;
    vec2 w = uv; if (flip) w.x = 1.0 - w.x;
    float f = 1.0 - e;
    vec3 col;
    if (w.x > f) {
      col = vt_over(uv);
    } else if (w.x > 2.0 * f - 1.0 && 2.0 * f - w.x <= 1.0) {
      float u = 2.0 * f - w.x;
      vec2 q = vec2(u, w.y); if (flip) q.x = 1.0 - q.x;
      float sh = smoothstep(0.0, 0.25, f - w.x);
      col = vt_under(q) * mix(0.55, 0.9, sh);
    } else {
      vec2 q = w; if (flip) q.x = 1.0 - q.x;
      col = vt_under(q);
    }
    return vec4(col, 1.0);`, 1.2],
];

export function registerTransitions(api) {
  for (const [id, name, extra, body, duration] of DEFS) {
    api.transition({
      id, name, duration,
      params: [EASE, ...extra],
      glsl: `${COMMON}
vec4 transition(vec4 under, vec4 over, float p, vec2 uv) {
  if (p <= 0.0) return vec4(under.rgb, 1.0);
  if (p >= 1.0) return over;
  float e = vt_ease(p);
  ${body}
}`,
    });
  }
}

export const TRANSITION_IDS = DEFS.map((d) => d[0]);
