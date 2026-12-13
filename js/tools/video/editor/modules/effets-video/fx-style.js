/** Grain, vignette, pixélisation, glitch, distorsions, stylisation. */
import { R, S, C, K, centerParams } from './params.js';
import { PM, GBLUR, HASH, CONTENT } from './glsl.js';

const MIRROR = 'vec2 mir(vec2 u) { return 1.0 - abs(1.0 - mod(u, 2.0)); }';

export function registerStyle(api) {
  api.effect({
    id: 'grain', name: 'Grain / bruit', category: 'Texture',
    params: [R('amount', 'Quantité', 0, 1, 0.25), R('size', 'Taille', 0.5, 12, 1.5, 0.1), C('mono', 'Monochrome', true), C('animated', 'Animé', true), R('mid', 'Accent sur les tons moyens', 0, 1, 0.5)],
    shader: `${PM}${HASH}
void main() {
  vec4 c = texture(u_src, v_uv);
  vec2 cell = floor(v_uv * u_res / (u_size * u_res.y / 1080.0));
  float f = u_animated > 0.5 ? floor(u_time * 24.0) : 0.0;
  vec3 n = vec3(h21(cell + f * 17.13), h21(cell + 31.7 + f * 17.13), h21(cell + 77.1 + f * 17.13)) - 0.5;
  if (u_mono > 0.5) n = vec3(n.x);
  float l = luma(c.rgb);
  float k = mix(1.0, 1.0 - abs(2.0 * l - 1.0), u_mid);
  outColor = vec4(clamp(c.rgb + n * u_amount * 2.0 * k, 0.0, 1.0), c.a);
}`,
  });

  api.effect({
    id: 'vignette', name: 'Vignette', category: 'Stylisation',
    params: [R('amount', 'Intensité', 0, 1, 0.7), R('size', 'Taille', 0, 1, 0.5), R('softness', 'Adoucissement', 0, 1, 0.5), R('roundness', 'Rondeur', 0, 1, 0.5), K('color', 'Couleur', '#000000')],
    shader: `
void main() {
  vec4 c = texture(u_src, v_uv);
  vec2 p = (v_uv - 0.5) * 2.0;
  p.x *= mix(1.0, u_res.x / u_res.y, u_roundness);
  float d = length(p) / 1.41421;
  float v = smoothstep(u_size, u_size + max(u_softness, 0.01), d);
  outColor = vec4(mix(c.rgb, u_color, v * u_amount), c.a);
}`,
  });

  api.effect({
    id: 'pixelisation', name: 'Pixélisation / mosaïque', category: 'Stylisation',
    params: [R('size', 'Taille des blocs', 2, 200, 16, 1), S('shape', 'Forme', ['Carré', 'Disque']), K('bg', 'Fond (disque)', '#000000')],
    shader: `
void main() {
  float cs = u_size * u_res.y / 1080.0;
  vec2 px = v_uv * u_res;
  vec2 cell = floor(px / cs);
  vec2 cc = (cell + 0.5) * cs;
  vec4 c = texture(u_src, min(cc, u_res - 0.5) / u_res);
  if (u_shape > 0.5 && length(px - cc) > cs * 0.5) c = vec4(u_bg, c.a);
  outColor = c;
}`,
  });

  api.effect({
    id: 'glitch', name: 'Glitch', category: 'Glitch',
    params: [R('intensity', 'Intensité', 0, 1, 0.5), R('bands', 'Nombre de bandes', 1, 60, 14, 1), R('split', 'Séparation RVB (%)', 0, 5, 1, 0.05), R('rate', 'Cadence (i/s)', 1, 30, 8, 1), R('seed', 'Graine', 0, 100, 0, 1)],
    shader: `${HASH}
void main() {
  float tk = floor(u_time * u_rate) + u_seed;
  float band = floor(v_uv.y * u_bands);
  float on = step(1.0 - u_intensity * 0.7, h21(vec2(band, tk)));
  float off = (h21(vec2(band, tk + 7.0)) - 0.5) * 0.4 * u_intensity * on;
  float sp = u_split * 0.01 * u_intensity * (0.5 + on);
  vec2 uv = vec2(v_uv.x + off, v_uv.y);
  vec4 g = texture(u_src, uv);
  outColor = vec4(texture(u_src, uv + vec2(sp, 0.0)).r, g.g, texture(u_src, uv - vec2(sp, 0.0)).b, g.a);
}`,
  });

  api.effect({
    id: 'rgb-split', name: 'Séparation RVB', category: 'Glitch',
    params: [R('amount', 'Décalage (%)', 0, 10, 1.5, 0.05), R('angle', 'Angle (°)', -180, 180, 0, 1)],
    shader: `
void main() {
  vec2 d = vec2(cos(radians(u_angle)), sin(radians(u_angle))) * u_amount * 0.01 * vec2(u_res.y / u_res.x, 1.0);
  vec4 g = texture(u_src, v_uv);
  outColor = vec4(texture(u_src, v_uv - d).r, g.g, texture(u_src, v_uv + d).b, g.a);
}`,
  });

  api.effect({
    id: 'aberration', name: 'Aberration chromatique', category: 'Glitch',
    params: [R('amount', 'Force (%)', 0, 10, 2, 0.05), ...centerParams()],
    shader: `${PM}
void main() {
  vec2 c = ctr(u_cx, u_cy), d = (v_uv - c) * u_amount * 0.05;
  vec4 g = texture(u_src, v_uv);
  outColor = vec4(texture(u_src, v_uv - d).r, g.g, texture(u_src, v_uv + d).b, g.a);
}`,
  });

  api.effect({
    id: 'vague', name: 'Vague', category: 'Distorsion',
    params: [R('amp', 'Amplitude (%)', 0, 15, 2, 0.05), R('freq', 'Fréquence', 0, 40, 6, 0.1), R('speed', 'Vitesse', -10, 10, 1, 0.1), S('dir', 'Direction', ['Horizontale', 'Verticale'])],
    shader: `
void main() {
  float ph = u_time * u_speed * 3.14159;
  vec2 uv = v_uv;
  if (u_dir < 0.5) uv.x += sin(v_uv.y * u_freq * 6.28318 + ph) * u_amp * 0.01;
  else uv.y += sin(v_uv.x * u_freq * 6.28318 + ph) * u_amp * 0.01;
  outColor = texture(u_src, clamp(uv, 0.0, 1.0));
}`,
  });

  const lens = (id, name, sign) => api.effect({
    id, name, category: 'Distorsion',
    params: [R('strength', 'Force', 0, 1, 0.6), R('radius', 'Rayon (% de la hauteur)', 1, 100, 40, 0.5), ...centerParams()],
    shader: `${PM}
void main() {
  vec2 c = ctr(u_cx, u_cy), d = (v_uv - c) * u_res;
  float r = length(d) / max(u_radius * 0.01 * u_res.y, 1.0);
  float k = r < 1.0 ? 1.0 - ${sign} u_strength * (1.0 - r * r) : 1.0;
  outColor = texture(u_src, clamp(c + d * k / u_res, 0.0, 1.0));
}`,
  });
  lens('lentille', 'Lentille (bombement)', '');
  lens('pincement', 'Pincement', '-');

  api.effect({
    id: 'miroir', name: 'Miroir', category: 'Distorsion', canvas: 'project',
    params: [S('side', 'Côté conservé', ['Gauche', 'Droite', 'Haut', 'Bas']), R('pos', 'Position de l’axe (%)', 0, 100, 50, 0.1)],
    // Axe placé dans l'image ; le reflet déborde dans les bandes noires quand il dépasse l'image.
    shader: `${CONTENT}
void main() {
  vec2 uv = toImg(v_uv);
  float p = u_pos * 0.01, pv = 1.0 - u_pos * 0.01;
  if (u_side < 0.5) { if (uv.x > p) uv.x = 2.0 * p - uv.x; }
  else if (u_side < 1.5) { if (uv.x < p) uv.x = 2.0 * p - uv.x; }
  else if (u_side < 2.5) { if (uv.y < pv) uv.y = 2.0 * pv - uv.y; }
  else { if (uv.y > pv) uv.y = 2.0 * pv - uv.y; }
  outColor = img(uv);
}`,
  });

  api.effect({
    id: 'kaleidoscope', name: 'Kaléidoscope', category: 'Distorsion', canvas: 'project',
    params: [R('segments', 'Segments', 2, 24, 6, 1), R('rotation', 'Rotation (°)', -180, 180, 0, 0.5), R('zoom', 'Zoom', 0.2, 4, 1), ...centerParams()],
    // Remplit tout le cadre du projet, bandes noires comprises.
    shader: `${PM}${MIRROR}${CONTENT}
void main() {
  vec2 R = imgRes(), c = ctr(u_cx, u_cy), p = (toImg(v_uv) - c) * R;
  float seg = 6.28318 / max(u_segments, 1.0);
  float a = atan(p.y, p.x) + radians(u_rotation);
  a = mod(a, seg);
  a = abs(a - seg * 0.5);
  vec2 q = length(p) / u_zoom * vec2(cos(a), sin(a));
  outColor = imgTex(mir(c + q / R));
}`,
  });

  api.effect({
    id: 'contours', name: 'Contours', category: 'Stylisation',
    params: [R('strength', 'Force', 0, 8, 1.5, 0.05), R('threshold', 'Seuil', 0, 1, 0.1), R('keep', 'Conserver l’image', 0, 1, 0), K('line', 'Couleur du trait', '#ffffff'), K('bg', 'Couleur du fond', '#000000')],
    shader: `${PM}
float lm(vec2 o) { return luma(texture(u_src, v_uv + o / u_res).rgb); }
void main() {
  vec4 c = texture(u_src, v_uv);
  float tl = lm(vec2(-1, 1)), t = lm(vec2(0, 1)), tr = lm(vec2(1, 1)), l = lm(vec2(-1, 0)), r = lm(vec2(1, 0)), bl = lm(vec2(-1, -1)), b = lm(vec2(0, -1)), br = lm(vec2(1, -1));
  float gx = -tl - 2.0 * l - bl + tr + 2.0 * r + br, gy = -tl - 2.0 * t - tr + bl + 2.0 * b + br;
  float e = clamp((length(vec2(gx, gy)) - u_threshold) * u_strength, 0.0, 1.0);
  outColor = vec4(mix(mix(u_bg, c.rgb, u_keep), u_line, e), c.a);
}`,
  });

  api.effect({
    id: 'posterisation', name: 'Posterisation', category: 'Stylisation',
    params: [R('levels', 'Niveaux', 2, 16, 4, 1)],
    shader: `
void main() {
  vec4 c = texture(u_src, v_uv);
  float n = u_levels - 1.0;
  outColor = vec4(floor(c.rgb * n + 0.5) / n, c.a);
}`,
  });

  api.effect({
    id: 'halftone', name: 'Trame (halftone)', category: 'Stylisation',
    params: [R('size', 'Taille des points', 3, 60, 10, 1), R('angle', 'Angle (°)', 0, 90, 45, 1), S('mode', 'Mode', ['Couleur', 'Monochrome']), K('ink', 'Encre', '#ffffff'), K('paper', 'Papier', '#000000')],
    shader: `${PM}
void main() {
  float cs = u_size * u_res.y / 1080.0;
  float a = radians(u_angle), co = cos(a), si = sin(a);
  mat2 rot = mat2(co, -si, si, co);
  vec2 p = rot * (v_uv * u_res);
  vec2 cell = floor(p / cs), cc = (cell + 0.5) * cs;
  vec2 sp = transpose(rot) * cc;
  vec4 s = texture(u_src, clamp(sp / u_res, 0.0, 1.0));
  float l = luma(s.rgb);
  float rad = sqrt(l) * cs * 0.72;
  float m = 1.0 - smoothstep(rad - 0.75, rad + 0.75, length(p - cc));
  vec3 ink = u_mode > 0.5 ? u_ink : s.rgb;
  outColor = vec4(mix(u_paper, ink, m), s.a);
}`,
  });

  api.effect({
    id: 'bloom', name: 'Lueur (bloom)', category: 'Stylisation',
    params: [R('threshold', 'Seuil', 0, 1, 0.6), R('intensity', 'Intensité', 0, 3, 1), R('radius', 'Rayon (% de la hauteur)', 0.1, 25, 4, 0.1)],
    shader: [`${PM}${GBLUR}
void main() {
  vec4 c = texture(u_src, v_uv);
  // on ne garde que le dépassement du seuil, flou horizontal calculé sur les voisins
  outColor = vec4(0.0);
  const int N = 24;
  vec2 st = vec2(u_radius * 0.01 * u_res.y, 0.0) / float(N) / u_res;
  vec3 acc = vec3(0.0); float ws = 0.0;
  for (int i = -N; i <= N; i++) {
    float x = float(i) / float(N) * 2.0, w = exp(-0.5 * x * x);
    vec3 s = texture(u_src, v_uv + st * float(i)).rgb;
    acc += max(s - u_threshold, 0.0) / max(1.0 - u_threshold, 0.05) * w; ws += w;
  }
  outColor = vec4(acc / ws, 1.0);
}`,
    `${PM}${GBLUR}
void main() { outColor = vec4(gblur(u_src, vec2(0.0, u_radius * 0.01 * u_res.y)).rgb, 1.0); }`,
    `
void main() {
  vec4 o = texture(u_orig, v_uv);
  vec3 g = texture(u_src, v_uv).rgb * u_intensity;
  outColor = vec4(1.0 - (1.0 - o.rgb) * (1.0 - clamp(g, 0.0, 1.0)), o.a);
}`],
  });

  api.effect({
    id: 'ombre-portee', name: 'Ombre portée', category: 'Stylisation', canvas: 'project',
    params: [R('dx', 'Décalage X (%)', -30, 30, 3, 0.1), R('dy', 'Décalage Y (%)', -30, 30, 3, 0.1), R('blur', 'Flou (% de la hauteur)', 0, 15, 2, 0.1), R('opacity', 'Opacité', 0, 1, 0.6), K('color', 'Couleur', '#000000')],
    // Réglages relatifs à l'image ; l'ombre s'étend dans les bandes noires du projet.
    shader: [`${PM}${GBLUR}${CONTENT}
void main() {
  vec2 o = vec2(u_dx, -u_dy) * 0.01 * (u_content.zw - u_content.xy);
  float r = max(u_blur * 0.01 * imgRes().y, 0.0);
  const int N = 24;
  vec2 st = vec2(r, 0.0) / float(N) / u_res;
  float acc = 0.0, ws = 0.0;
  for (int i = -N; i <= N; i++) {
    float x = float(i) / float(N) * 2.0, w = exp(-0.5 * x * x);
    acc += texture(u_src, v_uv - o + st * float(i)).a * w; ws += w;
  }
  outColor = vec4(0.0, 0.0, 0.0, acc / ws);
}`,
    `${PM}${GBLUR}${CONTENT}
void main() {
  float r = max(u_blur * 0.01 * imgRes().y, 0.0);
  const int N = 24;
  vec2 st = vec2(0.0, r) / float(N) / u_res;
  float acc = 0.0, ws = 0.0;
  for (int i = -N; i <= N; i++) {
    float x = float(i) / float(N) * 2.0, w = exp(-0.5 * x * x);
    acc += texture(u_src, v_uv + st * float(i)).a * w; ws += w;
  }
  outColor = vec4(0.0, 0.0, 0.0, acc / ws);
}`,
    `
void main() {
  vec4 o = texture(u_orig, v_uv);
  float sa = texture(u_src, v_uv).a * u_opacity;
  float a = o.a + sa * (1.0 - o.a);
  vec3 rgb = a > 1e-4 ? (o.rgb * o.a + u_color * sa * (1.0 - o.a)) / a : o.rgb;
  outColor = vec4(rgb, a);
}`],
  });
}
