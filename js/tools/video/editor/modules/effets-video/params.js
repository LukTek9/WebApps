/** Aides de déclaration de paramètres (voir ../../README.md, « Paramètres »). */
export const R = (key, label, min, max, def, step = 0.01) => ({ key, label, type: 'range', min, max, step, default: def });
export const S = (key, label, options, def = 0) => ({ key, label, type: 'select', options: options.map((label2, i) => ({ value: String(i), label: label2 })), default: String(def) });
export const C = (key, label, def = false) => ({ key, label, type: 'checkbox', default: def });
export const K = (key, label, def = '#000000') => ({ key, label, type: 'color', default: def });

/** Paramètres de position pour un point (en % du cadre, origine en haut à gauche). */
export const centerParams = (x = 50, y = 50) => [R('cx', 'Centre X (%)', 0, 100, x, 0.1), R('cy', 'Centre Y (%)', 0, 100, y, 0.1)];
