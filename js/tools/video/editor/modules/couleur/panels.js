/**
 * panels.js — Panneaux de l'étalonnage : primaires (roues), courbes, secondaire, LUT, scopes.
 * Les curseurs réutilisent paramControl du cœur (valeur numérique, images clés) ; roues et courbes sont des canvas
 * utilisables au pointeur et au clavier.
 */
import { h } from '../../core/util.js';
import { paramControl } from '../../ui/panels/inspector.js';
import { paramValue } from '../../core/project.js';
import { WHEELS, CURVES, CURVE_XS, curveKeys, HUE_CURVES, HUE_NAMES, hueKeys } from './glsl.js';
import {
  PREFIX, firstVideoClip, findFx, setParam, wbSolve, copyGrade, pasteGrade, hasClipboard, resetGrade, setSplit, splitValue, pickPixel,
} from './grade.js';
import { drawScope } from './scopes.js';

/** Squelette commun : se redessine à la sélection / aux changements ; les curseurs se mettent à jour en direct. */
function live(el, ed, build) {
  el.classList.add('ve-insp', 'couleur');
  let controls = [], redraws = [];
  const api = {
    controls, redraws,
    /** Curseur lié au paramètre `key` de l'effet `fx` du clip courant. */
    slider(clip, fx, key, label) {
      const def = ed.registry.effects.get(fx.type).params.find((p) => p.key === key);
      const c = paramControl(ed, def, (p) => p.clips.find((x) => x.id === clip.id)?.effects.find((f) => f.id === fx.id), clip.id, label);
      controls.push(c);
      return c;
    },
    button(label, fn, attrs = {}) {
      const b = h('button', { type: 'button', class: 'btn-secondary couleur__btn', ...attrs }, label);
      b.addEventListener('click', fn);
      return b;
    },
    /** Bouton d'ajout d'un effet absent du clip. */
    adder(clip, key, label) {
      return api.button(label, () => ed.exec('core.apply-effect', { kind: 'effect', type: PREFIX + key, clipIds: [clip.id] }), { class: 'btn-primary couleur__btn' });
    },
  };
  // Le panneau est reconstruit à chaque modification validée : on rend le focus à l'élément équivalent.
  const focusKey = (n) => n?.dataset?.fk || (n?.closest?.('.ve-param') ? `${n.closest('.ve-param').querySelector('label')?.textContent}|${n.tagName}|${n.type}` : n?.textContent);
  const render = () => {
    const had = el.contains(document.activeElement) ? focusKey(document.activeElement) : null;
    controls.length = 0; redraws.length = 0;
    const clip = firstVideoClip(ed);
    el.replaceChildren(...(clip ? build(clip, api) : [h('p', { class: 've-empty' }, 'Sélectionnez un clip vidéo pour l’étalonner.')]));
    if (had) [...el.querySelectorAll('button, input, select, canvas[tabindex]')].find((n) => focusKey(n) === had)?.focus();
  };
  const refresh = () => { controls.forEach((c) => c.update()); redraws.forEach((f) => f()); };
  const offs = [
    ed.on('selection', render),
    ed.on('change', (e) => (e.reason === 'live' ? refresh() : render())),
    ed.on('time', refresh),
  ];
  render();
  return () => offs.forEach((f) => f());
}

const section = (title, ...kids) => h('section', { class: 've-insp__sec' }, h('h3', {}, title), ...kids);

/** Barre d'actions commune : copier / coller / réinitialiser / comparer. */
function actions(clip, api, ed) {
  const split = splitValue(clip) > 0;
  const cmp = api.button('Avant | après', () => setSplit(ed, split ? 0 : 0.5), { 'aria-pressed': String(split), title: 'Comparer avant et après sur ce clip' });
  return h('div', { class: 'couleur__bar' },
    api.button('Copier', () => copyGrade(ed), { title: 'Copier l’étalonnage du clip' }),
    api.button('Coller', () => pasteGrade(ed), { title: 'Coller sur les clips sélectionnés', disabled: !hasClipboard() }),
    api.button('Réinitialiser', () => resetGrade(ed), { title: 'Remettre tous les réglages à zéro' }),
    cmp);
}

/* ---------- Roues ---------- */

const PHI = [0, (2 * Math.PI) / 3, (4 * Math.PI) / 3];

function wheel(ed, clip, fx, api, prefix) {
  const { label, amp } = WHEELS[prefix];
  const keys = ['R', 'G', 'B'].map((c) => prefix + c);
  const S = 112;
  const cv = h('canvas', { class: 'couleur__wheel', width: S * 2, height: S * 2, tabindex: '0', dataset: { fk: `roue-${prefix}` }, role: 'img', 'aria-label': `Roue ${label} : flèches pour déplacer, Début pour remettre à zéro`, title: `${label} (double-clic : zéro)` });
  const g = cv.getContext('2d');
  const local = () => ed.time - clip.start;
  const cur = () => {
    const f = ed.project.clips.find((c) => c.id === clip.id)?.effects.find((e) => e.id === fx.id);
    return keys.map((k) => (f ? Number(paramValue(f, k, local()) ?? 0) : 0));
  };
  const toPuck = (v) => ({ x: ((2 / (3 * amp)) * v.reduce((a, c, i) => a + c * Math.cos(PHI[i]), 0)), y: ((2 / (3 * amp)) * v.reduce((a, c, i) => a + c * Math.sin(PHI[i]), 0)) });
  const draw = () => {
    const R = S - 6;
    g.clearRect(0, 0, S * 2, S * 2);
    const ring = g.createConicGradient(0, S, S);
    for (let i = 0; i <= 6; i++) ring.addColorStop(i / 6, ['#f33', '#ff3', '#3f3', '#3ff', '#33f', '#f3f', '#f33'][i]);
    g.beginPath(); g.arc(S, S, R, 0, 7); g.fillStyle = ring; g.fill();
    const fade = g.createRadialGradient(S, S, 0, S, S, R);
    fade.addColorStop(0, 'rgba(70,70,76,1)'); fade.addColorStop(1, 'rgba(70,70,76,0.05)');
    g.fillStyle = fade; g.fill();
    g.lineWidth = 2; g.strokeStyle = 'rgba(255,255,255,0.35)';
    g.beginPath(); g.moveTo(S, S - R); g.lineTo(S, S + R); g.moveTo(S - R, S); g.lineTo(S + R, S); g.stroke();
    const p = toPuck(cur());
    const px = S + Math.max(-1, Math.min(1, p.x)) * R, py = S - Math.max(-1, Math.min(1, p.y)) * R;
    g.beginPath(); g.arc(px, py, 10, 0, 7); g.fillStyle = '#fff'; g.fill(); g.lineWidth = 3; g.strokeStyle = '#111'; g.stroke();
  };
  const apply = (v, final, labelTxt = `Roue ${label}`) => {
    ed.begin();
    keys.forEach((k, i) => setParam(ed, clip.id, fx.id, k, Math.round(v[i] * 1e4) / 1e4));
    ed.touch();
    if (final) ed.commit(labelTxt);
  };
  const fromPointer = (e) => {
    const r = cv.getBoundingClientRect();
    if (!r.width) return null;
    let x = ((e.clientX - r.left) / r.width) * 2 - 1, y = 1 - ((e.clientY - r.top) / r.height) * 2;
    x *= S / (S - 6); y *= S / (S - 6);
    const len = Math.hypot(x, y);
    if (len > 1) { x /= len; y /= len; }
    const rad = Math.hypot(x, y), th = Math.atan2(y, x);
    return PHI.map((f) => amp * rad * Math.cos(th - f));
  };
  let drag = false;
  const move = (e) => { const v = fromPointer(e); if (v) { apply(v, false); draw(); } };
  cv.addEventListener('pointerdown', (e) => { drag = true; cv.setPointerCapture(e.pointerId); move(e); });
  cv.addEventListener('pointermove', (e) => { if (drag) move(e); });
  const end = () => { if (drag) { drag = false; ed.commit(`Roue ${label}`); } };
  cv.addEventListener('pointerup', end);
  cv.addEventListener('pointercancel', end);
  cv.addEventListener('dblclick', () => apply([0, 0, 0], true, `Remettre la roue ${label} à zéro`));
  cv.addEventListener('keydown', (e) => {
    const step = 0.05 * (e.shiftKey ? 3 : 1);
    const p = toPuck(cur());
    const d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] }[e.key];
    if (e.key === 'Home') apply([0, 0, 0], true, `Remettre la roue ${label} à zéro`);
    else if (d) {
      const x = Math.max(-1, Math.min(1, p.x + d[0])), y = Math.max(-1, Math.min(1, p.y + d[1]));
      const rad = Math.hypot(x, y), th = Math.atan2(y, x), k = rad > 1 ? 1 / rad : 1;
      apply(PHI.map((f) => amp * rad * k * Math.cos(th - f)), true);
    } else return;
    e.preventDefault();
  });
  api.redraws.push(draw);
  draw();
  return h('div', { class: 'couleur__wheelbox' }, h('strong', {}, label), cv, api.slider(clip, fx, `${prefix}M`, 'Maître'));
}

export function mountPrimaires(el, ed) {
  return live(el, ed, (clip, api) => {
    const fx = findFx(clip, 'primaire');
    if (!fx) return [api.adder(clip, 'primaire', 'Étalonner ce clip')];
    const wb = api.button('Pipette', async (e) => {
      const b = e.currentTarget;
      b.setAttribute('aria-pressed', 'true');
      const px = await pickPixel(ed);
      b.setAttribute('aria-pressed', 'false');
      if (!px) return;
      const f = ed.project.clips.find((c) => c.id === clip.id)?.effects.find((x) => x.id === fx.id);
      if (!f) return;
      const r = wbSolve(px, f.params.temp, f.params.tint);
      ed.mutate('Balance des blancs', (p) => { setParam(ed, clip.id, fx.id, 'temp', Math.round(r.temp * 1e3) / 1e3, p); setParam(ed, clip.id, fx.id, 'tint', Math.round(r.tint * 1e3) / 1e3, p); });
    }, { 'aria-pressed': 'false', title: 'Cliquez sur un gris dans l’aperçu (Échap : annuler)' });
    wb.dataset.couleur = 'pipette';
    return [
      actions(clip, api, ed),
      section('Balance des blancs', h('div', { class: 'couleur__bar' }, wb), api.slider(clip, fx, 'temp'), api.slider(clip, fx, 'tint')),
      section('Roues', h('div', { class: 'couleur__wheels' }, ...['lift', 'gam', 'gain', 'off'].map((k) => wheel(ed, clip, fx, api, k)))),
      section('Tonalité', ...['exposure', 'contrast', 'pivot', 'shadows', 'highlights', 'saturation', 'vibrance'].map((k) => api.slider(clip, fx, k))),
    ];
  });
}

/* ---------- Courbes ---------- */

/** Catmull-Rom sur 5 points équidistants (même formule que le shader). */
export function catmull(k, x) {
  const f = Math.min(1, Math.max(0, x)) * 4, i = Math.min(Math.floor(f), 3), t = f - i;
  const p0 = k[Math.max(i - 1, 0)], p1 = k[i], p2 = k[i + 1], p3 = k[Math.min(i + 2, 4)];
  return Math.min(1, Math.max(0, 0.5 * (2 * p1 + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t * t + (-p0 + 3 * p1 - 3 * p2 + p3) * t ** 3)));
}
const smooth = (t) => t * t * (3 - 2 * t);
export function hueCurve(k, x) {
  const f = (((x % 1) + 1) % 1) * 6, i = Math.floor(f);
  return k[i] + (k[(i + 1) % 6] - k[i]) * smooth(f - i);
}

/** Éditeur de courbe : points à abscisses fixes, déplacés verticalement (pointeur ou clavier). */
function curveEditor(ed, clip, fx, api, { keys, lo, hi, def, label, color, hue }) {
  const W = 260, H = 200;
  const cv = h('canvas', { class: 'couleur__curve', width: W * 2, height: H * 2, tabindex: '0', dataset: { fk: `courbe-${label}` }, role: 'img', 'aria-label': `Courbe ${label} : gauche/droite choisit un point, haut/bas le déplace, Début remet à zéro`, title: 'Glisser un point · double-clic : remettre à zéro' });
  const g = cv.getContext('2d');
  const n = keys.length, xs = hue ? keys.map((_, i) => i / 6) : CURVE_XS;
  let sel = 0;
  const vals = () => {
    const f = ed.project.clips.find((c) => c.id === clip.id)?.effects.find((e) => e.id === fx.id);
    return keys.map((k) => (f ? Number(paramValue(f, k, ed.time - clip.start) ?? def) : def));
  };
  const X = (x) => 8 + x * (W * 2 - 16), Y = (v) => (H * 2 - 8) - ((v - lo) / (hi - lo)) * (H * 2 - 16);
  const draw = () => {
    g.clearRect(0, 0, W * 2, H * 2);
    g.fillStyle = '#16161a'; g.fillRect(0, 0, W * 2, H * 2);
    if (hue) {
      const grad = g.createLinearGradient(8, 0, W * 2 - 8, 0);
      for (let i = 0; i <= 6; i++) grad.addColorStop(i / 6, ['#f33', '#ff3', '#3f3', '#3ff', '#33f', '#f3f', '#f33'][i]);
      g.globalAlpha = 0.28; g.fillStyle = grad; g.fillRect(8, H * 2 - 22, W * 2 - 16, 14); g.globalAlpha = 1;
    }
    g.strokeStyle = 'rgba(255,255,255,0.18)'; g.lineWidth = 1;
    for (let i = 0; i <= 4; i++) { g.beginPath(); g.moveTo(X(i / 4), 8); g.lineTo(X(i / 4), H * 2 - 8); g.moveTo(8, 8 + (i / 4) * (H * 2 - 16)); g.lineTo(W * 2 - 8, 8 + (i / 4) * (H * 2 - 16)); g.stroke(); }
    const v = vals();
    g.strokeStyle = color; g.lineWidth = 3; g.beginPath();
    for (let i = 0; i <= 120; i++) {
      const x = i / 120, y = hue ? hueCurve(v, x) : catmull(v, x);
      i ? g.lineTo(X(x), Y(y)) : g.moveTo(X(x), Y(y));
    }
    g.stroke();
    xs.forEach((x, i) => {
      g.beginPath(); g.arc(X(x), Y(v[i]), i === sel ? 10 : 7, 0, 7);
      g.fillStyle = i === sel ? '#fff' : color; g.fill(); g.lineWidth = 2; g.strokeStyle = '#111'; g.stroke();
    });
  };
  const set = (i, val, final, txt = `Courbe ${label}`) => {
    ed.begin();
    setParam(ed, clip.id, fx.id, keys[i], Math.round(Math.min(hi, Math.max(lo, val)) * 1e4) / 1e4);
    ed.touch();
    if (final) ed.commit(txt);
  };
  const pointer = (e) => { const r = cv.getBoundingClientRect(); return { x: (e.clientX - r.left) / r.width, y: 1 - (e.clientY - r.top) / r.height }; };
  let drag = false;
  cv.addEventListener('pointerdown', (e) => {
    const p = pointer(e);
    sel = xs.reduce((best, x, i) => (Math.abs(x - p.x) < Math.abs(xs[best] - p.x) ? i : best), 0);
    drag = true; cv.setPointerCapture(e.pointerId);
    set(sel, lo + p.y * (hi - lo), false); draw();
  });
  cv.addEventListener('pointermove', (e) => { if (drag) { set(sel, lo + pointer(e).y * (hi - lo), false); draw(); } });
  const end = () => { if (drag) { drag = false; ed.commit(`Courbe ${label}`); } };
  cv.addEventListener('pointerup', end);
  cv.addEventListener('pointercancel', end);
  cv.addEventListener('dblclick', () => {
    ed.mutate(`Remettre la courbe ${label} à zéro`, (p) => {
      keys.forEach((k, i) => { const f = p.clips.find((c) => c.id === clip.id).effects.find((e) => e.id === fx.id); f.params[k] = hue ? def : CURVE_XS[i]; delete f.keyframes?.[k]; });
    });
  });
  cv.addEventListener('keydown', (e) => {
    const step = (hi - lo) * 0.02 * (e.shiftKey ? 5 : 1);
    if (e.key === 'ArrowLeft') sel = Math.max(0, sel - 1);
    else if (e.key === 'ArrowRight') sel = Math.min(n - 1, sel + 1);
    else if (e.key === 'ArrowUp') set(sel, vals()[sel] + step, true);
    else if (e.key === 'ArrowDown') set(sel, vals()[sel] - step, true);
    else if (e.key === 'Home') cv.dispatchEvent(new MouseEvent('dblclick'));
    else return;
    e.preventDefault(); draw();
  });
  api.redraws.push(draw);
  draw();
  return cv;
}

export function mountCourbes(el, ed) {
  let tab = 'm', hueTab = 'hh';
  const rerender = () => ed.emit('change', { reason: 'tab' });
  return live(el, ed, (clip, api) => {
    const out = [];
    const rgb = findFx(clip, 'courbes'), hv = findFx(clip, 'teinte-vs');
    const tabs = (items, cur, set) => h('div', { class: 'couleur__tabs', role: 'group' }, ...items.map(([k, name]) => {
      const b = api.button(name, () => { set(k); rerender(); }, { 'aria-pressed': String(k === cur) });
      return b;
    }));
    const col = { m: '#e6e6ea', r: '#ff6b6b', g: '#58e07a', b: '#6f9bff' };
    if (!rgb) out.push(section('Courbes RVB', api.adder(clip, 'courbes', 'Ajouter les courbes RVB')));
    else out.push(section('Courbes RVB', tabs(CURVES, tab, (k) => { tab = k; }),
      curveEditor(ed, clip, rgb, api, { keys: curveKeys(tab), lo: 0, hi: 1, def: 0, label: CURVES.find(([k]) => k === tab)[1], color: col[tab] })));
    if (!hv) out.push(section('Teinte', api.adder(clip, 'teinte-vs', 'Ajouter les courbes de teinte')));
    else {
      const d = HUE_CURVES.find(([k]) => k === hueTab);
      out.push(section('Teinte', tabs(HUE_CURVES.map(([k, name]) => [k, name]), hueTab, (k) => { hueTab = k; }),
        curveEditor(ed, clip, hv, api, { keys: hueKeys(hueTab), lo: d[2], hi: d[3], def: d[4], label: d[1], color: '#e6e6ea', hue: true }),
        h('p', { class: 'couleur__legend' }, HUE_NAMES.join(' · '))));
    }
    out.push(actions(clip, api, ed));
    return out;
  });
}

/* ---------- Sélection secondaire ---------- */

const QUAL = ['hueC', 'hueW', 'hueS', 'satLo', 'satHi', 'satS', 'lumLo', 'lumHi', 'lumS', 'qInv'];
const WIN = ['shape', 'wx', 'wy', 'ww', 'wh', 'wrot', 'wsoft', 'wInv'];
const CORR = ['cHue', 'cSat', 'cLum', 'cGain', 'cTemp', 'cTint'];

export function mountSecondaire(el, ed) {
  let index = 0;
  return live(el, ed, (clip, api) => {
    const all = clip.effects.filter((f) => f.type === `${PREFIX}secondaire`);
    if (!all.length) return [api.adder(clip, 'secondaire', 'Ajouter une sélection secondaire')];
    index = Math.min(index, all.length - 1);
    const fx = all[index];
    const pick = api.button('Pipette', async (e) => {
      const b = e.currentTarget;
      b.setAttribute('aria-pressed', 'true');
      const px = await pickPixel(ed);
      b.setAttribute('aria-pressed', 'false');
      if (!px) return;
      const [r, g, bl] = px.map((v) => v / 255);
      const max = Math.max(r, g, bl), min = Math.min(r, g, bl), d = max - min;
      let hue = 0;
      if (d > 1e-6) hue = max === r ? ((g - bl) / d + 6) % 6 : max === g ? (bl - r) / d + 2 : (r - g) / d + 4;
      const sat = max ? d / max : 0, lum = 0.2126 * r + 0.7152 * g + 0.0722 * bl;
      ed.mutate('Qualificateur : pipette', (p) => {
        const set = (k, v) => setParam(ed, clip.id, fx.id, k, typeof v === 'number' ? Math.round(v * 1e3) / 1e3 : v, p);
        set('qOn', true); set('hueC', hue * 60); set('hueW', 50); set('hueS', 12);
        set('satLo', Math.max(0, sat - 0.35)); set('satHi', Math.min(1, sat + 0.35));
        set('lumLo', Math.max(0, lum - 0.35)); set('lumHi', Math.min(1, lum + 0.35));
      });
    }, { 'aria-pressed': 'false', title: 'Cliquez sur la couleur à sélectionner dans l’aperçu' });
    pick.dataset.couleur = 'pipette';
    const head = [];
    if (all.length > 1) {
      const s = h('select', { 'aria-label': 'Sélection à modifier' }, ...all.map((_, i) => h('option', { value: String(i) }, `Sélection ${i + 1}`)));
      s.value = String(index);
      s.addEventListener('change', () => { index = Number(s.value); ed.emit('change', { reason: 'tab' }); });
      head.push(s);
    }
    head.push(api.button('Ajouter une sélection', () => { index = all.length; ed.exec('core.apply-effect', { kind: 'effect', type: `${PREFIX}secondaire`, clipIds: [clip.id] }); }));
    return [
      h('div', { class: 'couleur__bar' }, ...head),
      section('Qualificateur HSL', h('div', { class: 'couleur__bar' }, pick), api.slider(clip, fx, 'qOn'), ...QUAL.map((k) => api.slider(clip, fx, k))),
      section('Fenêtre', ...WIN.map((k) => api.slider(clip, fx, k))),
      section('Masque', api.slider(clip, fx, 'blur'), api.slider(clip, fx, 'matte')),
      section('Correction', ...CORR.map((k) => api.slider(clip, fx, k))),
      actions(clip, api, ed),
    ];
  });
}

/* ---------- LUT ---------- */

export function mountLut(el, ed) {
  return live(el, ed, (clip, api) => {
    const luts = Object.entries(ed.project.ext.couleur?.luts || {});
    const applied = clip.effects.filter((f) => f.type.startsWith(`${PREFIX}lut`));
    return [
      api.button('Importer une LUT (.cube, .3dl)…', () => ed.exec('couleur.importer-lut'), { class: 'btn-primary couleur__btn' }),
      section('LUT du projet', ...(luts.length ? luts.map(([id, l]) => h('div', { class: 'couleur__lut' }, h('span', {}, `${l.name}${l.err > 0.5 ? ` · écart ${l.err}/255` : ''}`), api.button('Appliquer', () => ed.exec('couleur.appliquer-lut', { id })))) : [h('p', { class: 've-empty' }, 'Aucune LUT importée.')])),
      section('Sur ce clip', ...(applied.length ? applied.map((fx) => h('div', {}, h('strong', {}, ed.registry.effects.get(fx.type)?.name || fx.type), api.slider(clip, fx, 'amount'))) : [h('p', { class: 've-empty' }, 'Aucune LUT appliquée.')])),
    ];
  });
}

/* ---------- Scopes ---------- */

const SCOPES = [['waveform', 'Waveform'], ['parade', 'Parade RVB'], ['vectorscope', 'Vectorscope'], ['histogram', 'Histogramme']];

export function mountScopes(el, ed) {
  el.classList.add('ve-insp', 'couleur');
  let mode = 'waveform';
  const cv = h('canvas', { class: 'couleur__scope', width: 480, height: 270, role: 'img', 'aria-label': 'Scope vidéo en direct' });
  const tabs = h('div', { class: 'couleur__tabs', role: 'group', 'aria-label': 'Type de scope' });
  const sampler = document.createElement('canvas');
  const sctx = sampler.getContext('2d', { willReadFrequently: true });
  const draw = () => {
    const src = ed.compositor?.canvas;
    if (!src?.width) return;
    sampler.width = 192; sampler.height = Math.max(2, Math.round((192 * src.height) / src.width));
    sctx.drawImage(src, 0, 0, sampler.width, sampler.height);
    const img = sctx.getImageData(0, 0, sampler.width, sampler.height);
    cv.scope = drawScope(cv, mode, img);
    cv.dataset.mode = mode;
    cv.dataset.drawn = String(Number(cv.dataset.drawn || 0) + 1);
  };
  let queued = 0;
  const queue = () => { if (!queued) queued = requestAnimationFrame(() => { queued = 0; draw(); }); };
  const buttons = SCOPES.map(([k, name]) => {
    const b = h('button', { type: 'button', class: 'btn-secondary couleur__btn', 'aria-pressed': String(k === mode), dataset: { scope: k } }, name);
    b.addEventListener('click', () => { mode = k; buttons.forEach((x) => x.setAttribute('aria-pressed', String(x === b))); draw(); });
    return b;
  });
  tabs.append(...buttons);
  el.append(tabs, cv);
  const off = ed.on('rendered', queue);
  cv.redraw = draw;
  draw();
  return () => { off(); if (queued) cancelAnimationFrame(queued); };
}
