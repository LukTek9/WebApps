/**
 * Scénarios du module montage-avance, exécutés DANS la page (appelés par montage-avance.mjs).
 * Médias générés ici : MP4 (VideoEncoder + AudioEncoder) avec des salves de bruit pour la synchro audio.
 */
const ED = '/js/tools/video/editor/';
const MA = 'montage-avance';
const results = [];
const ok = (name, cond, info = '') => { results.push({ name, ok: !!cond, info: String(info) }); return !!cond; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const editor = () => document.querySelector('.vedit').editor;
const X = (id) => `${MA}.${id}`;
const near = (px, rgb, tol = 50) => rgb.every((v, i) => Math.abs(px[i] - v) <= tol);
const RED = [220, 40, 40], BLUE = [40, 40, 220], GREEN = [40, 200, 60];
const close = (a, b, e = 1e-3) => Math.abs(a - b) <= e;

/** MP4 320×240 30 i/s : couleur(i) par image ; son : salves de bruit aux instants `bursts` (s). */
async function makeMp4(name, dur, color, bursts) {
  const { Mp4Muxer } = await import(`${ED}export/mux-mp4.js`);
  const W = 320, H = 240, FPS = 30, SR = 48000;
  // Firefox n'encode pas l'AAC : Opus dans le MP4.
  const aac = (await AudioEncoder.isConfigSupported({ codec: 'mp4a.40.2', sampleRate: SR, numberOfChannels: 2, bitrate: 128000 })).supported;
  const mux = new Mp4Muxer({ video: { width: W, height: H }, audio: { sampleRate: SR, channels: 2, codec: aac ? 'aac' : 'opus' } });
  const cv = new OffscreenCanvas(W, H), g = cv.getContext('2d');
  let fail = null;
  const venc = new VideoEncoder({ output: (c, m) => mux.addVideoChunk(c, m), error: (e) => { fail = e; } });
  venc.configure({ codec: 'avc1.42001f', width: W, height: H, bitrate: 1e6, framerate: FPS, avc: { format: 'avc' } });
  for (let i = 0; i < dur * FPS; i++) {
    g.fillStyle = color(i / FPS); g.fillRect(0, 0, W, H);
    g.fillStyle = '#fff'; g.font = '30px sans-serif'; g.fillText(String(i), 8, 34);
    const f = new VideoFrame(cv, { timestamp: Math.round((i * 1e6) / FPS), duration: Math.round(1e6 / FPS) });
    venc.encode(f, { keyFrame: i % 15 === 0 });
    f.close();
  }
  await venc.flush();
  const n = SR * dur, data = new Float32Array(n * 2);
  let seed = 7;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 - 0.5; };
  for (const b of bursts) for (let i = Math.round(b * SR); i < Math.min(n, Math.round((b + 0.06) * SR)); i++) data[i] = data[n + i] = rnd() * 1.4;
  const aenc = new AudioEncoder({ output: (c, m) => mux.addAudioChunk(c, m), error: (e) => { fail = e; } });
  aenc.configure({ codec: aac ? 'mp4a.40.2' : 'opus', sampleRate: SR, numberOfChannels: 2, bitrate: 128000 });
  for (let i = 0; i < n; i += 4800) {
    const len = Math.min(4800, n - i), buf = new Float32Array(len * 2);
    buf.set(data.subarray(i, i + len), 0); buf.set(data.subarray(n + i, n + i + len), len);
    const ad = new AudioData({ format: 'f32-planar', sampleRate: SR, numberOfFrames: len, numberOfChannels: 2, timestamp: Math.round((i / SR) * 1e6), data: buf });
    aenc.encode(ad); ad.close();
  }
  await aenc.flush();
  if (fail) throw fail;
  return new File([mux.finalize()], name, { type: 'video/mp4' });
}

const sample = async (t, x = 0.5, y = 0.5) => { const ed = editor(); await ed.renderPreview(t); return ed.compositor.sample(x, y); };
const kind = (c) => editor().project.tracks.find((t) => t.id === c.trackId)?.kind;
const vids = () => editor().project.clips.filter((c) => kind(c) === 'video').sort((a, b) => a.start - b.start);
const auds = () => editor().project.clips.filter((c) => kind(c) === 'audio').sort((a, b) => a.start - b.start);
const clear = () => editor().mutate('test : vider', (p) => { p.clips = []; p.markers = []; p.ext[MA].marks = { in: null, out: null }; });
const ow = (mediaId, srcIn, srcOut, dstIn, dstOut) => editor().exec(X('overwrite'), { mediaId, srcIn, srcOut, dstIn, dstOut });
/** Annuler puis rétablir : check() doit être faux après annulation et vrai après rétablissement. */
const undoRedo = (check) => { const ed = editor(); ed.undo(); const a = check(); ed.redo(); const b = check(); return !a && b; };
const tab = (id) => document.querySelector(`[data-tab="${MA}.${id}"]`)?.click();
const panel = (id) => document.getElementById(`vd-panel-${MA}-${id}`);

let A, B;

export async function phase1() {
  results.length = 0;
  const ed = editor();
  try {
    ok('module chargé, 8 panneaux', ed.registry.modules.some((m) => m.id === MA) && ['bins', 'history', 'montage', 'speed', 'markers', 'multicam', 'shortcuts', 'curves'].every((p) => ed.registry.panels.has(`${MA}.${p}`)));
    await ed.newProject();
    [A, B] = await ed.importFiles([
      await makeMp4('angle-a.mp4', 2, (t) => (t < 1 ? 'rgb(220,40,40)' : 'rgb(40,40,220)'), [0.4, 1.1, 1.5]),
      await makeMp4('angle-b.mp4', 3, () => 'rgb(40,200,60)', [1.2, 1.9, 2.3]),
    ]);
    ok('médias de test (2 MP4 avec salves audio)', A && B && ed.pool.get(A)?.peaks && ed.pool.get(B)?.peaks);

    /* Pistes */
    const tid = ed.exec(X('track-add'), { kind: 'video' });
    ed.exec(X('track-rename'), { trackId: tid, name: 'Incrustations' });
    ed.exec(X('track-lock'), { trackId: tid });
    ed.exec(X('track-hide'), { trackId: tid });
    let t = ed.project.tracks.find((x) => x.id === tid);
    ok('piste : ajout, renommage, verrou, masquage', t && t.name === 'Incrustations' && t.locked && t.hidden && undoRedo(() => editor().project.tracks.find((x) => x.id === tid)?.hidden));
    await ed.exec(X('track-delete'), { trackId: tid, force: true });
    ok('piste : suppression + annuler', !ed.project.tracks.some((x) => x.id === tid) && undoRedo(() => !editor().project.tracks.some((x) => x.id === tid)));
    ed.exec(X('track-lock'), { trackId: ed.project.tracks.find((x) => x.kind === 'video').id });
    let threw = null;
    const realToast = ed.ui.toast; ed.ui.toast = (m) => { threw = m; };
    ow(A, 0, 1, 0); // V1 verrouillée : la vidéo va sur V2
    ed.ui.toast = realToast;
    ok('piste verrouillée évitée par le montage', vids()[0]?.trackId === ed.project.tracks.filter((x) => x.kind === 'video')[1].id, threw || '');
    ed.exec(X('track-lock'), { trackId: ed.project.tracks.find((x) => x.kind === 'video').id });
    clear();

    /* Trois / quatre points */
    ow(A, 0.5, 1.5, 0);
    let v = vids()[0];
    ok('écrasement 3 points (source 0,5→1,5 à 0)', vids().length === 1 && auds().length === 1 && close(v.in, 0.5) && close(v.out, 1.5) && v.link && v.link === auds()[0].link);
    const s1 = await sample(0.2), s2 = await sample(0.8);
    ok('rendu 3 points (rouge puis bleu)', near(s1, RED) && near(s2, BLUE), `${s1} / ${s2}`);
    ok('annuler / rétablir le montage', undoRedo(() => vids().length === 1));
    ed.exec(X('insert'), { mediaId: A, srcIn: 0, srcOut: 0.5, dstIn: 0 });
    ok('insertion : décale tout ce qui suit', vids().length === 2 && close(vids()[1].start, 0.5) && close(auds()[1].start, 0.5) && undoRedo(() => vids().length === 2));
    ow(B, 0, 2, 3, 4);
    v = vids().at(-1);
    ok('4 points : ajustement de vitesse (fit to fill)', close(v.speed, 2) && close(v.start, 3) && close(v.start + (v.out - v.in) / v.speed, 4));
    clear();
    ow(B, 0, 3, 0);
    ed.seek(1); ed.exec(X('mark-in')); ed.seek(1.5); ed.exec(X('mark-out'));
    ok('marques I / O', close(ed.project.ext[MA].marks.in, 1) && close(ed.project.ext[MA].marks.out, 1.5));
    ed.exec(X('overwrite'), { mediaId: A, srcIn: 0 });
    v = vids().find((c) => c.mediaId === A);
    ok('3 points avec marques I/O de la timeline', v && close(v.start, 1) && close(v.out - v.in, 0.5, 1e-3) && ed.project.ext[MA].marks.in == null);
    // Raccourcis réels I / O
    ed.seek(0.5);
    document.querySelector('.vedit').focus();
    document.querySelector('.vedit').dispatchEvent(new KeyboardEvent('keydown', { key: 'i', bubbles: true }));
    ok('raccourci I', close(ed.project.ext[MA].marks.in, 0.5));
    ed.exec(X('mark-clear'));
    clear();

    /* Magnétisme */
    ow(A, 0, 1, 0); ow(B, 0, 2, 2);
    ed.exec(X('snap-set'), { on: true, clips: true, tol: 6 });
    ed.seek(1 + 2 / 30);
    ed.exec(X('insert'), { mediaId: A, srcIn: 0, srcOut: 0.5 });
    const snapped = vids()[1]?.start;
    ed.undo();
    ed.exec(X('snap-set'), { on: false });
    ed.exec(X('insert'), { mediaId: A, srcIn: 0, srcOut: 0.5 });
    const free = vids()[1]?.start;
    ok('magnétisme réglable (actif : calé sur la fin du clip, inactif : libre)', close(snapped, 1) && close(free, 1 + 2 / 30, 1e-3) && ed.project.ext[MA].snap.tol === 6, `${snapped} / ${free}`);
    ed.exec(X('snap-set'), { on: true });
    clear();

    /* Slip / slide / raccord */
    ow(A, 0.5, 1.5, 0);
    ed.select([vids()[0].id]);
    const before = await sample(0.35);
    ed.exec(X('slip'), { frames: 6 });
    v = vids()[0];
    const after = await sample(0.35);
    ok('slip : contenu décalé, clip immobile (vidéo + son)', close(v.in, 0.7) && close(v.out, 1.7) && close(v.start, 0) && close(auds()[0].in, 0.7) && near(before, RED) && near(after, BLUE), `${before} → ${after}`);
    ok('slip : annuler / rétablir', undoRedo(() => close(vids()[0].in, 0.7)));
    clear();
    ow(A, 0, 0.5, 0); ow(A, 0.5, 1, 0.5); ow(A, 1, 1.5, 1);
    ed.select([vids()[1].id]);
    ed.exec(X('slide'), { frames: 3 });
    let [c0, c1, c2] = vids();
    ok('slide : le clip bouge, les voisins s’ajustent', close(c1.start, 0.6) && close(c1.in, 0.5) && close(c0.out, 0.6) && close(c2.start, 1.1) && close(c2.in, 1.1) && close(c2.out, 1.5));
    ok('slide : annuler / rétablir', undoRedo(() => close(vids()[1].start, 0.6)));
    ed.undo();
    ed.select([vids()[1].id]);
    ed.exec(X('roll'), { frames: 3 });
    [c0, c1, c2] = vids();
    ok('raccord (roll) : point de montage déplacé', close(c1.start, 0.5) && close(c1.out, 1.1) && close(c2.start, 1.1) && close(c2.in, 1.1) && close(c0.out, 0.5));
    document.querySelector('.vedit').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, shiftKey: true, bubbles: true }));
    ok('raccourci Alt+Maj+← (raccord d’une image)', close(vids()[1].out, 1.1 - 1 / 30));
    clear();

    /* Outils souris slip (Y) / slide (U) : glisser un clip, par le calque de timeline du cœur */
    ed.view.pps = 200; ed.emit('view', 'pps');
    ow(A, 0.5, 1.5, 0);
    await sleep(30);
    const mouseDrag = (id, dx) => {
      const n = document.querySelector(`.ve-tl .ve-clip[data-clip="${id}"]`), rr = n.getBoundingClientRect();
      const x = rr.left + rr.width / 2, y = rr.top + rr.height / 2;
      n.dispatchEvent(new PointerEvent('pointerdown', { clientX: x, clientY: y, bubbles: true, cancelable: true, pointerId: 3 }));
      window.dispatchEvent(new PointerEvent('pointermove', { clientX: x + dx, clientY: y, pointerId: 3 }));
      window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 3 }));
    };
    document.querySelector('.vedit').focus();
    document.querySelector('.vedit').dispatchEvent(new KeyboardEvent('keydown', { key: 'y', bubbles: true }));
    tab('montage');
    const pressed = (label) => [...panel('montage').querySelectorAll('button')].find((b) => b.textContent.startsWith(label))?.getAttribute('aria-pressed');
    ok('raccourci Y : outil slip actif (bouton du panneau enfoncé, curseur de la timeline)', ed.view.tool === X('slip') && pressed('Outil slip') === 'true' && document.querySelector('.ve-tl')?.dataset.tool === X('slip'));
    mouseDrag(vids()[0].id, -0.2 * ed.view.pps);
    v = vids()[0];
    ok('slip à la souris (outil Y + glisser) : contenu décalé, clip immobile, son lié suivi', close(v.in, 0.7) && close(v.out, 1.7) && close(v.start, 0) && close(auds()[0].in, 0.7), `${v.in} / ${v.start}`);
    ok('slip à la souris : un seul « Annuler »', undoRedo(() => close(vids()[0].in, 0.7)));
    clear();
    ow(A, 0, 0.5, 0); ow(A, 0.5, 1, 0.5); ow(A, 1, 1.5, 1);
    await sleep(30);
    ed.exec(X('tool-slide'));
    mouseDrag(vids()[1].id, 0.1 * ed.view.pps);
    [c0, c1, c2] = vids();
    ok('slide à la souris (outil U + glisser) : le clip bouge, les voisins s’ajustent', close(c1.start, 0.6) && close(c0.out, 0.6) && close(c2.start, 1.1) && close(c2.in, 1.1), `${c1.start}`);
    ed.exec('core.tool-select');
    const ov = ed.registry.timelineOverlays.find((o) => o.id === `${MA}.ranges`);
    const passed = ov.pointerdown(new PointerEvent('pointerdown', { altKey: true, shiftKey: true }), { clip: vids()[1], track: ed.project.tracks.find((t) => t.id === vids()[1].trackId) }, { editor: ed });
    ok('outil sélection (V) : le calque laisse tous les clics au cœur et aux autres modules', ed.view.tool === 'select' && passed === false && pressed('Outil slide') === 'false');
    clear();

    /* Marqueurs */
    ow(B, 0, 3, 0);
    const mid = ed.exec(X('marker-add'), { time: 1, name: 'Plan large', color: '#ef4444', note: 'à revoir' });
    ed.seek(0.2); ed.exec(X('mark-in')); ed.seek(0.6); ed.exec(X('mark-out'));
    const rid = ed.exec(X('marker-range'));
    ed.exec(X('marker-edit'), { id: mid, color: '#22c55e', note: 'validé' });
    const mk = ed.project.markers.find((m) => m.id === mid), rk = ed.project.markers.find((m) => m.id === rid);
    ok('marqueurs : couleur, note, plage', mk?.color === '#22c55e' && mk.note === 'validé' && close(rk?.time, 0.2) && close(rk.duration, 0.4));
    ed.seek(0);
    ed.exec(X('marker-next')); const n1 = ed.time; ed.exec(X('marker-next')); const n2 = ed.time; ed.exec(X('marker-prev'));
    ok('navigation entre marqueurs', close(n1, 0.2, 0.02) && close(n2, 1, 0.02) && close(ed.time, 0.2, 0.02));
    ok('marqueurs visibles sur la règle de la timeline', document.querySelectorAll('.ve-tl__marker').length === 2);
    const band = document.querySelector('.ve-tl__overlay .ma-tl__range');
    ok('plage du marqueur dessinée sur la règle (calque de timeline)', document.querySelectorAll('.ve-tl__overlay .ma-tl__range').length === 1 && close(band.getBoundingClientRect().width, 0.4 * ed.view.pps, 2) && close(band.getBoundingClientRect().height, document.querySelector('.ve-tl__ruler').getBoundingClientRect().height, 2));
    ok('marques d’entrée / de sortie visibles sur la règle', !!document.querySelector('.ve-tl__overlay .ma-tl__io'));
    ok('marqueurs : annuler / rétablir', undoRedo(() => editor().project.markers.find((m) => m.id === mid)?.note === 'validé'));
    tab('markers');
    ok('panneau Marqueurs : liste', panel('markers').querySelectorAll('.ma-list > li').length === 2);
    ed.exec(X('mark-clear'));
    clear();

    /* Vitesse */
    ow(A, 0, 2, 0); ow(A, 0, 1, 2);
    ed.select([vids()[0].id]);
    ed.exec(X('speed'), { speed: 2, ripple: true });
    v = vids()[0];
    const fast = await sample(0.6);
    ok('vitesse constante ×2 + propagation', close(v.speed, 2) && close(auds()[0].speed, 2) && close(vids()[1].start, 1) && near(fast, BLUE), `${fast}`);
    ok('vitesse : annuler / rétablir', undoRedo(() => close(vids()[0].speed, 2)));
    clear();
    ow(A, 0, 2, 0);
    ed.select([vids()[0].id]);
    ed.seek(0.5);
    ed.exec(X('freeze'), { duration: 1 });
    const fz = vids().find((c) => c.ext?.[MA]?.freeze);
    const f1 = await sample(0.6), f2 = await sample(1.4), f3 = await sample(2.6);
    ok('image figée (1 s insérée, image constante)', fz && close(fz.start, 0.5) && close(fz.start + (fz.out - fz.in) / fz.speed, 1.5) && vids().length === 3 && close(vids()[2].start, 1.5) && near(f1, RED) && near(f2, RED) && near(f3, BLUE), `${f1} ${f2} ${f3}`);
    ok('image figée : annuler / rétablir', undoRedo(() => vids().length === 3));
    ok('décoration du clip : badge « Figée »', document.querySelector(`.ve-tl .ve-clip[data-clip="${fz.id}"] .ma-badge`)?.textContent === 'Figée');
    clear();
    ow(A, 0, 2, 0);
    ed.select([vids()[0].id]);
    ed.exec(X('ramp'), { points: [{ p: 0, s: 0.5 }, { p: 1, s: 2 }], segments: 8 });
    const vs = vids(), as = auds();
    let expect = 0;
    for (let i = 0; i < 8; i++) expect += 0.25 / (0.5 + 1.5 * ((i + 0.5) / 8));
    const end = vs.at(-1).start + (vs.at(-1).out - vs.at(-1).in) / vs.at(-1).speed;
    ok('rampe de vitesse (8 segments vidéo + son, vitesses croissantes)', vs.length === 8 && as.length === 8 && vs.every((c, i) => !i || c.speed > vs[i - 1].speed) && close(end, expect, 1e-3) && vs.every((c, i) => c.link === as[i].link) && new Set(vs.map((c) => c.link)).size === 8, `${end.toFixed(3)} / ${expect.toFixed(3)}`);
    ok('rampe : annuler / rétablir', undoRedo(() => vids().length === 8));
    ok('décoration des clips : badge « Rampe » sur chaque segment', [...document.querySelectorAll('.ve-tl .ma-badge')].filter((b) => b.textContent === 'Rampe').length === 16);
    clear();

    /* Groupes, composés, attributs */
    ow(A, 0, 1, 0); ow(B, 0, 1, 2);
    ed.select([vids()[0].id, vids()[1].id], 'set', { linked: false });
    ed.exec(X('group'));
    ed.select([vids()[0].id]);
    ok('grouper : la sélection suit le groupe (4 clips)', ed.selection.size === 4 && new Set(ed.project.clips.map((c) => c.link)).size === 1);
    ed.exec(X('ungroup'));
    ed.select([vids()[0].id]);
    ok('dégrouper', ed.selection.size === 1 && undoRedo(() => editor().project.clips.every((c) => !c.link)));
    ed.select(ed.project.clips.map((c) => c.id));
    const cid = ed.exec(X('compound-create'), { name: 'Séquence' });
    const comp = ed.project.ext[MA].compounds.find((c) => c.id === cid);
    ok('clip composé créé (modèle réutilisable)', comp && comp.name === 'Séquence' && close(comp.duration, 3) && comp.clips.length === 4);
    const ins = ed.exec(X('compound-insert'), { id: cid, at: 5 });
    ok('clip composé inséré (copies groupées)', ins.length === 4 && ed.project.clips.length === 8 && close(Math.min(...ins.map((id) => ed.project.clips.find((c) => c.id === id).start)), 5) && new Set(ins.map((id) => ed.project.clips.find((c) => c.id === id).link)).size === 1);
    ok('clip composé : annuler / rétablir', undoRedo(() => editor().project.clips.length === 8));
    clear();
    ow(A, 0, 1, 0); ow(A, 0, 1, 3);
    const [va, vb] = vids();
    ed.select([va.id], 'set', { linked: false });
    ed.exec('core.apply-effect', { kind: 'effect', type: 'base-adjust.adjust' });
    ed.mutate('test réglages', (p) => { const c = p.clips.find((x) => x.id === va.id); c.effects[0].params.brightness = 0.4; c.transform.params.scale = 0.5; });
    ed.exec(X('attrs-copy'));
    ed.select([vb.id], 'set', { linked: false });
    ed.exec(X('attrs-paste'), { parts: ['transform', 'effects'] });
    const pb = ed.project.clips.find((c) => c.id === vb.id), pa = ed.project.clips.find((c) => c.id === va.id);
    const bright = await sample(3.5);
    ok('copier / coller d’attributs (effets + transformation)', pb.effects.length === 1 && pb.effects[0].params.brightness === 0.4 && pb.effects[0].id !== pa.effects[0].id && pb.transform.params.scale === 0.5 && bright[1] > 100, `${bright}`);
    ok('coller : annuler / rétablir', undoRedo(() => editor().project.clips.find((c) => c.id === vb.id).effects.length === 1));
    clear();

    /* Courbes d'images clés */
    const curves = await import(`${ED}modules/${MA}/curves.js`);
    ok('courbe de Bézier (symétrie, bornes)', close(curves.bezierY(0.42, 0, 0.58, 1, 0.5), 0.5, 1e-3) && curves.bezierY(0.42, 0, 0.58, 1, 0.25) < 0.2 && curves.bezierY(0, 0, 1, 1, 0.3) > 0.29);
    ow(A, 0, 2, 0);
    v = vids()[0];
    ed.mutate('test : opacité maintenue', (p) => { const c = p.clips.find((x) => x.id === v.id); curves.setKey(c.transform, 'opacity', 0, 1, 'hold'); curves.setKey(c.transform, 'opacity', 1, 0); });
    const { paramValue } = await import(`${ED}core/project.js`);
    let rec = ed.project.clips.find((x) => x.id === v.id).transform;
    const h1 = await sample(0.9), h2 = await sample(1.2);
    ok('interpolation maintenue (rendu)', paramValue(rec, 'opacity', 0.9) === 1 && near(h1, BLUE) === false && near(h1, RED) && h2[0] < 20 && h2[2] < 20, `${h1} / ${h2}`);
    ed.mutate('test : facilité', (p) => curves.setInterp(p.clips.find((x) => x.id === v.id).transform, 'opacity', 0, 'ease', null, 30));
    rec = ed.project.clips.find((x) => x.id === v.id).transform;
    const e25 = paramValue(rec, 'opacity', 0.25);
    ok('interpolation facilitée', e25 > 0.8 && e25 < 0.95, e25);
    ed.mutate('test : Bézier', (p) => curves.setInterp(p.clips.find((x) => x.id === v.id).transform, 'opacity', 0, 'bezier', [0, 0.9, 0.1, 1], 30));
    rec = ed.project.clips.find((x) => x.id === v.id).transform;
    ok('interpolation Bézier personnalisée', paramValue(rec, 'opacity', 0.25) < 0.2 && rec.keyframes.opacity[0].i === 'bezier');
    ed.mutate('test : linéaire', (p) => curves.setInterp(p.clips.find((x) => x.id === v.id).transform, 'opacity', 0, 'linear', null, 30));
    rec = ed.project.clips.find((x) => x.id === v.id).transform;
    ok('retour linéaire (clés intermédiaires retirées)', rec.keyframes.opacity.length === 2 && close(paramValue(rec, 'opacity', 0.25), 0.75) && undoRedo(() => editor().project.clips.find((x) => x.id === v.id).transform.keyframes.opacity.length === 2));
    tab('curves');
    ed.select([v.id], 'set', { linked: false });
    const cv = panel('curves').querySelector('canvas');
    const r = cv.getBoundingClientRect();
    cv.dispatchEvent(new MouseEvent('dblclick', { clientX: r.left + r.width * 0.5, clientY: r.top + r.height * 0.3, bubbles: true }));
    rec = ed.project.clips.find((x) => x.id === v.id).transform;
    ok('éditeur de courbes : double-clic ajoute une clé', rec.keyframes.x?.filter((k) => !k.b).length === 2, JSON.stringify(rec.keyframes.x));
    const sel = panel('curves').querySelector('select[aria-label="Interpolation du segment"]');
    const keyBefore = rec.keyframes.x.find((k) => k.t > 0);
    cv.dispatchEvent(new PointerEvent('pointerdown', { clientX: r.left + r.width * (22 / 560) + 1, clientY: r.top + r.height * 0.5, bubbles: true, pointerId: 1 }));
    cv.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1 }));
    sel.value = 'ease'; sel.dispatchEvent(new Event('change'));
    rec = ed.project.clips.find((x) => x.id === v.id).transform;
    ok('éditeur de courbes : interpolation choisie au clavier/souris', rec.keyframes.x[0].i === 'ease' && rec.keyframes.x.length > 3 && keyBefore);

    /* Trajectoire des positions sur l'aperçu (calque d'aperçu du cœur) */
    const dur = 2;
    ed.mutate('test : trajectoire', (p) => {
      const c = p.clips.find((x) => x.id === v.id);
      c.transform.keyframes = {};
      curves.setKey(c.transform, 'x', 0, -200, 'ease');
      curves.setKey(c.transform, 'x', dur, 300); // pile à la fin du clip
      curves.setKey(c.transform, 'y', 0, 0);
    });
    ed.select([v.id], 'set', { linked: false });
    await ed.renderPreview(1);
    await sleep(30);
    const lay = document.querySelector('.ve-preview__overlay'), lr = lay.getBoundingClientRect();
    const W = ed.project.settings.width, H = ed.project.settings.height, k = lr.width / W;
    const dots = () => [...lay.querySelectorAll('.ma-path__dot')];
    const ctr = (el) => { const q = el.getBoundingClientRect(); return [q.left + q.width / 2, q.top + q.height / 2]; };
    const [d0, d1] = dots();
    ok('trajectoire : un point par image clé, clé pile à la fin du clip comprise', dots().length === 2 && !!lay.querySelector('.ma-path polyline')?.getAttribute('points')
      && close(ctr(d0)[0], lr.left + (W / 2 - 200) * k, 2) && close(ctr(d1)[0], lr.left + (W / 2 + 300) * k, 2) && close(ctr(d1)[1], lr.top + (H / 2) * k, 2), dots().length);
    const last = await sample(dur - 1 / 30 / 2 + 1e-4);
    rec = ed.project.clips.find((x) => x.id === v.id).transform;
    ok('clé pile à la fin du clip : valeur atteinte à la dernière image', close(paramValue(rec, 'x', dur), 300) && paramValue(rec, 'x', dur - 1 / 30) > 280 && Array.isArray(last));
    d1.dispatchEvent(new PointerEvent('pointerdown', { clientX: ctr(d1)[0], clientY: ctr(d1)[1], bubbles: true, pointerId: 5 }));
    d1.dispatchEvent(new PointerEvent('pointermove', { clientX: lr.left + (W / 2 + 100) * k, clientY: lr.top + (H / 2 + 80) * k, bubbles: true, pointerId: 5 }));
    d1.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 5 }));
    rec = ed.project.clips.find((x) => x.id === v.id).transform;
    const lx = (key, t) => rec.keyframes[key].find((q) => !q.b && close(q.t, t)).v;
    ok('trajectoire : glisser un point déplace la clé (x, y), interpolation gardée', close(lx('x', dur), 100, 2) && close(lx('y', dur), 80, 2) && rec.keyframes.x[0].i === 'ease' && rec.keyframes.x.length > 3, `${lx('x', dur)}, ${lx('y', dur)}`);
    ok('trajectoire : un seul « Annuler »', undoRedo(() => close(editor().project.clips.find((x) => x.id === v.id).transform.keyframes.x.find((q) => !q.b && close(q.t, dur)).v, 100, 2)));
    dots()[0].focus();
    dots()[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', shiftKey: true, bubbles: true }));
    rec = ed.project.clips.find((x) => x.id === v.id).transform;
    ok('trajectoire au clavier (Maj+↓ : 10 px), focus gardé', close(lx('y', 0), 10, 0.5) && document.activeElement?.classList.contains('ma-path__dot'), `${lx('y', 0)} / ${document.activeElement?.className}`);
    ed.select([]);
    await sleep(20);
    ok('trajectoire masquée sans sélection', !dots().length);

    /* Historique */
    tab('history');
    const items = () => panel('history').querySelectorAll('li');
    const n0 = ed.history.undoStack.length;
    ok('historique visible', items().length === n0 + ed.history.redoStack.length + 1);
    items()[n0 - 1].querySelector('button').click();
    ok('historique : clic = revenir à cet état', ed.history.undoStack.length === n0 - 1 && ed.history.redoStack.length === 1 && panel('history').querySelector('.is-redo'));
    panel('history').querySelector('.is-redo button').click();
    ok('historique : rétablir depuis la liste', ed.history.undoStack.length === n0);
    clear();

    /* Raccourcis personnalisables */
    tab('shortcuts');
    const kb = [...panel('shortcuts').querySelectorAll('.ma-kbd')].find((b) => b.getAttribute('aria-label').startsWith('Raccourci de Ajouter un marqueur :'));
    kb.click();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, altKey: true, bubbles: true }));
    const nm = ed.project.markers.length;
    document.querySelector('.vedit').dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, altKey: true, bubbles: true }));
    ok('raccourci personnalisé (Ctrl+Alt+K → marqueur)', ed.project.markers.length === nm + 1 && ed.registry.shortcuts.some((s) => s.keys === 'Ctrl+Alt+K' && s.command === X('marker-add')) && !ed.registry.shortcuts.some((s) => s.keys === 'Alt+M' && s.command === X('marker-add')));

    /* Chutiers */
    ed.exec(X('bin-add'), { name: 'Rushes' });
    ed.exec(X('media-meta'), { mediaId: A, bin: 'Rushes', label: '#ef4444', srcIn: 0.3 });
    ed.exec(X('media-meta'), { mediaId: B, srcIn: 1.1 });
    tab('bins');
    const bp = panel('bins');
    const binSel = bp.querySelector('select[aria-label="Chutier affiché"]');
    binSel.value = 'Rushes'; binSel.dispatchEvent(new Event('change'));
    const inBin = bp.querySelectorAll('.ma-list > li').length;
    binSel.value = ''; binSel.dispatchEvent(new Event('change'));
    const search = bp.querySelector('input[type=search]');
    search.value = 'angle-b'; search.dispatchEvent(new Event('input'));
    const found = bp.querySelectorAll('.ma-list > li').length;
    search.value = ''; search.dispatchEvent(new Event('input'));
    const sort = bp.querySelector('select[aria-label="Trier"]');
    sort.value = 'duration'; sort.dispatchEvent(new Event('change'));
    const firstName = bp.querySelector('.ma-list > li .ma-grow')?.textContent;
    ok('chutiers : chutier, étiquette, recherche, tri', inBin === 1 && found === 1 && firstName?.startsWith('angle-b') && ed.project.ext[MA].mediaMeta[A].label === '#ef4444');
    sort.value = 'order'; sort.dispatchEvent(new Event('change'));
    bp.querySelector('.ma-list > li .ma-grow').click();
    ed.seek(0);
    ed.exec(X('overwrite'));
    ok('chutiers : média courant + point source → écrasement (F10)', vids().length === 1 && close(vids()[0].in, 0.3));
    clear();

    /* EDL */
    ow(A, 0.5, 1.5, 0); ow(B, 0, 2, 2, 3);
    const snap = () => editor().project.clips.map((c) => `${kind(c)}|${c.mediaId}|${c.start.toFixed(3)}|${c.in.toFixed(3)}|${c.out.toFixed(3)}|${c.speed.toFixed(3)}`).sort().join(';');
    const ref = snap();
    const edl = ed.exec(X('edl-export'), { download: false });
    clear();
    const res = ed.exec(X('edl-import'), { text: edl });
    ok('EDL CMX3600 : export (4 événements, vitesse M2)', /FCM: NON-DROP FRAME/.test(edl) && (edl.match(/^\d{3} /gm) || []).length === 4 && /^M2 /m.test(edl) && /01:00:00:00/.test(edl));
    ok('EDL : réimport identique (positions, points, vitesse, liens)', res.added.length === 4 && !res.skipped.length && snap() === ref && vids().every((c) => c.link && auds().some((a) => a.link === c.link)), `${snap()} ≠ ${ref}`);
    ok('EDL : annuler / rétablir l’import', undoRedo(() => editor().project.clips.length === 4));
    clear();

    /* Multicam */
    const { syncOffset } = await import(`${ED}modules/${MA}/multicam.js`);
    const so = syncOffset(ed.pool.get(A).peaks, ed.pool.get(B).peaks);
    ok('synchro audio par corrélation (décalage 0,8 s)', close(so.offset, 0.8, 0.03), `${so.offset} (score ${so.score.toFixed(2)})`);
    const mc = ed.exec(X('multicam-create'), { mediaIds: [A, B], sync: 'audio', at: 0, name: 'Interview' });
    const mcd = ed.project.ext[MA].multicams[0];
    ok('multicam créé (programme 2 s, angle 1)', mc && mcd && close(mcd.angles[1].offset, 0.8, 0.03) && vids().length === 1 && vids()[0].mediaId === A && close(vids()[0].out - vids()[0].in, 2, 0.05) && auds().length === 1);
    ed.seek(1);
    ed.exec(X('angle-2'));
    const g = await sample(1.5), rd = await sample(0.5);
    ok('commutation d’angle (Alt+2) à la tête de lecture', vids().length === 2 && vids()[1].mediaId === B && close(vids()[1].in, 1 + mcd.angles[1].offset, 0.02) && near(g, GREEN) && near(rd, RED), `${g} / ${rd}`);
    ok('multicam : annuler / rétablir', undoRedo(() => vids().length === 2));
    document.querySelector('.vedit').dispatchEvent(new KeyboardEvent('keydown', { key: '1', altKey: true, bubbles: true }));
    ok('commutation au clavier Alt+1', vids()[1].mediaId === A);
    ed.undo();
    ed.exec(X('multicam-create'), { mediaIds: [A, B], sync: 'marker', at: 6 });
    ok('synchro par point source (marqueurs)', close(ed.project.ext[MA].multicams[1].angles[1].offset, 0.8, 1e-6));
    ed.undo();
    tab('multicam');
    ok('visionneuse d’angles (2 vignettes)', panel('multicam').querySelectorAll('.ma-angle canvas').length === 2);
    ed.player.play(); await sleep(300); ed.exec(X('multicam-angle'), { angle: 1 }); ed.player.pause();
    ok('commutation en direct pendant la lecture', vids().length === 2 && vids()[1].mediaId === B && vids()[1].start > 0.2, vids()[1]?.start);

    /* Proxys et qualité de lecture */
    await ed.exec(X('proxy-build'), { mediaIds: [A], scale: 0.5 });
    const ent = ed.pool.get(A);
    const pf = await ent.video.getFrame(ent.video.startTime + 0.5);
    const pw = pf?.displayWidth; pf?.close();
    clear();
    ow(A, 0, 2, 0);
    const pr1 = await sample(0.5), pr2 = await sample(1.5);
    ok('proxy créé (160×120) et utilisé par l’aperçu', ent.maOriginal && pw === 160 && near(pr1, RED, 60) && near(pr2, BLUE, 60), `${pw} ${pr1} ${pr2}`);
    await ed.exec(X('proxy-toggle'), { on: false });
    const off = !ed.pool.get(A).maOriginal;
    await ed.exec(X('proxy-toggle'), { on: true });
    ok('proxys activables / désactivables', off && ed.pool.get(A).maOriginal);
    const dlg = await ed.ui.openExport();
    await sleep(200);
    const duringExport = !ed.pool.get(A).maOriginal;
    dlg.close();
    for (let i = 0; i < 30 && !ed.pool.get(A).maOriginal; i++) await sleep(100); // réouverture du proxy (OPFS + démux), plus lente sous Firefox
    ok('export : originaux pendant l’export, proxys rétablis ensuite', duringExport && ed.pool.get(A).maOriginal, `pendant : ${duringExport ? 'originaux' : 'proxy'}, après : ${ed.pool.get(A).maOriginal ? 'proxy' : 'originaux'}`);
    ed.exec(X('quality'), { value: 0.5 });
    ok('qualité de lecture 1/2', close(ed.previewScale, 0.5) && undoRedo(() => close(editor().previewScale, 0.5)));

    /* État à retrouver après rechargement */
    ed.exec(X('marker-add'), { time: 0.5, duration: 0.5, name: 'Reprise', color: '#3b82f6', note: 'persiste' });
    ed.mutate('test : clé facilitée', (p) => { const c = p.clips.find((x) => kind(x) === 'video'); curves.setKey(c.transform, 'scale', 0, 1, 'ease'); curves.setKey(c.transform, 'scale', 1, 2); });
    ed.exec(X('track-rename'), { trackId: ed.project.tracks[0].id, name: 'Principale' });
    await sleep(1500);
    ok('sauvegarde automatique', ed.saveState === 'saved', ed.saveState);
  } catch (err) {
    ok('exception', false, err.stack || err.message || err);
  }
  return results;
}

/** Mise en scène pour les captures. */
export async function showcase(what) {
  const ed = editor();
  if (what === 'montage') {
    ed.exec(X('marker-add'), { time: 1.5, duration: 0.6, name: 'Plage', color: '#a855f7' });
    tab('montage'); tab('bins');
    document.querySelector('[data-tab="core.timeline"]')?.click();
    ed.ui.zoomFit?.();
  } else if (what === 'multicam') {
    ed.exec(X('multicam-create'), { mediaIds: [A, B], sync: 'audio', at: 3, name: 'Interview 2' });
    ed.seek(4.2);
    ed.exec(X('multicam-angle'), { angle: 1 });
    tab('multicam');
    await sleep(800);
  } else {
    tab('curves');
    const c = vids()[0];
    ed.select([c.id], 'set', { linked: false });
    const p = panel('curves');
    const rs = p.querySelector('select[aria-label="Enregistrement"]'); rs.value = 'transform'; rs.dispatchEvent(new Event('change'));
    const ps = p.querySelector('select[aria-label="Paramètre"]'); ps.value = 'scale'; ps.dispatchEvent(new Event('change'));
    tab('history');
  }
  await sleep(300);
}

export async function prepareReload() {
  const ed = editor();
  sessionStorage.setItem('ma-test', JSON.stringify({ id: ed.project.id, clips: ed.project.clips.length, markers: ed.project.markers.length }));
  ed.autosave.flush();
  await sleep(800);
}

export async function phase2() {
  results.length = 0;
  const ed = editor();
  try {
    const want = JSON.parse(sessionStorage.getItem('ma-test') || '{}');
    const d = ed.project.ext[MA];
    ok('projet repris (clips, marqueurs)', ed.project.id === want.id && ed.project.clips.length === want.clips && ed.project.markers.length === want.markers);
    const mk = ed.project.markers.find((m) => m.name === 'Reprise');
    ok('marqueur de plage conservé (couleur, note, durée)', mk && mk.color === '#3b82f6' && mk.note === 'persiste' && close(mk.duration, 0.5));
    ok('données du module conservées (chutiers, étiquettes, composés, multicams, magnétisme)', d.bins.includes('Rushes') && d.mediaMeta[Object.keys(d.mediaMeta)[0]] && d.compounds.length === 1 && d.multicams.length >= 1 && d.snap.tol === 6);
    const c = ed.project.clips.find((x) => x.transform.keyframes.scale);
    ok('interpolation facilitée conservée', c && c.transform.keyframes.scale[0].i === 'ease' && c.transform.keyframes.scale.length > 2);
    ok('piste renommée conservée', ed.project.tracks[0].name === 'Principale');
    ok('qualité de lecture conservée', close(ed.previewScale, 0.5), ed.previewScale);
    for (let i = 0; i < 40 && ![...ed.pool.values()].some((e) => e.maOriginal); i++) await sleep(100);
    ok('proxys rechargés depuis l’OPFS', d.proxy.on && [...ed.pool.values()].filter((e) => e.maOriginal).length === 1);
    const n = ed.project.markers.length;
    document.querySelector('.vedit').focus();
    document.querySelector('.vedit').dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, altKey: true, bubbles: true }));
    ok('raccourci personnalisé conservé', ed.project.markers.length === n + 1);
    localStorage.removeItem('vedit.montage-avance.keys.v1');
  } catch (err) {
    ok('exception', false, err.stack || err.message || err);
  }
  return results;
}
