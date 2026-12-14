/**
 * Morceaux de GLSL partagés. Repère GL : origine en bas à gauche ; les paramètres « % » des effets
 * ont l'origine en haut à gauche (Y vers le bas), comme l'inspecteur du cœur.
 */

/** Alpha prémultiplié (les flous se font en prémultiplié pour ne pas baver sur les bords transparents). */
export const PM = `
vec4 pmTex(sampler2D t, vec2 uv) { vec4 c = texture(t, uv); return vec4(c.rgb * c.a, c.a); }
vec4 unPm(vec4 c) { return c.a > 1e-4 ? vec4(c.rgb / c.a, c.a) : vec4(0.0); }
float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
vec2 ctr(float x, float y) { return vec2(x * 0.01, 1.0 - y * 0.01); }
`;

/** Flou gaussien 1D (dir en pixels), prémultiplié. */
export const GBLUR = `
vec4 gblur(sampler2D t, vec2 dirPx) {
  const int N = 24;
  vec2 step = dirPx / float(N) / u_res;
  vec4 acc = vec4(0.0); float wsum = 0.0;
  for (int i = -N; i <= N; i++) {
    float x = float(i) / float(N) * 2.0;
    float w = exp(-0.5 * x * x);
    acc += pmTex(t, v_uv + step * float(i)) * w; wsum += w;
  }
  return acc / wsum;
}`;

/**
 * Effets qui débordent (canvas: 'project') : le calque couvre le cadre du projet, l'image est dans u_content.
 * Les réglages restent relatifs à l'image (comme avant) ; sans bandes noires, u_content = cadre entier et le rendu
 * est identique à celui d'un effet non débordant.
 */
export const CONTENT = `
vec2 imgRes() { return u_res * (u_content.zw - u_content.xy); }
vec2 toImg(vec2 uv) { return (uv - u_content.xy) / (u_content.zw - u_content.xy); }
vec2 toCan(vec2 iu) { return mix(u_content.xy, u_content.zw, iu); }
bool bars() { return any(notEqual(u_content, vec4(0.0, 0.0, 1.0, 1.0))); }
bool outside(vec2 iu) { return any(lessThan(iu, vec2(0.0))) || any(greaterThan(iu, vec2(1.0))); }
/** Image en iu (repère de l'image), bord prolongé (sans quitter l'image : pas de mélange avec les bandes). */
vec4 imgTex(vec2 iu) { vec2 h = 0.5 / imgRes(); return texture(u_src, toCan(clamp(iu, h, 1.0 - h))); }
/** Image en iu ; hors de l'image : bord prolongé s'il n'y a pas de bandes, transparent dans les bandes. */
vec4 img(vec2 iu) { vec4 c = imgTex(iu); return outside(iu) && bars() ? vec4(c.rgb, 0.0) : c; }
`;

export const HASH = `
float h21(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
`;

/** Fin commune des masques : d = distance signée en pixels (négative à l'intérieur). */
export const MASK_TAIL = `
void applyMask(float d) {
  vec4 c = texture(u_src, v_uv);
  float w = max(u_feather * 0.01 * u_res.y, 0.75);
  float m = 1.0 - smoothstep(-w, w, d - u_expand * 0.01 * u_res.y);
  if (u_invert > 0.5) m = 1.0 - m;
  float a = c.a;
  if (u_mode < 0.5) a *= m;
  else if (u_mode < 1.5) a = max(a, m);
  else a *= 1.0 - m;
  vec3 rgb = u_show > 0.5 ? mix(c.rgb, vec3(1.0, 0.25, 0.25), 0.55 * m) : c.rgb;
  outColor = vec4(rgb, u_show > 0.5 ? max(a, 0.35) : a);
}`;
