/**
 * inspector.js — Panneau « Inspecteur » : propriétés du clip sélectionné (temps, vitesse, transformation,
 * fusion, transitions, audio, générateur, effets empilés). Chaque paramètre numérique peut être animé :
 * le bouton ◆ pose/retire une image clé à la tête de lecture ; dès qu'un paramètre a des images clés,
 * le modifier pose une image clé à la tête de lecture.
 */
import { h, icon, refreshIcons, timecode } from '../../core/util.js';
import { paramValue, setKeyframe, removeKeyframe, clipDuration, clearRange, clipEnd } from '../../core/project.js';

const TRANSFORM = [
  { key: 'x', label: 'Position X', type: 'range', min: -4000, max: 4000, step: 1, default: 0 },
  { key: 'y', label: 'Position Y', type: 'range', min: -4000, max: 4000, step: 1, default: 0 },
  { key: 'scale', label: 'Échelle', type: 'range', min: 0, max: 5, step: 0.01, default: 1 },
  { key: 'rotation', label: 'Rotation', type: 'range', min: -180, max: 180, step: 0.1, default: 0 },
  { key: 'opacity', label: 'Opacité', type: 'range', min: 0, max: 1, step: 0.01, default: 1 },
];
const AUDIO = [{ key: 'volume', label: 'Volume', type: 'range', min: 0, max: 2, step: 0.01, default: 1 }];

let seq = 0;

/**
 * Contrôle d'un paramètre lié à un enregistrement { params, keyframes } du projet.
 * locate(project) retrouve l'enregistrement (le projet est remplacé à chaque annulation).
 */
export function paramControl(ed, param, locate, clipId, label) {
  const id = `ve-p${++seq}`;
  const clipOf = () => ed.project.clips.find((c) => c.id === clipId);
  const local = () => ed.time - (clipOf()?.start || 0);
  const current = () => { const r = locate(ed.project); return r ? paramValue(r, param.key, local()) ?? param.default : param.default; };
  const write = (v) => {
    const r = locate(ed.project);
    if (!r) return;
    if (r.keyframes?.[param.key]?.length) setKeyframe(r, param.key, local(), v);
    else r.params[param.key] = v;
  };
  const live = (v) => { ed.begin(); write(v); ed.touch(); };
  const done = () => ed.commit(`Modifier ${param.label}`);
  let input, number = null;
  const t = param.type;
  if (t === 'range') {
    input = h('input', { type: 'range', id, min: String(param.min ?? 0), max: String(param.max ?? 1), step: String(param.step ?? 0.01) });
    number = h('input', { type: 'number', class: 've-num', min: String(param.min ?? ''), max: String(param.max ?? ''), step: String(param.step ?? 0.01), 'aria-label': `${param.label} (valeur)` });
    input.addEventListener('input', () => { live(Number(input.value)); number.value = input.value; });
    input.addEventListener('change', done);
    number.addEventListener('change', () => { if (number.value === '' || !Number.isFinite(Number(number.value))) return; live(Number(number.value)); done(); input.value = number.value; });
  } else if (t === 'checkbox') {
    input = h('input', { type: 'checkbox', id });
    input.addEventListener('change', () => { live(input.checked); done(); });
  } else if (t === 'color') {
    input = h('input', { type: 'color', id });
    input.addEventListener('input', () => live(input.value));
    input.addEventListener('change', done);
  } else if (t === 'select') {
    input = h('select', { id }, ...(param.options || []).map((o) => h('option', { value: String(o.value ?? o) }, o.label ?? o)));
    input.addEventListener('change', () => { live(input.value); done(); });
  } else {
    input = h(param.multiline ? 'textarea' : 'input', { id, ...(param.multiline ? { rows: '3' } : { type: 'text' }) });
    input.addEventListener('input', () => live(input.value));
    input.addEventListener('change', done);
  }
  const animatable = t === 'range' || t === 'color';
  const kf = animatable ? h('button', { type: 'button', class: 've-kf', 'aria-label': `Image clé : ${param.label}`, title: 'Image clé à la tête de lecture' }, '◆') : null;
  kf?.addEventListener('click', () => {
    const v = current();
    ed.mutate(`Image clé ${param.label}`, (p) => {
      const r = locate(p);
      const has = r.keyframes?.[param.key]?.some((k) => Math.abs(k.t - local()) < 1e-3);
      if (has) removeKeyframe(r, param.key, local()); else setKeyframe(r, param.key, local(), v);
    });
  });
  const update = () => {
    const v = current();
    if (document.activeElement !== number && number) number.value = String(Math.round(Number(v) * 1000) / 1000);
    if (t === 'checkbox') input.checked = !!v;
    else if (document.activeElement !== input || t === 'range') input.value = String(v ?? '');
    if (kf) {
      const r = locate(ed.project);
      const list = r?.keyframes?.[param.key] || [];
      kf.setAttribute('aria-pressed', String(list.some((k) => Math.abs(k.t - local()) < 1e-3)));
      kf.classList.toggle('is-animated', list.length > 0);
    }
  };
  update();
  const row = h('div', { class: `ve-param ve-param--${t}` }, h('label', { for: id }, label || param.label), h('div', { class: 've-param__ctl' }, input, number, kf));
  row.update = update;
  return row;
}

export function mountInspector(el, ed) {
  el.classList.add('ve-insp');
  let controls = [];
  const section = (title, ...children) => h('section', { class: 've-insp__sec' }, h('h3', {}, title), ...children);

  function effectBlock(clip, fx, i, listKey, map) {
    const def = map.get(fx.type);
    const locate = (p) => p.clips.find((c) => c.id === clip.id)?.[listKey].find((x) => x.id === fx.id);
    const btn = (ico, label, fn, disabled) => { const b = h('button', { type: 'button', class: 've-icon-btn', 'aria-label': `${label} : ${def?.name || fx.type}`, title: label, disabled }, icon(ico)); b.addEventListener('click', fn); return b; };
    const move = (d) => ed.mutate('Réordonner les effets', (p) => { const list = p.clips.find((c) => c.id === clip.id)[listKey]; const [x] = list.splice(i, 1); list.splice(i + d, 0, x); });
    const on = h('input', { type: 'checkbox', checked: fx.enabled !== false, 'aria-label': `Activer ${def?.name || fx.type}` });
    on.addEventListener('change', () => ed.mutate('Activer un effet', (p) => { locate(p).enabled = on.checked; }));
    const params = def ? def.params.map((pd) => paramControl(ed, pd, locate, clip.id)) : [h('p', { class: 've-empty' }, `Effet « ${fx.type} » indisponible (module absent).`)];
    controls.push(...params.filter((x) => x.update));
    return h('div', { class: 've-fx' },
      h('div', { class: 've-fx__head' }, on, h('strong', {}, def?.name || fx.type),
        btn('arrow-up', 'Monter', () => move(-1), i === 0), btn('arrow-down', 'Descendre', () => move(1), i === clip[listKey].length - 1),
        btn('x', 'Retirer', () => ed.mutate('Retirer un effet', (p) => { const c = p.clips.find((x) => x.id === clip.id); c[listKey] = c[listKey].filter((x) => x.id !== fx.id); }))),
      ...params);
  }

  function addRow(kind, map, label) {
    if (!map.size) return null;
    const sel = h('select', { 'aria-label': label }, ...[...map.values()].map((d) => h('option', { value: d.id }, d.name)));
    const b = h('button', { type: 'button', class: 'btn-secondary' }, icon('plus'), 'Ajouter');
    b.addEventListener('click', () => ed.exec('core.apply-effect', { kind, type: sel.value }));
    return h('div', { class: 've-insp__add' }, sel, b);
  }

  function render() {
    controls = [];
    const p = ed.project;
    const sel = ed.selectedClips();
    if (!sel.length) {
      const s = p.settings;
      el.replaceChildren(section('Projet',
        h('p', { class: 've-insp__meta' }, `${p.name} · ${s.width}×${s.height} · ${s.fps} i/s`),
        h('p', { class: 've-empty' }, 'Sélectionnez un clip pour le modifier.'),
        h('button', { type: 'button', class: 'btn-secondary', onclick: () => ed.exec('core.settings') }, 'Réglages du projet…')));
      return;
    }
    const clip = sel.find((c) => p.tracks.find((t) => t.id === c.trackId)?.kind === 'video') || sel[0];
    const kind = p.tracks.find((t) => t.id === clip.trackId)?.kind;
    const reg = ed.registry, fps = p.settings.fps;
    const findClip = (pp) => pp.clips.find((c) => c.id === clip.id);
    const name = h('input', { type: 'text', value: clip.name, 'aria-label': 'Nom du clip' });
    name.addEventListener('change', () => ed.mutate('Renommer', (pp) => { findClip(pp).name = name.value.trim() || 'Clip'; }));
    const speed = h('input', { type: 'number', class: 've-num', min: '0.1', max: '16', step: '0.05', value: String(clip.speed), 'aria-label': 'Vitesse' });
    speed.addEventListener('change', () => {
      const v = Math.min(16, Math.max(0.1, Number(speed.value) || 1));
      ed.mutate('Vitesse', (pp) => {
        const c = findClip(pp);
        // Les clips liés gardent la même vitesse (synchro image/son).
        for (const x of pp.clips.filter((o) => o.id === c.id || (c.link && o.link === c.link))) {
          x.speed = v;
          clearRange(pp, x.trackId, x.start, clipEnd(x), new Set([x.id]));
        }
      });
    });
    const enabled = h('input', { type: 'checkbox', checked: clip.enabled, id: 've-clip-on' });
    enabled.addEventListener('change', () => ed.mutate('Activer le clip', (pp) => { findClip(pp).enabled = enabled.checked; }));
    const parts = [
      section('Clip',
        sel.length > 1 ? h('p', { class: 've-insp__meta' }, `${sel.length} clips sélectionnés · réglages du premier`) : null,
        h('div', { class: 've-param' }, h('label', {}, 'Nom'), name),
        h('p', { class: 've-insp__meta' }, `Début ${timecode(clip.start, fps)} · Durée ${timecode(clipDuration(clip), fps)}`),
        h('div', { class: 've-param' }, h('label', {}, 'Vitesse'), speed),
        h('div', { class: 've-param ve-param--checkbox' }, h('label', { for: 've-clip-on' }, 'Activé'), enabled)),
    ];
    if (kind === 'video') {
      const tf = TRANSFORM.map((pd) => paramControl(ed, pd, (pp) => findClip(pp)?.transform, clip.id));
      controls.push(...tf);
      const blend = h('select', { 'aria-label': 'Mode de fusion' }, h('option', { value: 'normal' }, 'Normal'), ...[...reg.blends.values()].map((d) => h('option', { value: d.id }, d.name)));
      blend.value = clip.blend || 'normal';
      blend.addEventListener('change', () => ed.mutate('Mode de fusion', (pp) => { findClip(pp).blend = blend.value; }));
      parts.push(section('Transformation', ...tf, h('div', { class: 've-param' }, h('label', {}, 'Fusion'), blend)));
      if (reg.transitions.size) {
        const trRow = (side, label) => {
          const cur = clip.transitions?.[side];
          const s = h('select', { 'aria-label': label }, h('option', { value: '' }, 'Aucune'), ...[...reg.transitions.values()].map((d) => h('option', { value: d.id }, d.name)));
          s.value = cur?.type || '';
          const d = h('input', { type: 'number', class: 've-num', min: '0.04', max: '30', step: '0.1', value: String(cur?.duration ?? 1), 'aria-label': `${label} : durée (s)` });
          const apply = () => ed.mutate(label, (pp) => { findClip(pp).transitions[side] = s.value ? { type: s.value, duration: Math.max(0.04, Number(d.value) || 1), params: cur?.params || {} } : null; });
          s.addEventListener('change', apply);
          d.addEventListener('change', apply);
          return h('div', { class: 've-param' }, h('label', {}, label), h('div', { class: 've-param__ctl' }, s, d));
        };
        parts.push(section('Transitions', trRow('in', 'Entrée'), trRow('out', 'Sortie')));
      }
      if (clip.generator) {
        const def = reg.generators.get(clip.generator.type);
        const gp = (def?.params || []).map((pd) => paramControl(ed, pd, (pp) => findClip(pp)?.generator, clip.id));
        controls.push(...gp);
        parts.push(section(def?.name || 'Générateur', ...gp));
      }
      parts.push(section('Effets',
        ...(clip.effects.length ? clip.effects.map((fx, i) => effectBlock(clip, fx, i, 'effects', reg.effects)) : [h('p', { class: 've-empty' }, 'Aucun effet.')]),
        addRow('effect', reg.effects, 'Effet à ajouter')));
    } else {
      const au = AUDIO.map((pd) => paramControl(ed, pd, (pp) => findClip(pp)?.audio, clip.id));
      controls.push(...au);
      parts.push(section('Audio', ...au));
      if (reg.audioEffects.size) parts.push(section('Effets audio',
        ...(clip.audioEffects?.length ? clip.audioEffects.map((fx, i) => effectBlock(clip, fx, i, 'audioEffects', reg.audioEffects)) : [h('p', { class: 've-empty' }, 'Aucun effet.')]),
        addRow('audioEffect', reg.audioEffects, 'Effet audio à ajouter')));
    }
    el.replaceChildren(...parts);
    refreshIcons(el);
  }

  const offs = [
    ed.on('selection', render),
    ed.on('change', (e) => { if (e.reason === 'live') controls.forEach((c) => c.update()); else render(); }),
    ed.on('time', () => controls.forEach((c) => c.update())),
  ];
  render();
  return () => offs.forEach((f) => f());
}
