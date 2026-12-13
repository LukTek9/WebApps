/**
 * mouvement-page.js — Scénarios du module « Mouvement » exécutés DANS la page (appelés par mouvement.mjs).
 * Vidéos de test générées ici (canvas + VideoEncoder + muxer MP4 du cœur), avec des mouvements connus.
 */
const ED = '/js/tools/video/editor/';
const results = [];
const ok = (name, cond, info = '') => { results.push({ name, ok: !!cond, info: String(info) }); return !!cond; };
const editor = () => document.querySelector('.vedit').editor;
const fx = (c, id) => c.effects.find((f) => f.type === `mouvement.${id}`);
const clipOf = (id) => editor().project.clips.find((c) => c.id === id);
const A = () => import(`${ED}modules/mouvement/algos.js`);

function rng(seed) { return () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

/** Grande texture aléatoire (disques), déterministe. */
function texture(W, H, seed, tint = [128, 128, 128]) {
  const cv = new OffscreenCanvas(W, H), g = cv.getContext('2d'), r = rng(seed);
  g.fillStyle = `rgb(${tint})`; g.fillRect(0, 0, W, H);
  for (let i = 0; i < (W * H) / 220; i++) {
    const v = Math.round(r() * 255);
    g.fillStyle = `rgba(${Math.round((v + tint[0]) / 2)},${Math.round((v + tint[1]) / 2)},${Math.round((v + tint[2]) / 2)},0.9)`;
    g.beginPath(); g.arc(r() * W, r() * H, 2 + r() * 12, 0, Math.PI * 2); g.fill();
  }
  return cv;
}

/** Encode n images (draw(g, i)) en MP4 W×H. */
async function makeVideo(name, W, H, n, draw, fps = 30) {
  const { Mp4Muxer } = await import(`${ED}export/mux-mp4.js`);
  const mux = new Mp4Muxer({ video: { width: W, height: H } });
  const cv = new OffscreenCanvas(W, H), g = cv.getContext('2d');
  let fail = null;
  const enc = new VideoEncoder({ output: (c, m) => mux.addVideoChunk(c, m), error: (e) => { fail = e; } });
  enc.configure({ codec: 'avc1.42001f', width: W, height: H, bitrate: 6e6, framerate: fps, avc: { format: 'avc' } });
  for (let i = 0; i < n; i++) {
    g.setTransform(1, 0, 0, 1, 0, 0);
    draw(g, i);
    const f = new VideoFrame(cv, { timestamp: Math.round((i * 1e6) / fps), duration: Math.round(1e6 / fps) });
    enc.encode(f, { keyFrame: i % 15 === 0 });
    f.close();
  }
  await enc.flush();
  if (fail) throw fail;
  return new File([mux.finalize()], name, { type: 'video/mp4' });
}

/** Importe et place un média sur V1 à t = 0 (seul clip vidéo de la piste) ; renvoie l'id du clip. */
async function place(file) {
  const ed = editor();
  ed.mutate('test : vider', (p) => { p.clips = []; });
  const [mid] = await ed.importFiles([file]);
  const [cid] = ed.addMediaToTimeline(mid, 0);
  ed.select([cid]);
  return cid;
}

/** Image composée à t (RGBA w×h, à la taille du projet). */
async function grab(t) {
  const ed = editor();
  await ed.renderPreview(t);
  const { width: W, height: H } = ed.project.settings;
  const g = new OffscreenCanvas(W, H).getContext('2d', { willReadFrequently: true });
  g.drawImage(ed.compositor.canvas, 0, 0, W, H);
  return g.getImageData(0, 0, W, H).data;
}
const lumaAt = (d, W, x, y) => { const o = (y * W + x) * 4; return 0.299 * d[o] + 0.587 * d[o + 1] + 0.114 * d[o + 2]; };
const brightestCol = (d, W, y) => { let b = -1, bx = 0; for (let x = 0; x < W; x++) { const v = lumaAt(d, W, x, y); if (v > b) { b = v; bx = x; } } return bx; };
const undoRedo = (ed, check) => { ed.undo(); const u = check(); ed.redo(); return [u, check()]; };

export async function phase1() {
  results.length = 0;
  const ed = editor();
  const M = await A();
  try {
    ok('module chargé (effets, panneau, commandes, poignée d’aperçu)', ed.registry.previewOverlays.some((o) => o.id === 'mouvement.point') && ['stabilisation', 'obturateur', 'objectif', 'debruitage', 'desentrelacement', 'recadrage', 'ralenti', 'debruitage-temporel', 'echelle'].every((id) => ed.registry.effects.has(`mouvement.${id}`))
      && ed.registry.panels.has('mouvement.panel') && ed.registry.commands.has('mouvement.stabiliser'), ed.registry.modules.map((m) => m.id).join(', '));
    await ed.newProject();
    ed.mutate('test : format', (p) => { Object.assign(p.settings, { width: 320, height: 240, fps: 30 }); });
    ok('données projet du module (schéma)', Array.isArray(ed.project.ext.mouvement?.tracks) && typeof ed.project.ext.mouvement.motion === 'object');

    /* ---------- Suivi de point ---------- */
    const bg = texture(400, 300, 1), obj = texture(48, 48, 7, [230, 60, 40]);
    const VX = 2.5, VY = 1.2, N = 45;
    const trackVid = await makeVideo('suivi.mp4', 320, 240, N, (g, i) => { g.drawImage(bg, -20, -20); g.drawImage(obj, 76 + VX * i, 56 + VY * i); });
    const tc = await place(trackVid);
    ed.seek(0);
    const trk = await ed.exec('mouvement.suivre', { clipId: tc, x: 100 / 320, y: 80 / 240, size: 0.05, mode: 'point', from: 0 });
    const last = trk.samples.at(-1);
    const ex = (100 + VX * (N - 1)) / 320, ey = (80 + VY * (N - 1)) / 240;
    ok('suivi de point : déplacement retrouvé (< 2 px)', trk.samples.length === N && Math.hypot((last[1] - ex) * 320, (last[2] - ey) * 240) < 2,
      `${trk.samples.length} images, fin (${(last[1] * 320).toFixed(1)}, ${(last[2] * 240).toFixed(1)}) attendu (${(ex * 320).toFixed(1)}, ${(ey * 240).toFixed(1)})`);
    ok('suivi enregistré dans le projet', ed.project.ext.mouvement.tracks.some((t) => t.id === trk.id));

    /* ---------- Poignée du point à suivre sur l'aperçu (glisser à la souris, flèches) ---------- */
    document.querySelector('.vd-tab[data-tab="mouvement.panel"]')?.click();
    ed.select([tc]);
    await ed.renderPreview(0.2);
    ed.emit('layout');
    await new Promise((r) => requestAnimationFrame(r));
    const dot = document.querySelector('.mouvement-ov-point'), lay = dot?.parentElement;
    let pt = null;
    const offPt = ed.on('mouvement-point', (s) => { pt = { x: s.x, y: s.y }; });
    const { layerToProject } = await import(`${ED}engine/compositor.js`);
    const bx = ed.compositor.boxes.get(tc);
    const at = (x, y) => { const q = layerToProject(bx, x, y), r = lay.getBoundingClientRect(), k = r.width / ed.project.settings.width; return { clientX: r.left + q.x * k, clientY: r.top + q.y * k }; };
    if (dot && !dot.hidden) {
      const from = at(0.5, 0.5), to = at(0.25, 0.75);
      dot.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 7, ...from }));
      dot.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 7, ...to }));
      dot.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 7, ...to }));
    }
    const dragged = pt && Math.abs(pt.x - 0.25) < 0.01 && Math.abs(pt.y - 0.75) < 0.01;
    dot?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    const r0 = dot?.getBoundingClientRect(), centre = r0 && { x: r0.left + r0.width / 2, y: r0.top + r0.height / 2 }, want = at(pt?.x ?? 0, pt?.y ?? 0);
    ok('aperçu : point à suivre glissé à la souris, flèches, poignée placée sur l’image', dragged && Math.abs(pt.x - 0.26) < 0.002 && centre && Math.hypot(centre.x - want.clientX, centre.y - want.clientY) < 1.5,
      `point (${pt?.x.toFixed(3)}, ${pt?.y.toFixed(3)}), écart poignée ${centre ? Math.hypot(centre.x - want.clientX, centre.y - want.clientY).toFixed(2) : '?'} px`);
    offPt();

    /* ---------- Suivi → images clés d'un titre ---------- */
    const title = ed.addGenerator('simple-title.title', 0);
    ed.exec('mouvement.appliquer-suivi', { trackId: trk.id, targetId: title, relative: true });
    const kx = clipOf(title).transform.keyframes.x, ky = clipOf(title).transform.keyframes.y;
    const dX = kx.at(-1).v - kx[0].v, dY = ky.at(-1).v - ky[0].v;
    ok('suivi appliqué au titre (images clés de position)', Math.abs(dX - VX * (N - 1)) < 3 && Math.abs(dY - VY * (N - 1)) < 3, `Δ ${dX.toFixed(1)}, ${dY.toFixed(1)} px ; ${kx.length} clés`);
    const [u1, r1] = undoRedo(ed, () => !!clipOf(title).transform.keyframes.x);
    ok('suivi appliqué : annuler / rétablir', !u1 && r1);

    /* ---------- Suivi de zone (rotation + échelle) ---------- */
    const pat = texture(80, 80, 11, [40, 200, 90]);
    const zoneVid = await makeVideo('zone.mp4', 320, 240, 31, (g, i) => {
      g.drawImage(bg, 0, 0);
      g.translate(160, 120); g.rotate((i * Math.PI) / 180); g.scale(1 + i / 150, 1 + i / 150); g.drawImage(pat, -40, -40);
    });
    const zc = await place(zoneVid);
    const ztrk = await ed.exec('mouvement.suivre', { clipId: zc, x: 0.5, y: 0.5, size: 0.08, mode: 'zone', from: 0 });
    const zl = ztrk.samples.at(-1);
    ok('suivi de zone : rotation et échelle', Math.abs(zl[3] - 30) < 3 && Math.abs(zl[4] - 1.2) < 0.05, `rotation ${zl[3].toFixed(1)}° (30), échelle ${zl[4].toFixed(3)} (1,2)`);

    /* ---------- Stabilisation ---------- */
    const jr = rng(3), J = [];
    for (let i = 0; i < 60; i++) J.push([i * 1 + (jr() - 0.5) * 12, (jr() - 0.5) * 12]);
    const shakeVid = await makeVideo('tremble.mp4', 320, 240, 60, (g, i) => g.drawImage(bg, -40 - J[i][0], -30 - J[i][1]));
    const sc = await place(shakeVid);
    const plan = await ed.exec('mouvement.stabiliser', { clipId: sc, smooth: 0.5, mode: 'translation', crop: true });
    const sfx = fx(clipOf(sc), 'stabilisation');
    const [u2, r2] = undoRedo(ed, () => !!fx(clipOf(sc), 'stabilisation'));
    ok('stabilisation : annuler / rétablir', !u2 && r2);
    ok('stabilisation : effet et images clés posés', sfx && sfx.keyframes.dx?.length > 5 && plan.length === 60, `${sfx?.keyframes.dx?.length} clés dx, zoom ${plan[0].zoom.toFixed(3)}`);
    // Trajectoire estimée (analyse à 192 px de large) comparée au mouvement réel.
    const an = Object.values(ed.project.ext.mouvement.motion)[0];
    let cx = 0, err = 0;
    an.motions.forEach((m, i) => { if (!i) return; cx += m[0]; err = Math.max(err, Math.abs(cx * (320 / an.w) + (J[i][0] - J[0][0]))); });
    ok('stabilisation : mouvement de caméra estimé (< 1 px)', err < 1, `écart max ${err.toFixed(2)} px`);
    // Gigue mesurée sur l'image composée, sans puis avec l'effet.
    const measure = async () => {
      let prev = M.toGray(await grab(0.001), 320, 240), x = 0;
      const xs = [0];
      for (let i = 2; i < 60; i += 2) { const cur = M.toGray(await grab(i / 30 + 0.001), 320, 240); x += M.globalMotion(prev, cur, 320, 240, { R: 24 }).dx; xs.push(x); prev = cur; }
      return M.jitter(xs, 3);
    };
    ed.mutate('test : sans', (p) => { fx(p.clips.find((c) => c.id === sc), 'stabilisation').enabled = false; });
    const before = await measure();
    ed.mutate('test : avec', (p) => { fx(p.clips.find((c) => c.id === sc), 'stabilisation').enabled = true; });
    const after = await measure();
    ok('stabilisation : gigue réduite à l’image', after < before * 0.4, `gigue ${before.toFixed(2)} → ${after.toFixed(2)} px`);

    /* ---------- Rolling shutter ---------- */
    await ed.exec('mouvement.obturateur', { clipId: sc, readout: 0.6 });
    const ofx = fx(clipOf(sc), 'obturateur');
    const vxs = ofx?.keyframes.vx.map((k) => k.v) || [];
    const meanVx = vxs.reduce((a, b) => a + b, 0) / Math.max(1, vxs.length);
    ok('rolling shutter : vitesse estimée par image', ofx && clipOf(sc).effects[0] === ofx && Math.abs(meanVx + 100 / 320) < 0.15, `vx moyen ${meanVx.toFixed(3)} %/image (attendu ${(-100 / 320).toFixed(3)})`);
    const skewVid = await makeVideo('biais.mp4', 320, 240, 4, (g) => {
      g.fillStyle = '#000'; g.fillRect(0, 0, 320, 240); g.fillStyle = '#fff';
      for (let y = 0; y < 240; y++) g.fillRect(160 + 32 * ((y + 0.5) / 240 - 0.5) - 1.5, y, 3, 1);
    });
    const kc = await place(skewVid);
    const skewOf = async () => { const d = await grab(0.05); return brightestCol(d, 320, 10) - brightestCol(d, 320, 229); };
    const sk0 = await skewOf();
    ed.exec('core.apply-effect', { kind: 'effect', type: 'mouvement.obturateur', clipIds: [kc] });
    ed.mutate('test : biais', (p) => { Object.assign(fx(p.clips.find((c) => c.id === kc), 'obturateur').params, { vx: 10, readout: 1 }); });
    const sk1 = await skewOf();
    ok('rolling shutter : lignes redressées à l’image', Math.abs(sk0) > 20 && Math.abs(sk1) <= 2, `écart haut/bas ${sk0} → ${sk1} px`);

    /* ---------- Objectif ---------- */
    const lineVid = await makeVideo('ligne.mp4', 320, 240, 4, (g) => { g.fillStyle = '#000'; g.fillRect(0, 0, 320, 240); g.fillStyle = '#fff'; g.fillRect(286, 0, 4, 240); });
    const lc = await place(lineVid);
    ed.exec('core.apply-effect', { kind: 'effect', type: 'mouvement.objectif', clipIds: [lc] });
    ed.mutate('test : objectif', (p) => { fx(p.clips.find((c) => c.id === lc), 'objectif').params.k1 = 0.3; });
    const asp = 320 / 240, den = (0.5 * asp) ** 2 + 0.25;
    let lo = 0.5, hi = 1; // x tel que 0,5 + p(1 + k1 r²) = x source de la ligne (0,9)
    for (let i = 0; i < 40; i++) { const m = (lo + hi) / 2, p = m - 0.5; if (0.5 + p * (1 + (0.3 * (p * asp) ** 2) / den) < 288 / 320) lo = m; else hi = m; }
    const lx = brightestCol(await grab(0.05), 320, 120);
    ok('objectif : déformation radiale conforme', Math.abs(lx - lo * 320) <= 2 && lx < 280, `ligne à ${lx} px (attendu ${(lo * 320).toFixed(1)}, sans effet 288)`);

    /* ---------- Débruitage spatial ---------- */
    const noise = (seed) => { const r = rng(seed); return (g) => { const im = g.createImageData(320, 240); for (let i = 0; i < im.data.length; i += 4) { const v = 128 + (r() - 0.5) * 90; im.data[i] = im.data[i + 1] = im.data[i + 2] = v; im.data[i + 3] = 255; } g.putImageData(im, 0, 0); }; };
    const nc = await place(await makeVideo('bruit.mp4', 320, 240, 4, noise(5)));
    const stdOf = (d) => { let s = 0, s2 = 0, n = 0; for (let y = 60; y < 180; y++) for (let x = 80; x < 240; x++) { const v = lumaAt(d, 320, x, y); s += v; s2 += v * v; n++; } return Math.sqrt(s2 / n - (s / n) ** 2); };
    const n0 = stdOf(await grab(0.05));
    ed.exec('core.apply-effect', { kind: 'effect', type: 'mouvement.debruitage', clipIds: [nc] });
    ed.mutate('test : force', (p) => { Object.assign(fx(p.clips.find((c) => c.id === nc), 'debruitage').params, { strength: 1, radius: 3 }); });
    const n1 = stdOf(await grab(0.05));
    ok('débruitage spatial : bruit réduit', n1 < n0 * 0.6, `écart type ${n0.toFixed(1)} → ${n1.toFixed(1)}`);

    /* ---------- Désentrelacement ---------- */
    const ic = await place(await makeVideo('entrelace.mp4', 320, 240, 4, (g) => { for (let y = 0; y < 240; y++) { g.fillStyle = y % 2 ? '#101010' : '#f0f0f0'; g.fillRect(0, y, 320, 1); } }));
    const comb = (d) => { let s = 0; for (let y = 40; y < 200; y++) s += Math.abs(lumaAt(d, 320, 160, y) - lumaAt(d, 320, 160, y + 1)); return s / 160; };
    const c0 = comb(await grab(0.05));
    ed.exec('core.apply-effect', { kind: 'effect', type: 'mouvement.desentrelacement', clipIds: [ic] });
    const c1 = comb(await grab(0.05));
    ed.mutate('test : mode', (p) => { fx(p.clips.find((c) => c.id === ic), 'desentrelacement').params.mode = 'melange'; });
    const c2 = comb(await grab(0.05));
    ok('désentrelacement : peigne supprimé (directionnel, mélange)', c0 > 60 && c1 < 15 && c2 < 15, `écart entre lignes ${c0.toFixed(0)} → ${c1.toFixed(0)} / ${c2.toFixed(0)}`);

    /* ---------- Repérage de plans ---------- */
    const scenes = [texture(400, 300, 21, [200, 60, 60]), texture(400, 300, 22, [60, 190, 70]), texture(400, 300, 23, [50, 70, 210])];
    const pc = await place(await makeVideo('plans.mp4', 320, 240, 45, (g, i) => g.drawImage(scenes[Math.floor(i / 15)], -(i % 15) * 3, -10)));
    const cuts = await ed.exec('mouvement.plans', { clipId: pc, sensitivity: 0.5, split: true });
    const vclips = () => ed.project.clips.filter((c) => c.mediaId === clipOf(pc)?.mediaId || c.id === pc).length;
    ok('plans : coupes détectées (0,5 s et 1 s)', cuts.length === 2 && Math.abs(cuts[0] - 0.5) < 0.04 && Math.abs(cuts[1] - 1) < 0.04, cuts.join(', '));
    ok('plans : clip découpé en 3', vclips() === 3);
    const [u3, r3] = undoRedo(ed, vclips);
    ok('plans : annuler / rétablir', u3 === 1 && r3 === 3);

    /* ---------- Ralenti fluide en direct (flux optique sur les images voisines) ---------- */
    ed.mutate('test : format', (p) => { Object.assign(p.settings, { width: 160, height: 120 }); });
    const sqScene = (g, off) => { g.fillStyle = '#283040'; g.fillRect(0, 0, 160, 120); g.drawImage(obj, 30 + off, 36); };
    const mc = await place(await makeVideo('carre.mp4', 160, 120, 10, (g, i) => sqScene(g, i * 8)));
    const truthAt = (off) => { const g = new OffscreenCanvas(160, 120).getContext('2d', { willReadFrequently: true }); sqScene(g, off); return g.getImageData(0, 0, 160, 120).data; };
    const T = truthAt(12), F0 = truthAt(8), F1 = truthAt(16);
    const errTo = (img, ref) => { let e = 0; for (let i = 0; i < ref.length; i += 4) e += Math.abs(img[i] - ref[i]); return e / (ref.length / 4); };
    let eFade = 0;
    for (let i = 0; i < T.length; i += 4) eFade += Math.abs((F0[i] + F1[i]) / 2 - T[i]);
    eFade /= T.length / 4;
    const mediaLive = ed.project.media.length;
    ed.exec('mouvement.ralenti', { clipId: mc, factor: 2 });
    const lm = clipOf(mc);
    ok('ralenti en direct : vitesse ×0,5, effet en tête, aucun fichier créé', lm.speed === 0.5 && lm.effects[0]?.type === 'mouvement.ralenti' && ed.project.media.length === mediaLive && Math.abs(lm.out - lm.in - 10 / 30) < 1e-6, `vitesse ${lm.speed}, ${ed.project.media.length - mediaLive} média ajouté`);
    const live = await grab(0.1); // temps média 1,5 image : entre les images 1 et 2 (décalage 12 px)
    const eLive = errTo(live, T), eReal = errTo(await grab(2 / 30 / 0.5 + 0.001), truthAt(16)); // vraie image 2 décodée : plancher (compression)
    ok('ralenti en direct : image intermédiaire aussi fidèle qu’une vraie image décodée, bien mieux qu’un fondu', eLive < eFade * 0.5 && eLive <= eReal * 1.15,
      `écart ${eLive.toFixed(2)} ; vraie image ${eReal.toFixed(2)} ; fondu ${eFade.toFixed(2)}`);
    const tl0 = performance.now();
    for (let i = 0; i < 10; i++) await grab(0.1 + i / 300);
    const msLive = (performance.now() - tl0) / 10;
    const [u5, r5] = undoRedo(ed, () => clipOf(mc).speed === 0.5 && !!fx(clipOf(mc), 'ralenti'));
    ok('ralenti en direct : annuler / rétablir', !u5 && r5, `rendu ${msLive.toFixed(1)} ms par image 160×120 (indicatif, machine de test)`);
    ed.undo();

    /* ---------- Ralenti fluide précalculé (option export lourd) ---------- */
    const mediaBefore = ed.project.media.length;
    await ed.exec('mouvement.ralenti', { clipId: mc, factor: 2, bake: true });
    const sm = clipOf(mc), smeta = ed.project.media.find((m) => m.id === sm.mediaId);
    ok('ralenti ×2 : nouveau média, durée doublée', ed.project.media.length === mediaBefore + 1 && Math.abs(smeta.duration - 19 / 30) < 0.02 && sm.speed === 1 && Math.abs(sm.out - smeta.duration) < 1e-6, `${smeta.duration.toFixed(3)} s`);
    const v = ed.pool.get(sm.mediaId).video, gg = new OffscreenCanvas(160, 120).getContext('2d', { willReadFrequently: true });
    const fr = await v.getFrame(3 / 30 + v.startTime); gg.drawImage(fr, 0, 0); fr.close();
    const got = gg.getImageData(0, 0, 160, 120).data;
    const eBake = errTo(got, T), eLB = errTo(live, got);
    ok('ralenti précalculé : image intermédiaire interpolée (mieux qu’un fondu)', eBake < eFade * 0.4, `écart ${eBake.toFixed(1)} contre fondu ${eFade.toFixed(1)}`);
    ok('ralenti en direct ≈ précalculé (même algorithme)', eLB < eFade * 0.4, `écart direct / précalculé ${eLB.toFixed(1)} (fondu ${eFade.toFixed(1)})`);
    const [u4, r4] = undoRedo(ed, () => clipOf(mc).mediaId === sm.mediaId);
    ok('ralenti : annuler / rétablir', !u4 && r4);

    /* ---------- Débruitage temporel en direct (images voisines), puis précalculé ---------- */
    const tn = rng(9);
    const tnc = await place(await makeVideo('bruit-t.mp4', 160, 120, 30, (g) => { const im = g.createImageData(160, 120); for (let i = 0; i < im.data.length; i += 4) { const val = 128 + (tn() - 0.5) * 80; im.data[i] = im.data[i + 1] = im.data[i + 2] = val; im.data[i + 3] = 255; } g.putImageData(im, 0, 0); }));
    const imgStd = (d) => { let s2 = 0; for (let i = 0; i < d.length; i += 4) s2 += (d[i] - 128) ** 2; return Math.sqrt(s2 / (d.length / 4)); };
    const l0 = imgStd(await grab(20 / 30 + 0.005));
    ed.exec('mouvement.debruitage-temporel', { clipId: tnc, strength: 0.8 });
    const l1 = imgStd(await grab(20 / 30 + 0.005));
    ok('débruitage temporel en direct : bruit réduit, aucun fichier créé', l1 < l0 * 0.6 && fx(clipOf(tnc), 'debruitage-temporel') && !clipOf(tnc).ext.mouvement?.baked, `écart type ${l0.toFixed(1)} → ${l1.toFixed(1)}`);
    ed.undo();
    const frameStd = async (clipId, k) => { const vv = ed.pool.get(clipOf(clipId).mediaId).video; const f = await vv.getFrame(k / 30 + vv.startTime); gg.drawImage(f, 0, 0); f.close(); const d = gg.getImageData(0, 0, 160, 120).data; let s2 = 0; for (let i = 0; i < d.length; i += 4) s2 += (d[i] - 128) ** 2; return Math.sqrt(s2 / (d.length / 4)); };
    const t0 = await frameStd(tnc, 20);
    await ed.exec('mouvement.debruitage-temporel', { clipId: tnc, strength: 0.8, bake: true });
    const t1 = await frameStd(tnc, 20);
    ok('débruitage temporel : bruit réduit', t1 < t0 * 0.6 && clipOf(tnc).ext.mouvement?.baked?.kind === 'debruitage', `écart type ${t0.toFixed(1)} → ${t1.toFixed(1)}`);
    // Scène qui défile (2 px par image) + bruit : comparée à la scène propre ; le recalage évite le flou de traînée.
    const pn = rng(4), panAt = (g, i) => g.drawImage(bg, -20 - 2 * i, -20);
    const pc0 = await place(await makeVideo('pan-bruit.mp4', 160, 120, 30, (g, i) => { panAt(g, i); const im = g.getImageData(0, 0, 160, 120); for (let k = 0; k < im.data.length; k += 4) { const nz = (pn() - 0.5) * 60; for (let c = 0; c < 3; c++) im.data[k + c] += nz; } g.putImageData(im, 0, 0); }));
    const clean = (() => { const g = new OffscreenCanvas(160, 120).getContext('2d', { willReadFrequently: true }); panAt(g, 20); return g.getImageData(0, 0, 160, 120).data; })();
    const rmsTo = (d) => { let s = 0, n = 0; for (let y = 12; y < 108; y++) for (let x = 12; x < 148; x++) { const o = (y * 160 + x) * 4; s += (d[o] - clean[o]) ** 2; n++; } return Math.sqrt(s / n); };
    const tp = 20 / 30 + 0.005, p0 = rmsTo(await grab(tp));
    ed.exec('mouvement.debruitage-temporel', { clipId: pc0, strength: 0.8 });
    const setSearch = (v) => ed.mutate('test : recalage', (p) => { fx(p.clips.find((c) => c.id === pc0), 'debruitage-temporel').params.search = v; });
    setSearch(0); const p1 = rmsTo(await grab(tp));
    setSearch(3); const p2 = rmsTo(await grab(tp));
    ok('débruitage temporel en direct : scène en mouvement plus proche de l’image propre, recalage utile', p2 < p0 * 0.8 && p2 < p1, `écart à l’image propre ${p0.toFixed(1)} → ${p1.toFixed(1)} sans recalage → ${p2.toFixed(1)} avec recalage ±3 px`);

    /* ---------- Mise à l'échelle ---------- */
    const grad = (W, H) => { const d = new Uint8ClampedArray(W * H * 4); for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const o = (y * W + x) * 4, val = 128 + 100 * Math.sin(((x + 0.5) / W) * 9) * Math.cos(((y + 0.5) / H) * 7); d[o] = d[o + 1] = d[o + 2] = val; d[o + 3] = 255; } return d; };
    const small = grad(40, 30), big = grad(160, 120);
    const errOf = (k) => { const r = M.resizeRGBA(small, 40, 30, 160, 120, k); let e = 0; for (let i = 0; i < r.length; i += 4) e += Math.abs(r[i] - big[i]); return e / (160 * 120); };
    const eL = errOf('lanczos'), eB = errOf('bilineaire');
    ok('mise à l’échelle : Lanczos plus fidèle que bilinéaire', eL < eB, `écart ${eL.toFixed(2)} contre ${eB.toFixed(2)}`);
    // En direct : vidéo 80×60 dans un projet 320×240 (×4), comparée à la même image calculée à 320×240.
    ed.mutate('test : format', (p) => { Object.assign(p.settings, { width: 320, height: 240 }); });
    // Motif fin (période 5,5 et 7 px de la source) : l'agrandissement bilinéaire l'émousse, Lanczos le reconstruit.
    const wave = (W, H) => { const s = W / 80, d = new Uint8ClampedArray(W * H * 4); for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const o = (y * W + x) * 4, val = 128 + 90 * Math.sin((2 * Math.PI * (x + 0.5)) / s / 5.5) * Math.cos((2 * Math.PI * (y + 0.5)) / s / 7); d[o] = d[o + 1] = d[o + 2] = val; d[o + 3] = 255; } return d; };
    const g80 = wave(80, 60), g320 = wave(320, 240);
    const gc = await place(await makeVideo('degrade.mp4', 80, 60, 4, (g) => { const im = g.createImageData(80, 60); im.data.set(g80); g.putImageData(im, 0, 0); }));
    const eUp = (d) => { let e = 0; for (let y = 20; y < 220; y++) for (let x = 20; x < 300; x++) { const o = (y * 320 + x) * 4; e += Math.abs(d[o] - g320[o]); } return e / (200 * 280); };
    const eBil = eUp(await grab(0.05));
    ed.exec('mouvement.echelle', { clipId: gc, kernel: 'lanczos' });
    const eLz = eUp(await grab(0.05));
    ok('mise à l’échelle en direct : Lanczos depuis les vrais pixels plus fidèle que l’agrandissement du moteur', eLz < eBil * 0.4 && fx(clipOf(gc), 'echelle'), `écart ${eLz.toFixed(2)} contre ${eBil.toFixed(2)} (bilinéaire)`);
    const uc = await place(await makeVideo('petit.mp4', 80, 60, 6, (g) => g.drawImage(bg, 0, 0)));
    await ed.exec('mouvement.echelle', { clipId: uc, target: '2x', kernel: 'lanczos', bake: true });
    const umeta = ed.project.media.find((m) => m.id === clipOf(uc).mediaId);
    ok('mise à l’échelle ×2 : nouveau média 160×120', umeta.width === 160 && umeta.height === 120, `${umeta.width}×${umeta.height}`);

    /* ---------- Annulation d'une analyse (panneau) ---------- */
    const cc = await place(new File([shakeVid], 'tremble-2.mp4', { type: 'video/mp4' })); // nouveau média : pas d'analyse en cache
    document.querySelector('.vd-tab[data-tab="mouvement.panel"]')?.click();
    const run = ed.exec('mouvement.stabiliser', { clipId: cc });
    await new Promise((r) => setTimeout(r, 150));
    const box = document.querySelector('.mouvement-task');
    const visible = box && !box.hidden;
    box?.querySelector('button')?.click();
    const aborted = await run.then(() => false, (e) => e.name === 'AbortError');
    ok('analyse en tâche de fond : progression puis annulation', visible && aborted && !fx(clipOf(cc), 'stabilisation') && box.hidden);

    /* ---------- Recadrage intelligent 16:9 → 9:16 (suit le point) ---------- */
    const rc = await place(trackVid);
    const trk2 = await ed.exec('mouvement.suivre', { clipId: rc, x: 100 / 320, y: 80 / 240, size: 0.05, from: 0 });
    ed.exec('mouvement.recadrer', { clipId: rc, aspect: '9:16', trackId: trk2.id, adaptProject: true, smooth: 0.2 });
    const rfx = fx(clipOf(rc), 'recadrage');
    const s = ed.project.settings;
    const cxEnd = rfx?.keyframes.cx?.at(-1)?.v;
    ok('recadrage : format 9:16, fenêtre qui suit le point', s.width === 240 && s.height === 426 && Math.abs(cxEnd - ex) < 0.05 && Math.abs(clipOf(rc).transform.params.scale - 2.3667) < 0.01,
      `${s.width}×${s.height}, centre final ${cxEnd?.toFixed(3)} (objet ${ex.toFixed(3)}), échelle ${clipOf(rc).transform.params.scale}`);
    // L'objet suivi reste au centre horizontal du cadre vertical.
    const d = await grab(1.4);
    let sx = 0, sw = 0;
    for (let y = 0; y < 426; y += 2) for (let x = 0; x < 240; x++) { const o = (y * 240 + x) * 4; const red = d[o] - (d[o + 1] + d[o + 2]) / 2; if (red > 60) { sx += x; sw++; } }
    ok('recadrage : objet suivi centré à l’image', sw > 50 && Math.abs(sx / sw - 120) < 20, `centre de l’objet x = ${(sx / Math.max(1, sw)).toFixed(0)} / 240`);

    ed.select([rc]);
    await new Promise((r) => setTimeout(r, 1500));
    ok('sauvegarde automatique', ed.saveState === 'saved', ed.saveState);
    sessionStorage.setItem('mouvement-test', JSON.stringify({ tracks: ed.project.ext.mouvement.tracks.length, rc, sc }));
  } catch (err) {
    ok('exception', false, err.stack || err.message || err);
  }
  return results;
}

export async function phase2() {
  results.length = 0;
  const ed = editor();
  try {
    const want = JSON.parse(sessionStorage.getItem('mouvement-test') || '{}');
    const ext = ed.project.ext.mouvement;
    ok('reprise : suivis conservés', ext?.tracks.length === want.tracks && ext.tracks.every((t) => t.samples.length > 10), `${ext?.tracks.length}/${want.tracks}`);
    const r = ed.project.clips.find((c) => c.id === want.rc);
    ok('reprise : recadrage et format conservés', r && fx(r, 'recadrage')?.keyframes.cx?.length > 1 && ed.project.settings.height === 426);
    ok('reprise : analyse en cache conservée', Object.keys(ext?.motion || {}).length >= 1);
  } catch (err) {
    ok('exception', false, err.stack || err.message || err);
  }
  return results;
}
