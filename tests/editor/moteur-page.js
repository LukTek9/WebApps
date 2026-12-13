/**
 * moteur-page.js — Scénarios des extensions du moteur, exécutés DANS la page (appelés par moteur.mjs).
 * Module témoin « moteur-test » installé à la volée : il montre chaque nouvelle API sur un cas minimal.
 * Projet de test 320×180 à 30 i/s, sources générées (couleurs exactes) : comparaisons au pixel près.
 */
const ED = '/js/tools/video/editor/';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const editor = () => document.querySelector('.vedit').editor;
let results = [];
const ok = (name, cond, info = '') => { results.push({ name, ok: !!cond, info: String(info) }); return !!cond; };
const done = () => { const r = results; results = []; return r; };
const W = 320, H = 180, FPS = 30;

/* ---------- LUT de test ---------- */
const N = 33;
function lut(fn) {
  const d = new Float32Array(N * N * N * 3);
  for (let b = 0; b < N; b++) for (let g = 0; g < N; g++) for (let r = 0; r < N; r++) {
    const i = (r + g * N + b * N * N) * 3, o = fn(r / (N - 1), g / (N - 1), b / (N - 1));
    d[i] = o[0]; d[i + 1] = o[1]; d[i + 2] = o[2];
  }
  return { size: N, data: d };
}
const LUTS = { identite: lut((r, g, b) => [r, g, b]), inversion: lut((r, g, b) => [1 - r, 1 - g, 1 - b]) };

/** Module témoin : une déclaration par extension. */
const testModule = {
  id: 'moteur-test',
  name: 'Témoin du moteur',
  setup(api) {
    // Générateur : damier de 16×9 couleurs distinctes (cases de 20 px : centres de pixels sans mélange).
    api.generator({
      id: 'damier', name: 'Damier', params: [], draw(ctx, { width, height }) {
        const cw = width / 16, ch = height / 9;
        for (let j = 0; j < 9; j++) for (let i = 0; i < 16; i++) { ctx.fillStyle = `rgb(${i * 17},${j * 31},${(i * 7 + j * 13) % 256})`; ctx.fillRect(i * cw, j * ch, cw, ch); }
      },
    });
    // Générateur : aplat de couleur.
    api.generator({ id: 'aplat', name: 'Aplat', params: [{ key: 'color', label: 'Couleur', type: 'color', default: '#ff0000' }], draw(ctx, { params, width, height }) { ctx.fillStyle = params.color; ctx.fillRect(0, 0, width, height); } });
    // 1. Texture 3D : LUT 33³ en flottants, choisie par un paramètre.
    api.effect({
      id: 'lut', name: 'LUT de test',
      params: [{ key: 'table', label: 'Table', type: 'select', options: [{ value: 'identite', label: 'Identité' }, { value: 'inversion', label: 'Inversion' }], default: 'identite' }],
      textures: { lut: { type: '3d', get: ({ values }) => LUTS[values.table] } },
      shader: 'void main() { vec4 c = texture(u_src, v_uv); outColor = vec4(ve_lut3d(u_lut, c.rgb), c.a); }',
    });
    // 1 bis. Texture 2D statique 2×2 (haut : rouge | vert ; bas : bleu | blanc), sans filtrage.
    api.effect({
      id: 'tex2d', name: 'Texture 2D', params: [],
      textures: { motif: { type: '2d', width: 2, height: 2, filter: 'nearest', data: new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255]) } },
      shader: 'void main() { outColor = texture(u_motif, v_uv); }',
    });
    // 2. Images voisines : générateur dont le rouge = numéro d'image × 8, effet qui lit u_prev / u_next.
    api.generator({ id: 'cadence', name: 'Cadence', params: [], draw(ctx, { time, width, height }) { ctx.fillStyle = `rgb(${Math.round(time * 30) * 8},0,0)`; ctx.fillRect(0, 0, width, height); } });
    api.effect({ id: 'voisines', name: 'Voisines', params: [], frames: [-1, 1], shader: 'void main() { outColor = vec4(texture(u_prev, v_uv).r, texture(u_src, v_uv).r, texture(u_next, v_uv).r, 1.0); }' });
    api.effect({ id: 'voisines2', name: 'Voisines ±2', params: [], frames: [-2, 2], shader: 'void main() { outColor = vec4(texture(u_prev2, v_uv).r, texture(u_src, v_uv).r, texture(u_next2, v_uv).r, 1.0); }' });
    api.effect({ id: 'phase', name: 'Phase source', params: [], frames: { offsets: [-1, 1], unit: 'source' }, shader: 'void main() { outColor = vec4(texture(u_prev, v_uv).r, u_phase, texture(u_next, v_uv).b, 1.0); }' });
    // 3. Masques : effet à limiter, masque fourni par une texture de module (gauche visible, droite non).
    api.effect({ id: 'inverse', name: 'Inverser', params: [], shader: 'void main() { vec4 c = texture(u_src, v_uv); outColor = vec4(1.0 - c.rgb, c.a); }' });
    api.mask({ id: 'moitie', name: 'Moitié gauche (texture)', params: [], textures: { m: { type: '2d', width: 2, height: 1, filter: 'nearest', data: new Uint8Array([255, 0]) } }, glsl: 'float mask(vec2 uv) { return texture(u_m, uv).r; }' });
    // 4. Débordement : peint en vert ce qui est hors de l'image (bandes noires) ; u_content = image dans le cadre.
    api.effect({ id: 'bandes', name: 'Bandes', params: [], canvas: 'project', shader: 'void main() { bool inside = all(greaterThanEqual(v_uv, u_content.xy)) && all(lessThan(v_uv, u_content.zw)); outColor = inside ? texture(u_src, v_uv) : vec4(0.0, 1.0, 0.0, 1.0); }' });
    api.effect({ id: 'taille', name: 'Taille', params: [], shader: 'void main() { outColor = vec4(u_res.x / 1000.0, u_res.y / 1000.0, 0.0, 1.0); }' });
    // 8. Transition (fondu) pour le fondu enchaîné entre deux clips voisins.
    api.transition({ id: 'fondu', name: 'Fondu', duration: 1, glsl: 'vec4 transition(vec4 under, vec4 over, float p, vec2 uv) { return mix(under, over, p); }' });
  },
};

let installed = false;
async function setup() {
  const ed = editor();
  if (!installed) { ed.registry.install(testModule); installed = true; }
  await ed.newProject();
  ed.mutate('Réglages de test', (p) => { Object.assign(p.settings, { width: W, height: H, fps: FPS }); });
  return ed;
}

/** Rend t et lit tout le canvas (RGBA, lignes de bas en haut). */
async function frame(t) {
  const ed = editor();
  await ed.renderPreview(t);
  const gl = ed.compositor.gl, w = ed.compositor.width, h = ed.compositor.height, px = new Uint8Array(w * h * 4);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
  return { px, w, h };
}
const at = async (t, x, y) => { await editor().renderPreview(t); return editor().compositor.sample(x, y); };
const near = (px, rgb, tol = 2) => rgb.every((v, i) => Math.abs(px[i] - v) <= tol);
const addFx = (ed, clipId, type, params = {}, extra = {}) => ed.mutate('fx', (p) => {
  const c = p.clips.find((x) => x.id === clipId);
  const def = ed.registry.effects.get(type);
  c.effects.push({ id: `fx${Math.random().toString(36).slice(2, 8)}`, type, enabled: true, params: { ...Object.fromEntries(def.params.map((q) => [q.key, q.default])), ...params }, keyframes: {}, ...extra });
});
const clearFx = (ed, clipId) => ed.mutate('fx', (p) => { p.clips.find((x) => x.id === clipId).effects = []; });

/* ---------- 1. Textures ---------- */
export async function textures() {
  const ed = await setup();
  const id = ed.addGenerator('moteur-test.damier', 0);
  const gl = ed.compositor.gl, dbg = gl.getExtension('WEBGL_debug_renderer_info');
  const renderer = dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
  ok('processeur graphique (ANGLE Direct3D sous Windows)', !/Windows/.test(navigator.userAgent) || /Direct3D|D3D/i.test(renderer), renderer);
  const base = await frame(1);
  let errs = 0;
  try {
    addFx(ed, id, 'moteur-test.lut', { table: 'identite' });
    const a = await frame(1);
    let diff = 0;
    for (let i = 0; i < a.px.length; i++) if (a.px[i] !== base.px[i]) diff++;
    ok('LUT 3D 33³ identité : image identique au pixel près', diff === 0, `${diff} valeurs différentes sur ${a.px.length}`);
    ed.mutate('table', (p) => { p.clips.find((x) => x.id === id).effects[0].params.table = 'inversion'; });
    const b = await frame(1);
    diff = 0;
    for (let i = 0; i < b.px.length; i += 4) for (let k = 0; k < 3; k++) if (b.px[i + k] !== 255 - base.px[i + k]) diff++;
    ok('LUT 3D 33³ inversion : 255 − valeur, exact', diff === 0, `${diff} valeurs différentes`);
  } catch (err) { errs++; ok('LUT 3D 33³ : compilation et rendu', false, err.message); }
  const glErr = gl.getError();
  ok('LUT 3D 33³ : aucun « Shader invalide », aucune erreur GL', errs === 0 && glErr === gl.NO_ERROR && !gl.isContextLost(), glErr ? `erreur GL 0x${glErr.toString(16)}` : '');
  // Vérification de compilation directe (même chemin que le module couleur).
  const fs = ed.compositor.effectShader(ed.registry.effects.get('moteur-test.lut'), 0);
  ok('en-tête : sampler3D + ve_lut3d déclarés pour un effet à texture 3D', /highp sampler3D u_lut;/.test(fs) && /ve_lut3d/.test(fs));
  ok('en-tête inchangé pour un effet sans texture', !/sampler3D|ve_lut3d/.test(ed.compositor.effectShader({ shader: 'void main(){}' }, 0)));
  clearFx(ed, id);
  addFx(ed, id, 'moteur-test.tex2d');
  const tl = await at(1, 0.25, 0.25), tr = await at(1, 0.75, 0.25), bl = await at(1, 0.25, 0.75), br = await at(1, 0.75, 0.75);
  ok('texture 2D (données, première ligne = haut) : 4 coins exacts', near(tl, [255, 0, 0]) && near(tr, [0, 255, 0]) && near(bl, [0, 0, 255]) && near(br, [255, 255, 255]), `${tl} | ${tr} | ${bl} | ${br}`);
  return done();
}

/** Vidéo MP4 2 s 160×90 à 30 i/s : rouge (images 0 à 29) puis bleu (30 à 59), image clé toutes les 15. */
async function makeMp4() {
  const { Mp4Muxer } = await import(`${ED}export/mux-mp4.js`);
  const w = 160, h = 90;
  const mux = new Mp4Muxer({ video: { width: w, height: h } });
  const cv = new OffscreenCanvas(w, h), g = cv.getContext('2d');
  let fail = null;
  const enc = new VideoEncoder({ output: (c, m) => mux.addVideoChunk(c, m), error: (e) => { fail = e; } });
  enc.configure({ codec: 'avc1.42001f', width: w, height: h, bitrate: 2e6, framerate: FPS, avc: { format: 'avc' } });
  for (let i = 0; i < 60; i++) {
    g.fillStyle = i < 30 ? 'rgb(220,30,30)' : 'rgb(30,30,220)';
    g.fillRect(0, 0, w, h);
    const f = new VideoFrame(cv, { timestamp: Math.round((i * 1e6) / FPS), duration: Math.round(1e6 / FPS) });
    enc.encode(f, { keyFrame: i % 15 === 0 });
    f.close();
  }
  await enc.flush();
  if (fail) throw fail;
  return new File([mux.finalize()], 'moteur-rouge-bleu.mp4', { type: 'video/mp4' });
}

/* ---------- 2. Images voisines ---------- */
export async function voisines() {
  const ed = await setup();
  const id = ed.addGenerator('moteur-test.cadence', 0);
  addFx(ed, id, 'moteur-test.voisines');
  let px = await at(10 / FPS, 0.5, 0.5);
  ok('u_prev / u_src / u_next = images 9, 10, 11 (générateur)', near(px, [72, 80, 88], 1), px);
  px = await at(0, 0.5, 0.5);
  ok('au début du clip, u_prev = première image (bornée au clip)', near(px, [0, 0, 8], 1), px);
  clearFx(ed, id); addFx(ed, id, 'moteur-test.voisines2');
  px = await at(10 / FPS, 0.5, 0.5);
  ok('décalages ±2 (u_prev2, u_next2)', near(px, [64, 80, 96], 1), px);
  // Vidéo décodée : l'image voisine vient du décodeur (rouge jusqu'à l'image 29, bleu ensuite).
  const [mid] = await ed.importFiles([await makeMp4()]);
  ed.mutate('nettoyer', (p) => { p.clips = []; });
  const [vid] = ed.addMediaToTimeline(mid, 0);
  addFx(ed, vid, 'moteur-test.voisines');
  px = await at(30 / FPS, 0.5, 0.5);
  ok('vidéo : à l’image 30 (bleue), u_prev = image 29 rouge', px[0] > 150 && px[1] < 80 && px[2] < 80, px);
  px = await at(29 / FPS, 0.5, 0.5);
  ok('vidéo : à l’image 29 (rouge), u_next = image 30 bleue', px[0] > 150 && px[1] > 150 && px[2] < 80, px);
  // Unité « source » au ralenti ×0,5 : à mi-chemin entre deux images source, u_phase ≈ 0,5.
  clearFx(ed, vid);
  ed.mutate('ralenti', (p) => { const c = p.clips.find((x) => x.id === vid); c.speed = 0.5; c.out = 1.5; });
  addFx(ed, vid, 'moteur-test.phase');
  px = await at((2 * 29.5) / FPS, 0.5, 0.5);
  ok('unité source : u_phase ≈ 0,5 entre les images 29 et 30 ; u_prev rouge, u_next bleu', Math.abs(px[1] - 128) <= 10 && px[0] > 80 && px[2] > 80, px);
  // Lecture : 40 images d'affilée avec u_prev/u_next restent cohérentes (tampon du décodeur suffisant).
  clearFx(ed, vid);
  ed.mutate('vitesse', (p) => { const c = p.clips.find((x) => x.id === vid); c.speed = 1; c.out = 2; });
  addFx(ed, vid, 'moteur-test.voisines');
  const t0 = performance.now();
  let bad = 0;
  for (let i = 1; i < 59; i++) { const q = await at(i / FPS, 0.5, 0.5); const exp = [i - 1 < 30, i < 30, i + 1 < 30]; if (q.slice(0, 3).some((v, k) => (v > 128) !== exp[k])) bad++; }
  ok('lecture image par image : 58 images avec voisines cohérentes', bad === 0, `${bad} incohérentes, ${((performance.now() - t0) / 58).toFixed(1)} ms/image (indicatif)`);
  return done();
}

/* ---------- 3. Masques ---------- */
export async function masques() {
  const ed = await setup();
  ok('masques du cœur déclarés (rectangle, ellipse)', ed.registry.masks.has('core.rect') && ed.registry.masks.has('core.ellipse'));
  const id = ed.addGenerator('moteur-test.aplat', 0);
  const setMasks = (list) => ed.mutate('masques', (p) => { p.clips.find((x) => x.id === id).masks = list; });
  setMasks([{ id: 'm1', type: 'core.rect', enabled: true, params: { cx: 0.25, cy: 0.5, w: 0.5, h: 1.2, feather: 0 }, keyframes: {} }]);
  let l = await at(1, 0.2, 0.5), r = await at(1, 0.8, 0.5);
  ok('masque de clip (rectangle gauche) : gauche visible, droite = fond', near(l, [255, 0, 0]) && near(r, [0, 0, 0]), `${l} | ${r}`);
  setMasks([{ id: 'm1', type: 'core.rect', enabled: true, invert: true, params: { cx: 0.25, cy: 0.5, w: 0.5, h: 1.2, feather: 0 }, keyframes: {} }]);
  l = await at(1, 0.2, 0.5); r = await at(1, 0.8, 0.5);
  ok('masque inversé', near(l, [0, 0, 0]) && near(r, [255, 0, 0]), `${l} | ${r}`);
  setMasks([
    { id: 'm1', type: 'core.rect', enabled: true, params: { cx: 0.5, cy: 0.5, w: 1.2, h: 1.2, feather: 0 }, keyframes: {} },
    { id: 'm2', type: 'core.ellipse', enabled: true, mode: 'subtract', params: { cx: 0.5, cy: 0.5, w: 0.4, h: 0.4, feather: 0 }, keyframes: {} },
  ]);
  const c = await at(1, 0.5, 0.5); r = await at(1, 0.9, 0.5);
  ok('combinaison : rectangle − ellipse (trou au centre)', near(c, [0, 0, 0]) && near(r, [255, 0, 0]), `${c} | ${r}`);
  setMasks([{ id: 'm1', type: 'core.rect', enabled: true, params: { cx: 0.25, cy: 0.5, w: 0.5, h: 1.2, feather: 0 }, keyframes: { cx: [{ t: 0, v: 0.25 }, { t: 2, v: 0.75 }] } }]);
  l = await at(2, 0.2, 0.5); r = await at(2, 0.8, 0.5);
  ok('masque animé (images clés) : à 2 s le rectangle est à droite', near(l, [0, 0, 0]) && near(r, [255, 0, 0]), `${l} | ${r}`);
  setMasks([{ id: 'm1', type: 'moteur-test.moitie', enabled: true, params: {}, keyframes: {} }]);
  l = await at(1, 0.2, 0.5); r = await at(1, 0.8, 0.5);
  ok('masque fourni par une texture de module (par image possible via get)', near(l, [255, 0, 0]) && near(r, [0, 0, 0]), `${l} | ${r}`);
  setMasks([]);
  // Masque limité à un effet : inversion seulement dans la moitié gauche ; la droite garde la couleur d'origine.
  addFx(ed, id, 'moteur-test.inverse', {}, { masks: [{ id: 'fm', type: 'core.rect', enabled: true, params: { cx: 0.25, cy: 0.5, w: 0.5, h: 1.2, feather: 0 }, keyframes: {} }] });
  l = await at(1, 0.2, 0.5); r = await at(1, 0.8, 0.5);
  ok('masque d’effet : effet appliqué dans le masque seulement', near(l, [0, 255, 255]) && near(r, [255, 0, 0]), `${l} | ${r}`);
  return done();
}

/* ---------- 4. Débordement ---------- */
export async function debordement() {
  const ed = await setup();
  const cv = new OffscreenCanvas(240, 180); // 4:3 dans un projet 16:9 : bandes de 40 px à gauche et à droite
  const g = cv.getContext('2d'); g.fillStyle = 'rgb(200,100,50)'; g.fillRect(0, 0, 240, 180);
  const [mid] = await ed.importFiles([new File([await cv.convertToBlob({ type: 'image/png' })], 'quatre-tiers.png', { type: 'image/png' })]);
  const [id] = ed.addMediaToTimeline(mid, 0);
  let bar = await at(1, 0.05, 0.5);
  ok('sans débordement : bande noire', near(bar, [0, 0, 0]), bar);
  addFx(ed, id, 'moteur-test.bandes');
  bar = await at(1, 0.05, 0.5);
  const mid2 = await at(1, 0.5, 0.5);
  ok('effet canvas: project : dessine dans la bande noire', near(bar, [0, 255, 0]) && near(mid2, [200, 100, 50]), `${bar} | ${mid2}`);
  addFx(ed, id, 'moteur-test.taille');
  const sz = await at(1, 0.5, 0.5);
  ok('effet suivant : calque à la taille du projet (u_res 320×180)', near(sz, [82, 46, 0], 2), sz);
  ed.mutate('échelle', (p) => { p.clips.find((x) => x.id === id).transform.params.scale = 0.5; });
  ed.mutate('retirer taille', (p) => { p.clips.find((x) => x.id === id).effects.pop(); });
  const edge = await at(1, 0.28, 0.5), out = await at(1, 0.2, 0.5);
  ok('transformation du cœur appliquée au calque étendu (échelle ½ : bande verte réduite autour de l’image)', near(edge, [0, 255, 0]) && near(out, [0, 0, 0]), `${edge} | ${out}`);
  return done();
}

/* ---------- 8. Transition entre clips voisins ---------- */
export async function transitions() {
  const ed = await setup();
  const a = ed.addGenerator('moteur-test.aplat', 0);
  const b = ed.addGenerator('moteur-test.aplat', 2);
  const track = ed.project.clips.find((c) => c.id === a).trackId;
  ed.mutate('voisins', (p) => {
    const cb = p.clips.find((x) => x.id === b);
    cb.trackId = track; cb.start = 2; cb.generator.params.color = '#0000ff';
    p.clips.find((x) => x.id === a).out = 2;
    cb.transitions.in = { type: 'moteur-test.fondu', duration: 1, params: {}, cross: true };
  });
  const s = async (t) => (await at(t, 0.5, 0.5)).slice(0, 3);
  let px = await s(2);
  ok('à la coupe : moitié A, moitié B (fondu centré)', near(px, [128, 0, 128], 3), px);
  px = await s(1.6);
  ok('avant la coupe : B apparaît déjà (A + 10 % de B)', near(px, [230, 0, 26], 3), px);
  px = await s(2.4);
  ok('après la coupe : A encore visible (prolongé au-delà de sa fin)', near(px, [26, 0, 230], 3), px);
  px = await s(1.4); const px2 = await s(2.6);
  ok('hors de la fenêtre : A puis B purs', near(px, [255, 0, 0]) && near(px2, [0, 0, 255]), `${px} | ${px2}`);
  ed.mutate('sans module', (p) => { p.clips.find((x) => x.id === b).transitions.in.type = 'module-absent.x'; });
  px = await s(2);
  ok('transition absente : fondu par défaut', near(px, [128, 0, 128], 3), px);
  ed.mutate('non croisé', (p) => { const t = p.clips.find((x) => x.id === b).transitions.in; t.cross = false; t.type = 'moteur-test.fondu'; });
  px = await s(1.9); const px3 = await s(2.5);
  ok('sans cross : comportement d’origine (A pur avant B, fondu sur ce qui est dessous)', near(px, [255, 0, 0]) && near(px3, [0, 0, 128], 3), `${px} | ${px3}`);
  return done();
}

/* ---------- 5, 6. Audio : automation des effets, mixage par piste, latence, image clé de fin ---------- */
const SR = 48000;
/** Fichier WAV mono : f(i) par échantillon. */
async function wav(seconds, f, name) {
  const { encodeWav } = await import(`${ED}export/formats.js`);
  const b = new AudioBuffer({ length: Math.round(seconds * SR), sampleRate: SR, numberOfChannels: 1 });
  const d = b.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = f(i);
  return new File([encodeWav(b)], name, { type: 'audio/wav' });
}
const mixAt = async (ed, from, to) => (await import(`${ED}engine/audio.js`)).renderMix(ed.project, ed.pool, ed.registry, from, to, SR);
const val = (buf, t, ch = 0) => buf.getChannelData(ch)[Math.round(t * SR)];
const close = (a, b, tol = 0.01) => Math.abs(a - b) <= tol;
let lastInfo = null;
const audioModule = {
  id: 'moteur-test-audio',
  name: 'Témoin audio du moteur',
  setup(api) {
    api.audioEffect({
      id: 'niveau', name: 'Niveau automatisé', params: [{ key: 'level', label: 'Niveau', type: 'range', min: 0, max: 1, step: 0.01, default: 1 }],
      create(ctx, values, info) { lastInfo = info; const g = ctx.createGain(); g.gain.value = values.level; info?.automate(g.gain, 'level'); return { input: g, output: g }; },
    });
    // ScriptProcessor (512 échantillons) : latence déclarée par le paramètre lat (en échantillons).
    api.audioEffect({
      id: 'retard', name: 'Passe-tout ScriptProcessor', params: [{ key: 'lat', label: 'Latence déclarée', type: 'range', min: 0, max: 4096, step: 1, default: 0 }],
      create(ctx, values) {
        const sp = ctx.createScriptProcessor(512, 1, 1);
        sp.onaudioprocess = (e) => e.outputBuffer.getChannelData(0).set(e.inputBuffer.getChannelData(0));
        return { input: sp, output: sp, latency: values.lat / ctx.sampleRate };
      },
    });
    api.audioWorklet(new URL('/tests/editor/fixtures/moteur-worklet.js', location.href).href);
    api.audioEffect({ id: 'demi', name: 'Demi (AudioWorklet)', params: [], create(ctx) { const n = new AudioWorkletNode(ctx, 'moteur-demi-gain', { outputChannelCount: [1] }); return { input: n, output: n }; } });
  },
};
let audioInstalled = false;
const addAfx = (ed, clipId, type, params = {}, keyframes = {}) => ed.mutate('afx', (p) => {
  const c = p.clips.find((x) => x.id === clipId);
  c.audioEffects.push({ id: `afx${Math.random().toString(36).slice(2, 8)}`, type, enabled: true, params, keyframes });
});

export async function audio() {
  const ed = await setup();
  if (!audioInstalled) { ed.registry.install(audioModule); audioInstalled = true; }
  const [dc] = await ed.importFiles([await wav(2, () => 0.25, 'dc.wav')]);
  const [a1, a2] = ed.project.tracks.filter((t) => t.kind === 'audio');
  const c1 = ed.addMediaToTimeline(dc, 0, { audioTrack: a1.id })[0];
  let m = await mixAt(ed, 0, 2);
  ok('sans réglage de mixage : son inchangé (0,25 sur les deux canaux)', close(val(m, 1), 0.25, 0.002) && close(val(m, 1, 1), 0.25, 0.002), `${val(m, 1).toFixed(4)} / ${val(m, 1, 1).toFixed(4)}`);

  // 5a. Automation d'un effet audio : niveau 0 → 1 entre 0 et 1 s.
  addAfx(ed, c1, 'moteur-test-audio.niveau', { level: 1 }, { level: [{ t: 0, v: 0 }, { t: 1, v: 1 }] });
  m = await mixAt(ed, 0, 2);
  ok('effet audio automatisé (images clés) : 0,125 à 0,5 s, 0,25 à 1,5 s', close(val(m, 0.5), 0.125, 0.003) && close(val(m, 1.5), 0.25, 0.003), `${val(m, 0.5).toFixed(4)} / ${val(m, 1.5).toFixed(4)}`);
  ok('create(ctx, valeurs, info) : temps du clip et conversions fournis', lastInfo && close(lastInfo.start, 0, 1e-6) && close(lastInfo.end, 2, 1e-3) && close(lastInfo.value('level', 0.5), 0.5, 1e-6) && close(lastInfo.local(lastInfo.at(0.7)), 0.7, 1e-6));
  m = await mixAt(ed, 0.5, 2);
  ok('rendu à partir du milieu : automation reprise à la bonne valeur', close(val(m, 0), 0.125, 0.003), val(m, 0).toFixed(4));
  ed.mutate('sans effet', (p) => { p.clips.find((x) => x.id === c1).audioEffects = []; });

  // 6. Image clé de volume pile à la fin du clip : le fondu de sortie est joué.
  ed.mutate('fondu de fin', (p) => { p.clips.find((x) => x.id === c1).audio.keyframes.volume = [{ t: 0, v: 1 }, { t: 2, v: 0 }]; });
  m = await mixAt(ed, 0, 2);
  ok('image clé à la fin exacte du clip prise en compte (fondu jusqu’à 0)', close(val(m, 1), 0.125, 0.003) && val(m, 1.95) < 0.01, `${val(m, 1).toFixed(4)} / ${val(m, 1.95).toFixed(4)}`);
  ed.mutate('sans fondu', (p) => { p.clips.find((x) => x.id === c1).audio.keyframes = {}; });

  // 5b. Mixage par piste.
  const c2 = ed.addMediaToTimeline(dc, 0, { audioTrack: a2.id })[0];
  const setTrack = (id, f) => ed.mutate('piste', (p) => f(p.tracks.find((t) => t.id === id)));
  setTrack(a1.id, (t) => { t.mix = { params: { volume: 0.5, pan: 0 }, keyframes: {} }; });
  setTrack(a2.id, (t) => { t.mix = { params: { volume: 1, pan: -1 }, keyframes: {} }; });
  m = await mixAt(ed, 0, 2);
  ok('volume et panoramique par piste : G = 0,125 + 0,25, D = 0,125', close(val(m, 1), 0.375, 0.003) && close(val(m, 1, 1), 0.125, 0.003), `${val(m, 1).toFixed(4)} / ${val(m, 1, 1).toFixed(4)}`);
  setTrack(a1.id, (t) => { t.solo = true; });
  m = await mixAt(ed, 0, 2);
  ok('solo : seule la piste A1 sonne', close(val(m, 1), 0.125, 0.003) && close(val(m, 1, 1), 0.125, 0.003), `${val(m, 1).toFixed(4)} / ${val(m, 1, 1).toFixed(4)}`);
  setTrack(a1.id, (t) => { t.solo = false; t.muted = true; });
  m = await mixAt(ed, 0, 2);
  ok('muet : A1 coupée', close(val(m, 1), 0.25, 0.003) && close(val(m, 1, 1), 0, 0.003), `${val(m, 1).toFixed(4)} / ${val(m, 1, 1).toFixed(4)}`);
  setTrack(a1.id, (t) => { t.muted = false; t.mix.keyframes = { volume: [{ t: 0, v: 0 }, { t: 2, v: 1 }] }; });
  m = await mixAt(ed, 0, 2);
  ok('automation du volume de piste (temps timeline)', close(val(m, 1, 1), 0.125, 0.003), val(m, 1, 1).toFixed(4));
  setTrack(a1.id, (t) => { t.mix = { params: { volume: 1, pan: 0 }, keyframes: {} }; t.bus = 'bus1'; });
  ed.mutate('bus et master', (p) => { p.mix = { master: { params: { volume: 0.5 }, keyframes: {} }, buses: [{ id: 'bus1', name: 'Dialogues', mix: { params: { volume: 0.5, pan: 0 }, keyframes: {} } }] }; });
  m = await mixAt(ed, 0, 2);
  ok('sous-groupe (×0,5) puis master (×0,5) : D = 0,25 × 0,25', close(val(m, 1, 1), 0.0625, 0.003), val(m, 1, 1).toFixed(4));
  // Clip ajouté après coup sur A1 : mixé par la piste sans autre action.
  ed.mutate('retirer', (p) => { p.clips = p.clips.filter((x) => x.id !== c1); });
  ed.addMediaToTimeline(dc, 0, { audioTrack: a1.id });
  m = await mixAt(ed, 0, 2);
  ok('clip ajouté ensuite : mixé automatiquement par sa piste', close(val(m, 1, 1), 0.0625, 0.003), val(m, 1, 1).toFixed(4));
  // Limiteur de master : un signal à 0,9 (−0,9 dBFS) est ramené vers le seuil de −6 dBFS (0,5).
  ed.mutate('limiteur', (p) => { p.clips = p.clips.filter((x) => x.trackId === a2.id); p.tracks.find((t) => t.id === a2.id).mix = null; p.mix = { limiter: { enabled: true, threshold: -6 } }; });
  const [loud] = await ed.importFiles([await wav(2, () => 0.9, 'fort.wav')]);
  ed.mutate('fort', (p) => { p.clips.find((x) => x.trackId === a2.id).mediaId = loud; });
  m = await mixAt(ed, 0, 2);
  ok('limiteur sur le master : 0,9 → ≈ 0,5 (seuil −6 dBFS)', val(m, 1.5) > 0.42 && val(m, 1.5) < 0.56, val(m, 1.5).toFixed(4));
  ed.mutate('sans limiteur', (p) => { p.mix = {}; });

  // Latence d'un ScriptProcessor : mesurée sans compensation, puis compensée par la latence déclarée.
  const [step] = await ed.importFiles([await wav(2, (i) => (i >= SR ? 0.5 : 0), 'marche.wav')]);
  ed.mutate('marche', (p) => { p.clips = []; });
  const cs = ed.addMediaToTimeline(step, 0, { audioTrack: a1.id })[0];
  const rise = (buf) => { const d = buf.getChannelData(0); for (let i = 0; i < d.length; i++) if (d[i] > 0.25) return i; return -1; };
  addAfx(ed, cs, 'moteur-test-audio.retard', { lat: 0 });
  const raw = rise(await mixAt(ed, 0, 2)) - SR;
  ed.mutate('déclarer', (p) => { p.clips.find((x) => x.id === cs).audioEffects[0].params.lat = raw; });
  const comp = rise(await mixAt(ed, 0, 2)) - SR;
  ok('latence ScriptProcessor compensée (latence déclarée par l’effet)', raw > 0 && Math.abs(comp) <= 2, `retard mesuré ${raw} éch. (${(raw / 48).toFixed(1)} ms), après compensation ${comp} éch.`);

  // AudioWorklet chargé avant le mixage (rendu hors ligne et lecture).
  ed.mutate('worklet', (p) => { p.clips = []; });
  const cw = ed.addMediaToTimeline(dc, 0, { audioTrack: a1.id })[0];
  addAfx(ed, cw, 'moteur-test-audio.demi');
  m = await mixAt(ed, 0, 2);
  ok('AudioWorklet (api.audioWorklet) chargé avant le mixage hors ligne', close(val(m, 1), 0.125, 0.003), val(m, 1).toFixed(4));
  ed.audio.start(ed.project, 0, 1);
  await sleep(400);
  const meter = ed.audio.meter('master'), trackMeter = ed.audio.meter(a1.id);
  ok('lecture : worklet chargé, analyseurs master et piste disponibles', !!meter && !!trackMeter && ed.audio.nodes.length === 1, `${ed.audio.nodes.length} source(s)`);
  ed.audio.stop();
  return done();
}

/* ---------- 7, 9. Points d'extension de l'interface, inspecteur, comparaison ---------- */
const uiCalls = { deco: 0, overlay: 0, overlayRender: 0, preview: 0, consumed: 0 };
let previewCtx = null;
const uiModule = {
  id: 'moteur-test-ui',
  name: 'Témoin interface du moteur',
  setup(api) {
    api.clipDecoration({ id: 'badge', render(clip, el) { uiCalls.deco++; const b = document.createElement('span'); b.className = 'moteur-test-badge'; b.dataset.veHandle = ''; b.textContent = '●'; el.append(b); } });
    api.timelineOverlay({
      id: 'repere',
      mount(layer, ctx) { uiCalls.overlay++; const d = document.createElement('div'); d.className = 'moteur-test-repere'; layer.append(d); return ctx.onRender(() => { uiCalls.overlayRender++; d.style.left = `${ctx.xOf(1)}px`; }); },
      pointerdown(e, hit) { if (e.altKey && e.shiftKey && hit.clip) { uiCalls.consumed++; return true; } return false; },
    });
    api.previewOverlay({ id: 'coins', mount(layer, ctx) { uiCalls.preview++; previewCtx = ctx; } });
    api.effect({
      id: 'groupes', name: 'Paramètres groupés', shader: 'void main() { outColor = texture(u_src, v_uv); }',
      params: [
        { key: 'points', label: 'Points', type: 'range', min: 3, max: 8, step: 1, default: 3 },
        { key: 'cache', label: 'Paramètre caché', type: 'range', min: 0, max: 1, default: 0, hidden: true },
        ...Array.from({ length: 8 }, (_, i) => ({ key: `p${i}`, label: `Point ${i + 1}`, type: 'range', min: 0, max: 1, default: 0.5, group: 'Points du polygone', hidden: (v) => i >= v.points })),
      ],
    });
  },
};
let uiInstalled = false;

export async function interface_() {
  const ed = await setup();
  const root = document.querySelector('.vedit');
  if (!uiInstalled) {
    ed.registry.install(uiModule); uiInstalled = true; // après le montage : calques montés à la volée
    await sleep(100);
  }
  ok('calques montés (timeline, aperçu)', uiCalls.overlay >= 1 && uiCalls.preview >= 1, JSON.stringify(uiCalls));
  const id = ed.addGenerator('moteur-test.damier', 0);
  await sleep(50);
  const badges = root.querySelectorAll('.ve-clip .moteur-test-badge').length;
  ok('décoration de clip sur chaque clip de la timeline (et après chaque rendu)', badges === root.querySelectorAll('.ve-clip').length && badges > 0, `${badges} badge(s)`);
  ok('calque de timeline prévenu à chaque rendu (positions recalculées)', uiCalls.overlayRender > 0 && root.querySelector('.moteur-test-repere')?.style.left);
  ed.select([]);
  const badge = root.querySelector('.moteur-test-badge');
  badge.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: badge.getBoundingClientRect().x + 2, clientY: badge.getBoundingClientRect().y + 2 }));
  ok('poignée data-ve-handle : la timeline ne sélectionne ni ne déplace', ed.selection.size === 0 && !ed.txn);
  const node = root.querySelector(`.ve-clip[data-clip="${id}"]`);
  const r = node.getBoundingClientRect();
  node.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, altKey: true, shiftKey: true, clientX: r.x + r.width / 2, clientY: r.y + 5 }));
  ok('interception d’un clic par un calque (pointerdown → true)', uiCalls.consumed === 1 && ed.selection.size === 0 && !ed.txn);
  // Aperçu : géométrie du calque d'un clip et conversions projet ↔ calque ↔ écran.
  ed.mutate('transformer', (p) => { Object.assign(p.clips.find((x) => x.id === id).transform.params, { x: 40, y: -20, scale: 0.5, rotation: 30 }); });
  await ed.renderPreview(1);
  const box = previewCtx.clipBox(id);
  const pt = box && previewCtx.layerToProject(box, 4.5 / 16, 6.5 / 9), back = pt && previewCtx.projectToLayer(box, pt.x, pt.y);
  ok('géométrie du clip (centre décalé de +40, −20 → 200, 70 en px projet)', box && Math.abs(box.x - 200) < 0.6 && Math.abs(box.y - 70) < 0.6 && box.scale === 0.5 && box.rotation === 30, box && JSON.stringify(box));
  ok('conversion calque → projet → calque (aller-retour exact)', back && Math.abs(back.u - 4.5 / 16) < 1e-9 && Math.abs(back.v - 6.5 / 9) < 1e-9);
  // Le point projeté tombe au centre de la case (4, 6) du damier dans le calque.
  const px = ed.compositor.sample(pt.x / W, pt.y / H);
  ok('le point converti tombe sur le bon pixel de l’image transformée', near(px, [4 * 17, 6 * 31, (4 * 7 + 6 * 13) % 256], 3), `${px} en ${pt.x.toFixed(1)}, ${pt.y.toFixed(1)}`);
  const s = previewCtx.toScreen(pt.x, pt.y), lr = previewCtx.layer.getBoundingClientRect(), q = previewCtx.fromScreen(lr.left + s.left, lr.top + s.top);
  ok('conversion projet ↔ écran (calque d’aperçu posé sur le canvas)', Math.abs(q.x - pt.x) < 1e-6 && Math.abs(q.y - pt.y) < 1e-6 && Math.abs(lr.width - previewCtx.canvas.getBoundingClientRect().width) < 1.5);
  ed.mutate('sans transformation', (p) => { Object.assign(p.clips.find((x) => x.id === id).transform.params, { x: 0, y: 0, scale: 1, rotation: 0 }); });
  // Inspecteur : paramètre caché, paramètres conditionnels, groupe repliable.
  addFx(ed, id, 'moteur-test-ui.groupes');
  root.querySelector('[data-tab="core.inspector"]')?.click();
  ed.select([id]);
  await sleep(50);
  const insp = document.getElementById('vd-panel-core-inspector');
  const labels = [...insp.querySelectorAll('.ve-param label')].map((l) => l.textContent);
  ok('paramètre hidden: true absent de l’inspecteur', !labels.includes('Paramètre caché'));
  ok('paramètres conditionnels : 3 points sur 8 affichés', labels.filter((l) => /^Point \d$/.test(l)).length === 3, labels.filter((l) => /^Point/.test(l)).join(', ') || insp.textContent.slice(0, 300));
  ok('groupe repliable (<details>) « Points du polygone »', [...insp.querySelectorAll('details.ve-insp__group > summary')].some((x) => x.textContent === 'Points du polygone'));
  ok('section Masques et « Limiter à un masque » dans l’inspecteur', [...insp.querySelectorAll('h3')].some((x) => x.textContent === 'Masques') && [...insp.querySelectorAll('summary')].some((x) => /masque/i.test(x.textContent)));
  insp.querySelector('.ve-insp__sec .ve-insp__add button')?.closest('.ve-insp__sec')?.querySelector('h3')?.textContent === 'Masques'
    && insp.querySelector('.ve-insp__sec .ve-insp__add button').click();
  ok('ajout d’un masque depuis l’inspecteur (annulable)', ed.project.clips.find((x) => x.id === id).masks?.length === 1);
  ed.undo();
  ok('annulation de l’ajout de masque', !ed.project.clips.find((x) => x.id === id).masks?.length);
  // Bibliothèque : un effet déclaré après le montage apparaît (événement « registry »).
  ed.registry.api('moteur-test-ui').effect({ id: 'tardif', name: 'Effet tardif de test', params: [], shader: 'void main() { outColor = texture(u_src, v_uv); }' });
  await sleep(50);
  ok('effet déclaré après le montage listé dans la bibliothèque', [...root.querySelectorAll('.ve-lib__item span')].some((x) => x.textContent === 'Effet tardif de test'));
  ed.registry.api('moteur-test-ui').effect({ id: 'interne', name: 'Effet interne caché', hidden: true, params: [], shader: 'void main() { outColor = texture(u_src, v_uv); }' });
  await sleep(50);
  ok('effet hidden: true absent de la bibliothèque', ![...root.querySelectorAll('.ve-lib__item span')].some((x) => x.textContent === 'Effet interne caché'));
  // Comparaison avant / après : hors projet, gauche sans effets, droite avec.
  clearFx(ed, id);
  addFx(ed, id, 'moteur-test.inverse');
  const before = JSON.stringify(ed.project);
  ed.exec('core.compare');
  await ed.player.requestRender(1);
  const l = await at(1, 0.1, 0.1), rr = await at(1, 0.9, 0.1);
  ok('comparaison : gauche = source, droite = effet (inversion)', near(l, [17, 0, 7]) && near(rr, [255 - 238, 255, 255 - 98]), `${l} | ${rr}`);
  ok('comparaison : le projet n’est pas modifié (pas d’historique, pas d’export)', JSON.stringify(ed.project) === before && !!ed.view.compare);
  ok('bouton de comparaison de l’aperçu (aria-pressed)', root.querySelector('.ve-preview [aria-label="Comparer avant / après"]')?.getAttribute('aria-pressed') === 'true');
  ed.exec('core.compare');
  ok('comparaison désactivée', !ed.view.compare && near(await at(1, 0.1, 0.1), [238, 255, 248]));
  return done();
}
export { interface_ as interface };

/* ---------- 10. Divers : sélecteur H.264 partagé ---------- */
export async function divers() {
  const { pickAvc, avcCandidates } = await import(`${ED}export/codecs.js`);
  const cfg = await pickAvc(1920, 1080, 30);
  ok('pickAvc(1920, 1080, 30) : configuration H.264 acceptée', cfg && /^avc1\./.test(cfg.codec) && (await VideoEncoder.isConfigSupported(cfg)).supported, cfg?.codec);
  const base = await pickAvc(640, 360, 30, { profiles: ['baseline'] });
  ok('profil Baseline seul (sans images B)', base && base.codec.startsWith('avc1.42e0'), base?.codec);
  ok('niveaux adaptés à la taille (4K : niveau ≥ 5.1)', avcCandidates(3840, 2160, 30)[0] === 'avc1.640033');
  return done();
}
