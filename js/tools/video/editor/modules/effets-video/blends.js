/** Modes de fusion (formules W3C Compositing). `src` = calque, `dst` = ce qui est dessous. */
const sep = (body) => `float evF(float s, float d) { ${body} }
vec3 blend(vec3 src, vec3 dst) { return vec3(evF(src.r, dst.r), evF(src.g, dst.g), evF(src.b, dst.b)); }`;

const NONSEP = `
float evLum(vec3 c) { return dot(c, vec3(0.3, 0.59, 0.11)); }
vec3 evClip(vec3 c) {
  float l = evLum(c), n = min(c.r, min(c.g, c.b)), x = max(c.r, max(c.g, c.b));
  if (n < 0.0) c = l + (c - l) * l / max(l - n, 1e-5);
  if (x > 1.0) c = l + (c - l) * (1.0 - l) / max(x - l, 1e-5);
  return c;
}
vec3 evSetLum(vec3 c, float l) { return evClip(c + (l - evLum(c))); }
float evSat(vec3 c) { return max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b)); }
vec3 evSetSat(vec3 c, float s) {
  float mx = max(c.r, max(c.g, c.b)), mn = min(c.r, min(c.g, c.b)), r = mx - mn;
  return r < 1e-5 ? vec3(0.0) : (c - mn) * s / r;
}`;

export const BLENDS = [
  ['multiply', 'Multiplier', sep('return s * d;')],
  ['screen', 'Écran', sep('return s + d - s * d;')],
  ['overlay', 'Superposition', sep('return d <= 0.5 ? 2.0 * s * d : 1.0 - 2.0 * (1.0 - s) * (1.0 - d);')],
  ['soft-light', 'Lumière douce', sep(`if (s <= 0.5) return d - (1.0 - 2.0 * s) * d * (1.0 - d);
  float g = d <= 0.25 ? ((16.0 * d - 12.0) * d + 4.0) * d : sqrt(d);
  return d + (2.0 * s - 1.0) * (g - d);`)],
  ['hard-light', 'Lumière crue', sep('return s <= 0.5 ? 2.0 * s * d : 1.0 - 2.0 * (1.0 - s) * (1.0 - d);')],
  ['color-dodge', 'Densité couleur −', sep('return d <= 0.0 ? 0.0 : (s >= 1.0 ? 1.0 : min(1.0, d / (1.0 - s)));')],
  ['color-burn', 'Densité couleur +', sep('return d >= 1.0 ? 1.0 : (s <= 0.0 ? 0.0 : 1.0 - min(1.0, (1.0 - d) / s));')],
  ['darken', 'Obscurcir', sep('return min(s, d);')],
  ['lighten', 'Éclaircir', sep('return max(s, d);')],
  ['difference', 'Différence', sep('return abs(s - d);')],
  ['exclusion', 'Exclusion', sep('return s + d - 2.0 * s * d;')],
  ['add', 'Ajout (linéaire −)', sep('return min(1.0, s + d);')],
  ['linear-burn', 'Densité linéaire +', sep('return max(0.0, s + d - 1.0);')],
  ['subtract', 'Soustraction', sep('return max(0.0, d - s);')],
  ['divide', 'Division', sep('return s <= 0.0 ? 1.0 : min(1.0, d / s);')],
  ['linear-light', 'Lumière linéaire', sep('return clamp(d + 2.0 * s - 1.0, 0.0, 1.0);')],
  ['hue', 'Teinte', `${NONSEP}
vec3 blend(vec3 src, vec3 dst) { return evSetLum(evSetSat(src, evSat(dst)), evLum(dst)); }`],
  ['saturation', 'Saturation', `${NONSEP}
vec3 blend(vec3 src, vec3 dst) { return evSetLum(evSetSat(dst, evSat(src)), evLum(dst)); }`],
  ['color', 'Couleur', `${NONSEP}
vec3 blend(vec3 src, vec3 dst) { return evSetLum(src, evLum(dst)); }`],
  ['luminosity', 'Luminosité', `${NONSEP}
vec3 blend(vec3 src, vec3 dst) { return evSetLum(dst, evLum(src)); }`],
];
