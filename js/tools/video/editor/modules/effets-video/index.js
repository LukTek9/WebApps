/**
 * Module « Effets vidéo, masques et composition » : transformations, modes de fusion, flous, netteté,
 * grain, vignette, pixélisation, glitch, distorsions, stylisation, incrustations, masques et effets temporels.
 * Tout est un effet GLSL empilable, réordonnable et animable (voir ../../README.md).
 * Masques : déclarés au moteur (inspecteur, « Masques » du clip ou d'un effet), combinables (ajouter, retirer,
 * intersection). Transformer, perspective, miroir, kaléidoscope et ombre portée débordent dans les bandes noires.
 * Flou de mouvement, débruitage et écho temporels : en direct, à partir des images voisines du clip.
 */
import { BLENDS } from './blends.js';
import { registerGeometry } from './fx-geometry.js';
import { registerStyle } from './fx-style.js';
import { registerKeyMask } from './fx-key-mask.js';
import { registerTemporal } from './fx-temporal.js';

export default {
  id: 'effets-video',
  name: 'Effets vidéo, masques et composition',
  version: 2,
  setup(api) {
    for (const [id, name, glsl] of BLENDS) api.blend({ id, name, glsl });
    registerGeometry(api);
    registerStyle(api);
    registerKeyMask(api);
    registerTemporal(api);
  },
};
