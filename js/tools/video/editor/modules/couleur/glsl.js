/**
 * glsl.js — Shaders et paramètres des effets d'étalonnage (module « couleur »).
 * Les en-têtes (u_src, v_uv, outColor, u_res, u_<clé>) sont fournis par le compositeur.
 */

/** Paramètre de comparaison avant/après : trait vertical, à gauche = image d'origine de l'effet. */
export const SPLIT = { key: 'split', label: 'Comparer (avant | après)', type: 'range', min: 0, max: 1, step: 0.01, default: 0 };

const COMMON = `
const vec3 LW = vec3(0.2126, 0.7152, 0.0722);
vec3 rgb2hsv(vec3 c) {
  vec4 K = vec4(0.0, -1.0 / 3.0, 2.0 / 3.0, -1.0);
  vec4 p = mix(vec4(c.bg, K.wz), vec4(c.gb, K.xy), step(c.b, c.g));
  vec4 q = mix(vec4(p.xyw, c.r), vec4(c.r, p.yzx), step(p.x, c.r));
  float d = q.x - min(q.w, q.y);
  return vec3(abs(q.z + (q.w - q.y) / (6.0 * d + 1e-10)), d / (q.x + 1e-10), q.x);
}
vec3 hsv2rgb(vec3 c) {
  vec4 K = vec4(1.0, 2.0 / 3.0, 1.0 / 3.0, 3.0);
  vec3 p = abs(fract(c.xxx + K.xyz) * 6.0 - K.www);
  return c.z * mix(K.xxx, clamp(p - K.xxx, 0.0, 1.0), c.y);
}
vec4 finish(vec4 src, vec3 graded) {
  vec3 o = clamp(graded, 0.0, 1.0);
  if (u_split > 0.0 && u_split < 1.0) {
    float d = v_uv.x - u_split;
    if (d < 0.0) o = src.rgb; else if (d < 1.5 / u_res.x) o = vec3(1.0);
  }
  return vec4(o, src.a);
}
`;

const range = (key, label, min, max, def, step = 0.01) => ({ key, label, type: 'range', min, max, step, default: def });

/** Roue : r, g, b (teinte) + maître. */
const wheel = (p, label, amp) => [
  range(`${p}M`, `${label} : maître`, -amp, amp, 0, 0.005),
  range(`${p}R`, `${label} : rouge`, -amp, amp, 0, 0.005),
  range(`${p}G`, `${label} : vert`, -amp, amp, 0, 0.005),
  range(`${p}B`, `${label} : bleu`, -amp, amp, 0, 0.005),
];

/** Amplitude maximale (puck au bord) de chaque roue, partagée avec le panneau. */
export const WHEELS = { lift: { label: 'Lift', amp: 0.3 }, gam: { label: 'Gamma', amp: 0.5 }, gain: { label: 'Gain', amp: 0.5 }, off: { label: 'Offset', amp: 0.15 } };

export const PRIMAIRE = {
  id: 'primaire',
  name: 'Étalonnage primaire',
  category: 'Couleur',
  params: [
    range('exposure', 'Exposition (IL)', -4, 4, 0),
    range('temp', 'Température', -1, 1, 0),
    range('tint', 'Teinte', -1, 1, 0),
    range('contrast', 'Contraste', 0, 2, 1),
    range('pivot', 'Pivot', 0.05, 0.95, 0.435),
    range('shadows', 'Ombres', -1, 1, 0),
    range('highlights', 'Hautes lumières', -1, 1, 0),
    range('saturation', 'Saturation', 0, 2, 1),
    range('vibrance', 'Vibrance', -1, 1, 0),
    ...wheel('lift', 'Lift', WHEELS.lift.amp), ...wheel('gam', 'Gamma', WHEELS.gam.amp),
    ...wheel('gain', 'Gain', WHEELS.gain.amp), ...wheel('off', 'Offset', WHEELS.off.amp),
    SPLIT,
  ],
  shader: `${COMMON}
void main() {
  vec4 s = texture(u_src, v_uv);
  vec3 c = s.rgb * exp2(u_exposure);
  c *= vec3(1.0 + 0.4 * u_temp, 1.0 - 0.4 * u_tint, 1.0 - 0.4 * u_temp);
  c += vec3(u_offR, u_offG, u_offB) + u_offM;
  vec3 G = vec3(1.0) + vec3(u_gainR, u_gainG, u_gainB) + u_gainM;
  vec3 L = vec3(u_liftR, u_liftG, u_liftB) + u_liftM;
  c = c * G + L * (1.0 - c);
  vec3 gm = max(vec3(0.1), vec3(1.0) + vec3(u_gamR, u_gamG, u_gamB) + u_gamM);
  c = pow(max(c, 0.0), 1.0 / gm);
  float l = dot(c, LW);
  c += 0.5 * u_shadows * (1.0 - smoothstep(0.0, 0.5, l)) + 0.5 * u_highlights * smoothstep(0.5, 1.0, l);
  c = (c - u_pivot) * u_contrast + u_pivot;
  l = dot(c, LW);
  c = mix(vec3(l), c, u_saturation);
  float chroma = max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b));
  c = mix(vec3(dot(c, LW)), c, 1.0 + u_vibrance * (1.0 - chroma));
  outColor = finish(s, c);
}`,
};

/** Points fixes d'une courbe RVB : x = 0, 1/4, 1/2, 3/4, 1. */
export const CURVE_XS = [0, 0.25, 0.5, 0.75, 1];
export const CURVES = [['m', 'Maîtresse'], ['r', 'Rouge'], ['g', 'Vert'], ['b', 'Bleu']];
export const curveKeys = (c) => CURVE_XS.map((_, i) => `${c}${i}`);

export const COURBES = {
  id: 'courbes',
  name: 'Courbes RVB',
  category: 'Couleur',
  params: [
    ...CURVES.flatMap(([c, name]) => CURVE_XS.map((x, i) => range(`${c}${i}`, `${name} ${i + 1}`, 0, 1, x, 0.005))),
    SPLIT,
  ],
  shader: `${COMMON}
float cr(float x, float k[5]) {
  float f = clamp(x, 0.0, 1.0) * 4.0;
  int i = min(int(floor(f)), 3);
  float t = f - float(i);
  float p0 = k[max(i - 1, 0)], p1 = k[i], p2 = k[i + 1], p3 = k[min(i + 2, 4)];
  return clamp(0.5 * ((2.0 * p1) + (-p0 + p2) * t + (2.0 * p0 - 5.0 * p1 + 4.0 * p2 - p3) * t * t + (-p0 + 3.0 * p1 - 3.0 * p2 + p3) * t * t * t), 0.0, 1.0);
}
void main() {
  vec4 s = texture(u_src, v_uv);
  float M[5] = float[5](u_m0, u_m1, u_m2, u_m3, u_m4);
  float R[5] = float[5](u_r0, u_r1, u_r2, u_r3, u_r4);
  float G[5] = float[5](u_g0, u_g1, u_g2, u_g3, u_g4);
  float B[5] = float[5](u_b0, u_b1, u_b2, u_b3, u_b4);
  vec3 c = vec3(cr(cr(s.r, R), M), cr(cr(s.g, G), M), cr(cr(s.b, B), M));
  outColor = finish(s, c);
}`,
};

/** Courbes teinte vs teinte / saturation / luminance : 6 points (rouge, jaune, vert, cyan, bleu, magenta). */
export const HUE_NAMES = ['Rouge', 'Jaune', 'Vert', 'Cyan', 'Bleu', 'Magenta'];
export const HUE_CURVES = [['hh', 'Teinte vs teinte', -0.5, 0.5, 0], ['hs', 'Teinte vs saturation', 0, 2, 1], ['hl', 'Teinte vs luminance', -0.5, 0.5, 0]];
export const hueKeys = (c) => HUE_NAMES.map((_, i) => `${c}${i}`);

export const TEINTE_VS = {
  id: 'teinte-vs',
  name: 'Courbes teinte',
  category: 'Couleur',
  params: [
    ...HUE_CURVES.flatMap(([c, name, lo, hi, def]) => HUE_NAMES.map((n, i) => range(`${c}${i}`, `${name} : ${n}`, lo, hi, def, 0.005))),
    SPLIT,
  ],
  shader: `${COMMON}
float at(float k[6], float h) {
  float f = h * 6.0;
  int i = int(floor(f)) % 6;
  return mix(k[i], k[(i + 1) % 6], smoothstep(0.0, 1.0, fract(f)));
}
void main() {
  vec4 s = texture(u_src, v_uv);
  float HH[6] = float[6](u_hh0, u_hh1, u_hh2, u_hh3, u_hh4, u_hh5);
  float HS[6] = float[6](u_hs0, u_hs1, u_hs2, u_hs3, u_hs4, u_hs5);
  float HL[6] = float[6](u_hl0, u_hl1, u_hl2, u_hl3, u_hl4, u_hl5);
  vec3 v = rgb2hsv(s.rgb);
  float w = smoothstep(0.0, 0.15, v.y);
  float h0 = v.x;
  v.x = fract(h0 + at(HH, h0) * w + 1.0);
  v.y = clamp(v.y * at(HS, h0), 0.0, 1.0);
  v.z = clamp(v.z + at(HL, h0) * v.y, 0.0, 1.0);
  outColor = finish(s, hsv2rgb(v));
}`,
};

/** Sélection secondaire : qualificateur HSL ∩ fenêtre (cercle / rectangle / dégradé), flou, correction. */
export const SHAPES = [{ value: 'none', label: 'Aucune' }, { value: 'circle', label: 'Cercle' }, { value: 'rect', label: 'Rectangle' }, { value: 'grad', label: 'Dégradé' }];

export const SECONDAIRE = {
  id: 'secondaire',
  name: 'Sélection secondaire',
  category: 'Couleur',
  params: [
    { key: 'qOn', label: 'Qualificateur actif', type: 'checkbox', default: true },
    range('hueC', 'Teinte : centre (°)', 0, 360, 0, 1), range('hueW', 'Teinte : largeur (°)', 0, 360, 360, 1), range('hueS', 'Teinte : douceur (°)', 0, 90, 10, 1),
    range('satLo', 'Saturation : min', 0, 1, 0), range('satHi', 'Saturation : max', 0, 1, 1), range('satS', 'Saturation : douceur', 0, 0.5, 0.05),
    range('lumLo', 'Luminance : min', 0, 1, 0), range('lumHi', 'Luminance : max', 0, 1, 1), range('lumS', 'Luminance : douceur', 0, 0.5, 0.05),
    { key: 'qInv', label: 'Inverser la sélection', type: 'checkbox', default: false },
    { key: 'shape', label: 'Fenêtre', type: 'select', options: SHAPES, default: 'none' },
    range('wx', 'Fenêtre : centre X', 0, 1, 0.5), range('wy', 'Fenêtre : centre Y', 0, 1, 0.5),
    range('ww', 'Fenêtre : demi-largeur', 0.01, 1, 0.25), range('wh', 'Fenêtre : demi-hauteur', 0.01, 1, 0.25),
    range('wrot', 'Fenêtre : rotation (°)', -180, 180, 0, 0.5), range('wsoft', 'Fenêtre : douceur', 0, 1, 0.1),
    { key: 'wInv', label: 'Inverser la fenêtre', type: 'checkbox', default: false },
    range('blur', 'Flou du masque', 0, 1, 0),
    { key: 'matte', label: 'Afficher le masque', type: 'checkbox', default: false },
    range('cHue', 'Correction : teinte (°)', -180, 180, 0, 1), range('cSat', 'Correction : saturation', 0, 2, 1),
    range('cLum', 'Correction : luminosité', -1, 1, 0), range('cGain', 'Correction : gain', 0, 2, 1),
    range('cTemp', 'Correction : température', -1, 1, 0), range('cTint', 'Correction : teinte (vert/magenta)', -1, 1, 0),
    SPLIT,
  ],
  shader: `${COMMON}
float band(float v, float lo, float hi, float soft) {
  float e = soft + 1e-4;
  return smoothstep(lo - e, lo, v) * (1.0 - smoothstep(hi, hi + e, v));
}
float qual(vec3 c) {
  if (u_qOn < 0.5) return 1.0;
  vec3 v = rgb2hsv(c);
  float d = abs(fract(v.x - u_hueC / 360.0 + 0.5) - 0.5) * 360.0;
  float mh = u_hueW >= 359.0 ? 1.0 : 1.0 - smoothstep(u_hueW * 0.5, u_hueW * 0.5 + u_hueS + 1e-3, d);
  float m = mh * band(v.y, u_satLo, u_satHi, u_satS) * band(dot(c, LW), u_lumLo, u_lumHi, u_lumS);
  return u_qInv > 0.5 ? 1.0 - m : m;
}
float win(vec2 uv) {
  int sh = int(u_shape + 0.5);
  if (sh == 0) return 1.0;
  float a = radians(u_wrot);
  vec2 d = (uv - vec2(u_wx, u_wy)) * u_res;
  d = vec2(cos(a) * d.x + sin(a) * d.y, -sin(a) * d.x + cos(a) * d.y);
  vec2 q = d / (vec2(u_ww, u_wh) * u_res);
  float s = u_wsoft + 1e-3;
  float m;
  if (sh == 1) m = 1.0 - smoothstep(1.0 - s, 1.0, length(q));
  else if (sh == 2) m = 1.0 - smoothstep(1.0 - s, 1.0, max(abs(q.x), abs(q.y)));
  else m = 1.0 - smoothstep(-s, s, q.y);
  return u_wInv > 0.5 ? 1.0 - m : m;
}
float matteAt(vec2 uv) { return qual(texture(u_src, uv).rgb) * win(uv); }
void main() {
  vec4 s = texture(u_src, v_uv);
  float m;
  if (u_blur <= 0.0) m = matteAt(v_uv);
  else {
    m = 0.0;
    vec2 rad = vec2(u_res.y / u_res.x, 1.0) * u_blur * 0.08;
    for (int i = 0; i < 24; i++) {
      float r = sqrt((float(i) + 0.5) / 24.0), th = float(i) * 2.39996;
      m += matteAt(v_uv + vec2(cos(th), sin(th)) * r * rad);
    }
    m /= 24.0;
  }
  vec3 v = rgb2hsv(s.rgb);
  v.x = fract(v.x + u_cHue / 360.0 + 1.0);
  v.y = clamp(v.y * u_cSat, 0.0, 1.0);
  vec3 c = hsv2rgb(v) * u_cGain + u_cLum;
  c *= vec3(1.0 + 0.4 * u_cTemp, 1.0 - 0.4 * u_cTint, 1.0 - 0.4 * u_cTemp);
  vec3 o = u_matte > 0.5 ? vec3(m) : mix(s.rgb, c, m);
  outColor = finish(s, o);
}`,
};

export const SECONDAIRE_DEFAULTS = Object.fromEntries(SECONDAIRE.params.map((p) => [p.key, p.default]));

/** Effet LUT 3D : la table (N³ entrées, rouge variant le plus vite) est écrite dans le shader. */
export function lutEffect(id, name, size, rgb) {
  const N = size;
  const fmt = (v) => (Math.round(v * 1000) / 1000).toString();
  const entries = [];
  for (let i = 0; i < N * N * N; i++) entries.push(`vec3(${fmt(rgb[i * 3])},${fmt(rgb[i * 3 + 1])},${fmt(rgb[i * 3 + 2])})`);
  return {
    id,
    name: `LUT : ${name}`,
    category: 'Couleur',
    params: [range('amount', 'Intensité', 0, 1, 1), SPLIT],
    shader: `${COMMON}
const int N = ${N};
const vec3 T[${N * N * N}] = vec3[](${entries.join(',')});
vec3 at(ivec3 i) { return T[i.x + N * (i.y + N * i.z)]; }
vec3 lut(vec3 c) {
  vec3 p = clamp(c, 0.0, 1.0) * float(N - 1);
  ivec3 i = min(ivec3(floor(p)), ivec3(N - 2));
  vec3 f = p - vec3(i);
  vec3 x00 = mix(at(i), at(i + ivec3(1, 0, 0)), f.x);
  vec3 x10 = mix(at(i + ivec3(0, 1, 0)), at(i + ivec3(1, 1, 0)), f.x);
  vec3 x01 = mix(at(i + ivec3(0, 0, 1)), at(i + ivec3(1, 0, 1)), f.x);
  vec3 x11 = mix(at(i + ivec3(0, 1, 1)), at(i + ivec3(1, 1, 1)), f.x);
  return mix(mix(x00, x10, f.y), mix(x01, x11, f.y), f.z);
}
void main() {
  vec4 s = texture(u_src, v_uv);
  outColor = finish(s, mix(s.rgb, lut(s.rgb), u_amount));
}`,
  };
}
