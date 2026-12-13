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
  ok('LUT 3D 33³ : aucun « Shader invalide »', errs === 0 && gl.getError() === gl.NO_ERROR && !gl.isContextLost());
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
