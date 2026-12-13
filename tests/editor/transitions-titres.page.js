/**
 * transitions-titres.page.js — Scénarios du module transitions-titres exécutés DANS la page
 * (appelés par tests/editor/transitions-titres.mjs). Médias générés ici (générateurs du module).
 */
const ED = '/js/tools/video/editor/';
const M = 'transitions-titres';
const results = [];
const ok = (name, cond, info = '') => { results.push({ name, ok: !!cond, info: String(info) }); return !!cond; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const editor = () => document.querySelector('.vedit').editor;
const hasFont = (n) => [...document.fonts].some((f) => f.family.replace(/"/g, '') === n && f.status === 'loaded');

/** Rendu à t puis lecture de tout le canvas : { w, h, d, at(x, y) } (x, y normalisés depuis le haut à gauche). */
async function frame(t) {
  const ed = editor();
  // Le lecteur rend ed.time dès qu’une modification arrive : on s’y cale pour éviter qu’il écrase notre image.
  ed.player.stop?.(false);
  ed.setTime(t);
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  await ed.renderPreview(t);
  const gl = ed.compositor.gl, w = ed.compositor.width, h = ed.compositor.height;
  const d = new Uint8Array(w * h * 4);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, d);
  const at = (x, y) => { const i = ((h - 1 - Math.min(h - 1, Math.floor(y * h))) * w + Math.min(w - 1, Math.floor(x * w))) * 4; return [d[i], d[i + 1], d[i + 2]]; };
  return { w, h, d, at };
}
const near = (px, rgb, tol = 40) => rgb.every((v, i) => Math.abs(px[i] - v) <= tol);
/** Écart moyen (0-255) entre deux images. */
const diff = (a, b) => { let s = 0; for (let i = 0; i < a.d.length; i += 4) s += Math.abs(a.d[i] - b.d[i]) + Math.abs(a.d[i + 1] - b.d[i + 1]) + Math.abs(a.d[i + 2] - b.d[i + 2]); return s / (a.d.length / 4) / 3; };
/** Pixels proches d'une couleur et leur boîte englobante. */
function find(f, rgb, tol = 50) {
  let n = 0, x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1, sx = 0, sy = 0;
  for (let y = 0; y < f.h; y++) for (let x = 0; x < f.w; x++) {
    const i = (y * f.w + x) * 4;
    if (Math.abs(f.d[i] - rgb[0]) <= tol && Math.abs(f.d[i + 1] - rgb[1]) <= tol && Math.abs(f.d[i + 2] - rgb[2]) <= tol) {
      n++; sx += x; sy += f.h - 1 - y;
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, f.h - 1 - y); y1 = Math.max(y1, f.h - 1 - y);
    }
  }
  return { n, w: x1 - x0 + 1, h: y1 - y0 + 1, cx: n ? sx / n / f.w : -1, cy: n ? sy / n / f.h : -1 };
}

const BLUE = [0, 0, 255], RED = [255, 0, 0], WHITE = [255, 255, 255];
const clipOf = (id) => editor().project.clips.find((c) => c.id === id);
const setParams = (id, params, kf) => editor().mutate('test', (p) => {
  const g = p.clips.find((c) => c.id === id).generator;
  Object.assign(g.params, params);
  if (kf !== undefined) g.keyframes = kf;
});
const clear = () => editor().mutate('vider', (p) => { p.clips = []; });

async function transitions(ed) {
  const ids = [...ed.registry.transitions.keys()].filter((k) => k.startsWith(`${M}.`));
  ok('bibliothèque de transitions (≥ 20)', ids.length >= 20, ids.length);
  clear();
  const red = ed.exec(`${M}.add`, { type: 'solid', t: 0 });
  setParams(red, { color: '#ff0000' });
  ed.select([red]);
  const failed = [];
  for (const id of ids) {
    ed.exec(`${M}.set-transition`, { clipIds: [red], side: 'in', type: id, duration: 2 });
    try {
      const f0 = await frame(0), f1 = await frame(1), f3 = await frame(3);
      const startUnder = near(f0.at(0.5, 0.5), BLUE) && near(f0.at(0.1, 0.9), BLUE);
      const endOver = near(f3.at(0.5, 0.5), RED) && near(f3.at(0.9, 0.1), RED);
      const mid = diff(f1, f0) > 8 && diff(f1, f3) > 8;
      if (!(startUnder && endOver && mid)) failed.push(`${id} (début ${startUnder}, fin ${endOver}, milieu ${diff(f1, f0).toFixed(0)}/${diff(f1, f3).toFixed(0)})`);
    } catch (err) { failed.push(`${id} : ${err.message.slice(0, 200)}`); }
  }
  ok('chaque transition compile et passe de « dessous » au clip en direct', !failed.length, failed.join(' ; '));

  ed.exec(`${M}.set-transition`, { clipIds: [red], side: 'in', type: 'wipe', duration: 2, params: { soft: 0, dir: 'right', ease: 'linear' } });
  let f = await frame(1);
  ok('volet vers la droite : gauche découverte, droite encore dessous', near(f.at(0.2, 0.5), RED) && near(f.at(0.8, 0.5), BLUE), `${f.at(0.2, 0.5)} / ${f.at(0.8, 0.5)}`);
  ed.exec(`${M}.set-transition`, { clipIds: [red], side: 'in', type: 'wipe', params: { dir: 'left' } });
  f = await frame(1);
  ok('volet vers la gauche : sens inversé', near(f.at(0.2, 0.5), BLUE) && near(f.at(0.8, 0.5), RED));
  ed.exec(`${M}.set-transition`, { clipIds: [red], side: 'in', type: 'wipe', params: { dir: 'right', ease: 'in' } });
  f = await frame(1);
  ok('courbe d’accélération (départ lent) appliquée', near(f.at(0.05, 0.5), RED) && near(f.at(0.3, 0.5), BLUE), `${f.at(0.3, 0.5)}`);
  ed.exec(`${M}.set-transition`, { clipIds: [red], side: 'in', type: 'slide', duration: 2, params: { dir: 'up', ease: 'linear' } });
  f = await frame(1);
  ok('glissement vers le haut : bas couvert, haut dessous', near(f.at(0.5, 0.8), RED) && near(f.at(0.5, 0.2), BLUE));
  ed.exec(`${M}.set-transition`, { clipIds: [red], side: 'in', type: 'dip-color', duration: 2, params: { color: '#00ff00' } });
  f = await frame(1);
  ok('fondu vers une couleur (paramètre couleur)', near(f.at(0.5, 0.5), [0, 255, 0]), `${f.at(0.5, 0.5)}`);
  ed.exec(`${M}.set-transition`, { clipIds: [red], side: 'in', type: 'zoom-in', duration: 1 });
  ok('durée réglable (1 s)', clipOf(red).transitions.in.duration === 1 && near((await frame(1.2)).at(0.5, 0.5), RED));

  ed.exec(`${M}.set-transition`, { clipIds: [red], side: 'out', type: 'fade', duration: 1 });
  const fo = await frame(4.5);
  ok('transition de sortie (fondu à mi-course)', fo.at(0.5, 0.5)[0] > 80 && fo.at(0.5, 0.5)[2] > 80, `${fo.at(0.5, 0.5)}`);

  const before = JSON.stringify(clipOf(red).transitions);
  ed.exec(`${M}.set-transition`, { clipIds: [red], side: 'out', type: null });
  ok('retirer une transition', clipOf(red).transitions.out === null);
  ed.exec('core.undo');
  ok('annuler rétablit la transition', JSON.stringify(clipOf(red).transitions) === before);
  ed.exec('core.redo');
  ok('rétablir la retire à nouveau', clipOf(red).transitions.out === null);

  // Poignée sur la timeline : présence, largeur ∝ durée, clavier.
  await sleep(100);
  const handle = document.querySelector(`.ve-tl .ve-clip[data-clip="${red}"] .tt-handle--in`);
  ok('poignée de transition affichée sur le clip', !!handle && Math.abs(handle.getBoundingClientRect().width - ed.view.pps) < 3, handle && handle.style.width);
  if (handle) {
    handle.focus();
    handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', shiftKey: true, bubbles: true }));
    ok('poignée au clavier : + 10 images', Math.abs(clipOf(red).transitions.in.duration - (1 + 10 / 30)) < 1e-3, clipOf(red).transitions.in.duration);
    await sleep(80);
    const h2 = document.querySelector(`.ve-tl .ve-clip[data-clip="${red}"] .tt-handle--in`);
    const r = h2.getBoundingClientRect();
    h2.dispatchEvent(new PointerEvent('pointerdown', { clientX: r.right, clientY: r.top + 5, bubbles: true }));
    window.dispatchEvent(new PointerEvent('pointermove', { clientX: r.right + ed.view.pps, clientY: r.top + 5 }));
    window.dispatchEvent(new PointerEvent('pointerup', {}));
    ok('poignée à la souris : + 1 s', Math.abs(clipOf(red).transitions.in.duration - (2 + 10 / 30)) < 0.02, clipOf(red).transitions.in.duration);
  }

  // Glisser-déposer depuis le panneau vers le bord droit d'un clip → sortie.
  await sleep(80);
  const node = document.querySelector(`.ve-tl .ve-clip[data-clip="${red}"]`);
  const rr = node.getBoundingClientRect();
  const dt = new DataTransfer();
  dt.setData('application/x-vedit-tt-transition', `${M}.iris`);
  node.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, clientX: rr.right - 5, clientY: rr.top + 10, bubbles: true, cancelable: true }));
  ok('glisser-déposer près du bord droit → transition de sortie', clipOf(red).transitions.out?.type === `${M}.iris`);

  // Jonction : deux clips voisins sur la même piste.
  const blue2 = ed.exec(`${M}.add`, { type: 'solid', t: 5 });
  ed.mutate('même piste', (p) => { p.clips.find((c) => c.id === blue2).trackId = clipOf(red).trackId; });
  ed.exec(`${M}.junction`, { leftId: red, rightId: blue2, type: 'dip-black', duration: 2 });
  ok('transition sur la jonction (sortie + entrée)', clipOf(red).transitions.out?.type === `${M}.dip-black` && clipOf(blue2).transitions.in?.type === `${M}.dip-black`);

  // Panneau Transitions : clic sur une tuile avec le côté « Entrée ».
  document.querySelector('[data-tab="transitions-titres.transitions"]')?.click();
  await sleep(50);
  ed.select([blue2]);
  const panel = document.getElementById('vd-panel-transitions-titres-transitions');
  [...panel.querySelectorAll('.tt-tile')].find((b) => b.dataset.type === `${M}.clock`)?.click();
  ok('panneau Transitions : appliquer depuis la bibliothèque', clipOf(blue2).transitions.in?.type === `${M}.clock`);
  const durInput = panel.querySelector('.tt-current input[type="number"]');
  durInput.value = '0.5'; durInput.dispatchEvent(new Event('change'));
  ok('panneau Transitions : durée modifiée', clipOf(blue2).transitions.in.duration === 0.5);
  const dirSel = [...panel.querySelectorAll('.tt-current select')].find((s) => [...s.options].some((o) => o.value === 'ccw'));
  dirSel.value = 'ccw'; dirSel.dispatchEvent(new Event('change'));
  ok('panneau Transitions : direction modifiée', clipOf(blue2).transitions.in.params.way === 'ccw');
}

async function titles(ed) {
  clear();
  const id = ed.exec(`${M}.add-title`, { text: 'HELLO', t: 0 });
  setParams(id, { animIn: 'none', animOut: 'none', shadow: 0, shadowY: 0, size: 200 });
  let f = await frame(2);
  const base = find(f, WHITE, 30);
  ok('titre animé : texte dessiné', base.n > 500, base.n);
  setParams(id, { color: '#00ff00' });
  f = await frame(2);
  ok('couleur du texte', find(f, [0, 255, 0], 30).n > 500 && find(f, WHITE, 30).n < 20);
  setParams(id, { strokeW: 12, strokeColor: '#ff0000' });
  ok('contour', find(await frame(2), RED, 40).n > 200);
  setParams(id, { strokeW: 0, shadow: 2, shadowX: 40, shadowY: 40, shadowColor: '#ff00ff' });
  ok('ombre décalée', find(await frame(2), [255, 0, 255], 60).n > 200);
  setParams(id, { shadow: 0, shadowX: 0, shadowY: 0, bg: true, bgColor: '#ffff00', bgOpacity: 1 });
  ok('fond', find(await frame(2), [255, 255, 0], 30).n > base.n);
  setParams(id, { bg: false, color: '#ffffff', align: 'left', x: 10 });
  const left = find(await frame(2), WHITE, 30);
  setParams(id, { align: 'right', x: 90 });
  const right = find(await frame(2), WHITE, 30);
  ok('alignement et position (gauche / droite)', left.cx < 0.35 && right.cx > 0.65, `${left.cx.toFixed(2)} / ${right.cx.toFixed(2)}`);
  setParams(id, { align: 'center', x: 50, text: 'HELLO\nWORLD\nTEST' });
  const multi = find(await frame(2), WHITE, 30);
  ok('plusieurs lignes', multi.h > base.h * 2.5, `${base.h} → ${multi.h}`);
  setParams(id, { lineHeight: 2 });
  const tall = find(await frame(2), WHITE, 30);
  ok('interligne', tall.h > multi.h * 1.4, `${multi.h} → ${tall.h}`);
  setParams(id, { lineHeight: 1.2, text: 'HELLO', spacing: 40 });
  const wide = find(await frame(2), WHITE, 30);
  ok('espacement des lettres', wide.w > base.w * 1.15, `${base.w} → ${wide.w}`);
  setParams(id, { spacing: 0, font: 'monospace' });
  const fm = await frame(2);
  setParams(id, { font: 'serif' });
  ok('police (chasse fixe ≠ empattement)', diff(fm, await frame(2)) > 1);

  setParams(id, { font: 'sans-serif', animIn: 'fade', animOut: 'fade', animDur: 1 });
  const a0 = find(await frame(0), WHITE, 30).n, a1 = await frame(0.5), a2 = find(await frame(2), WHITE, 30).n;
  ok('animation d’entrée : apparition', a0 < 10 && a2 > 500 && find(a1, WHITE, 30).n < a2 / 2, `${a0} / ${a2}`);
  ok('animation de sortie : disparition', find(await frame(4.99), WHITE, 30).n < 10);
  const counts = {};
  for (const kind of ['typewriter', 'words', 'letters', 'slide-left', 'zoom', 'bounce', 'blur']) {
    setParams(id, { animIn: kind, text: 'UN DEUX TROIS', size: 120 });
    counts[kind] = [find(await frame(0.3), WHITE, 30), find(await frame(2), WHITE, 30)];
  }
  ok('machine à écrire : texte partiel puis complet', counts.typewriter[0].n > 50 && counts.typewriter[0].w < counts.typewriter[1].w * 0.7, `${counts.typewriter[0].w}/${counts.typewriter[1].w}`);
  ok('mot par mot : partiel puis complet', counts.words[0].n < counts.words[1].n * 0.8);
  ok('lettre par lettre (rebond) : partiel puis complet', counts.letters[0].n < counts.letters[1].n * 0.9);
  ok('glissement depuis la gauche : texte décalé à gauche', counts['slide-left'][0].cx < counts['slide-left'][1].cx - 0.03, `${counts['slide-left'][0].cx.toFixed(2)}`);
  ok('zoom : texte plus petit au départ', counts.zoom[0].w < counts.zoom[1].w * 0.9);
  ok('rebond et flou : rendu différent du texte final', counts.bounce[0].cy !== counts.bounce[1].cy && counts.blur[0].n !== counts.blur[1].n);

  setParams(id, { animIn: 'none', animOut: 'none' }, { size: [{ t: 0, v: 60 }, { t: 4, v: 240 }] });
  const k1 = find(await frame(0.5), WHITE, 30), k2 = find(await frame(3.5), WHITE, 30);
  ok('images clés (taille animée)', k2.w > k1.w * 2, `${k1.w} → ${k2.w}`);

  for (const preset of ['machine', 'mots', 'rebond', 'neon', 'bandeau']) {
    clear();
    const pid = ed.exec(`${M}.add-title`, { preset, t: 0 });
    const fr = await frame(3);
    if (!ok(`préréglage « ${preset} »`, clipOf(pid)?.generator.params.text && diff(fr, await (async () => { clear(); return frame(3); })()) > 0.1)) break;
  }

  clear();
  const lt = ed.exec(`${M}.add-lower-third`, { t: 0 });
  const ltF = await frame(2);
  ok('tiers inférieur : bandeau et texte en bas à gauche', find(ltF, [245, 158, 11], 40).n > 50 && find(ltF, WHITE, 30).n > 100 && find(ltF, WHITE, 30).cy > 0.7 && find(ltF, WHITE, 30).cx < 0.4);
  ok('tiers inférieur : révélation à l’entrée', find(await frame(0.05), WHITE, 30).n < find(ltF, WHITE, 30).n / 3);
  setParams(lt, { style: 'band', panelColor: '#ff0000', panelOpacity: 1 });
  ok('tiers inférieur : style bandeau', near((await frame(2)).at(0.02, 0.8), RED));

  clear();
  ed.exec(`${M}.add-credits`, { t: 0 });
  ed.seek(0);
  const c1 = find(await frame(5), WHITE, 30), c2 = find(await frame(8), WHITE, 30);
  ok('générique défilant : le texte monte', c1.n > 50 && c2.n > 50 && c2.cy < c1.cy - 0.05, `${c1.cy.toFixed(2)} → ${c2.cy.toFixed(2)}`);
}

async function generators(ed) {
  const blank = (clear(), await frame(1));
  const types = ['solid', 'gradient', 'shape', 'pattern', 'bars', 'testchart', 'countdown', 'timer', 'animated'];
  const bad = [];
  const frames = {};
  for (const type of types) {
    clear();
    const id = ed.exec(`${M}.add`, { type, t: 0 });
    frames[type] = { id, a: await frame(0.5), b: await frame(1.7) };
    if (diff(frames[type].a, blank) < 3) bad.push(type);
  }
  ok('chaque générateur dessine', !bad.length, bad.join(', '));
  ok('couleur unie', near(frames.solid.a.at(0.5, 0.5), [37, 99, 235], 10));
  ok('dégradé linéaire (gauche ≠ droite)', !near(frames.gradient.a.at(0.05, 0.5), frames.gradient.a.at(0.95, 0.5), 60));
  ok('forme : rectangle au centre, fond autour', near(frames.shape.a.at(0.5, 0.5), [34, 197, 94], 10) && near(frames.shape.a.at(0.05, 0.05), BLUE, 10));
  ok('barres de couleur (blanc 75 %, jaune)', near(frames.bars.a.at(0.05, 0.3), [191, 191, 191], 10) && near(frames.bars.a.at(0.2, 0.3), [191, 191, 0], 10));
  ok('compte à rebours : change avec le temps', diff(frames.countdown.a, frames.countdown.b) > 1);
  ok('minuteur : change avec le temps', diff(frames.timer.a, frames.timer.b) > 0.2);
  ok('arrière-plan animé : change avec le temps', diff(frames.animated.a, frames.animated.b) > 1);
  clear();
  const sh = ed.exec(`${M}.add`, { type: 'shape', t: 0 });
  setParams(sh, { shape: 'ellipse', w: 800, h: 800 });
  const el = await frame(0.5);
  setParams(sh, { shape: 'arrow', w: 1200, strokeW: 30 });
  const ar = await frame(0.5);
  ok('formes : cercle et flèche', near(el.at(0.5, 0.5), [34, 197, 94], 10) && near(el.at(0.5 - 0.19, 0.5 - 0.33), BLUE, 10) && near(ar.at(0.5, 0.5), [34, 197, 94], 10) && near(ar.at(0.5, 0.3), BLUE, 10));
  setParams(sh, { shape: 'rect' }, { x: [{ t: 0, v: 20 }, { t: 2, v: 80 }] });
  ok('générateur animé par images clés', near((await frame(0)).at(0.2, 0.5), [34, 197, 94], 10) && near((await frame(2)).at(0.8, 0.5), [34, 197, 94], 10));
}

const SRT = '1\r\n00:00:01,000 --> 00:00:02,500\r\nBonjour <i>tout</i> le monde\r\n\r\n2\r\n00:00:03,000 --> 00:00:04,000\r\nDeuxième ligne\r\nsur deux lignes\r\n';
const VTT = 'WEBVTT\n\nNOTE commentaire\n\n00:01.000 --> 00:02.500 align:center\nBonjour\n\n00:00:03.000 --> 00:00:04.000\nSuite\n';

async function subtitles(ed) {
  const { parseSubs, toSrt, toVtt } = await import(`${ED}modules/${M}/subtitles.js`);
  const a = parseSubs(SRT), b = parseSubs(VTT);
  ok('lecture SRT (balises retirées, multi-lignes)', a.length === 2 && a[0].start === 1 && a[0].end === 2.5 && a[0].text === 'Bonjour tout le monde' && a[1].text.includes('\n'));
  ok('lecture VTT (en-tête, NOTE, réglages ignorés)', b.length === 2 && b[0].start === 1 && b[1].end === 4 && b[0].text === 'Bonjour');
  ok('écriture SRT / VTT relisible', JSON.stringify(parseSubs(toSrt(a))) === JSON.stringify(a) && JSON.stringify(parseSubs(toVtt(a))) === JSON.stringify(a) && toVtt(a).startsWith('WEBVTT') && toSrt(a).includes('00:00:01,000 --> 00:00:02,500'));

  clear();
  const id = ed.exec(`${M}.subtitles-add`, { text: SRT });
  ok('piste de sous-titres créée (durée ≥ dernière réplique)', clipOf(id) && (clipOf(id).out - clipOf(id).in) >= 5);
  const on = find(await frame(1.5), WHITE, 30), off = find(await frame(2.8), WHITE, 30);
  ok('incrustation en direct (réplique visible, rien entre deux)', on.n > 100 && off.n < 5 && on.cy > 0.75, `${on.n}/${off.n}, y ${on.cy.toFixed(2)}`);
  setParams(id, { color: '#ffff00', bg: false });
  ok('style des sous-titres', find(await frame(1.5), [255, 255, 0], 30).n > 100);
  ed.exec(`${M}.subtitles-import`, { text: VTT });
  ok('import VTT dans la piste', parseSubs(clipOf(id).generator.params.cues)[0].text === 'Bonjour');
  ed.exec('core.undo');
  ok('annuler l’import', parseSubs(clipOf(id).generator.params.cues)[0].text === 'Bonjour tout le monde');
  const vtt = ed.exec(`${M}.subtitles-export`, { format: 'vtt', download: false });
  ok('export VTT', vtt.startsWith('WEBVTT') && vtt.includes('00:00:01.000 --> 00:00:02.500'));

  document.querySelector('[data-tab="transitions-titres.subtitles"]')?.click();
  await sleep(50);
  const panel = document.getElementById('vd-panel-transitions-titres-subtitles');
  const ta = panel.querySelector('.tt-cue textarea');
  ta.value = 'Texte modifié'; ta.dispatchEvent(new Event('change'));
  ok('édition en liste : texte', parseSubs(clipOf(id).generator.params.cues)[0].text === 'Texte modifié');
  const end = panel.querySelector('.tt-cue input[id^="tt-cue-end"]');
  end.value = '2.9'; end.dispatchEvent(new Event('change'));
  ok('édition en liste : horaire', parseSubs(clipOf(id).generator.params.cues)[0].end === 2.9);
  ed.seek(3.5);
  [...panel.querySelectorAll('.tt-bar button')].find((x) => x.textContent.includes('Réplique')).click();
  ok('édition en liste : ajouter à la tête de lecture', parseSubs(clipOf(id).generator.params.cues).some((c) => Math.abs(c.start - 3.5) < 0.01));
  panel.querySelector('.tt-cue [aria-label^="Supprimer"]').click();
  ok('édition en liste : supprimer', parseSubs(clipOf(id).generator.params.cues).length === 2);
  return id;
}

export async function phase1(fontB64) {
  results.length = 0;
  const ed = editor();
  try {
    ok('module chargé (panneaux, générateurs)', ['transitions', 'titles', 'subtitles'].every((p) => ed.registry.panels.has(`${M}.${p}`)) && ed.registry.generators.has(`${M}.title`), ed.registry.modules.map((m) => m.id).join(', '));
    await ed.newProject();
    ed.mutate('fond bleu', (p) => { p.settings.background = '#0000ff'; });
    ed.previewScale = 0.25;
    ed.view.pps = 60;
    await transitions(ed);
    await titles(ed);
    await generators(ed);
    const subId = await subtitles(ed);

    // Police importée par l'utilisateur.
    const bytes = Uint8Array.from(atob(fontB64), (c) => c.charCodeAt(0));
    const name = await ed.exec(`${M}.font-import`, { file: new File([bytes], 'PoliceTest.ttf') });
    const { FONT_OPTIONS } = await import(`${ED}modules/${M}/text.js`);
    ok('police importée (FontFace + liste + projet)', name === 'PoliceTest' && hasFont('PoliceTest') && FONT_OPTIONS.some((o) => o.value === 'PoliceTest') && ed.project.ext[M].fonts.includes('PoliceTest'));
    let refused = false;
    try { await ed.exec(`${M}.font-import`, { file: new File(['pas une police'], 'faux.ttf') }); } catch { refused = true; }
    ok('fichier de police invalide refusé', refused);

    // État final pour la reprise : titre stylé, transition réglée, sous-titres, police.
    const tid = ed.exec(`${M}.add-title`, { text: 'Reprise', t: 0 });
    setParams(tid, { font: 'PoliceTest', color: '#ff8800', animIn: 'words', spacing: 7 });
    ed.exec(`${M}.set-transition`, { clipIds: [tid], side: 'in', type: 'wipe', duration: 1.5, params: { dir: 'down', soft: 0.1 } });
    sessionStorage.setItem('tt-test', JSON.stringify({ tid, subId, cues: clipOf(subId).generator.params.cues }));
    await ed.save();
    await sleep(800);
    ok('sauvegarde', ed.saveState === 'saved', ed.saveState);
  } catch (err) {
    ok('exception', false, err.stack || err.message || err);
  }
  return results;
}

export async function phase2() {
  results.length = 0;
  const ed = editor();
  try {
    const want = JSON.parse(sessionStorage.getItem('tt-test') || '{}');
    const t = clipOf(want.tid);
    ok('reprise : réglages du titre conservés', t?.generator.params.font === 'PoliceTest' && t.generator.params.spacing === 7 && t.generator.params.animIn === 'words');
    ok('reprise : transition, durée et paramètres conservés', t?.transitions.in?.type === `${M}.wipe` && t.transitions.in.duration === 1.5 && t.transitions.in.params.dir === 'down');
    ok('reprise : sous-titres conservés', clipOf(want.subId)?.generator.params.cues === want.cues);
    for (let i = 0; i < 30 && !hasFont('PoliceTest'); i++) await sleep(100);
    ok('reprise : police importée rechargée depuis le stockage local', hasFont('PoliceTest'));
    ed.previewScale = 0.25;
    const f = await frame(2);
    ok('reprise : rendu du titre', find(f, [255, 136, 0], 40).n > 50);
  } catch (err) {
    ok('exception', false, err.stack || err.message || err);
  }
  return results;
}

/** Mises en scène pour les captures d'écran (--shots). */
export async function shot(kind) {
  const ed = editor();
  ed.previewScale = 0.5;
  clear();
  const bg = ed.exec(`${M}.add`, { type: 'animated', t: 0 });
  ed.mutate('piste', (p) => { p.clips.find((c) => c.id === bg).trackId = p.tracks[0].id; });
  if (kind === 'title') {
    const id = ed.exec(`${M}.add-title`, { preset: 'rebond', text: 'Transitions & titres', t: 0 });
    ed.exec(`${M}.add-lower-third`, { t: 0 });
    document.querySelector('[data-tab="transitions-titres.titles"]')?.click();
    ed.select([id]);
    ed.seek(2.5);
  } else if (kind === 'transition') {
    const top = ed.exec(`${M}.add`, { type: 'testchart', t: 0 });
    ed.exec(`${M}.set-transition`, { clipIds: [top], side: 'in', type: 'iris', duration: 2, params: { soft: 0.05 } });
    ed.exec(`${M}.set-transition`, { clipIds: [top], side: 'out', type: 'page', duration: 1.5 });
    document.querySelector('[data-tab="transitions-titres.transitions"]')?.click();
    ed.select([top]);
    ed.seek(1);
  } else {
    ed.exec(`${M}.subtitles-add`, { text: SRT });
    document.querySelector('[data-tab="transitions-titres.subtitles"]')?.click();
    ed.seek(1.5);
  }
  await sleep(300);
  await ed.renderPreview(ed.time);
}
