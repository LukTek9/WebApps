/**
 * effets-video-page.js — Scénarios du module « effets-video », exécutés DANS la page (appelés par effets-video.mjs).
 * Image de test générée ici (320×240) : quadrants rouge / vert / bleu / gris, carré blanc central,
 * dégradé noir → blanc en bas, pastille verdâtre (reflets). Fond du projet magenta (zones transparentes).
 */
const results = [];
const ok = (name, cond, info = '') => { results.push({ name, ok: !!cond, info: String(info) }); return !!cond; };
const editor = () => document.querySelector('.vedit').editor;
const W = 320, H = 240;
const RED = [220, 40, 40], GREEN = [40, 200, 60], BLUE = [40, 40, 220], GRAY = [200, 200, 200], WHITE = [255, 255, 255], MAG = [255, 0, 255], TOP = [60, 170, 210];
const FX = (id) => `effets-video.${id}`;

function testImage() {
  const cv = new OffscreenCanvas(W, H), g = cv.getContext('2d');
  const fill = (c, x, y, w, h) => { g.fillStyle = `rgb(${c})`; g.fillRect(x, y, w, h); };
  fill(RED, 0, 0, 160, 120); fill(GREEN, 160, 0, 160, 120); fill(BLUE, 0, 120, 160, 120); fill(GRAY, 160, 120, 160, 120);
  fill(WHITE, 150, 110, 20, 20);
  fill([180, 200, 120], 20, 150, 30, 20);
  for (let x = 0; x < W; x++) { const v = Math.round((x * 255) / (W - 1)); fill([v, v, v], x, 220, 1, 20); }
  return cv.convertToBlob({ type: 'image/png' }).then((b) => new File([b], 'mire-effets.png', { type: 'image/png' }));
}
function solidImage(c) {
  const cv = new OffscreenCanvas(W, H), g = cv.getContext('2d');
  g.fillStyle = `rgb(${c})`; g.fillRect(0, 0, W, H);
  return cv.convertToBlob({ type: 'image/png' }).then((b) => new File([b], 'uni.png', { type: 'image/png' }));
}

/** Rendu complet du projet à t → pixels RGBA (ligne 0 = haut). */
async function grab(t = 0.5) {
  const ed = editor();
  ed.seek(t);
  await ed.renderPreview(t);
  const gl = ed.compositor.gl, raw = new Uint8Array(W * H * 4);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, raw);
  if (ed.compositor.width !== W || ed.compositor.height !== H) throw new Error(`rendu ${ed.compositor.width}×${ed.compositor.height}`);
  const out = new Uint8Array(raw.length);
  for (let y = 0; y < H; y++) out.set(raw.subarray((H - 1 - y) * W * 4, (H - y) * W * 4), y * W * 4);
  return out;
}
const px = (g, x, y) => { const i = (y * W + x) * 4; return [g[i], g[i + 1], g[i + 2]]; };
const dist = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));
const near = (a, b, tol = 12) => dist(a, b) <= tol;
const sum = (a) => a[0] + a[1] + a[2];
const changed = (a, b, tol = 8) => { let n = 0; for (let i = 0; i < a.length; i += 4) if (Math.abs(a[i] - b[i]) > tol || Math.abs(a[i + 1] - b[i + 1]) > tol || Math.abs(a[i + 2] - b[i + 2]) > tol) n++; return n; };
const same = (a, b) => changed(a, b, 3) === 0;
const fmt = (g, ...pts) => pts.map(([x, y]) => `(${x},${y})=${px(g, x, y)}`).join(' ');

let clipId = null, base = null;
const clipOf = (p) => p.clips.find((c) => c.id === clipId);

/** Ajoute une pile d'effets [type, params] au clip (1 étape d'historique par effet + 1 pour les réglages). */
function stack(list) {
  const ed = editor();
  for (const [type] of list) ed.exec('core.apply-effect', { kind: 'effect', type: FX(type), clipIds: [clipId] });
  ed.mutate('test réglages', (p) => { const fx = clipOf(p).effects; list.forEach(([, params], i) => Object.assign(fx[i].params, params || {})); });
  return list.length + 1;
}
function clear() { editor().mutate('test vider', (p) => { clipOf(p).effects = []; }); }

/**
 * Un test par fonction : la pile s'applique, le rendu change comme attendu (check), puis annuler revient
 * au rendu d'origine et rétablir redonne le même rendu.
 */
async function fx(name, list, check, t = 0.5) {
  const ed = editor();
  try {
    clear();
    const before = t === 0.5 ? base : await grab(t);
    const h0 = ed.history.undoStack.length;
    stack(list);
    const steps = ed.history.undoStack.length - h0;
    const after = await grab(t);
    const [good, info] = check(after, before);
    for (let i = 0; i < steps; i++) ed.undo();
    const undone = await grab(t);
    for (let i = 0; i < steps; i++) ed.redo();
    const redone = await grab(t);
    const hist = same(undone, before) && same(redone, after) && clipOf(ed.project).effects.length === list.length;
    ok(`${name}${hist ? '' : ' (annuler/rétablir)'}`, good && hist, `${info}${hist ? '' : ` · annuler ${changed(undone, before, 3)} px, rétablir ${changed(redone, after, 3)} px`}`);
  } catch (err) { ok(name, false, err.stack || err); }
}

/* ---------- Références des modes de fusion (W3C), valeurs 0..1 ---------- */
const lum = (c) => 0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2];
const clipC = (c) => {
  const l = lum(c), n = Math.min(...c), x = Math.max(...c);
  if (n < 0) c = c.map((v) => l + ((v - l) * l) / Math.max(l - n, 1e-5));
  if (x > 1) c = c.map((v) => l + ((v - l) * (1 - l)) / Math.max(x - l, 1e-5));
  return c;
};
const setLum = (c, l) => clipC(c.map((v) => v + (l - lum(c))));
const sat = (c) => Math.max(...c) - Math.min(...c);
const setSat = (c, s) => { const mx = Math.max(...c), mn = Math.min(...c), r = mx - mn; return r < 1e-5 ? [0, 0, 0] : c.map((v) => ((v - mn) * s) / r); };
const SEP = {
  multiply: (s, d) => s * d,
  screen: (s, d) => s + d - s * d,
  overlay: (s, d) => (d <= 0.5 ? 2 * s * d : 1 - 2 * (1 - s) * (1 - d)),
  'soft-light': (s, d) => (s <= 0.5 ? d - (1 - 2 * s) * d * (1 - d) : d + (2 * s - 1) * ((d <= 0.25 ? ((16 * d - 12) * d + 4) * d : Math.sqrt(d)) - d)),
  'hard-light': (s, d) => (s <= 0.5 ? 2 * s * d : 1 - 2 * (1 - s) * (1 - d)),
  'color-dodge': (s, d) => (d <= 0 ? 0 : s >= 1 ? 1 : Math.min(1, d / (1 - s))),
  'color-burn': (s, d) => (d >= 1 ? 1 : s <= 0 ? 0 : 1 - Math.min(1, (1 - d) / s)),
  darken: Math.min, lighten: Math.max,
  difference: (s, d) => Math.abs(s - d),
  exclusion: (s, d) => s + d - 2 * s * d,
  add: (s, d) => Math.min(1, s + d),
  'linear-burn': (s, d) => Math.max(0, s + d - 1),
  subtract: (s, d) => Math.max(0, d - s),
  divide: (s, d) => (s <= 0 ? 1 : Math.min(1, d / s)),
  'linear-light': (s, d) => Math.min(1, Math.max(0, d + 2 * s - 1)),
};
const NON = {
  hue: (s, d) => setLum(setSat(s, sat(d)), lum(d)),
  saturation: (s, d) => setLum(setSat(d, sat(s)), lum(d)),
  color: (s, d) => setLum(s, lum(d)),
  luminosity: (s, d) => setLum(d, lum(s)),
};
const refBlend = (id, s255, d255) => {
  const s = s255.map((v) => v / 255), d = d255.map((v) => v / 255);
  const r = SEP[id] ? s.map((v, i) => SEP[id](v, d[i])) : NON[id](s, d);
  return r.map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255));
};

export async function phase1() {
  results.length = 0;
  const ed = editor();
  try {
    const mod = ed.registry.modules.find((m) => m.id === 'effets-video');
    ok('module effets-video chargé', !!mod && ed.registry.effects.has(FX('masque-polygone')) && ed.registry.blends.has(FX('multiply')),
      `${[...ed.registry.effects.keys()].filter((k) => k.startsWith('effets-video.')).length} effets, ${[...ed.registry.blends.keys()].filter((k) => k.startsWith('effets-video.')).length} fusions`);
    await ed.newProject();
    ed.mutate('test réglages projet', (p) => { p.settings.width = W; p.settings.height = H; p.settings.background = '#ff00ff'; });
    const [mid] = await ed.importFiles([await testImage()]);
    [clipId] = ed.addMediaToTimeline(mid, 0);
    ed.select([clipId]);
    base = await grab();
    ok('image de test rendue telle quelle', near(px(base, 40, 40), RED, 3) && near(px(base, 250, 60), GREEN, 3) && near(px(base, 160, 120), WHITE, 3), fmt(base, [40, 40], [250, 60], [160, 120]));

    // Shaders : chaque effet se compile et s'exécute (valeurs par défaut).
    const bad = [];
    for (const id of [...ed.registry.effects.keys()].filter((k) => k.startsWith('effets-video.'))) {
      clear();
      ed.exec('core.apply-effect', { kind: 'effect', type: id, clipIds: [clipId] });
      try { await grab(); } catch (e) { bad.push(`${id} : ${e.message}`); }
    }
    clear();
    ok('tous les shaders compilent', !bad.length, bad.join(' | '));

    /* Transformations */
    await fx('transformer : position', [['transformer', { posX: 25 }]], (a) => [near(px(a, 200, 60), RED) && near(px(base, 200, 60), GREEN), fmt(a, [200, 60])]);
    await fx('transformer : échelle', [['transformer', { scale: 0.5 }]], (a) => [near(px(a, 10, 10), MAG) && near(px(a, 160, 120), WHITE), fmt(a, [10, 10], [160, 120])]);
    await fx('transformer : rotation (sens horaire)', [['transformer', { rotation: 90 }]], (a) => [near(px(a, 220, 200), GREEN), fmt(a, [220, 200])]);
    await fx('transformer : ancrage', [['transformer', { scale: 0.5, anchorX: 0, anchorY: 0 }]], (a) => [near(px(a, 5, 5), RED) && near(px(a, 300, 200), MAG), fmt(a, [5, 5], [300, 200])]);
    await fx('transformer : retournement horizontal', [['transformer', { flipH: true }]], (a) => [near(px(a, 10, 60), GREEN), fmt(a, [10, 60])]);
    await fx('transformer : retournement vertical', [['transformer', { flipV: true }]], (a) => [near(px(a, 10, 60), BLUE), fmt(a, [10, 60])]);
    await fx('transformer : recadrage', [['transformer', { cropL: 50, cropB: 10 }]], (a) => [near(px(a, 10, 60), MAG) && near(px(a, 250, 60), GREEN) && near(px(a, 250, 235), MAG), fmt(a, [10, 60], [250, 60], [250, 235])]);
    await fx('perspective (coins)', [['coins', { c1x: 50 }]], (a) => [near(px(a, 5, 5), MAG) && near(px(a, 300, 200), GRAY), fmt(a, [5, 5], [300, 200])]);

    /* Flous */
    await fx('flou gaussien', [['flou-gaussien', { radius: 5 }]], (a) => [dist(px(a, 159, 60), RED) > 40 && near(px(a, 40, 40), RED), fmt(a, [159, 60], [40, 40])]);
    await fx('flou directionnel horizontal', [['flou-directionnel', { angle: 0, length: 10 }]], (a) => [dist(px(a, 159, 60), RED) > 40 && near(px(a, 60, 119), RED), fmt(a, [159, 60], [60, 119])]);
    await fx('flou directionnel vertical', [['flou-directionnel', { angle: 90, length: 10 }]], (a) => [dist(px(a, 60, 119), RED) > 40 && near(px(a, 150, 60), RED), fmt(a, [60, 119], [150, 60])]);
    await fx('flou de mouvement (traînée d’un seul côté)', [['flou-mouvement', { angle: 0, length: 10, trail: 0 }]], (a) => [px(a, 163, 60)[0] > GREEN[0] + 60 && near(px(a, 156, 60), RED), fmt(a, [163, 60], [156, 60])]);
    await fx('flou radial', [['flou-radial', { angle: 30 }]], (a) => [dist(px(a, 160, 40), px(base, 160, 40)) > 30 && near(px(a, 160, 120), WHITE, 20), fmt(a, [160, 40], [160, 120])]);
    await fx('flou de zoom', [['flou-zoom', { strength: 60 }]], (a) => [px(a, 20, 235)[2] > px(base, 20, 235)[2] + 40 && near(px(a, 160, 120), WHITE, 20), fmt(a, [20, 235], [160, 120])]);
    await fx('netteté (masque flou)', [['nettete', { amount: 3, radius: 1 }]], (a) => [px(a, 159, 60)[0] > RED[0] + 15 && near(px(a, 40, 40), RED), fmt(a, [159, 60], [40, 40])]);

    /* Texture */
    await fx('grain', [['grain', { amount: 0.5 }]], (a) => { const n = changed(a, base); return [n > W * H * 0.3, `${n} px modifiés`]; });
    {
      clear(); stack([['grain', { amount: 0.5 }]]);
      const g1 = await grab(0.5), g2 = await grab(1.0);
      ed.mutate('test', (p) => { clipOf(p).effects[0].params.animated = false; });
      const g3 = await grab(0.5), g4 = await grab(1.0);
      ok('grain animé dans le temps (et fixe si désactivé)', changed(g1, g2) > W * H * 0.2 && same(g3, g4), `${changed(g1, g2)} / ${changed(g3, g4)}`);
      clear();
    }
    await fx('vignette', [['vignette', {}]], (a) => [sum(px(a, 2, 2)) < sum(RED) - 100 && near(px(a, 160, 120), WHITE), fmt(a, [2, 2], [160, 120])]);
    await fx('pixélisation (carré)', [['pixelisation', { size: 100 }]], (a) => [near(px(a, 1, 230), px(a, 20, 230), 2) && dist(px(base, 1, 230), px(base, 20, 230)) > 10, fmt(a, [1, 230], [20, 230])]);
    await fx('mosaïque (disques)', [['pixelisation', { size: 100, shape: '1' }]], (a) => [near(px(a, 22, 17), [0, 0, 0]) && near(px(a, 33, 7), RED), fmt(a, [22, 17], [33, 7])]);

    /* Glitch */
    await fx('glitch', [['glitch', { intensity: 1 }]], (a) => { const n = changed(a, base); return [n > W * H * 0.01, `${n} px`]; });
    await fx('glitch à intensité nulle = image intacte', [['glitch', { intensity: 0 }]], (a) => [same(a, base), `${changed(a, base, 3)} px`]);
    await fx('séparation RVB', [['rgb-split', { amount: 3 }]], (a) => [px(a, 162, 60)[0] > GREEN[0] + 100, fmt(a, [162, 60])]);
    await fx('aberration chromatique', [['aberration', { amount: 5 }]], (a) => { const c = px(a, 300, 230); return [Math.abs(c[0] - c[2]) > 30 && near(px(a, 160, 120), WHITE), fmt(a, [300, 230], [160, 120])]; });

    /* Distorsions */
    await fx('vague', [['vague', { amp: 3 }]], (a) => { const n = changed(a, base); return [n > 500, `${n} px`]; });
    await fx('lentille (bombement)', [['lentille', { strength: 0.8 }]], (a) => [near(px(a, 175, 120), WHITE) && !near(px(base, 175, 120), WHITE), fmt(a, [175, 120])]);
    await fx('pincement', [['pincement', { strength: 0.8 }]], (a) => [!near(px(a, 168, 118), WHITE, 30) && near(px(base, 168, 118), WHITE), fmt(a, [168, 118])]);
    await fx('miroir (gauche)', [['miroir', { side: '0' }]], (a) => [near(px(a, 310, 60), RED), fmt(a, [310, 60])]);
    await fx('miroir (haut)', [['miroir', { side: '2' }]], (a) => [near(px(a, 60, 230), RED), fmt(a, [60, 230])]);
    await fx('kaléidoscope', [['kaleidoscope', {}]], (a) => { const n = changed(a, base); return [n > W * H * 0.05, `${n} px`]; });

    /* Stylisation */
    await fx('contours', [['contours', {}]], (a) => [sum(px(a, 40, 40)) < 30 && sum(px(a, 160, 60)) > 300, fmt(a, [40, 40], [160, 60])]);
    await fx('postérisation', [['posterisation', { levels: 2 }]], (a) => [px(a, 100, 230).every((v) => v < 4 || v > 251) && dist(px(base, 100, 230), [80, 80, 80]) < 4, fmt(a, [100, 230])]);
    await fx('trame (halftone)', [['halftone', { size: 30, mode: '1' }]], (a) => {
      let w = 0, k = 0;
      for (let y = 0; y < 100; y++) for (let x = 0; x < 140; x++) { const s = sum(px(a, x, y)); if (s > 700) w++; else if (s < 60) k++; }
      return [w > 1000 && k > 1000, `${w} clairs, ${k} sombres`];
    });
    await fx('lueur (bloom)', [['bloom', { intensity: 2, radius: 5 }]], (a) => [sum(px(a, 185, 100)) > sum(GREEN) + 20, fmt(a, [185, 100])]);
    await fx('ombre portée (sous un masque)', [['masque-rectangle', { w: 20, h: 20 }], ['ombre-portee', { dx: 10, dy: 0, blur: 0, opacity: 1, color: '#ffffff' }]],
      (a) => [near(px(a, 210, 120), WHITE) && near(px(a, 240, 120), MAG) && near(px(a, 150, 100), RED), fmt(a, [210, 120], [240, 120], [150, 100])]);

    /* Incrustation */
    await fx('chroma key vert', [['chroma-key', { target: '0' }]], (a) => [near(px(a, 250, 60), MAG) && near(px(a, 60, 60), RED) && near(px(a, 60, 180), BLUE), fmt(a, [250, 60], [60, 60], [60, 180])]);
    await fx('chroma key bleu', [['chroma-key', { target: '1' }]], (a) => [near(px(a, 60, 180), MAG) && near(px(a, 250, 60), GREEN), fmt(a, [60, 180], [250, 60])]);
    await fx('chroma key couleur personnalisée', [['chroma-key', { target: '2', keyColor: '#c8c8c8', tolerance: 0.05 }]], (a) => [near(px(a, 250, 200), MAG) && near(px(a, 60, 60), RED), fmt(a, [250, 200], [60, 60])]);
    {
      clear(); stack([['chroma-key', { target: '0', tolerance: 0.3, spill: 0 }]]);
      const s0 = px(await grab(), 35, 160);
      ed.mutate('test', (p) => { clipOf(p).effects[0].params.spill = 1; });
      const s1 = px(await grab(), 35, 160);
      ok('chroma key : suppression des reflets', s1[1] < s0[1] - 20 && near(s0, [180, 200, 120]), `${s0} → ${s1}`);
      clear();
    }
    await fx('incrustation luminance (sombres)', [['luma-key', { mode: '0' }]], (a) => [near(px(a, 5, 230), MAG) && near(px(a, 300, 230), px(base, 300, 230)), fmt(a, [5, 230], [300, 230])]);
    await fx('incrustation luminance (clairs)', [['luma-key', { mode: '1', threshold: 0.7 }]], (a) => [near(px(a, 300, 230), MAG) && near(px(a, 5, 230), px(base, 5, 230)), fmt(a, [300, 230], [5, 230])]);

    /* Masques */
    await fx('masque rectangle', [['masque-rectangle', {}]], (a) => [near(px(a, 10, 10), MAG) && near(px(a, 160, 120), WHITE), fmt(a, [10, 10], [160, 120])]);
    await fx('masque inversé', [['masque-rectangle', { invert: true }]], (a) => [near(px(a, 10, 10), RED) && near(px(a, 160, 120), MAG), fmt(a, [10, 10], [160, 120])]);
    await fx('masque adouci', [['masque-rectangle', { feather: 10 }]], (a) => { const c = px(a, 80, 100); return [dist(c, MAG) > 40 && dist(c, RED) > 40, fmt(a, [80, 100])]; });
    await fx('masque : rotation', [['masque-rectangle', { rotation: 45 }]], (a) => [near(px(a, 85, 65), MAG) && near(px(base, 85, 65), RED), fmt(a, [85, 65])]);
    await fx('masque : coins arrondis', [['masque-rectangle', { round: 100 }]], (a) => [near(px(a, 85, 65), MAG) && near(px(a, 160, 70), px(base, 160, 70)), fmt(a, [85, 65], [160, 70])]);
    await fx('masque : expansion', [['masque-rectangle', { expand: 10 }]], (a) => [near(px(a, 70, 100), RED), fmt(a, [70, 100])]);
    await fx('masque ellipse', [['masque-ellipse', {}]], (a) => [near(px(a, 85, 65), MAG) && near(px(a, 150, 65), RED) && near(px(a, 160, 120), WHITE), fmt(a, [85, 65], [150, 65])]);
    const tri = { count: 3, p1x: 50, p1y: 10, p2x: 90, p2y: 90, p3x: 10, p3y: 90 };
    await fx('masque polygone', [['masque-polygone', tri]], (a) => [near(px(a, 20, 20), MAG) && near(px(a, 150, 40), RED) && near(px(a, 160, 200), px(base, 160, 200)), fmt(a, [20, 20], [150, 40], [160, 200])]);
    {
      clear(); stack([['masque-polygone', tri]]);
      const straight = await grab();
      ed.mutate('test', (p) => { clipOf(p).effects[0].params.curve = 1; });
      const curved = await grab();
      ok('masque courbe (Bézier / Catmull-Rom)', changed(straight, curved) > 500, `${changed(straight, curved)} px`);
      clear();
    }
    await fx('plusieurs masques : union (Ajouter)', [['masque-rectangle', { cx: 25, w: 30, h: 30 }], ['masque-rectangle', { cx: 75, w: 30, h: 30, mode: '1' }]],
      (a) => [near(px(a, 80, 100), RED) && near(px(a, 240, 100), GREEN) && near(px(a, 160, 30), MAG), fmt(a, [80, 100], [240, 100], [160, 30])]);
    await fx('plusieurs masques : soustraction (Retirer)', [['masque-rectangle', { w: 90, h: 90 }], ['masque-rectangle', { w: 20, h: 20, mode: '2' }]],
      (a) => [near(px(a, 160, 120), MAG) && near(px(a, 60, 60), RED) && near(px(a, 2, 2), MAG), fmt(a, [160, 120], [60, 60], [2, 2])]);
    await fx('masque : afficher la zone', [['masque-rectangle', { show: true }]], (a) => [dist(px(a, 160, 60), px(base, 160, 60)) > 30, fmt(a, [160, 60])]);
    {
      // Suivi : un point du masque animé par images clés (t local au clip).
      clear(); stack([['masque-polygone', { ...tri, p1y: 10 }]]);
      ed.mutate('test suivi', (p) => {
        const f = clipOf(p).effects[0];
        f.params.p1x = 10; f.params.p2x = 90; f.params.p3x = 10; f.params.p2y = 90; f.params.p3y = 90;
        f.keyframes = { p1x: [{ t: 0, v: 10 }, { t: 1, v: 90 }] };
      });
      const k0 = await grab(0), k1 = await grab(1), kh = await grab(0.5);
      ok('masque suivi image par image (images clés sur les points)', near(px(k0, 40, 45), RED) && near(px(k1, 40, 45), MAG) && changed(kh, k0) > 100 && changed(kh, k1) > 100, `${fmt(k0, [40, 45])} → ${fmt(k1, [40, 45])}`);
      clear();
    }

    /* Pile : activation, ordre, images clés */
    {
      clear(); stack([['masque-rectangle', {}]]);
      ed.mutate('test', (p) => { clipOf(p).effects[0].enabled = false; });
      const off = await grab();
      ed.mutate('test', (p) => { clipOf(p).effects[0].enabled = true; });
      const on = await grab();
      ok('effet désactivable / réactivable', same(off, base) && near(px(on, 10, 10), MAG));
      clear();
      stack([['transformer', { posX: 30 }], ['masque-rectangle', { cx: 25, w: 40, h: 100 }]]);
      const ab = await grab();
      ed.mutate('test ordre', (p) => clipOf(p).effects.reverse());
      const ba = await grab();
      ok('ordre des effets pris en compte', changed(ab, ba) > 1000 && near(px(ab, 150, 60), MAG) && near(px(ba, 150, 60), RED), `${fmt(ab, [150, 60])} / ${fmt(ba, [150, 60])}`);
      clear();
      stack([['flou-gaussien', { radius: 0 }]]);
      ed.mutate('test images clés', (p) => { clipOf(p).effects[0].keyframes = { radius: [{ t: 0, v: 0 }, { t: 1, v: 8 }] }; });
      const r0 = await grab(0), r1 = await grab(1);
      ok('paramètre animé par images clés', dist(px(r1, 159, 60), RED) > 40 && near(px(r0, 159, 60), RED), `${fmt(r0, [159, 60])} → ${fmt(r1, [159, 60])}`);
      clear();
    }

    /* Inspecteur : l'effet apparaît, se réordonne avec le bouton Monter */
    {
      stack([['vignette', {}], ['grain', {}]]);
      ed.select([]); ed.select([clipId]);
      await new Promise((r) => setTimeout(r, 50));
      const heads = () => [...document.querySelectorAll('.ve-fx__head strong')].map((s) => s.textContent);
      const h1 = heads();
      const up = [...document.querySelectorAll('.ve-fx__head button')].find((b) => b.getAttribute('aria-label') === 'Monter : Grain / bruit');
      up?.click();
      await new Promise((r) => setTimeout(r, 50));
      const order = clipOf(ed.project).effects.map((f) => f.type);
      ok('inspecteur : réglages affichés et réordonnables', h1.includes('Vignette') && h1.includes('Grain / bruit') && !!up && order[0] === FX('grain'), `${h1.join(', ')} → ${order.join(', ')}`);
      clear();
    }

    /* Modes de fusion : calque uni sur l'image de test, comparé aux formules W3C */
    {
      const [sid] = await ed.importFiles([await solidImage(TOP)]);
      const [baseId] = ed.addMediaToTimeline(mid, 6, { videoTrack: ed.project.tracks[0].id });
      const [topId] = ed.addMediaToTimeline(sid, 6, { videoTrack: ed.project.tracks[1].id });
      const pts = [[40, 40], [250, 60], [60, 180], [250, 180], [160, 120], [100, 230], [300, 230]];
      for (const [id, name] of [...ed.registry.blends.values()].filter((d) => d.module === 'effets-video').map((d) => [d.id.split('.')[1], d.name])) {
        try {
          ed.mutate('test fusion normale', (p) => { p.clips.find((c) => c.id === topId).blend = 'normal'; });
          ed.mutate('test fusion', (p) => { p.clips.find((c) => c.id === topId).blend = FX(id); });
          const g = await grab(6.5);
          const errs = pts.map(([x, y]) => dist(px(g, x, y), refBlend(id, TOP, px(base, x, y))));
          ed.undo();
          const u = await grab(6.5);
          ed.redo();
          const r = await grab(6.5);
          ok(`fusion : ${name}`, Math.max(...errs) <= 6 && near(px(u, 40, 40), TOP, 3) && same(r, g), `écart max ${Math.max(...errs)}`);
        } catch (err) { ok(`fusion : ${name}`, false, err.stack || err); }
      }
      ed.mutate('test fusion finale', (p) => { p.clips.find((c) => c.id === topId).blend = FX('difference'); });
      void baseId;
    }

    /* État pour la reprise : une pile variée sur le clip, puis sauvegarde automatique. */
    clear();
    stack([['transformer', { rotation: 10, scale: 0.9 }], ['masque-ellipse', { feather: 5 }], ['masque-polygone', { mode: '1', count: 3, curve: 0.5 }], ['ombre-portee', {}], ['vague', {}], ['grain', { animated: false }]]);
    await new Promise((r) => setTimeout(r, 1500));
    const fin = await grab(), fusion = await grab(6.5);
    const sig = (g) => { let s = 0; for (let i = 0; i < g.length; i += 7) s = (s * 31 + g[i]) % 1e9; return s; };
    sessionStorage.setItem('effets-video-test', JSON.stringify({ effects: clipOf(ed.project).effects, clipId, sig: sig(fin), sigBlend: sig(fusion), sample: px(fin, 100, 100) }));
    ok('sauvegarde automatique', ed.saveState === 'saved', ed.saveState);
  } catch (err) {
    ok('exception', false, err.stack || err.message || err);
  }
  return results;
}

export async function phase2() {
  results.length = 0;
  const ed = editor();
  try {
    const want = JSON.parse(sessionStorage.getItem('effets-video-test') || '{}');
    clipId = want.clipId;
    const clip = clipOf(ed.project);
    ok('pile d’effets reprise à l’identique', clip && JSON.stringify(clip.effects) === JSON.stringify(want.effects), clip ? clip.effects.map((f) => f.type.split('.')[1]).join(', ') : 'clip absent');
    ok('mode de fusion repris', ed.project.clips.some((c) => c.blend === FX('difference')));
    const g = await grab(), gb = await grab(6.5);
    const sig = (x) => { let s = 0; for (let i = 0; i < x.length; i += 7) s = (s * 31 + x[i]) % 1e9; return s; };
    ok('rendu identique après reprise (effets + fusion)', sig(g) === want.sig && sig(gb) === want.sigBlend, `${px(g, 100, 100)} / ${want.sample}`);
  } catch (err) {
    ok('exception', false, err.stack || err.message || err);
  }
  return results;
}
