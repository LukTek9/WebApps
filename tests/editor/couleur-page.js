/**
 * couleur-page.js — Scénarios du module Étalonnage couleur, exécutés DANS la page (appelés par couleur.mjs).
 * Média de test généré ici : image 320×180 (rampe de gris, arc-en-ciel, quatre plages de couleur).
 */
const ED = '/js/tools/video/editor/';
const results = [];
const ok = (name, cond, info = '') => { results.push({ name, ok: !!cond, info: String(info) }); return !!cond; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const editor = () => document.querySelector('.vedit').editor;
const near = (px, rgb, tol = 6) => rgb.every((v, i) => Math.abs(px[i] - v) <= tol);
const fmt = (px) => `[${px.slice(0, 3).join(',')}]`;

// Points de mesure (x, y depuis le haut à gauche, normalisés).
const P = { mid: [0.5, 0.15], black: [0.01, 0.15], white: [0.99, 0.15], red: [0.125, 0.83], gray: [0.375, 0.83], blue: [0.625, 0.83], warm: [0.875, 0.83], hueGreen: [0.33, 0.5] };

async function makeImage() {
  const cv = new OffscreenCanvas(320, 180), g = cv.getContext('2d');
  for (let x = 0; x < 320; x++) {
    const v = Math.round((x / 319) * 255);
    g.fillStyle = `rgb(${v},${v},${v})`; g.fillRect(x, 0, 1, 60);
    g.fillStyle = `hsl(${(x / 320) * 360},100%,50%)`; g.fillRect(x, 60, 1, 60);
  }
  [[200, 60, 60], [128, 128, 128], [60, 60, 200], [180, 150, 110]].forEach((c, i) => { g.fillStyle = `rgb(${c})`; g.fillRect(i * 80, 120, 80, 60); });
  return new File([await cv.convertToBlob({ type: 'image/png' })], 'mire-couleur.png', { type: 'image/png' });
}

async function px(name, t = 1) {
  const ed = editor();
  await ed.renderPreview(t);
  return ed.compositor.sample(...P[name]).slice(0, 3);
}
const clipA = () => editor().project.clips[0];
const fxOf = (clip, type, n = 0) => clip.effects.filter((f) => f.type === `couleur.${type}`)[n];

/** Ajoute l'effet `couleur.<type>` au clip A s'il manque. */
function ensure(type) {
  const ed = editor();
  if (!fxOf(clipA(), type)) ed.exec('core.apply-effect', { kind: 'effect', type: `couleur.${type}`, clipIds: [clipA().id] });
  return fxOf(clipA(), type);
}
function setParams(type, params, n = 0) {
  editor().mutate(`test ${type}`, (p) => Object.assign(fxOf(p.clips[0], type, n).params, params));
}
function resetAll() {
  const ed = editor();
  ed.mutate('test : retirer', (p) => { p.clips[0].effects = []; });
}

/** Applique `params`, vérifie le rendu (check(px avant, px après)), puis annuler/rétablir. */
async function feature(name, type, params, point, check) {
  const ed = editor();
  ensure(type);
  const before = await px(point);
  setParams(type, params);
  const after = await px(point);
  const good = check(before, after);
  ed.undo();
  const undone = await px(point);
  ed.redo();
  const redone = await px(point);
  ed.undo(); // chaque test repart de l'état neutre
  ok(name, good && near(undone, before, 2) && near(redone, after, 2), `${fmt(before)} → ${fmt(after)} · annuler ${fmt(undone)} · rétablir ${fmt(redone)}`);
  return after;
}

function cube(n, fn) {
  const lines = ['TITLE "test"', `LUT_3D_SIZE ${n}`];
  for (let b = 0; b < n; b++) for (let g = 0; g < n; g++) for (let r = 0; r < n; r++) lines.push(fn(r / (n - 1), g / (n - 1), b / (n - 1)).map((v) => v.toFixed(6)).join(' '));
  return lines.join('\n');
}

export async function phase1() {
  results.length = 0;
  const ed = editor();
  try {
    const reg = ed.registry;
    ok('module chargé (effets, panneaux, commandes)', ['primaire', 'courbes', 'teinte-vs', 'secondaire'].every((k) => reg.effects.has(`couleur.${k}`))
      && ['primaires', 'courbes', 'secondaire', 'lut', 'scopes'].every((k) => reg.panels.has(`couleur.${k}`))
      && ['copier', 'coller', 'reinitialiser', 'comparer', 'importer-lut'].every((k) => reg.commands.has(`couleur.${k}`)), reg.modules.map((m) => m.id).join(', '));
    await ed.newProject();
    const [mid] = await ed.importFiles([await makeImage()]);
    ed.addMediaToTimeline(mid, 0);
    ed.seek(1);
    const orig = { mid: await px('mid'), gray: await px('gray'), red: await px('red'), blue: await px('blue'), warm: await px('warm') };
    ok('mire affichée sans étalonnage', near(orig.gray, [128, 128, 128], 3) && near(orig.red, [200, 60, 60], 3), `${fmt(orig.gray)} ${fmt(orig.red)}`);

    // Panneau Couleur : bouton « Étalonner ce clip » quand l'effet manque.
    const panel = document.getElementById('vd-panel-couleur-primaires');
    const addBtn = [...panel.querySelectorAll('button')].find((b) => /Étalonner/.test(b.textContent));
    addBtn?.click();
    ok('panneau Couleur : ajout de l’étalonnage primaire', !!fxOf(clipA(), 'primaire') && panel.querySelectorAll('canvas.couleur__wheel').length === 4);

    /* ---- Primaires ---- */
    await feature('exposition', 'primaire', { exposure: 0.5 }, 'gray', (a, b) => near(b, [181, 181, 181], 6));
    await feature('température (chaud)', 'primaire', { temp: 0.5 }, 'gray', (a, b) => b[0] > a[0] + 15 && b[2] < a[2] - 15);
    await feature('teinte (magenta)', 'primaire', { tint: 0.5 }, 'gray', (a, b) => b[1] < a[1] - 15 && Math.abs(b[0] - a[0]) < 3);
    await feature('contraste (gris au-dessus du pivot éclairci)', 'primaire', { contrast: 2 }, 'gray', (a, b) => b[0] > a[0] + 10);
    await feature('pivot (même gris sous le pivot assombri)', 'primaire', { contrast: 1.5, pivot: 0.6 }, 'gray', (a, b) => b[0] < a[0] - 10);
    await feature('saturation', 'primaire', { saturation: 0 }, 'red', (a, b) => Math.abs(b[0] - b[1]) < 3 && Math.abs(b[1] - b[2]) < 3);
    await feature('vibrance', 'primaire', { vibrance: 1 }, 'warm', (a, b) => (b[0] - b[2]) > (a[0] - a[2]) + 10);
    await feature('ombres', 'primaire', { shadows: 0.5 }, 'black', (a, b) => b[0] > a[0] + 40);
    await feature('hautes lumières', 'primaire', { highlights: -0.5 }, 'white', (a, b) => b[0] < a[0] - 40);
    await feature('roue lift (maître)', 'primaire', { liftM: 0.2 }, 'black', (a, b) => b[0] > a[0] + 30);
    await feature('roue gamma (maître)', 'primaire', { gamM: 0.5 }, 'gray', (a, b) => b[0] > a[0] + 20);
    await feature('roue gain (rouge)', 'primaire', { gainR: 0.3 }, 'gray', (a, b) => b[0] > a[0] + 25 && Math.abs(b[1] - a[1]) < 3);
    await feature('roue offset (bleu)', 'primaire', { offB: 0.1 }, 'gray', (a, b) => b[2] > a[2] + 15 && Math.abs(b[0] - a[0]) < 3);

    // Roue au pointeur : glisser vers la droite (rouge) sur la roue Gain.
    resetAll(); ensure('primaire');
    document.querySelector('[data-tab="couleur.primaires"]')?.click();
    await sleep(50);
    const wheel = [...panel.querySelectorAll('canvas.couleur__wheel')][2];
    const r = wheel.getBoundingClientRect();
    const ev = (type, x, y) => wheel.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX: x, clientY: y, pointerId: 1, isPrimary: true }));
    try { wheel.setPointerCapture = () => {}; } catch { /* sans effet */ }
    ev('pointerdown', r.left + r.width / 2, r.top + r.height / 2);
    ev('pointermove', r.left + r.width * 0.9, r.top + r.height / 2);
    ev('pointerup', r.left + r.width * 0.9, r.top + r.height / 2);
    const wf = fxOf(clipA(), 'primaire').params;
    const wpx = await px('gray');
    ed.undo();
    const wundo = fxOf(clipA(), 'primaire').params.gainR;
    ok('roue Gain au pointeur (rouge à droite) + annuler', wf.gainR > 0.3 && wf.gainG < 0 && wf.gainB < 0 && wpx[0] > wpx[2] + 30 && wundo === 0, `R ${wf.gainR} V ${wf.gainG} B ${wf.gainB} ${fmt(wpx)}`);
    // Roue au clavier.
    const lift = [...panel.querySelectorAll('canvas.couleur__wheel')][0];
    lift.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    const lk = fxOf(clipA(), 'primaire').params;
    ok('roue Lift au clavier (flèche haut)', lk.liftG > 0 && lk.liftR < 0.0001, `R ${lk.liftR} V ${lk.liftG} B ${lk.liftB}`);

    // Balance des blancs à la pipette, sur la plage chaude.
    resetAll(); ensure('primaire');
    const warm0 = await px('warm');
    const pip = panel.querySelector('[data-couleur="pipette"]');
    pip.click();
    await sleep(30);
    const canvas = ed.compositor.canvas, cr = canvas.getBoundingClientRect();
    canvas.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: cr.left + cr.width * P.warm[0], clientY: cr.top + cr.height * P.warm[1] }));
    await sleep(50);
    const warm1 = await px('warm');
    const wbp = fxOf(clipA(), 'primaire').params;
    ed.undo();
    const warmU = await px('warm');
    ok('balance des blancs à la pipette (plage chaude neutralisée) + annuler', Math.abs(warm1[0] - warm1[2]) < 0.25 * Math.abs(warm0[0] - warm0[2]) && wbp.temp < 0 && near(warmU, warm0, 2), `${fmt(warm0)} → ${fmt(warm1)} (temp ${wbp.temp}, teinte ${wbp.tint})`);

    /* ---- Courbes ---- */
    resetAll();
    await feature('courbe maîtresse (point milieu relevé)', 'courbes', { m2: 0.7 }, 'gray', (a, b) => near(b, [179, 179, 179], 6));
    await feature('courbe rouge seule', 'courbes', { r2: 0.3 }, 'gray', (a, b) => b[0] < a[0] - 40 && Math.abs(b[1] - a[1]) < 3);
    const cpanel = document.getElementById('vd-panel-couleur-courbes');
    const curve = cpanel.querySelector('canvas.couleur__curve');
    for (const key of ['ArrowRight', 'ArrowRight', 'ArrowUp']) curve.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
    const m2 = fxOf(clipA(), 'courbes').params.m2;
    ok('courbe au clavier (point 3 relevé)', m2 > 0.5, `m2 = ${m2}`);
    resetAll();
    await feature('teinte vs saturation (rouges désaturés)', 'teinte-vs', { hs0: 0 }, 'red', (a, b) => Math.abs(b[0] - b[2]) < 4);
    const blueKept = await px('blue');
    ok('teinte vs saturation : bleu intact', near(blueKept, orig.blue, 3), fmt(blueKept));
    await feature('teinte vs teinte (bleus décalés)', 'teinte-vs', { hh4: 0.15 }, 'blue', (a, b) => b[0] > a[0] + 40);
    await feature('teinte vs luminance (bleus éclaircis)', 'teinte-vs', { hl4: 0.3 }, 'blue', (a, b) => b[2] > a[2] + 30);

    /* ---- Secondaire ---- */
    resetAll();
    await feature('qualificateur HSL (rouges désaturés)', 'secondaire', { hueC: 0, hueW: 40, cSat: 0 }, 'red', (a, b) => Math.abs(b[0] - b[2]) < 4);
    const keepBlue = await px('blue');
    ok('qualificateur : hors sélection intact', near(keepBlue, orig.blue, 3), fmt(keepBlue));
    setParams('secondaire', { hueC: 0, hueW: 360, cSat: 1, qOn: false, shape: 'circle', wx: 0.625, wy: 0.17, ww: 0.05, wh: 0.08, wsoft: 0.05, cLum: 0.3 });
    const inCircle = await px('blue'), outCircle = await px('red');
    ok('fenêtre cercle (dedans corrigé, dehors intact)', inCircle[2] > orig.blue[2] + 40 && near(outCircle, orig.red, 3), `${fmt(inCircle)} ${fmt(outCircle)}`);
    ed.undo();
    ok('fenêtre : annuler', near(await px('blue'), orig.blue, 3));
    ed.redo();
    setParams('secondaire', { shape: 'rect', wx: 0.125, wy: 0.17, ww: 0.1, wh: 0.12 });
    const inRect = await px('red'), outRect = await px('blue');
    ok('fenêtre rectangle', inRect[1] > orig.red[1] + 40 && near(outRect, orig.blue, 3), `${fmt(inRect)} ${fmt(outRect)}`);
    setParams('secondaire', { shape: 'grad', wx: 0.5, wy: 0.5, wrot: 0, wsoft: 0.02, ww: 0.5, wh: 0.5 });
    const gTop = await px('mid'), gBot = await px('gray');
    ok('fenêtre dégradé (une moitié corrigée)', (gTop[0] > orig.mid[0] + 40) !== (gBot[0] > orig.gray[0] + 40), `${fmt(gTop)} ${fmt(gBot)}`);
    setParams('secondaire', { shape: 'rect', wx: 0.125, wy: 0.17, ww: 0.1, wh: 0.12, wsoft: 0, blur: 0 });
    ed.compositor.sample(0, 0);
    const edge = async () => { await ed.renderPreview(1); return ed.compositor.sample(0.24, 0.83).slice(0, 3); };
    const sharp = await edge();
    setParams('secondaire', { blur: 0.6 });
    const blurred = await edge();
    ok('flou du masque (bord adouci)', blurred[0] > sharp[0] + 8, `${fmt(sharp)} → ${fmt(blurred)}`);
    setParams('secondaire', { matte: true, blur: 0 });
    const mIn = await px('red'), mOut = await px('blue');
    ok('affichage du masque (blanc dedans, noir dehors)', near(mIn, [255, 255, 255], 3) && near(mOut, [0, 0, 0], 3), `${fmt(mIn)} ${fmt(mOut)}`);
    // Qualificateur à la pipette sur le bleu.
    resetAll(); ensure('secondaire');
    const spanel = document.getElementById('vd-panel-couleur-secondaire');
    spanel.querySelector('[data-couleur="pipette"]').click();
    await sleep(30);
    canvas.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: cr.left + cr.width * P.blue[0], clientY: cr.top + cr.height * P.blue[1] }));
    await sleep(50);
    const q = fxOf(clipA(), 'secondaire').params;
    ok('qualificateur à la pipette (teinte bleue)', Math.abs(q.hueC - 240) < 3 && q.hueW < 360, `centre ${q.hueC}°, largeur ${q.hueW}°`);

    /* ---- LUT ---- */
    resetAll();
    let tl = performance.now();
    const id = await ed.exec('couleur.importer-lut', { name: 'inverse.cube', text: cube(9, (r, g, b) => [1 - r, 1 - g, 1 - b]) });
    const inv = await px('red');
    ok('LUT .cube importée et appliquée en direct (inversion)', near(inv, [55, 195, 195], 6) && ed.registry.effects.has(`couleur.${id}`), `${fmt(inv)} · ${Math.round(performance.now() - tl)} ms`);
    ed.undo();
    ok('LUT : annuler', near(await px('red'), orig.red, 3) && !Object.keys(ed.project.ext.couleur.luts).length);
    ed.redo();
    setParams(id, { amount: 0.5 });
    const half = await px('red');
    ok('LUT : intensité 50 %', near(half, [128, 128, 128], 6), fmt(half));
    resetAll();
    tl = performance.now();
    const id33 = await ed.exec('couleur.importer-lut', { name: 'echange.cube', text: cube(33, (r, g, b) => [b, g, r]) });
    const sw = await px('red');
    ok('LUT .cube 33³ (rouge ↔ bleu ; table gardée en 17³)', near(sw, [60, 60, 200], 6) && ed.project.ext.couleur.luts[id33].size === 17, `${fmt(sw)} · ${Math.round(performance.now() - tl)} ms`);
    resetAll();
    const n = 5, rows = ['0 256 512 768 1023'];
    for (let ri = 0; ri < n; ri++) for (let gi = 0; gi < n; gi++) for (let bi = 0; bi < n; bi++) rows.push([bi, gi, ri].map((v) => Math.round((v / (n - 1)) * 1023)).join(' '));
    await ed.exec('couleur.importer-lut', { name: 'echange.3dl', text: rows.join('\n') });
    const sw3 = await px('red');
    ok('LUT .3dl (10 bits, rouge ↔ bleu)', near(sw3, [60, 60, 200], 6), fmt(sw3));
    resetAll();
    await ed.exec('couleur.importer-lut', { name: 'gamma.cube', text: cube(33, (r, g, b) => [r, g, b].map((v) => v ** (1 / 2.2))) });
    const gm = await px('gray'), gr = await px('red');
    const want = (v) => Math.round(255 * (v / 255) ** (1 / 2.2));
    ok('LUT non linéaire (gamma 1/2,2) fidèle', near(gm, [want(128), want(128), want(128)], 4) && near(gr, [want(200), want(60), want(60)], 4), `${fmt(gm)} ${fmt(gr)} attendu ${want(128)}, [${want(200)},${want(60)}]`);
    // Projet enregistré sans coefficients (version précédente) : l'effet est reconstruit depuis la table.
    resetAll();
    const src = Object.values(ed.project.ext.couleur.luts).find((l) => l.name === 'test' && l.size === 9) || Object.values(ed.project.ext.couleur.luts)[0];
    ed.mutate('test : LUT ancienne', (p) => { p.ext.couleur.luts.lutancienne = { name: 'ancienne', size: src.size, data: src.data }; });
    ed.exec('couleur.appliquer-lut', { id: 'lutancienne' });
    const old = await px('red');
    ok('LUT d’un projet sans coefficients reconstruite', ed.registry.effects.has('couleur.lutancienne') && fxOf(clipA(), 'lutancienne') && !near(old, orig.red, 10), fmt(old));
    // Repli : shader refusé par le GPU → message, aucun effet ajouté, aucune erreur console.
    resetAll();
    const real = WebGL2RenderingContext.prototype.getProgramParameter;
    WebGL2RenderingContext.prototype.getProgramParameter = function (prog, pname) { return pname === this.LINK_STATUS ? false : real.call(this, prog, pname); };
    let refusedId;
    try { refusedId = await ed.exec('couleur.importer-lut', { name: 'refusee.cube', text: cube(5, (r, g, b) => [g, b, r]) }); } finally { WebGL2RenderingContext.prototype.getProgramParameter = real; }
    const msg = [...document.querySelectorAll('.ve-toast--error')].map((t) => t.textContent).join(' ');
    const after = await px('red');
    ok('repli si le shader ne compile pas (message, rien d’appliqué)', refusedId === null && !clipA().effects.length && /processeur graphique/.test(msg) && near(after, orig.red, 3), msg);
    let bad = '';
    try { await ed.exec('couleur.importer-lut', { name: 'x.cube', text: 'LUT_3D_SIZE 4\n0 0 0' }); } catch (e) { bad = e.message; }
    ok('LUT invalide refusée avec un message', /LUT/.test(bad), bad);

    /* ---- Scopes ---- */
    const { waveform, vectorscope, histogram, parade } = await import(`${ED}modules/couleur/scopes.js`);
    const solid = (rgb, w = 8, h = 4) => { const d = new Uint8ClampedArray(w * h * 4); for (let i = 0; i < w * h; i++) d.set([...rgb, 255], i * 4); return { data: d, width: w, height: h }; };
    const ramp = { data: new Uint8ClampedArray(256 * 4), width: 256, height: 1 };
    for (let i = 0; i < 256; i++) ramp.data.set([i, i, i, 255], i * 4);
    const wfr = waveform(ramp, 16, 16);
    ok('waveform : rampe → diagonale', wfr.counts[15 * 16 + 0] > 0 && wfr.counts[0 * 16 + 15] > 0 && wfr.counts[0] === 0);
    const vr = vectorscope(solid([255, 0, 0]), 101), vmax = vr.counts.indexOf(Math.max(...vr.counts));
    ok('vectorscope : rouge pur en haut, à gauche du centre', Math.floor(vmax / 101) === 0 && vmax % 101 === Math.round(0.3854 * 100), `case ${vmax % 101},${Math.floor(vmax / 101)}`);
    const vg = vectorscope(solid([128, 128, 128]), 101);
    ok('vectorscope : gris au centre', vg.counts[50 * 101 + 50] === 32);
    const hs = histogram(solid([255, 0, 128]));
    ok('histogramme : cases exactes', hs.r[255] === 32 && hs.g[0] === 32 && hs.b[128] === 32);
    const pr = parade(solid([255, 0, 0]), 30, 16);
    ok('parade RVB : rouge en haut, vert/bleu en bas', pr[0].counts[0] > 0 && pr[1].counts[15 * 10] > 0 && pr[2].counts[15 * 10] > 0);
    const scv = document.querySelector('#vd-panel-couleur-scopes canvas.couleur__scope');
    resetAll();
    const meanR = () => { const hst = scv.scope; let s = 0, c = 0; for (let i = 0; i < 256; i++) { s += i * hst.r[i]; c += hst.r[i]; } return s / c; };
    document.querySelector('#vd-panel-couleur-scopes [data-scope="histogram"]').click();
    await ed.renderPreview(1); await sleep(80);
    const m0 = meanR();
    ensure('primaire'); setParams('primaire', { gainR: 0.4 });
    await ed.renderPreview(1); await sleep(80);
    const m1 = meanR();
    ok('scopes en direct (histogramme suit l’étalonnage)', scv.dataset.mode === 'histogram' && m1 > m0 + 15, `moyenne R ${m0.toFixed(1)} → ${m1.toFixed(1)}`);
    let modesOk = true;
    for (const m of ['waveform', 'parade', 'vectorscope']) {
      document.querySelector(`#vd-panel-couleur-scopes [data-scope="${m}"]`).click();
      const d = scv.getContext('2d').getImageData(0, 0, scv.width, scv.height).data;
      let lit = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i] + d[i + 1] + d[i + 2] > 120) lit++;
      modesOk &&= scv.dataset.mode === m && lit > 100;
    }
    ok('scopes : waveform, parade, vectorscope dessinés', modesOk);

    /* ---- Temps de rendu : primaire + courbes + teinte + secondaire (flou) en 1080p ---- */
    resetAll();
    for (const k of ['primaire', 'courbes', 'teinte-vs', 'secondaire']) ensure(k);
    setParams('secondaire', { shape: 'circle', blur: 0.3 });
    await ed.renderPreview(1);
    const tr = performance.now();
    for (let i = 0; i < 10; i++) { await ed.renderPreview(1); ed.compositor.sample(0.5, 0.5); }
    const per = (performance.now() - tr) / 10;
    ok('rendu en direct : pile complète en 1080p', per < 150, `${per.toFixed(1)} ms par image`);
    resetAll();

    /* ---- Comparaison, copie, réinitialisation ---- */
    ensure('primaire'); setParams('primaire', { gainR: 0.3, saturation: 0.5 });
    ensure('courbes'); setParams('courbes', { m2: 0.7 });
    const gradedRed = await px('red'), gradedBlue = await px('blue');
    ed.exec('couleur.comparer');
    const leftSide = await px('red'), rightSide = await px('blue');
    const splits = clipA().effects.map((f) => f.params.split);
    ok('comparaison avant | après (gauche d’origine, droite étalonnée)', near(leftSide, orig.red, 3) && near(rightSide, gradedBlue, 3) && !near(gradedRed, orig.red, 10) && splits.every((s) => s === 0.5), `${fmt(leftSide)} | ${fmt(rightSide)}`);
    ed.undo();
    ok('comparaison : annuler', near(await px('red'), gradedRed, 2));

    // Deuxième clip (même image) après le premier.
    const clip1 = clipA();
    ed.addMediaToTimeline(mid, clip1.start + (clip1.out - clip1.in));
    const clipB = ed.project.clips.find((c) => c.id !== clip1.id);
    const tB = clipB.start + 1;
    ed.select([clip1.id]);
    ed.exec('couleur.copier');
    ed.select([clipB.id]);
    const beforePaste = await px('red', tB);
    ed.exec('couleur.coller');
    const pasted = await px('red', tB);
    const bfx = ed.project.clips.find((c) => c.id === clipB.id).effects;
    ok('copie d’étalonnage vers un autre clip', near(pasted, gradedRed, 2) && near(beforePaste, orig.red, 3) && bfx.length === 2 && bfx[0].id !== clip1.effects[0].id, `${fmt(beforePaste)} → ${fmt(pasted)}`);
    ed.undo();
    ok('coller : annuler', near(await px('red', tB), orig.red, 3));
    ed.select([clip1.id]);
    ed.exec('couleur.reinitialiser');
    const reset = await px('red');
    ok('réinitialisation (rendu d’origine, effets conservés)', near(reset, orig.red, 3) && clipA().effects.length === 2 && fxOf(clipA(), 'primaire').params.gainR === 0, fmt(reset));
    ed.undo();
    ok('réinitialisation : annuler', near(await px('red'), gradedRed, 2));
  } catch (err) {
    ok('exception', false, err.stack || err.message || err);
  }
  return results;
}

/** État final enregistré pour la reprise : primaire + courbes + LUT inversée. */
export async function beforeReload() {
  const ed = editor();
  ed.select([clipA().id]);
  ed.mutate('test : état final', (p) => { p.clips[0].effects = []; p.clips.splice(1); });
  await ed.exec('couleur.importer-lut', { name: 'inverse.cube', text: cube(9, (r, g, b) => [1 - r, 1 - g, 1 - b]) });
  ensure('primaire'); setParams('primaire', { gainR: 0.3, temp: 0.2 });
  ensure('secondaire'); setParams('secondaire', { shape: 'circle', qOn: false, cLum: 0.2, wx: 0.625, wy: 0.17, ww: 0.05, wh: 0.08 });
  const expect = { red: await px('red'), blue: await px('blue'), types: clipA().effects.map((f) => f.type) };
  localStorage.setItem('couleur-test', JSON.stringify(expect));
  await ed.save();
}

export async function phase2() {
  results.length = 0;
  const ed = editor();
  try {
    const expect = JSON.parse(localStorage.getItem('couleur-test') || '{}');
    for (let i = 0; i < 100 && !ed.pool.size; i++) await sleep(100);
    const types = clipA()?.effects.map((f) => f.type) || [];
    ok('effets d’étalonnage conservés', JSON.stringify(types) === JSON.stringify(expect.types), types.join(', '));
    ok('LUT réenregistrée à la réouverture', types.some((t) => t.includes('.lut')) && types.every((t) => ed.registry.effects.has(t)) && Object.keys(ed.project.ext.couleur?.luts || {}).length >= 1, types.join(', '));
    const red = await px('red'), blue = await px('blue');
    ok('rendu identique après rechargement', near(red, expect.red, 2) && near(blue, expect.blue, 2), `${fmt(red)} / ${fmt(expect.red)} · ${fmt(blue)} / ${fmt(expect.blue)}`);
    localStorage.removeItem('couleur-test');
  } catch (err) {
    ok('exception', false, err.stack || err.message || err);
  }
  return results;
}

/* ---- Captures (option --shots) ---- */
export const shotNames = () => ['roues', 'secondaire', 'scopes'];
export async function prepareShot(name) {
  const ed = editor();
  const tab = (id) => document.querySelector(`[data-tab="${id}"]`)?.click();
  ed.select([clipA().id]);
  if (name === 'roues') {
    ed.mutate('capture', (p) => { p.clips[0].effects = p.clips[0].effects.filter((f) => !f.type.startsWith('couleur.')); });
    ensure('primaire'); setParams('primaire', { gainR: 0.12, gainB: -0.08, liftB: 0.05, contrast: 1.2, saturation: 1.3, split: 0.5 });
    tab('couleur.primaires');
  } else if (name === 'secondaire') {
    ensure('secondaire'); setParams('secondaire', { hueC: 240, hueW: 60, cHue: 120, cSat: 1.2, shape: 'none' });
    tab('couleur.secondaire');
  } else {
    tab('couleur.courbes');
    document.querySelector('#vd-panel-couleur-scopes [data-scope="parade"]')?.click();
    ensure('courbes'); setParams('courbes', { m1: 0.3, m3: 0.8 });
  }
  tab('couleur.scopes');
  await ed.renderPreview(1);
}
