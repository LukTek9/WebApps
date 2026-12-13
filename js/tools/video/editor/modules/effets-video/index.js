/**
 * Module « Effets vidéo, masques et composition » : transformations, modes de fusion, flous, netteté,
 * grain, vignette, pixélisation, glitch, distorsions, stylisation, incrustations et masques.
 * Tout est un effet GLSL empilable, réordonnable et animable (voir ../../README.md).
 * Masques : plusieurs masques par clip = plusieurs effets « Masque » empilés (opération au choix).
 */
import { BLENDS } from './blends.js';
import { registerGeometry } from './fx-geometry.js';
import { registerStyle } from './fx-style.js';
import { registerKeyMask } from './fx-key-mask.js';

export default {
  id: 'effets-video',
  name: 'Effets vidéo, masques et composition',
  version: 1,
  setup(api) {
    for (const [id, name, glsl] of BLENDS) api.blend({ id, name, glsl });
    registerGeometry(api);
    registerStyle(api);
    registerKeyMask(api);
  },
};
