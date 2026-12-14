/** Transformation, perspective, flous. */
import { R, S, C, centerParams } from './params.js';
import { PM, GBLUR, CONTENT } from './glsl.js';

export function registerGeometry(api) {
  api.effect({
    // Repère de l'image (u_content) ; l'image transformée peut sortir dans les bandes noires du projet.
    id: 'transformer', name: 'Transformer (position, échelle, rotation, ancrage, recadrage)', category: 'Transformation', canvas: 'project',
    params: [
      R('posX', 'Position X (%)', -150, 150, 0, 0.1), R('posY', 'Position Y (%)', -150, 150, 0, 0.1),
      R('scale', 'Échelle', 0, 5, 1), R('rotation', 'Rotation (°)', -360, 360, 0, 0.1),
      R('anchorX', 'Ancrage X (%)', 0, 100, 50, 0.1), R('anchorY', 'Ancrage Y (%)', 0, 100, 50, 0.1),
      C('flipH', 'Retourner horizontalement'), C('flipV', 'Retourner verticalement'),
      R('cropL', 'Recadrer à gauche (%)', 0, 100, 0, 0.1), R('cropR', 'Recadrer à droite (%)', 0, 100, 0, 0.1),
      R('cropT', 'Recadrer en haut (%)', 0, 100, 0, 0.1), R('cropB', 'Recadrer en bas (%)', 0, 100, 0, 0.1),
    ],
    shader: `${PM}${CONTENT}
void main() {
  vec2 R = imgRes(), a = vec2(u_anchorX * 0.01, 1.0 - u_anchorY * 0.01);
  vec2 p = (toImg(v_uv) - a) * R - vec2(u_posX, -u_posY) * 0.01 * R;
  float th = radians(-u_rotation), c = cos(th), s = sin(th);
  p = vec2(c * p.x + s * p.y, -s * p.x + c * p.y) / max(u_scale, 1e-4);
  vec2 uv = a + p / R;
  bool out0 = uv.x < u_cropL * 0.01 || uv.x > 1.0 - u_cropR * 0.01 || uv.y < u_cropB * 0.01 || uv.y > 1.0 - u_cropT * 0.01
    || uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0;
  if (u_flipH > 0.5) uv.x = 1.0 - uv.x;
  if (u_flipV > 0.5) uv.y = 1.0 - uv.y;
  vec4 col = imgTex(uv);
  outColor = out0 ? vec4(col.rgb, 0.0) : col;
}`,
  });

  api.effect({
    id: 'coins', name: 'Perspective (4 coins)', category: 'Transformation', canvas: 'project',
    params: [
      R('c1x', 'Haut gauche X (%)', -100, 100, 0, 0.1), R('c1y', 'Haut gauche Y (%)', -100, 100, 0, 0.1),
      R('c2x', 'Haut droite X (%)', -100, 100, 0, 0.1), R('c2y', 'Haut droite Y (%)', -100, 100, 0, 0.1),
      R('c3x', 'Bas droite X (%)', -100, 100, 0, 0.1), R('c3y', 'Bas droite Y (%)', -100, 100, 0, 0.1),
      R('c4x', 'Bas gauche X (%)', -100, 100, 0, 0.1), R('c4y', 'Bas gauche Y (%)', -100, 100, 0, 0.1),
    ],
    shader: `${CONTENT}
void main() {
  // Coins du quadrilatère (repère GL), décalés depuis le cadre ; Y des paramètres vers le bas.
  vec2 q0 = vec2(0.0, 0.0) + vec2(u_c4x, -u_c4y) * 0.01;
  vec2 q1 = vec2(1.0, 0.0) + vec2(u_c3x, -u_c3y) * 0.01;
  vec2 q2 = vec2(1.0, 1.0) + vec2(u_c2x, -u_c2y) * 0.01;
  vec2 q3 = vec2(0.0, 1.0) + vec2(u_c1x, -u_c1y) * 0.01;
  vec2 d1 = q1 - q2, d2 = q3 - q2, d3 = q0 - q1 + q2 - q3;
  float den = d1.x * d2.y - d1.y * d2.x;
  if (abs(den) < 1e-6) { outColor = img(toImg(v_uv)); return; }
  float g = (d3.x * d2.y - d3.y * d2.x) / den;
  float h = (d1.x * d3.y - d1.y * d3.x) / den;
  mat3 M = mat3(q1.x - q0.x + g * q1.x, q1.y - q0.y + g * q1.y, g,
                q3.x - q0.x + h * q3.x, q3.y - q0.y + h * q3.y, h,
                q0.x, q0.y, 1.0);
  vec3 s = inverse(M) * vec3(toImg(v_uv), 1.0);
  vec2 uv = s.xy / s.z;
  vec4 col = imgTex(uv);
  bool out0 = s.z <= 0.0 || uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0;
  outColor = out0 ? vec4(col.rgb, 0.0) : col;
}`,
  });

  api.effect({
    id: 'flou-gaussien', name: 'Flou gaussien', category: 'Flou',
    params: [R('radius', 'Rayon (% de la hauteur)', 0, 30, 2, 0.1)],
    shader: [`${PM}${GBLUR}
void main() { float r = u_radius * 0.01 * u_res.y; outColor = r < 0.05 ? texture(u_src, v_uv) : unPm(gblur(u_src, vec2(r, 0.0))); }`,
    `${PM}${GBLUR}
void main() { float r = u_radius * 0.01 * u_res.y; outColor = r < 0.05 ? texture(u_src, v_uv) : unPm(gblur(u_src, vec2(0.0, r))); }`],
  });

  const lineBlur = (weightExpr, range) => `${PM}
void main() {
  vec2 dir = vec2(cos(radians(u_angle)), sin(radians(u_angle)));
  vec2 stepUv = dir * u_length * 0.01 * u_res.y / u_res / 32.0;
  vec4 acc = vec4(0.0); float ws = 0.0;
  for (int i = 0; i <= 32; i++) {
    float t = float(i) / 32.0;
    float w = ${weightExpr};
    acc += pmTex(u_src, v_uv + stepUv * ${range}) * w; ws += w;
  }
  outColor = unPm(acc / ws);
}`;
  api.effect({
    id: 'flou-directionnel', name: 'Flou directionnel', category: 'Flou',
    params: [R('angle', 'Angle (°)', -180, 180, 0, 1), R('length', 'Longueur (% de la hauteur)', 0, 40, 4, 0.1)],
    shader: lineBlur('1.0', '(float(i) - 16.0)'),
  });
  api.effect({
    id: 'flou-mouvement', name: 'Flou de mouvement (traînée)', category: 'Flou',
    params: [R('angle', 'Direction du mouvement (°)', -180, 180, 0, 1), R('length', 'Longueur (% de la hauteur)', 0, 40, 6, 0.1), R('trail', 'Dégradé de la traînée', 0, 1, 0.8)],
    shader: lineBlur('1.0 - u_trail * t', '(-float(i))'),
  });

  api.effect({
    id: 'flou-radial', name: 'Flou radial (rotation)', category: 'Flou',
    params: [...centerParams(), R('angle', 'Angle (°)', 0, 90, 12, 0.1)],
    shader: `${PM}
void main() {
  vec2 c = ctr(u_cx, u_cy), p = (v_uv - c) * u_res;
  vec4 acc = vec4(0.0);
  for (int i = 0; i < 32; i++) {
    float a = radians(u_angle) * (float(i) / 31.0 - 0.5), co = cos(a), si = sin(a);
    vec2 q = vec2(co * p.x - si * p.y, si * p.x + co * p.y);
    acc += pmTex(u_src, c + q / u_res);
  }
  outColor = unPm(acc / 32.0);
}`,
  });
  api.effect({
    id: 'flou-zoom', name: 'Flou de zoom', category: 'Flou',
    params: [...centerParams(), R('strength', 'Force (%)', 0, 100, 20, 0.5)],
    shader: `${PM}
void main() {
  vec2 c = ctr(u_cx, u_cy);
  vec4 acc = vec4(0.0);
  for (int i = 0; i < 32; i++) {
    float k = 1.0 - u_strength * 0.01 * (float(i) / 31.0);
    acc += pmTex(u_src, c + (v_uv - c) * k);
  }
  outColor = unPm(acc / 32.0);
}`,
  });

  api.effect({
    id: 'nettete', name: 'Netteté (masque flou)', category: 'Flou',
    params: [R('amount', 'Quantité', 0, 5, 1), R('radius', 'Rayon (% de la hauteur)', 0.05, 3, 0.4, 0.01), R('threshold', 'Seuil', 0, 0.3, 0, 0.005)],
    shader: [`${PM}${GBLUR}
void main() { outColor = unPm(gblur(u_src, vec2(u_radius * 0.01 * u_res.y, 0.0))); }`,
    `${PM}${GBLUR}
void main() {
  vec4 o = texture(u_orig, v_uv);
  vec3 b = unPm(gblur(u_src, vec2(0.0, u_radius * 0.01 * u_res.y))).rgb;
  vec3 d = o.rgb - b;
  d *= smoothstep(u_threshold, u_threshold + 0.02, length(d));
  outColor = vec4(clamp(o.rgb + d * u_amount, 0.0, 1.0), o.a);
}`],
  });
}
