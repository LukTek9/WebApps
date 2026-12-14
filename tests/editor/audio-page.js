/** audio-page.js — Scénarios du module audio exécutés DANS la page (appelés par audio.mjs). Analyse des échantillons rendus hors ligne. */
const ED = '/js/tools/video/editor/';
const results = [];
const ok = (name, cond, info = '') => { results.push({ name, ok: !!cond, info: String(info) }); return !!cond; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const editor = () => document.querySelector('.vedit').editor;
const SR = 48000;

/** WAV 16 bits stéréo à partir d'une fonction (t, canal) → échantillon. */
function wav(dur, fn, name) {
  const n = Math.round(dur * SR), buf = new ArrayBuffer(44 + n * 4), v = new DataView(buf);
  const w = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 4, true); w(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 2, true);
  v.setUint32(24, SR, true); v.setUint32(28, SR * 4, true); v.setUint16(32, 4, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, n * 4, true);
  for (let i = 0; i < n; i++) for (let c = 0; c < 2; c++) v.setInt16(44 + i * 4 + c * 2, Math.max(-1, Math.min(1, fn(i / SR, c))) * 32767, true);
  return new File([buf], name, { type: 'audio/wav' });
}
const sine = (f, a) => (t) => a * Math.sin(2 * Math.PI * f * t);
let seed = 7; const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2147483648 - 1; };

const rms = (buf, t0, t1, ch = 0) => { const d = buf.getChannelData(ch); let s = 0; const a = Math.floor(t0 * SR), b = Math.min(d.length, Math.floor(t1 * SR)); for (let i = a; i < b; i++) s += d[i] * d[i]; return Math.sqrt(s / Math.max(1, b - a)); };
const peak = (buf, t0 = 0, t1 = 1e9) => { let m = 0; for (let c = 0; c < buf.numberOfChannels; c++) { const d = buf.getChannelData(c); for (let i = Math.floor(t0 * SR); i < Math.min(d.length, Math.floor(t1 * SR)); i++) m = Math.max(m, Math.abs(d[i])); } return m; };
const gz = (buf, f, t0, t1) => { const d = buf.getChannelData(0); let re = 0, im = 0; const a = Math.floor(t0 * SR), b = Math.floor(t1 * SR); for (let i = a; i < b; i++) { const p = (2 * Math.PI * f * i) / SR; re += d[i] * Math.cos(p); im += d[i] * Math.sin(p); } return (2 * Math.hypot(re, im)) / (b - a); };
/** Goertzel moyenné sur des fenêtres de 10 ms (signaux à phase non continue : pitch par grains). */
const gzs = (buf, f, t0, t1) => { let s = 0, n = 0; for (let a = t0; a + 0.01 <= t1; a += 0.01, n++) s += gz(buf, f, a, a + 0.01); return s / n; };
const dB2 = (x) => 10 ** (x / 20);
const db = (x) => 20 * Math.log10(Math.max(x, 1e-9));

export async function run1() {
  results.length = 0;
  const ed = editor();
  try {
    const { renderMix } = await import(`${ED}engine/audio.js`);
    const { measureBuffer } = await import(`${ED}modules/audio/measure.js`);
    const { normalizeProject } = await import(`${ED}core/project.js`);
    const track = (n) => ed.project.tracks.filter((t) => t.kind === 'audio')[n];
    const mk = async (file, at = 0, tr = 0) => { const [id] = await ed.importFiles([file]); const ids = ed.addMediaToTimeline(id, at, { audioTrack: track(tr).id }); return ed.project.clips.find((c) => c.id === ids[0]); };
    const reset = () => ed.newProject();
    const sel = (c) => ed.select([c.id], 'set', { linked: false });
    const cur = (c) => ed.project.clips.find((x) => x.id === c.id);
    const render = (to) => renderMix(ed.project, ed.pool, ed.registry, 0, to ?? Math.max(0.2, ed.duration));
    const addFx = (c, type, params = {}) => { sel(c); ed.exec('core.apply-effect', { kind: 'audioEffect', type }); ed.mutate('réglage', (p) => Object.assign(p.clips.find((x) => x.id === c.id).audioEffects.find((f) => f.type === type).params, params)); };

    const ids = ['gain', 'eq', 'compressor', 'limiter', 'gate', 'deesser', 'reverb', 'delay', 'chorus', 'flanger', 'distortion', 'pitch', 'denoise'];
    ok('13 effets audio enregistrés, voie de mixage retirée', !ed.registry.audioEffects.has('audio.strip') && ids.every((i) => ed.registry.audioEffects.has(`audio.${i}`)));
    ok('panneau Audio présent', ed.registry.panels.has('audio.panel') && !!document.querySelector('.audio-mx'));

    /* --- Chaque effet : s'applique, annuler / refaire, sauvegarde (sérialisation) --- */
    await reset();
    const base = await mk(wav(1, sine(440, 0.3), 'base.wav'));
    for (const id of ids) {
      sel(base); ed.exec('core.apply-effect', { kind: 'audioEffect', type: `audio.${id}` });
      const n1 = cur(base).audioEffects.length;
      ed.exec('core.undo'); const n0 = cur(base).audioEffects.length;
      ed.exec('core.redo'); const n2 = cur(base).audioEffects.length;
      const back = normalizeProject(JSON.parse(JSON.stringify(ed.project))).clips.find((c) => c.id === base.id).audioEffects.at(-1);
      const r = await render(1.2); const finite = r.getChannelData(0).every(Number.isFinite);
      ok(`effet ${id} : appliqué, annuler/refaire, sauvegarde, rendu fini`, n1 === 1 && n0 === 0 && n2 === 1 && back.type === `audio.${id}` && finite, `${n1}/${n0}/${n2}`);
      ed.mutate('nettoyage', (p) => { p.clips.find((c) => c.id === base.id).audioEffects = []; });
    }

    /* --- Gain / phase --- */
    await reset();
    let c = await mk(wav(1, sine(440, 0.25), 'g.wav'));
    const r0 = rms(await render(), 0.1, 0.9);
    addFx(c, 'audio.gain', { gain: 6 });
    const r6 = rms(await render(), 0.1, 0.9);
    ok('gain +6 dB (rendu ×2)', Math.abs(r6 / r0 - 2) < 0.05, `${(r6 / r0).toFixed(3)}`);
    ed.exec('core.undo'); ed.exec('core.undo');
    ok('gain annulé : retour au niveau d’origine', Math.abs(rms(await render(), 0.1, 0.9) / r0 - 1) < 0.01);
    await reset();
    c = await mk(wav(1, sine(440, 0.25), 'p1.wav'), 0, 0); const c2 = await mk(wav(1, sine(440, 0.25), 'p2.wav'), 0, 1);
    addFx(c2, 'audio.gain', { gain: 0, invert: true });
    ok('inversion de phase (somme de deux copies = silence)', rms(await render(), 0.1, 0.9) < 0.002);

    /* --- Égaliseur --- */
    await reset();
    c = await mk(wav(1.5, (t) => 0.2 * Math.sin(2 * Math.PI * 100 * t) + 0.2 * Math.sin(2 * Math.PI * 4000 * t), 'eq.wav'));
    const e0 = await render();
    addFx(c, 'audio.eq', { hp: 1000 });
    const e1 = await render();
    ok('passe-haut 1 kHz : 100 Hz coupé (> 12 dB), 4 kHz conservé', db(gz(e0, 100, 0.2, 1.2)) - db(gz(e1, 100, 0.2, 1.2)) > 12 && Math.abs(db(gz(e1, 4000, 0.2, 1.2)) - db(gz(e0, 4000, 0.2, 1.2))) < 1);
    ed.mutate('x', (p) => Object.assign(p.clips[0].audioEffects[0].params, { hp: 20, lp: 1000 }));
    const e2 = await render();
    ok('passe-bas 1 kHz : 4 kHz coupé (> 12 dB), 100 Hz conservé', db(gz(e0, 4000, 0.2, 1.2)) - db(gz(e2, 4000, 0.2, 1.2)) > 12 && Math.abs(db(gz(e2, 100, 0.2, 1.2)) - db(gz(e0, 100, 0.2, 1.2))) < 1);
    ed.mutate('x', (p) => Object.assign(p.clips[0].audioEffects[0].params, { lp: 20000, midFreq: 4000, midGain: 12, midQ: 1 }));
    const e3 = await render();
    ok('bande paramétrique +12 dB à 4 kHz', Math.abs(db(gz(e3, 4000, 0.2, 1.2)) - db(gz(e0, 4000, 0.2, 1.2)) - 12) < 1.5);

    /* --- Dynamique --- */
    await reset();
    c = await mk(wav(1.5, sine(1000, 0.8), 'dyn.wav'));
    const d0 = rms(await render(), 0.5, 1.4);
    addFx(c, 'audio.compressor', { threshold: -30, ratio: 8, makeup: 0, attack: 1 });
    const d1 = rms(await render(), 0.5, 1.4);
    ok('compresseur : niveau réduit (> 3 dB)', db(d0) - db(d1) > 3, `${(db(d0) - db(d1)).toFixed(1)} dB`);
    await reset();
    c = await mk(wav(1.5, sine(1000, 0.8), 'lim.wav'));
    addFx(c, 'audio.limiter', { ceiling: -6 });
    const pk = peak(await render(), 0.3, 1.4);
    ok('limiteur : crête ≤ −6 dBFS', pk <= 0.5013 && pk > 0.3, `${pk.toFixed(3)}`);
    await reset();
    c = await mk(wav(2, (t) => (t < 1 ? 0.005 * Math.sin(2 * Math.PI * 500 * t) : 0.5 * Math.sin(2 * Math.PI * 500 * t)), 'gate.wav'));
    addFx(c, 'audio.gate', { threshold: -30, floor: -60 });
    const gt = await render();
    ok('porte de bruit : faible signal coupé (> 20 dB), fort signal passe', db(0.005 / Math.SQRT2) - db(rms(gt, 0.3, 0.9)) > 20 && Math.abs(db(rms(gt, 1.3, 1.9)) - db(0.5 / Math.SQRT2)) < 1.5);
    await reset();
    c = await mk(wav(1.5, (t) => 0.3 * Math.sin(2 * Math.PI * 8000 * t) + 0.3 * Math.sin(2 * Math.PI * 200 * t), 'ess.wav'));
    const s0 = await render();
    addFx(c, 'audio.deesser', { freq: 5000, threshold: -30, reduction: 12 });
    const s1 = await render();
    ok('de-esser : 8 kHz réduit (> 3 dB), 200 Hz conservé', db(gz(s0, 8000, 0.3, 1.3)) - db(gz(s1, 8000, 0.3, 1.3)) > 3 && Math.abs(db(gz(s1, 200, 0.3, 1.3)) - db(gz(s0, 200, 0.3, 1.3))) < 1.5);

    /* --- Espace et modulation --- */
    await reset();
    c = await mk(wav(0.3, sine(500, 0.5), 'burst.wav'));
    ok('sans réverb : silence après la fin du clip', rms(await render(2), 0.6, 1.5) < 1e-4);
    addFx(c, 'audio.reverb', { decay: 1.5, mix: 0.5 });
    ok('réverbération : queue audible après la fin du clip', rms(await render(2), 0.5, 1.2) > 0.003);
    ed.exec('core.undo'); ed.exec('core.undo');
    addFx(c, 'audio.delay', { time: 400, feedback: 0.5, mix: 0.5 });
    const dl = await render(2);
    ok('délai : écho à +400 ms', rms(dl, 0.45, 0.65) > 0.02 && rms(dl, 1.3, 1.6) < rms(dl, 0.45, 0.65));
    ed.exec('core.undo'); ed.exec('core.undo');
    c = cur(c);
    const dry = await render(1);
    for (const fx of ['chorus', 'flanger']) {
      addFx(c, `audio.${fx}`, { mix: 0.6 }); // ≠ défaut : sinon pas d'entrée d'historique
      const w = await render(1);
      let diff = 0; const a = dry.getChannelData(0), b = w.getChannelData(0); for (let i = 4800; i < 38400; i++) diff += (a[i] - b[i]) ** 2;
      ok(`${fx} : rendu modifié et fini`, Math.sqrt(diff / 33600) > 0.02 && b.every(Number.isFinite), Math.sqrt(diff / 33600).toFixed(3));
      ed.exec('core.undo'); ed.exec('core.undo');
    }
    await reset();
    c = await mk(wav(1, sine(440, 0.3), 'dist.wav'));
    const h0 = gz(await render(), 1320, 0.1, 0.9);
    addFx(c, 'audio.distortion', { drive: 0.8, mix: 1, level: -6 });
    const dr = await render();
    ok('distorsion : 3ᵉ harmonique créée', db(gz(dr, 1320, 0.1, 0.9)) - db(h0) > 20, `${(db(gz(dr, 1320, 0.1, 0.9)) - db(h0)).toFixed(0)} dB`);

    /* --- Hauteur, étirement --- */
    await reset();
    c = await mk(wav(1.5, sine(440, 0.4), 'pitch.wav'));
    addFx(c, 'audio.pitch', { semitones: 12 });
    const pt = await render();
    ok('pitch +12 : 440 Hz → 880 Hz', gzs(pt, 880, 0.4, 1.2) > 4 * gzs(pt, 440, 0.4, 1.2) && gzs(pt, 880, 0.4, 1.2) > 0.1, `${gzs(pt, 880, 0.4, 1.2).toFixed(2)} / ${gzs(pt, 440, 0.4, 1.2).toFixed(2)}`);
    await reset();
    c = await mk(wav(2, sine(440, 0.4), 'speed.wav'));
    ed.mutate('vitesse', (p) => { p.clips[0].speed = 2; });
    const sp = await render();
    ok('vitesse ×2 : hauteur montée à 880 Hz (état de départ)', gz(sp, 880, 0.2, 0.8) > 4 * gz(sp, 440, 0.2, 0.8));
    sel(cur(c)); ed.exec('audio.keep-pitch');
    const kp = await render();
    ok('conserver la hauteur (étirement temporel) : 440 Hz retrouvé à vitesse ×2', gzs(kp, 440, 0.3, 0.9) > 3 * gzs(kp, 880, 0.3, 0.9) && Math.abs(cur(c).audioEffects[0].params.semitones + 12) < 0.01);

    /* --- Réduction de bruit --- */
    await reset();
    c = await mk(wav(4, (t, ch) => 0.08 * rnd() + (t > 2 ? 0.3 * Math.sin(2 * Math.PI * 1000 * t) : 0), 'noise.wav'));
    const n0 = await render();
    addFx(c, 'audio.denoise', { reduction: 24, sensitivity: 1.8 });
    const n1 = await render();
    ok('réduction de bruit : bruit seul réduit (> 6 dB)', db(rms(n0, 1.2, 1.9)) - db(rms(n1, 1.2, 1.9)) > 6, `${(db(rms(n0, 1.2, 1.9)) - db(rms(n1, 1.2, 1.9))).toFixed(1)} dB`);
    ok('réduction de bruit : tonalité 1 kHz conservée (< 3 dB de perte)', db(gz(n0, 1000, 2.5, 3.8)) - db(gz(n1, 1000, 2.5, 3.8)) < 3, `${(db(gz(n0, 1000, 2.5, 3.8)) - db(gz(n1, 1000, 2.5, 3.8))).toFixed(1)} dB`);

    /* --- Fondus --- */
    await reset();
    c = await mk(wav(2, sine(440, 0.5), 'fade.wav'));
    sel(c); ed.exec('audio.fade-in', { d: 0.5 }); ed.exec('audio.fade-out', { d: 0.5 });
    const fr = await render();
    ok('fondu d’entrée / sortie : début et fin proches de zéro, milieu plein', rms(fr, 0, 0.03) < 0.05 && rms(fr, 1.97, 2) < 0.05 && rms(fr, 0.8, 1.2) > 0.3 && rms(fr, 0.2, 0.3) < rms(fr, 0.4, 0.5), `${rms(fr, 0, 0.03).toFixed(3)} ${rms(fr, 1.97, 2).toFixed(3)} ${rms(fr, 0.8, 1.2).toFixed(3)}`);
    ed.exec('core.undo'); ed.exec('core.undo');
    ok('fondus annulés', rms(await render(), 0, 0.03) > 0.3);
    ed.exec('core.redo'); ed.exec('core.redo');
    ok('fondus rétablis', rms(await render(), 0, 0.03) < 0.05);
    await reset();
    c = await mk(wav(1, sine(440, 0.5), 'cf1.wav'), 0, 0); const cB = await mk(wav(1, sine(880, 0.5), 'cf2.wav'), 0.6, 1);
    ed.select([c.id, cB.id], 'set', { linked: false }); ed.exec('audio.crossfade', { d: 0.4 });
    const cf = await render();
    ok('fondu enchaîné : A sort, B entre sur le chevauchement', gz(cf, 440, 0.58, 0.62) > 0.1 && Math.abs(gz(cf, 440, 0.6, 1.0) + gz(cf, 880, 0.6, 1.0) - 0.5) < 0.2 && gz(cf, 880, 1.2, 1.55) > 0.4 && rms(cf, 0.05, 0.1) > 0.2);

    /* --- Normalisation --- */
    await reset();
    c = await mk(wav(1, sine(440, 0.1), 'norm.wav'));
    sel(c); ed.exec('audio.normalize', { target: -1 });
    const nm = peak(await render());
    ok('normalisation à −1 dBFS', Math.abs(db(nm) + 1) < 0.3, `${db(nm).toFixed(2)} dBFS`);
    ed.exec('core.undo');
    ok('normalisation annulée', peak(await render()) < 0.11);

    /* --- Silences --- */
    await reset();
    c = await mk(wav(2, (t) => (t < 0.5 || t >= 1.5 ? 0.4 * Math.sin(2 * Math.PI * 300 * t) : 0), 'sil.wav'));
    sel(c);
    const found = ed.exec('audio.detect-silences', { threshold: -40, min: 0.4 });
    ok('détection de silences : 1 plage de ≈ 1 s', found.length === 1 && Math.abs(found[0].a - 0.5) < 0.05 && Math.abs(found[0].b - 1.5) < 0.05, JSON.stringify(found));
    ed.exec('audio.cut-silences', { threshold: -40, min: 0.4, pad: 0.05 });
    const cl = ed.project.clips.filter((x) => x.trackId === track(0).id).sort((a, b) => a.start - b.start);
    ok('coupe des silences : 2 clips jointifs, durée ≈ 1,1 s', cl.length === 2 && Math.abs(ed.duration - 1.1) < 0.05 && Math.abs(cl[1].start - (cl[0].start + (cl[0].out - cl[0].in))) < 0.02, `${cl.length} clips, ${ed.duration.toFixed(2)} s`);
    const sc = await render();
    ok('rendu après coupe : plus de long silence', rms(sc, 0.1, 0.4) > 0.2 && rms(sc, 0.7, 1.0) > 0.2);
    ed.exec('core.undo');
    ok('coupe des silences annulée', ed.project.clips.length === 1 && Math.abs(ed.duration - 2) < 0.01);

    /* --- Synchronisation --- */
    await reset();
    c = await mk(wav(1, sine(440, 0.4), 'sync.wav'));
    sel(c); ed.exec('audio.sync', { ms: 250 });
    const sy = await render(1.5);
    ok('synchronisation +250 ms : début du son décalé', cur(c).start === 0.25 && rms(sy, 0.05, 0.2) < 0.001 && rms(sy, 0.3, 0.5) > 0.2);
    ed.exec('core.undo');
    ok('synchronisation annulée', cur(c).start === 0);

    /* --- Table de mixage : mixage par piste du moteur --- */
    await reset();
    c = await mk(wav(1, sine(440, 0.4), 'mixA.wav'), 0, 0); const cb = await mk(wav(1, sine(440, 0.4), 'mixB.wav'), 0, 1);
    const ref = rms(await render(), 0.2, 0.8);
    const strip = (id, sel1) => document.querySelector(`.audio-strip[data-track="${id}"] ${sel1}`);
    const setRange = (input, v) => { input.value = v; input.dispatchEvent(new Event('input', { bubbles: true })); input.dispatchEvent(new Event('change', { bubbles: true })); };
    setRange(strip(track(0).id, '.audio-strip__fader'), -6);
    ok('mixage : fader A1 −6 dB → volume de la piste (aucun effet copié sur les clips)', Math.abs(track(0).mix.params.volume - 0.501) < 0.001 && !cur(c).audioEffects.length && !cur(cb).audioEffects.length);
    const m1 = rms(await render(), 0.2, 0.8);
    ok('mixage : rendu A1 −6 dB (A2 inchangée)', Math.abs(m1 / ref - (1 + 0.501) / 2) < 0.03, `${(m1 / ref).toFixed(3)}`);
    const late = await mk(wav(1, sine(440, 0.4), 'mixC.wav'), 1.5, 0);
    const lr = await render(2.6);
    ok('mixage : clip ajouté après sur A1 mixé à −6 dB sans autre action', !cur(late).audioEffects.length && Math.abs(rms(lr, 1.7, 2.3) / (ref / 2) - 0.501) < 0.02, `${(rms(lr, 1.7, 2.3) / (ref / 2)).toFixed(3)}`);
    while (ed.history.canUndo && ed.history.undoLabel !== `Fader ${track(0).name}`) ed.exec('core.undo');
    ed.exec('core.undo');
    ok('mixage : fader annulé', Math.abs(rms(await render(), 0.2, 0.8) / ref - 1) < 0.01 && strip(track(0).id, '.audio-strip__fader').value === '0');
    ed.exec('core.redo');
    strip(track(0).id, '.audio-btn[title^="Solo"]').click();
    ok('mixage : solo A1 → A2 silencieuse', track(0).solo === true && Math.abs(rms(await render(), 0.2, 0.8) / ref - 0.5 * 0.501) < 0.03);
    strip(track(0).id, '.audio-btn[title^="Solo"]').click();
    strip(track(1).id, '.audio-btn[title^="Muet"]').click();
    ok('mixage : muet A2 (même état que le bouton de la timeline)', track(1).muted === true && Math.abs(rms(await render(), 0.2, 0.8) / ref - 0.5 * 0.501) < 0.03);
    strip(track(1).id, '.audio-btn[title^="Muet"]').click();
    setRange(strip(track(1).id, 'input[aria-label^="Panoramique"]'), -1);
    const pn = await render();
    ok('mixage : pan A2 tout à gauche (canal droit réduit)', rms(pn, 0.2, 0.8, 1) < rms(pn, 0.2, 0.8, 0) * 0.8);
    setRange(strip(track(0).id, 'select'), 'bus1');
    setRange(document.querySelector('.audio-strip[data-bus="bus1"] .audio-strip__fader'), -60);
    const bs = await render();
    ok('mixage : sous-groupe Bus 1 coupé → A1 muette', track(0).bus === 'bus1' && ed.project.mix.buses.some((b) => b.id === 'bus1') && rms(bs, 0.2, 0.8, 1) < 1e-4 && Math.abs(rms(bs, 0.2, 0.8, 0) / rms(pn, 0.2, 0.8, 0) - 0.8 / (0.8 + 0.2005)) < 0.03, `${rms(bs, 0.2, 0.8, 1).toExponential(1)}`);
    setRange(document.querySelector('.audio-strip[data-bus="bus1"] .audio-strip__fader'), 0);
    setRange(document.querySelector('.audio-strip[data-master] .audio-strip__fader'), -6);
    const ms = await render();
    ok('mixage : master −6 dB', Math.abs(rms(ms, 0.2, 0.8, 0) / rms(pn, 0.2, 0.8, 0) - 0.501) < 0.05, `${(rms(ms, 0.2, 0.8, 0) / rms(pn, 0.2, 0.8, 0)).toFixed(3)}`);

    /* --- Limiteur master (panneau → project.mix.limiter) --- */
    await reset();
    await mk(wav(1.5, sine(1000, 0.9), 'limA.wav'), 0, 0); await mk(wav(1.5, sine(1000, 0.9), 'limB.wav'), 0, 1);
    const lim0 = peak(await render(), 0.3, 1.4);
    document.querySelector('#audio-lim').click();
    setRange(document.querySelector('.audio-strip[data-master] input[aria-label="Plafond du limiteur"]'), -6);
    const lim1 = peak(await render(), 0.3, 1.4);
    // Limiteur du moteur = compresseur ratio 20 : 11 dB au-dessus du plafond → ≈ +0,55 dB de dépassement.
    ok('limiteur master : somme à 1,8 (+5 dBFS) ramenée à ≈ −6 dBFS (< −5 dBFS)', lim0 > 1.7 && ed.project.mix.limiter.enabled && ed.project.mix.limiter.threshold === -6 && lim1 < dB2(-5) && lim1 > 0.4, `${lim0.toFixed(2)} → ${lim1.toFixed(3)}`);

    /* --- Vumètres par piste (lecture en direct) --- */
    await reset();
    await mk(wav(3, sine(440, 0.5), 'vu.wav'), 0, 0);
    document.querySelector('.vd-zone--bottom [data-tab="audio.panel"]')?.click();
    ed.seek(0); ed.exec('core.play'); await sleep(600);
    const engineMeters = !!ed.audio.meter(track(0).id) && !!ed.audio.meter('master') && !ed.audio.meter(track(1).id);
    // Navigateur headless sans sortie son : l'horloge du contexte reste à 0, les analyseurs du moteur sont vides.
    // On remplace leur contenu par un sinus connu (crête 0,5 sur A1 et master) pour vérifier le branchement du panneau.
    const realMeter = ed.audio.meter.bind(ed.audio);
    ed.audio.meter = (id) => { const an = realMeter(id); return an && { fftSize: 2048, getFloatTimeDomainData: (d) => { for (let i = 0; i < d.length; i++) d[i] = 0.5 * Math.sin(i / 7); } }; };
    await sleep(400);
    const vuOf = (q) => Number(document.querySelector(`${q} .audio-vu`)?.dataset.peak);
    const vA1 = vuOf(`.audio-strip[data-track="${track(0).id}"]`), vA2 = vuOf(`.audio-strip[data-track="${track(1).id}"]`), vM = vuOf('.audio-strip[data-master]');
    delete ed.audio.meter;
    ed.exec('core.play'); await sleep(200);
    ok('vumètres : analyseurs du moteur par piste (A1, master ; pas A2 vide) → panneau A1 et master ≈ −6 dB, A2 −∞', engineMeters && Math.abs(vA1 + 6) < 0.5 && vA2 <= -59 && Math.abs(vM + 6) < 0.5, `A1 ${vA1} A2 ${vA2} master ${vM}`);

    /* --- Automation des effets (images clés) --- */
    await reset();
    c = await mk(wav(2, sine(440, 0.4), 'auto.wav'));
    addFx(c, 'audio.gain', { gain: 0 });
    ed.mutate('images clés', (p) => { p.clips[0].audioEffects[0].keyframes.gain = [{ t: 0, v: -20 }, { t: 1, v: -20 }, { t: 1.001, v: 0 }]; });
    const au = await render();
    ok('automation : gain −20 dB puis 0 dB (images clés)', Math.abs(db(rms(au, 1.2, 1.8)) - db(rms(au, 0.2, 0.8)) - 20) < 0.3, `${(db(rms(au, 1.2, 1.8)) - db(rms(au, 0.2, 0.8))).toFixed(2)} dB`);
    await reset();
    c = await mk(wav(2, sine(500, 0.005), 'autogate.wav'));
    addFx(c, 'audio.gate', { threshold: -30, floor: -60 });
    ed.mutate('images clés', (p) => { p.clips[0].audioEffects[0].keyframes.floor = [{ t: 0, v: -60 }, { t: 0.99, v: -60 }, { t: 1.01, v: 0 }]; });
    const ag = await render();
    ok('automation dans un AudioWorklet : atténuation de la porte −60 → 0 dB', db(rms(ag, 0.3, 0.9)) < db(0.005 / Math.SQRT2) - 30 && Math.abs(db(rms(ag, 1.3, 1.9)) - db(0.005 / Math.SQRT2)) < 1, `${db(rms(ag, 0.3, 0.9)).toFixed(1)} / ${db(rms(ag, 1.3, 1.9)).toFixed(1)} dB`);

    /* --- Latence déclarée compensée (réduction de bruit : 1023 échantillons, hauteur : 30 ms) --- */
    const onset = (b) => { const d = b.getChannelData(0); for (let i = 0; i < d.length; i++) if (Math.abs(d[i]) > 0.05) return i / SR; return -1; };
    // Hauteur à 0 demi-ton par images clés : worklet actif, retard fixe W/2 = 30 ms (mesurable).
    for (const [fx, params, kf] of [['denoise', { reduction: 3, sensitivity: 0.5 }], ['pitch', { semitones: 0.001 }, { semitones: [{ t: 0, v: 0 }, { t: 1, v: 0 }] }]]) {
      await reset();
      c = await mk(wav(1, (t) => (t >= 0.3 ? 0.5 * Math.sin(2 * Math.PI * 300 * t) : 0), 'lat.wav'));
      ed.mutate('décalage', (p) => { p.clips[0].start = 0.2; });
      const o0 = onset(await render(1.5));
      addFx(c, `audio.${fx}`, params);
      if (kf) ed.mutate('images clés', (p) => { p.clips[0].audioEffects[0].keyframes = kf; });
      const o1 = onset(await render(1.5));
      ok(`latence compensée : ${fx} (attaque alignée à ± 3 ms)`, o0 > 0.45 && Math.abs(o1 - o0) < 0.003, `${((o1 - o0) * 1000).toFixed(2)} ms`);
    }

    /* --- Projet de la version 1 du module : conversion vers le mixage par piste --- */
    await reset();
    c = await mk(wav(1, sine(440, 0.4), 'old.wav'), 0, 0);
    const old = JSON.parse(JSON.stringify(ed.project));
    old.ext.audio = { v: 1, tracks: { [track(0).id]: { gain: -6, pan: 0, bus: 1, solo: false } }, buses: [-6, 0], master: 0 };
    old.clips[0].audioEffects = [{ id: 'fx1', type: 'audio.strip', enabled: true, params: { gain: -6, pan: 0, bus: -6, master: 0, silent: false }, keyframes: {} }];
    await ed.open(old);
    const cv = await render();
    ok('conversion v1 : réglages passés sur la piste et Bus 1, effet de voie retiré, historique vide', Math.abs(track(0).mix.params.volume - 0.501) < 0.001 && track(0).bus === 'bus1' && Math.abs(ed.project.mix.buses[0].mix.params.volume - 0.501) < 0.001 && !ed.project.clips[0].audioEffects.length && !ed.project.ext.audio.legacy && !ed.history.canUndo && Math.abs(rms(cv, 0.2, 0.8) / (0.4 / Math.SQRT2) - 0.251) < 0.01, `${(rms(cv, 0.2, 0.8) / (0.4 / Math.SQRT2)).toFixed(3)}`);

    /* --- Mesure LUFS / true peak --- */
    await reset();
    await mk(wav(5, sine(1000, 10 ** (-23 / 20)), 'lufs.wav'));
    const ms2 = measureBuffer(await render());
    ok('LUFS : sinus 1 kHz −23 dBFS stéréo ≈ −23 LUFS', Math.abs(ms2.lufs + 23) < 0.5, `${ms2.lufs.toFixed(2)} LUFS`);
    ok('true peak ≈ −23 dBTP', Math.abs(ms2.truePeak + 23) < 0.4, `${ms2.truePeak.toFixed(2)} dBTP`);
    document.querySelector('.audio-tool .audio-btn:not([aria-pressed])') && [...document.querySelectorAll('.audio-tool button')].find((b) => b.textContent === 'Mesurer le mix').click();
    await sleep(2500);
    ok('panneau : mesure du mix affichée', /LUFS/.test(document.querySelector('.audio-meas').textContent) && Math.abs(Number(document.querySelector('.audio-meas').dataset.lufs) + 23) < 0.5, document.querySelector('.audio-meas').textContent);

    /* --- Export identique au direct --- */
    await reset();
    c = await mk(wav(1.5, sine(440, 0.3), 'exp.wav'));
    addFx(c, 'audio.gain', { gain: -6 }); sel(c); ed.exec('audio.fade-in', { d: 0.5 });
    const live = await render();
    const { exportTimeline } = await import(`${ED}export/exporter.js`);
    const out = await exportTimeline({ project: ed.project, pool: ed.pool, registry: ed.registry }, { format: 'wav' });
    const dec = await new OfflineAudioContext(2, 1, SR).decodeAudioData(await out.blob.arrayBuffer());
    ok('export WAV = mix en direct (effet + fondu)', Math.abs(db(rms(dec, 0.9, 1.4)) - db(rms(live, 0.9, 1.4))) < 0.3 && rms(dec, 0, 0.03) < 0.05, `${db(rms(dec, 0.9, 1.4)).toFixed(2)} / ${db(rms(live, 0.9, 1.4)).toFixed(2)} dB`);

    /* --- Voix off (micro factice du navigateur de test) --- */
    await reset();
    const nClips = ed.project.clips.length;
    ed.seek(0);
    await ed.exec('audio.record');
    await sleep(1200);
    await ed.exec('audio.record');
    await sleep(500);
    const newc = ed.project.clips.slice(nClips);
    ok('voix off : prise enregistrée et placée sur une piste audio', newc.length === 1 && ed.project.tracks.find((t) => t.id === newc[0].trackId).kind === 'audio' && newc[0].out - newc[0].in > 0.5, newc[0] && `${(newc[0].out - newc[0].in).toFixed(2)} s`);
    ed.exec('core.undo');

    /* --- Panneau (capture) --- */
    await reset();
    const a = await mk(wav(4, (t) => (t < 1.2 || t > 2.4 ? 0.5 * Math.sin(2 * Math.PI * 220 * t) * Math.abs(Math.sin(t * 6)) : 0), 'voix.wav'), 0, 0);
    await mk(wav(4, sine(110, 0.2), 'musique.wav'), 0, 1);
    sel(a); ed.exec('audio.fade-in', { d: 0.5 });
    setRange(document.querySelector('.audio-strip[data-master] .audio-strip__fader'), -3);
    addFx(a, 'audio.eq', { hp: 120 });
    await sleep(1500);
    sessionStorage.setItem('audio-mix', JSON.stringify({ id: ed.project.id, master: -3, clip: a.id }));
    document.querySelector('.vd-zone--bottom [data-tab="audio.panel"]')?.click();
    [...document.querySelectorAll('.audio-tool button')].find((b) => b.textContent === 'Mesurer le mix').click();
    await sleep(2500);
  } catch (err) {
    ok('exception', false, err.stack || err.message || err);
  }
  return results;
}

export async function run2() {
  results.length = 0;
  const ed = editor();
  try {
    const want = JSON.parse(sessionStorage.getItem('audio-mix') || '{}');
    const c = ed.project.clips.find((x) => x.id === want.clip);
    ok('reprise : mixage (master −3 dB) et effets conservés après rechargement', ed.project.id === want.id && Math.abs(ed.project.mix?.master?.params.volume - 0.708) < 0.001 && !c?.audioEffects.some((f) => f.type === 'audio.strip') && c.audioEffects.find((f) => f.type === 'audio.eq')?.params.hp === 120 && c.audio.keyframes.volume?.length === 2);
    ok('reprise : curseur master du panneau à −3 dB', document.querySelector('.audio-strip[data-master] .audio-strip__fader')?.value === '-3');
    ok('reprise : panneau Audio remonté', !!document.querySelector('.audio-mx'));
  } catch (err) { ok('exception', false, err.stack || err.message); }
  return results;
}
