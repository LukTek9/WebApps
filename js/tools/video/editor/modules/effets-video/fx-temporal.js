/**
 * Effets temporels en direct : flou de mouvement, débruitage, écho. Ils lisent les images voisines du clip
 * (frames du moteur, en images de la source : le tampon du décodeur est agrandi pour la lecture continue).
 * Les voisines arrivent sans les effets du clip : placer ces effets en tête de pile pour un résultat cohérent.
 */
import { R, S } from './params.js';
import { PM } from './glsl.js';
import { frameName } from '../../engine/compositor.js';

const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i).filter((k) => k);
const src = (offsets) => ({ offsets, unit: 'source' });

/** Flou de mouvement : moyenne pondérée de l'image et de ses voisines (poids 1 jusqu'à « étendue », puis rampe). */
export const BLUR_REACH = 4;
/** Débruitage : voisines ± 2. */
export const DENOISE_REACH = 2;
/** Écho : jusqu'à 8 images passées. */
export const ECHO_COUNT = 8;

export function registerTemporal(api) {
  const blurKs = range(-BLUR_REACH, BLUR_REACH);
  api.effect({
    id: 'flou-temporel', name: 'Flou de mouvement temporel (images voisines)', category: 'Temporel',
    frames: src(blurKs),
    params: [R('span', 'Étendue (images de part et d’autre)', 0, BLUR_REACH, 1, 0.05), S('dir', 'Répartition', ['Centrée', 'Vers le passé (traînée)'])],
    shader: `${PM}
float wk(float k) { return (u_dir > 0.5 && k > 0.0) ? 0.0 : clamp(u_span - abs(k) + 1.0, 0.0, 1.0); }
void main() {
  vec4 acc = pmTex(u_src, v_uv); float ws = 1.0, w;
${blurKs.map((k) => `  w = wk(${k.toFixed(1)}); acc += pmTex(${frameName(k)}, v_uv) * w; ws += w;`).join('\n')}
  outColor = unPm(acc / ws);
}`,
  });

  const dnKs = range(-DENOISE_REACH, DENOISE_REACH);
  api.effect({
    id: 'debruitage-temporel', name: 'Débruitage temporel (images voisines)', category: 'Temporel',
    frames: src(dnKs),
    params: [R('strength', 'Force', 0, 1, 0.8), R('tolerance', 'Tolérance au mouvement', 0.005, 0.3, 0.06, 0.005), S('reach', 'Images utilisées', ['± 1', '± 2'], 1)],
    // Chaque voisine compte d'autant moins qu'elle diffère de l'image en moyenne sur 3×3 (le bruit s'y annule,
    // le mouvement non) : pas de fantôme sur ce qui bouge.
    shader: `
vec3 diff(sampler2D t) {
  vec3 d = vec3(0.0);
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    vec2 uv = v_uv + vec2(x, y) / u_res;
    d += texture(t, uv).rgb - texture(u_src, uv).rgb;
  }
  return d / 9.0;
}
void main() {
  vec4 c = texture(u_src, v_uv);
  vec3 acc = c.rgb; float ws = 1.0, w; vec3 d;
${dnKs.map((k) => `  d = diff(${frameName(k)}) / u_tolerance; w = u_strength * exp(-dot(d, d))${Math.abs(k) > 1 ? ' * step(0.5, u_reach)' : ''}; acc += texture(${frameName(k)}, v_uv).rgb * w; ws += w;`).join('\n')}
  outColor = vec4(acc / ws, c.a);
}`,
  });

  const echoKs = range(-ECHO_COUNT, -1).reverse();
  api.effect({
    id: 'echo', name: 'Écho / traînée (images passées)', category: 'Temporel',
    frames: src(echoKs),
    params: [R('count', 'Nombre d’échos', 1, ECHO_COUNT, 4, 1), R('decay', 'Atténuation', 0, 1, 0.6), S('mode', 'Mélange', ['Moyenne', 'Éclaircir', 'Addition']), R('mix', 'Intensité', 0, 1, 1)],
    shader: `
void main() {
  vec4 c = texture(u_src, v_uv);
  vec3 avg = c.rgb, mx = c.rgb, add = c.rgb, e; float ws = 1.0, g = 1.0, w;
${echoKs.map((k) => `  g *= u_decay; w = g * step(${(-k).toFixed(1)}, u_count + 0.5); e = texture(${frameName(k)}, v_uv).rgb; avg += e * w; ws += w; mx = max(mx, e * w); add += e * w;`).join('\n')}
  vec3 o = u_mode < 0.5 ? avg / ws : u_mode < 1.5 ? mx : min(add, 1.0);
  outColor = vec4(mix(c.rgb, o, u_mix), c.a);
}`,
  });
}
