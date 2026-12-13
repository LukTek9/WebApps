/**
 * Module témoin « Réglages de base » : un effet GLSL (luminosité, contraste, saturation),
 * une commande avec raccourci et entrée de menu. Sert d'exemple au contrat (voir ../../README.md).
 */
export default {
  id: 'base-adjust',
  name: 'Réglages de base',
  version: 1,
  setup(api) {
    api.effect({
      id: 'adjust',
      name: 'Luminosité / contraste / saturation',
      category: 'Couleur',
      params: [
        { key: 'brightness', label: 'Luminosité', type: 'range', min: -1, max: 1, step: 0.01, default: 0 },
        { key: 'contrast', label: 'Contraste', type: 'range', min: 0, max: 3, step: 0.01, default: 1 },
        { key: 'saturation', label: 'Saturation', type: 'range', min: 0, max: 3, step: 0.01, default: 1 },
      ],
      // u_src, v_uv, outColor et les uniformes u_<clé> sont déclarés par le cœur.
      shader: `
void main() {
  vec4 c = texture(u_src, v_uv);
  vec3 rgb = c.rgb + u_brightness;
  rgb = (rgb - 0.5) * u_contrast + 0.5;
  float l = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
  rgb = mix(vec3(l), rgb, u_saturation);
  outColor = vec4(clamp(rgb, 0.0, 1.0), c.a);
}`,
    });

    api.command({
      id: 'reset',
      label: 'Réinitialiser les réglages de base',
      run(editor) {
        const sel = editor.selection;
        editor.mutate('Réinitialiser les réglages', (p) => {
          for (const c of p.clips) {
            if (!sel.has(c.id)) continue;
            for (const fx of c.effects) if (fx.type === 'base-adjust.adjust') { fx.params = { brightness: 0, contrast: 1, saturation: 1 }; fx.keyframes = {}; }
          }
        });
      },
    });
    api.shortcut({ keys: 'Ctrl+Alt+R', command: 'reset' });
    api.menu({ menu: 'Effets', label: 'Réinitialiser les réglages de base', command: 'reset' });
  },
};
