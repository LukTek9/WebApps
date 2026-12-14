/**
 * conv-fond-page.js — Scénarios exécutés DANS la page (conv-fond.mjs) :
 * message « La machine ne suit pas » sans saut de mise en page, conversions H.265 en arrière-plan
 * (interface libre, état dans le panneau Médias, file d'attente, annulation, fin, reprise après rechargement).
 */
const results = [];
const ok = (name, cond, info = '') => { results.push({ name, ok: !!cond, info: String(info) }); return !!cond; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const frames = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
const editor = () => document.querySelector('.vedit').editor;
const until = async (fn, ms = 60000) => { const t = performance.now(); while (performance.now() - t < ms) { if (await fn()) return true; await sleep(30); } return false; };

/* ---------- Message de lenteur ---------- */

const box = () => {
  const p = document.querySelector('.ve-preview'), st = p.querySelector('.ve-preview__stage'), c = p.querySelector('.ve-preview__canvas'), bar = p.querySelector('.ve-preview__bar');
  const r = (e) => e.getBoundingClientRect();
  return { panneau: r(p).height, scène: r(st).height, barre: r(bar).height, image: `${r(c).width}×${r(c).height}` };
};

/** Hauteurs avant / pendant / après le message (simulé comme le lecteur l'émet). */
export async function slowMessage() {
  results.length = 0;
  const ed = editor();
  try {
    await frames();
    const before = box();
    Object.defineProperty(ed.player, 'playing', { value: true, configurable: true });
    ed.emit('perf', { fps: 12, slow: true });
    await frames(); await sleep(60); await frames();
    const warn = document.querySelector('.ve-preview__warn');
    const during = box();
    const shown = !warn.hidden && /La machine ne suit pas : 12 i\/s affichées/.test(warn.textContent) && warn.getBoundingClientRect().height > 0;
    delete ed.player.playing;
    ed.emit('play', { playing: false, rate: 1 });
    await frames(); await sleep(60); await frames();
    const after = box();
    const same = JSON.stringify(before) === JSON.stringify(during) && JSON.stringify(before) === JSON.stringify(after);
    ok(`fenêtre ${innerWidth}×${innerHeight} : message affiché sans changer l’aperçu`, shown && same && warn.hidden,
      `avant ${JSON.stringify(before)} · pendant ${JSON.stringify(during)} · après ${JSON.stringify(after)}`);
  } catch (err) { ok('exception', false, err.stack || err); }
  return results;
}

/* ---------- Conversions en arrière-plan ---------- */

async function fixture(name) {
  const res = await fetch('/tests/editor/fixtures/hevc-1080p.mp4');
  return new File([await res.blob()], name, { type: 'video/mp4' });
}

async function proxiesStored() {
  try {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('vedit-media');
    const out = [];
    for await (const n of dir.keys()) if (n.endsWith('.proxy')) out.push(n);
    return out;
  } catch { return []; }
}

/** Force le chemin « navigateur sans H.265 » (comme Firefox) et compte les Workers vivants et les dialogues. */
function setup(ed) {
  const orig = VideoDecoder.isConfigSupported.bind(VideoDecoder);
  VideoDecoder.isConfigSupported = async (c) => (/^(hvc1|hev1)/.test(c.codec) ? { supported: false, config: c } : orig(c));
  ed.ui.confirm = async () => true;
  const s = { live: 0, dialog: false };
  const Real = window.Worker;
  window.Worker = class extends Real {
    constructor(...a) { super(...a); s.live++; }
    terminate() { s.live--; super.terminate(); }
  };
  const tick = setInterval(() => { if (document.querySelector('dialog[open]')) s.dialog = true; }, 20);
  s.restore = () => { VideoDecoder.isConfigSupported = orig; window.Worker = Real; clearInterval(tick); };
  return s;
}

const item = (id) => document.querySelector(`.ve-media__item[data-media="${id}"]`);
const line = (id) => item(id)?.querySelector('.ve-media__conv-line')?.textContent || '';
const convBtn = (id) => item(id)?.querySelector('.ve-media__conv-btn');
const running = (ed, id) => ed.conversions.get(id)?.state === 'running' && ed.conversions.get(id).progress > 0;

export async function background() {
  results.length = 0;
  const ed = editor();
  const s = setup(ed);
  try {
    await ed.newProject();
    // 1. Import : rend la main tout de suite, sans dialogue.
    const t0 = performance.now();
    const [a] = await ed.importFiles([await fixture('VID_A.mp4')]);
    const importMs = performance.now() - t0;
    const ma = ed.project.media.find((m) => m.id === a);
    ok('import H.265 : média ajouté tout de suite, conversion en arrière-plan', a && ed.conversions.has(a) && !ed.pool.get(a).video && ma?.width === 1920 && ma.hasVideo && Math.abs(ma.fps - 30) < 0.1,
      `${Math.round(importMs)} ms, ${ma?.width}×${ma?.height}, ${ma?.fps} i/s`);

    // 2. Bibliothèque : état, progression, temps restant, Annuler.
    await until(() => running(ed, a) && ed.conversions.get(a).progress > 0.05);
    const h0 = item(a).offsetHeight;
    const li = item(a), bar = li.querySelector('progress'), btn = convBtn(a);
    ok('bibliothèque : « En cours de conversion », %, temps restant, barre et Annuler accessibles',
      li.classList.contains('is-converting') && /^En cours de conversion · \d+ %( · environ .+ restantes)?$/.test(line(a)) && bar?.value > 0 && btn?.textContent === 'Annuler' && /Annuler la conversion de « VID_A\.mp4 »/.test(btn.getAttribute('aria-label'))
      && document.querySelector('.ve-media .ve-sr[aria-live="polite"]'), `« ${line(a)} », barre ${bar?.value?.toFixed(2)}`);

    // 3. L'interface reste libre : piste ajoutée, clip posé (bouton +), aperçu rendu.
    const tracks = ed.project.tracks.length;
    ed.exec('core.add-video-track');
    li.querySelector('[data-focus$=":add"]').click();
    await ed.renderPreview(0.5);
    await frames();
    const clips = ed.project.clips.filter((c) => c.mediaId === a);
    const vclip = document.querySelector(`.ve-clip[data-clip="${clips.find((c) => ed.project.tracks.find((t) => t.id === c.trackId)?.kind === 'video')?.id}"]`);
    ok('pendant la conversion : piste ajoutée, clip posé (vidéo + son), marqué « en conversion » sur la timeline',
      ed.project.tracks.length === tracks + 1 && clips.length === 2 && vclip?.classList.contains('is-converting') && /en cours de conversion/.test(vclip.getAttribute('aria-label')) && ed.conversions.get(a)?.state === 'running',
      `${ed.project.tracks.length - tracks} piste, ${clips.length} clips`);

    // 4. File d'attente : un deuxième import attend son tour (un seul Worker de conversion).
    const [b] = await ed.importFiles([await fixture('VID_B.mp4')]);
    await frames();
    ok('file d’attente : 2e média « En attente de conversion », un seul Worker actif',
      ed.conversions.get(b)?.state === 'queued' && line(b) === 'En attente de conversion' && convBtn(b)?.textContent === 'Annuler' && ed.conversions.get(a)?.state === 'running' && s.live === 1,
      `A ${ed.conversions.get(a)?.state}, B ${ed.conversions.get(b)?.state} « ${line(b)} », workers ${s.live}`);

    // 5. Annuler un média en attente : immédiat, sans toucher à la conversion en cours.
    convBtn(b).click();
    await until(() => ed.conversions.get(b)?.state === 'cancelled', 2000);
    await frames();
    ok('annulation en attente : immédiate, « Conversion annulée » + Convertir, l’autre continue',
      line(b) === 'Conversion annulée' && convBtn(b)?.textContent === 'Convertir' && ed.conversions.get(a)?.state === 'running', `« ${line(b)} », A ${ed.conversions.get(a)?.state}`);
    // Fluidité mesurée pendant la conversion seule (hors actions de montage ci-dessus).
    let gap = 0, last = performance.now();
    const tick = setInterval(() => { const n = performance.now(); gap = Math.max(gap, n - last); last = n; }, 10);
    const heights = [h0];
    const sample = setInterval(() => { if (item(a)?.classList.contains('is-converting')) heights.push(item(a).offsetHeight); }, 25);

    // 6. Fin : la ligne repasse en mode normal (vignette, « copie légère »), clip affiché, Worker arrêté.
    const done = await until(() => ed.pool.get(a)?.video && !item(a)?.classList.contains('is-converting'));
    clearInterval(sample);
    clearInterval(tick);
    await frames();
    const small = item(a)?.querySelector('.ve-media__info small')?.textContent || '';
    ok('fin de conversion : ligne mise à jour (vignette, « copie légère »), clip sans marque, copie stockée',
      done && !item(a).classList.contains('is-converting') && /copie légère/.test(small) && item(a).querySelector('.ve-media__thumb img') && !document.querySelector(`.ve-clip.is-converting`) && !ed.conversions.has(a)
      && (await proxiesStored()).includes(`${a}.proxy`) && s.live === 0, `« ${small} », workers ${s.live}`);
    ok('hauteur de la ligne constante pendant la progression (pas de saut)', heights.length > 3 && heights.every((x) => x === h0), `${heights.length} mesures, ${[...new Set(heights)].join('/')} px`);
    ok('interface fluide pendant la conversion (Worker)', gap < 250, `pause max ${Math.round(gap)} ms`);
    ok('annonce polie de la fin', /VID_A\.mp4 : copie légère prête/.test(document.querySelector('.ve-media .ve-sr').textContent), document.querySelector('.ve-media .ve-sr').textContent);

    // 7. Relancer puis annuler en cours : Worker arrêté, rien de stocké, média gardé sans copie.
    convBtn(b).click();
    await until(() => running(ed, b));
    const liveDuring = s.live;
    item(b).querySelector('.ve-media__conv-btn').click();
    await until(() => ed.conversions.get(b)?.state === 'cancelled', 3000);
    await sleep(50);
    ok('annulation en cours : Worker arrêté, aucune copie partielle, média gardé sans copie',
      liveDuring === 1 && s.live === 0 && !(await proxiesStored()).includes(`${b}.proxy`) && ed.project.media.some((m) => m.id === b) && !ed.pool.get(b).video && line(b) === 'Conversion annulée',
      `workers ${liveDuring} → ${s.live}, « ${line(b)} »`);
    ok('aucun dialogue bloquant pendant les conversions', !s.dialog);

    // 8. Retirer le média annulé ; la reprise après rechargement est préparée avec un 3e média en cours.
    item(b).querySelector('[aria-label^="Retirer"]').click();
    await frames();
    const [c] = await ed.importFiles([await fixture('VID_C.mp4')]);
    await until(() => running(ed, c));
    await ed.save();
    ok('3e média en cours de conversion avant rechargement, copie non écrite', running(ed, c) && !(await proxiesStored()).includes(`${c}.proxy`) && !ed.project.media.some((m) => m.id === b));
    sessionStorage.setItem('vedit-conv', JSON.stringify({ a, c, media: ed.project.media.length, clips: ed.project.clips.length }));
  } catch (err) {
    ok('exception', false, err.stack || err.message || err);
  } finally { s.restore(); }
  return results;
}

/** Après rechargement pendant une conversion : reprise seule, projet intact. */
export async function resume() {
  results.length = 0;
  const ed = editor();
  try {
    const want = JSON.parse(sessionStorage.getItem('vedit-conv') || '{}');
    ok('projet repris intact (médias, clips)', ed.project.media.length === want.media && ed.project.clips.length === want.clips && !ed.missing.size, `${ed.project.media.length} médias, ${ed.project.clips.length} clips`);
    ok('média déjà converti : copie relue, sans reconversion', !!ed.pool.get(want.a)?.video && !ed.conversions.has(want.a));
    ok('conversion interrompue : reprise seule à l’ouverture', ed.conversions.has(want.c) || !!ed.pool.get(want.c)?.video, ed.conversions.get(want.c)?.state);
    const done = await until(() => ed.pool.get(want.c)?.video);
    ok('conversion reprise terminée : copie prête et stockée', done && !ed.conversions.has(want.c) && (await proxiesStored()).includes(`${want.c}.proxy`));
  } catch (err) {
    ok('exception', false, err.stack || err.message || err);
  }
  return results;
}
