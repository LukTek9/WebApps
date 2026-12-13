/**
 * effects.js — Panneau « Effets » : bibliothèque de tout ce que les modules déclarent
 * (effets vidéo/audio, générateurs, transitions, fusions). Appliquer = clic ou glisser sur un clip.
 */
import { h, icon, refreshIcons } from '../../core/util.js';
import { EFFECT_MIME } from './timeline.js';

export function mountEffects(el, ed) {
  el.classList.add('ve-lib');
  const search = h('input', { type: 'search', placeholder: 'Rechercher', 'aria-label': 'Rechercher un effet' });
  const body = h('div', { class: 've-lib__body' });
  el.append(h('div', { class: 've-lib__bar' }, search), body);
  const reg = ed.registry;
  const groups = [
    ['generator', 'Titres et générateurs', reg.generators, 'Ajouter à la tête de lecture'],
    ['effect', 'Effets vidéo', reg.effects, 'Appliquer aux clips sélectionnés'],
    ['transition', 'Transitions', reg.transitions, 'Appliquer aux clips sélectionnés'],
    ['blend', 'Modes de fusion', reg.blends, 'Appliquer aux clips sélectionnés'],
    ['audioEffect', 'Effets audio', reg.audioEffects, 'Appliquer aux clips sélectionnés'],
  ];
  const render = () => {
    const q = search.value.trim().toLowerCase();
    body.replaceChildren(...groups.filter(([, , map]) => map.size).map(([kind, title, map, hint]) => {
      const items = [...map.values()].filter((d) => !d.hidden).filter((d) => !q || d.name.toLowerCase().includes(q) || (d.category || '').toLowerCase().includes(q));
      if (!items.length) return null;
      return h('section', { class: 've-lib__group' }, h('h3', {}, title), h('ul', {}, ...items.map((d) => {
        const b = h('button', { type: 'button', class: 've-lib__item', draggable: 'true', title: hint }, icon(kind === 'generator' ? 'type' : kind === 'audioEffect' ? 'audio-lines' : 'sparkles'), h('span', {}, d.name));
        b.addEventListener('click', () => (kind === 'generator' ? ed.addGenerator(d.id) : ed.exec('core.apply-effect', { kind, type: d.id })));
        b.addEventListener('dragstart', (e) => { e.dataTransfer.setData(EFFECT_MIME, JSON.stringify({ kind, type: d.id })); e.dataTransfer.effectAllowed = 'copy'; });
        return h('li', {}, b);
      })));
    }).filter(Boolean));
    if (!body.children.length) body.append(h('p', { class: 've-empty' }, q ? 'Aucun résultat.' : 'Aucun module d’effets chargé.'));
    refreshIcons(body);
  };
  search.addEventListener('input', render);
  // Effets déclarés après le montage (LUT importée…) : la bibliothèque se met à jour.
  const off = ed.on('registry', render);
  render();
  return off;
}
