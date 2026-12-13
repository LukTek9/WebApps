/**
 * curves.js — Interpolation des images clés (linéaire, maintenue, facilitée, Bézier) et éditeur de courbes.
 *
 * Le moteur n'interpole que linéairement. Une image clé « logique » porte donc { t, v, i, c } (i : type de
 * segment vers la clé suivante, c : poignées Bézier [x1, y1, x2, y2]) et le segment est « cuit » en images clés
 * intermédiaires { t, v, b: 1 } : le rendu, l'export et l'inspecteur du cœur restent corrects sans modification.
 */
import { h, clamp } from '../../core/util.js';
import { paramValue, clipDuration, findClip } from '../../core/project.js';

export const PRESETS = { ease: [0.42, 0, 0.58, 1], easein: [0.42, 0, 1, 1], easeout: [0, 0, 0.58, 1] };
export const INTERP = [['linear', 'Linéaire'], ['hold', 'Maintenue'], ['ease', 'Facilitée'], ['easein', 'Entrée douce'], ['easeout', 'Sortie douce'], ['bezier', 'Bézier']];

/** y de la courbe de Bézier cubique (0,0)-(x1,y1)-(x2,y2)-(1,1) pour une abscisse x. */
export function bezierY(x1, y1, x2, y2, x) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const cx = 3 * x1, bx = 3 * (x2 - x1) - cx, ax = 1 - cx - bx;
  const cy = 3 * y1, by = 3 * (y2 - y1) - cy, ay = 1 - cy - by;
  let s = x;
  for (let k = 0; k < 8; k++) { // Newton
    const e = ((ax * s + bx) * s + cx) * s - x;
    if (Math.abs(e) < 1e-6) break;
    const d = (3 * ax * s + 2 * bx) * s + cx;
    if (Math.abs(d) < 1e-6) break;
    s = clamp(s - e / d, 0, 1);
  }
  let lo = 0, hi = 1; // bissection de secours
  if (Math.abs(((ax * s + bx) * s + cx) * s - x) > 1e-4) {
    s = x;
    for (let k = 0; k < 40; k++) { s = (lo + hi) / 2; if (((ax * s + bx) * s + cx) * s < x) lo = s; else hi = s; }
  }
  return ((ay * s + by) * s + cy) * s;
}

const handles = (k) => (k.i === 'bezier' ? k.c || [0.25, 0.1, 0.25, 1] : PRESETS[k.i] || null);

/** Recalcule les images clés intermédiaires d'un paramètre à partir de ses clés logiques. */
export function bake(rec, key, fps = 30) {
  const list = rec?.keyframes?.[key];
  if (!list) return;
  const keys = list.filter((k) => !k.b).sort((a, b) => a.t - b.t);
  const out = [];
  keys.forEach((a, n) => {
    out.push(a);
    const b = keys[n + 1];
    if (!b || typeof a.v !== 'number' || typeof b.v !== 'number') return;
    const dt = b.t - a.t;
    if (dt <= 2e-3) return;
    if (a.i === 'hold') { out.push({ t: b.t - 1e-3, v: a.v, b: 1 }); return; }
    const c = handles(a);
    if (!c) return;
    const steps = clamp(Math.ceil(dt * fps), 3, 40);
    for (let j = 1; j < steps; j++) { const x = j / steps; out.push({ t: a.t + dt * x, v: a.v + (b.v - a.v) * bezierY(...c, x), b: 1 }); }
  });
  rec.keyframes[key] = out;
}

/** Pose une image clé logique à t (valeur v) avec interpolation i, puis recuit la courbe. */
export function setKey(rec, key, t, v, i, fps = 30) {
  rec.keyframes ||= {};
  const list = (rec.keyframes[key] ||= []);
  const hit = list.find((k) => !k.b && Math.abs(k.t - t) < 1e-3);
  if (hit) { hit.v = v; if (i) hit.i = i; } else list.push(i ? { t, v, i } : { t, v });
  list.sort((a, b) => a.t - b.t);
  bake(rec, key, fps);
}

export function setInterp(rec, key, t, i, c, fps = 30) {
  const k = rec.keyframes?.[key]?.find((x) => !x.b && Math.abs(x.t - t) < 1e-3);
  if (!k) return false;
  if (i === 'linear') { delete k.i; delete k.c; } else k.i = i;
  if (i === 'bezier') k.c = c || k.c || [0.25, 0.1, 0.25, 1];
  bake(rec, key, fps);
  return true;
}

/* ---------- Éditeur ---------- */

const TRANSFORM_RANGE = { x: [-1000, 1000], y: [-1000, 1000], scale: [0, 4], rotation: [-360, 360], opacity: [0, 1] };

function records(ed, clip) {
  const reg = ed.registry;
  const out = [{ id: 'transform', label: 'Transformation', rec: clip.transform, params: Object.keys(TRANSFORM_RANGE).map((k) => ({ key: k, label: { x: 'Position X', y: 'Position Y', scale: 'Échelle', rotation: 'Rotation', opacity: 'Opacité' }[k], min: TRANSFORM_RANGE[k][0], max: TRANSFORM_RANGE[k][1] })) }];
  if (clip.audio) out.push({ id: 'audio', label: 'Volume', rec: clip.audio, params: [{ key: 'volume', label: 'Volume', min: 0, max: 2 }] });
  if (clip.generator) out.push({ id: 'generator', label: 'Générateur', rec: clip.generator, params: (reg.generators.get(clip.generator.type)?.params || []).filter((q) => q.type === 'range') });
  clip.effects.forEach((fx, i) => out.push({ id: `fx:${i}`, label: `Effet ${i + 1} · ${reg.effects.get(fx.type)?.name || fx.type}`, rec: fx, params: (reg.effects.get(fx.type)?.params || []).filter((q) => q.type === 'range') }));
  return out;
}

export function mountCurves(el, ed) {
  el.classList.add('ma-panel', 'ma-curves');
  const st = { rec: 'transform', param: 'x', sel: -1 };
  const W = 560, H = 190, PAD = 22;
  const cv = h('canvas', { class: 'ma-curves__cv', width: String(W), height: String(H), role: 'img', 'aria-label': 'Courbe des images clés (double-clic : ajouter une clé)' });
  const selRec = h('select', { 'aria-label': 'Enregistrement' });
  const selParam = h('select', { 'aria-label': 'Paramètre' });
  const selInterp = h('select', { 'aria-label': 'Interpolation du segment' }, ...INTERP.map(([v, l]) => h('option', { value: v }, l)));
  const bz = [0, 1, 2, 3].map((i) => h('input', { type: 'number', step: '0.05', class: 'ma-num', 'aria-label': ['x1', 'y1', 'x2', 'y2'][i] }));
  const btn = (label, fn, title) => { const b = h('button', { type: 'button', class: 'btn ma-btn', title: title || label }, label); b.addEventListener('click', fn); return b; };
  const info = h('p', { class: 'ma-hint', role: 'status' });
  const bar1 = h('div', { class: 'ma-row' }, selRec, selParam);
  const bar2 = h('div', { class: 'ma-row' }, selInterp, ...bz, btn('+ clé ici', () => addAtHead(), 'Ajouter une image clé à la tête de lecture'), btn('Supprimer', () => delKey(), 'Supprimer la clé sélectionnée'));
  el.append(bar1, cv, bar2, info);

  const clip = () => { const sel = ed.selectedClips(); return sel[0] || null; };
  const cur = () => {
    const c = clip(); if (!c) return null;
    const rs = records(ed, c);
    const r = rs.find((x) => x.id === st.rec) || rs[0];
    const par = r.params.find((x) => x.key === st.param) || r.params[0];
    return par ? { c, rs, r, par } : { c, rs, r, par: null };
  };
  const fps = () => ed.project.settings.fps;
  const keys = (x) => (x?.par ? (x.r.rec.keyframes?.[x.par.key] || []).filter((k) => !k.b) : []);

  const geom = (x) => {
    const dur = Math.max(0.1, clipDuration(x.c));
    const all = keys(x).map((k) => k.v).filter((v) => typeof v === 'number');
    let lo = x.par.min ?? Math.min(0, ...all), hi = x.par.max ?? Math.max(1, ...all);
    if (all.length) { lo = Math.min(lo, ...all); hi = Math.max(hi, ...all); }
    if (hi - lo < 1e-6) hi = lo + 1;
    const gx = (t) => PAD + (t / dur) * (W - 2 * PAD), gy = (v) => H - PAD - ((v - lo) / (hi - lo)) * (H - 2 * PAD);
    const tx = (px) => clamp(((px - PAD) / (W - 2 * PAD)) * dur, 0, dur), vy = (py) => lo + ((H - PAD - py) / (H - 2 * PAD)) * (hi - lo);
    return { dur, lo, hi, gx, gy, tx, vy };
  };

  function fill() {
    const c = clip();
    selRec.replaceChildren(); selParam.replaceChildren();
    if (!c) return;
    const rs = records(ed, c);
    for (const r of rs) selRec.append(h('option', { value: r.id, selected: r.id === st.rec }, r.label));
    const r = rs.find((x) => x.id === st.rec) || rs[0];
    st.rec = r.id;
    for (const q of r.params) selParam.append(h('option', { value: q.key, selected: q.key === st.param }, q.label || q.key));
    if (!r.params.some((q) => q.key === st.param)) st.param = r.params[0]?.key;
  }

  function draw() {
    const g = cv.getContext('2d');
    const css = getComputedStyle(el);
    const fg = css.getPropertyValue('--ve-ink').trim() || '#e5e7eb', line = css.getPropertyValue('--ve-line').trim() || '#444', acc = css.getPropertyValue('--ve-accent').trim() || '#38bdf8';
    g.clearRect(0, 0, W, H);
    const x = cur();
    if (!x || !x.par) { info.textContent = x ? 'Aucun paramètre animable ici.' : 'Sélectionnez un clip.'; return; }
    const G = geom(x);
    g.strokeStyle = line; g.lineWidth = 1; g.strokeRect(PAD, PAD, W - 2 * PAD, H - 2 * PAD);
    g.fillStyle = fg; g.font = '11px system-ui, sans-serif';
    g.fillText(String(+G.hi.toFixed(2)), 2, PAD + 4); g.fillText(String(+G.lo.toFixed(2)), 2, H - PAD);
    g.fillText(`${G.dur.toFixed(1)} s`, W - PAD - 30, H - 6);
    g.strokeStyle = acc; g.lineWidth = 2; g.beginPath();
    for (let i = 0; i <= 200; i++) {
      const t = (i / 200) * G.dur, v = paramValue(x.r.rec, x.par.key, t);
      if (typeof v !== 'number') continue;
      g[i ? 'lineTo' : 'moveTo'](G.gx(t), G.gy(v));
    }
    g.stroke();
    const ks = keys(x);
    ks.forEach((k, n) => {
      if (typeof k.v !== 'number') return;
      g.fillStyle = n === st.sel ? '#facc15' : fg;
      g.fillRect(G.gx(k.t) - 5, G.gy(k.v) - 5, 10, 10);
      const nx = ks[n + 1];
      if (n === st.sel && k.i === 'bezier' && nx) {
        const c = handles(k), dt = nx.t - k.t, dv = nx.v - k.v;
        g.strokeStyle = '#facc15'; g.lineWidth = 1;
        for (const [hx, hy, ax, ay] of [[c[0], c[1], k.t, k.v], [c[2], c[3], nx.t, nx.v]]) {
          const px = G.gx(k.t + hx * dt), py = G.gy(k.v + hy * dv);
          g.beginPath(); g.moveTo(G.gx(ax), G.gy(ay)); g.lineTo(px, py); g.stroke();
          g.beginPath(); g.arc(px, py, 5, 0, 7); g.fill();
        }
      }
    });
    const sk = ks[st.sel];
    info.textContent = sk ? `Clé à ${sk.t.toFixed(2)} s = ${typeof sk.v === 'number' ? +sk.v.toFixed(3) : sk.v}` : `${ks.length} clé(s)`;
    selInterp.value = sk?.i || 'linear';
    selInterp.disabled = !sk;
    const c = sk && sk.i === 'bezier' ? handles(sk) : [0, 0, 0, 0];
    bz.forEach((b, i) => { b.value = String(+c[i].toFixed(2)); b.disabled = !(sk && sk.i === 'bezier'); });
  }

  const sync = () => { fill(); draw(); };
  const withRec = (fn, label) => {
    const x = cur(); if (!x?.par) return;
    ed.mutate(label, (p) => { const c = findClip(p, x.c.id); const r = records(ed, c).find((q) => q.id === x.r.id); fn(r.rec, x.par.key); });
  };
  function addAtHead() {
    const x = cur(); if (!x?.par) return;
    const t = clamp(ed.time - x.c.start, 0, clipDuration(x.c));
    const v = paramValue(x.r.rec, x.par.key, t) ?? x.r.rec.params[x.par.key];
    withRec((rec, key) => setKey(rec, key, t, v, null, fps()), 'Image clé');
    st.sel = keys(cur()).findIndex((k) => Math.abs(k.t - t) < 1e-3);
    draw();
  }
  function delKey() {
    const x = cur(); const k = keys(x)[st.sel]; if (!k) return;
    withRec((rec, key) => {
      rec.keyframes[key] = rec.keyframes[key].filter((q) => !(!q.b && Math.abs(q.t - k.t) < 1e-3));
      if (!rec.keyframes[key].some((q) => !q.b)) { rec.params[key] = k.v; delete rec.keyframes[key]; } else bake(rec, key, fps());
    }, 'Supprimer l’image clé');
    st.sel = -1; draw();
  }

  selRec.addEventListener('change', () => { st.rec = selRec.value; st.sel = -1; sync(); });
  selParam.addEventListener('change', () => { st.param = selParam.value; st.sel = -1; draw(); });
  selInterp.addEventListener('change', () => {
    const x = cur(); const k = keys(x)[st.sel]; if (!k) return;
    withRec((rec, key) => setInterp(rec, key, k.t, selInterp.value, null, fps()), 'Interpolation');
    draw();
  });
  bz.forEach((b) => b.addEventListener('change', () => {
    const x = cur(); const k = keys(x)[st.sel]; if (!k) return;
    const c = bz.map((q) => Number(q.value) || 0);
    c[0] = clamp(c[0], 0, 1); c[2] = clamp(c[2], 0, 1);
    withRec((rec, key) => setInterp(rec, key, k.t, 'bezier', c, fps()), 'Poignées Bézier');
    draw();
  }));

  let drag = null;
  const pos = (e) => { const r = cv.getBoundingClientRect(); return [((e.clientX - r.left) / r.width) * W, ((e.clientY - r.top) / r.height) * H]; };
  // Firefox refuse la capture d'un pointeur déjà relâché ou synthétique : l'exception couperait le redessin.
  const capture = (e) => { try { cv.setPointerCapture(e.pointerId); } catch { /* glisser sans capture */ } };
  cv.addEventListener('pointerdown', (e) => {
    const x = cur(); if (!x?.par) return;
    const G = geom(x), [px, py] = pos(e), ks = keys(x);
    const sk = ks[st.sel], nx = ks[st.sel + 1];
    if (sk && sk.i === 'bezier' && nx) {
      const c = handles(sk);
      for (const n of [0, 1]) {
        const hx = G.gx(sk.t + c[n * 2] * (nx.t - sk.t)), hy = G.gy(sk.v + c[n * 2 + 1] * (nx.v - sk.v));
        if (Math.hypot(hx - px, hy - py) < 9) { drag = { kind: 'handle', n, key: sk.t }; ed.begin(); capture(e); return; }
      }
    }
    const hit = ks.findIndex((k) => typeof k.v === 'number' && Math.hypot(G.gx(k.t) - px, G.gy(k.v) - py) < 10);
    st.sel = hit;
    if (hit >= 0) { drag = { kind: 'key', t0: ks[hit].t }; ed.begin(); capture(e); }
    draw();
  });
  cv.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const x = cur(); const G = geom(x), [px, py] = pos(e);
    const c = findClip(ed.project, x.c.id), r = records(ed, c).find((q) => q.id === x.r.id), key = x.par.key;
    const list = r.rec.keyframes[key].filter((k) => !k.b);
    if (drag.kind === 'key') {
      const k = list[st.sel], lo = (list[st.sel - 1]?.t ?? -1) + 0.01, hi = (list[st.sel + 1]?.t ?? G.dur + 1) - 0.01;
      k.t = clamp(G.tx(px), Math.max(0, lo), Math.min(G.dur, hi));
      k.v = clamp(G.vy(py), x.par.min ?? -Infinity, x.par.max ?? Infinity);
      if (x.par.step && x.par.step >= 0.01) k.v = Math.round(k.v / x.par.step) * x.par.step;
    } else {
      const k = list[st.sel], nx = list[st.sel + 1], cc = [...handles(k)];
      const fx = (G.tx(px) - k.t) / (nx.t - k.t), fy = (G.vy(py) - k.v) / ((nx.v - k.v) || 1);
      if (drag.n === 0) { cc[0] = clamp(fx, 0, 1); cc[1] = fy; } else { cc[2] = clamp(fx, 0, 1); cc[3] = fy; }
      k.c = cc;
    }
    bake(r.rec, key, fps());
    ed.touch(); draw();
  });
  const end = () => { if (!drag) return; drag = null; ed.commit('Courbe d’images clés'); draw(); };
  cv.addEventListener('pointerup', end);
  cv.addEventListener('pointercancel', end);
  cv.addEventListener('lostpointercapture', end);
  cv.addEventListener('dblclick', (e) => {
    const x = cur(); if (!x?.par) return;
    const G = geom(x), [px, py] = pos(e);
    const t = G.tx(px), v = clamp(G.vy(py), x.par.min ?? -Infinity, x.par.max ?? Infinity);
    withRec((rec, key) => {
      if (!rec.keyframes?.[key]?.length) setKey(rec, key, 0, rec.params[key] ?? v, null, fps());
      setKey(rec, key, t, v, null, fps());
    }, 'Image clé');
    st.sel = keys(cur()).findIndex((k) => Math.abs(k.t - t) < 1e-3);
    draw();
  });

  sync();
  const offs = [ed.on('selection', () => { st.sel = -1; sync(); }), ed.on('change', (e) => { if (!drag) (e?.reason === 'live' ? draw() : sync()); })];
  el.curves = { st, cur, keys, addAtHead };
  return () => offs.forEach((f) => f());
}

