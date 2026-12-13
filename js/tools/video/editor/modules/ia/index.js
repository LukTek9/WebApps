/**
 * Module « IA » : fonctions à modèles téléchargés à la demande (voir README.md de ce dossier).
 * Sous-titres automatiques, détourage du sujet, recadrage intelligent, débruitage de la voix,
 * amélioration de la résolution, détection de scènes. Panneau « IA » + commandes + menu « IA ».
 */
import { h, icon, refreshIcons, downloadBlob, fmtBytes, safeName, shortTime } from '../../core/util.js';
import { IaRuntime, FUNCTIONS } from './runtime.js';
import { installEngines, WHISPER, UPSCALE } from './engines.js';
import { segTexture, SEG_GLSL } from './masks.js';
import {
  defaultExt, SCHEMA_VERSION, transcribe, isolateSubject, smartCrop, denoise, restoreOriginalAudio, upscale, detectScenes, subtitlesToText, showSubtitles, squash,
} from './features.js';

/** Runtime d'un éditeur (créé à la demande : le panneau est monté avant les onMount). */
export const rtOf = (editor) => {
  if (!editor.ia) { editor.ia = new IaRuntime(editor); installEngines(editor.ia, { stt: OPTS.stt, upscale: OPTS.up }); }
  return editor.ia;
};
const OPTS = { stt: 'quality', up: 'quality', language: 'fr', mode: 'transparent', tight: 0.5, strength: 1, sensitivity: 0.4, split: false };
const opts = (editor) => (rtOf(editor).opts ||= { ...OPTS });

const SUBJECT_SHADER = `
void main() {
  vec4 c = texture(u_src, v_uv);
  vec2 d = (v_uv - vec2(u_cx, u_cy)) / max(vec2(u_rx, u_ry), vec2(0.001));
  float m = 1.0 - smoothstep(1.0 - u_soft, 1.0 + u_soft, length(d));
  if (u_mode < 0.5) outColor = vec4(c.rgb, c.a * m);
  else if (u_mode < 1.5) outColor = vec4(mix(u_bg, c.rgb, m), c.a);
  else outColor = vec4(mix(c.rgb * u_dim, c.rgb, m), c.a);
}`;

const CARDS = [
  { fn: 'transcribe', icon: 'captions', hint: 'Transcrit la voix du clip et crée une piste de sous-titres.', cmd: 'transcribe', button: 'Générer les sous-titres' },
  { fn: 'segment', icon: 'scan-face', hint: 'Isole le sujet du clip avec un masque calculé pour chaque image.', cmd: 'segment', button: 'Détourer le sujet' },
  { fn: 'detect', icon: 'crop', hint: 'Suit le visage ou la personne et recadre en animant la position et le zoom.', cmd: 'crop', button: 'Recadrer automatiquement' },
  { fn: 'denoise', icon: 'audio-lines', hint: 'Supprime le bruit de fond de la voix ; crée un nouveau son (annulable).', cmd: 'denoise', button: 'Débruiter la voix' },
  { fn: 'upscale', icon: 'maximize-2', hint: 'Agrandit l’image à la tête de lecture et l’ajoute à la timeline.', cmd: 'upscale', button: 'Améliorer l’image courante' },
  { fn: 'scenes', icon: 'scissors-line-dashed', hint: 'Repère les changements de plan (calcul local, sans modèle).', cmd: 'scenes', button: 'Détecter les scènes' },
];

function field(label, control) { return h('label', { class: 'ia-field' }, h('span', {}, label), control); }
function select(value, options, onchange) {
  const el = h('select', {}, ...options.map(([v, l]) => h('option', { value: v, selected: v === value }, l)));
  el.addEventListener('change', () => onchange(el.value));
  return el;
}
function range(value, min, max, step, onchange) {
  const el = h('input', { type: 'range', min, max, step, value });
  el.addEventListener('input', () => onchange(Number(el.value)));
  return el;
}

function cardOptions(fn, editor) {
  const o = opts(editor);
  const variant = (key, set, labels, fn2) => field('Modèle', select(o[key], Object.keys(set).map((k) => [k, `${labels[k]} — ${fmtBytes(set[k].model.size)}`]), (v) => { o[key] = v; rtOf(editor).register(fn2, set[v]); }));
  if (fn === 'upscale') return [variant('up', UPSCALE, { quality: 'Haute qualité', fast: 'Rapide' }, 'upscale')];
  if (fn === 'transcribe') return [variant('stt', WHISPER, { quality: 'Haute qualité', balanced: 'Équilibré', fast: 'Rapide' }, 'transcribe'), field('Langue', select(o.language, [['fr', 'Français'], ['en', 'Anglais'], ['es', 'Espagnol'], ['de', 'Allemand'], ['auto', 'Détection auto'], ], (v) => { o.language = v; }))];
  if (fn === 'segment') return [field('Arrière-plan', select(o.mode, [['transparent', 'Transparent'], ['color', 'Fond vert'], ['dim', 'Assombri']], (v) => { o.mode = v; }))];
  if (fn === 'detect') return [field('Cadrage serré', range(o.tight, 0.2, 0.9, 0.05, (v) => { o.tight = v; }))];
  if (fn === 'denoise') return [field('Force', range(o.strength, 0.1, 1, 0.05, (v) => { o.strength = v; }))];
  if (fn === 'scenes') {
    const chk = h('input', { type: 'checkbox', checked: o.split });
    chk.addEventListener('change', () => { o.split = chk.checked; });
    return [field('Sensibilité', range(o.sensitivity, 0.1, 0.9, 0.05, (v) => { o.sensitivity = v; })), h('label', { class: 'ia-field ia-field--check' }, chk, h('span', {}, 'Couper le clip aux scènes'))];
  }
  return [];
}

function mountPanel(el, editor) {
  const rt = rtOf(editor);
  el.classList.add('ia');
  const status = h('div', { class: 'ia-job', hidden: true, role: 'status', 'aria-live': 'polite' });
  const phase = h('span', { class: 'ia-job__phase' });
  const bar = h('progress', { max: '1', value: '0', 'aria-label': 'Progression' });
  const stop = h('button', { type: 'button', class: 'btn-secondary ia-btn', onclick: () => rt.cancel() }, 'Annuler');
  status.append(phase, bar, stop);
  el.append(status);

  const buttons = new Map();
  const infos = new Map();
  for (const c of CARDS) {
    const btn = h('button', { type: 'button', class: 'btn btn-primary ia-btn', onclick: () => editor.exec(`ia.${c.cmd}`) }, c.button);
    const info = h('p', { class: 'ia-card__model' });
    buttons.set(c.fn, btn);
    infos.set(c.fn, info);
    el.append(h('section', { class: 'ia-card', 'aria-label': FUNCTIONS[c.fn].name },
      h('h3', { class: 'ia-card__title', title: c.hint }, icon(c.icon), FUNCTIONS[c.fn].name), info, ...cardOptions(c.fn, editor), btn));
    if (c.fn === 'denoise') {
      el.lastChild.append(h('button', { type: 'button', class: 'btn-secondary ia-btn', onclick: () => editor.exec('ia.denoise-restore') }, 'Son d’origine'));
    }
    if (c.fn === 'transcribe') el.lastChild.append(h('div', { class: 'ia-subs' }));
  }
  refreshIcons(el);

  const syncButtons = () => {
    const busy = !!rt.job;
    for (const c of CARDS) {
      const st = rt.status(c.fn), model = rt.modelOf(c.fn);
      infos.get(c.fn).textContent = st === 'local' ? 'Calcul local, aucun téléchargement.' : st === 'ready' ? `Modèle : ${model.name} (${fmtBytes(model.size)}), téléchargé une fois avec votre accord. Calcul sur cet appareil.` : 'Modèle pas encore activé.';
      buttons.get(c.fn).disabled = busy || st === 'missing';
    }
  };
  const subs = el.querySelector('.ia-subs');
  let subsSig = '';
  const syncSubs = () => {
    const tracks = editor.project.ext.ia?.subtitleTracks || [];
    const sig = JSON.stringify(tracks);
    if (sig === subsSig) return;
    subsSig = sig;
    subs.replaceChildren(...tracks.map((tr) => h('div', { class: 'ia-track' },
      h('div', { class: 'ia-track__head' },
        h('strong', {}, tr.name),
        h('button', { type: 'button', class: 'btn-secondary ia-btn', onclick: () => downloadBlob(new Blob([subtitlesToText(tr)], { type: 'text/plain' }), `${safeName(tr.name)}.srt`) }, 'SRT'),
        h('button', { type: 'button', class: 'btn-secondary ia-btn', onclick: () => downloadBlob(new Blob([subtitlesToText(tr, true)], { type: 'text/vtt' }), `${safeName(tr.name)}.vtt`) }, 'VTT'),
        h('button', { type: 'button', class: 'btn-secondary ia-btn', 'aria-label': `Supprimer ${tr.name}`, onclick: () => editor.mutate('Supprimer les sous-titres', (p) => { p.ext.ia.subtitleTracks = p.ext.ia.subtitleTracks.filter((t) => t.id !== tr.id); }) }, 'Supprimer')),
      ...tr.cues.map((c) => {
        const input = h('input', { type: 'text', value: c.text, 'aria-label': `Sous-titre à ${shortTime(c.start)}` });
        input.addEventListener('change', () => {
          const n0 = editor.history.undoStack.length;
          editor.mutate('Modifier un sous-titre', (p) => { p.ext.ia.subtitleTracks.find((t) => t.id === tr.id).cues.find((x) => x.id === c.id).text = input.value; });
          showSubtitles(editor, editor.project.ext.ia.subtitleTracks.find((t) => t.id === tr.id));
          squash(editor, n0, 'Modifier un sous-titre');
        });
        return h('div', { class: 'ia-cue' }, h('button', { type: 'button', class: 'ia-cue__time', onclick: () => editor.seek(c.start) }, shortTime(c.start)), input);
      }))));
  };
  const onJob = (j) => {
    status.hidden = j.state !== 'running';
    phase.textContent = `${j.label} — ${j.phase}`;
    bar.value = j.progress;
    syncButtons();
    if (j.state === 'cancelled') editor.ui.toast('Tâche annulée.');
  };
  syncButtons();
  syncSubs();
  const offs = [editor.on('ia-job', onJob), editor.on('ia-backends', syncButtons), editor.on('change', (e) => e.reason !== 'live' && syncSubs())];
  return () => offs.forEach((f) => f());
}

export default {
  id: 'ia',
  name: 'Fonctions IA',
  version: 1,
  setup(api) {
    // Données projet : pistes de sous-titres (schéma documenté dans README.md).
    api.schema({ version: SCHEMA_VERSION, defaults: defaultExt });

    // Vrai masque par image (masks.js) : masque de clip (fond transparent) ou masque inversé de l'effet « ia.fond ».
    api.mask({
      id: 'sujet',
      name: 'Sujet (IA)',
      params: [
        { key: 'seuil', label: 'Seuil', type: 'range', min: 0.05, max: 0.95, step: 0.01, default: 0.5 },
        { key: 'douceur', label: 'Douceur des bords', type: 'range', min: 0.01, max: 0.5, step: 0.01, default: 0.1 },
      ],
      textures: { seg: { type: '2d', get: segTexture } },
      glsl: SEG_GLSL,
    });
    const bgParams = [
      { key: 'mode', label: 'Arrière-plan', type: 'select', options: [{ value: 'color', label: 'Couleur' }, { value: 'dim', label: 'Assombri' }], default: 'color' },
      { key: 'bg', label: 'Couleur de fond', type: 'color', default: '#00ff00', hidden: (v) => v.mode !== 'color' },
      { key: 'dim', label: 'Luminosité du fond', type: 'range', min: 0, max: 1, step: 0.01, default: 0.25, hidden: (v) => v.mode !== 'dim' },
    ];
    // Fond remplacé ou assombri hors du sujet (posé par « Détourer le sujet », avec le masque inversé) : pas dans la bibliothèque.
    api.effect({
      id: 'fond', name: 'Arrière-plan du sujet', category: 'IA', hidden: true, params: bgParams,
      shader: 'void main() { vec4 c = texture(u_src, v_uv); outColor = u_mode < 0.5 ? vec4(u_bg, c.a) : vec4(c.rgb * u_dim, c.a); }',
    });
    // Ancien détourage (ellipse animée) : gardé pour les projets existants, plus proposé.
    api.effect({
      id: 'subject',
      name: 'Sujet isolé (ellipse)',
      category: 'IA',
      hidden: true,
      params: [
        { key: 'cx', label: 'Centre X', type: 'range', min: 0, max: 1, step: 0.001, default: 0.5, group: 'Ellipse' },
        { key: 'cy', label: 'Centre Y', type: 'range', min: 0, max: 1, step: 0.001, default: 0.5, group: 'Ellipse' },
        { key: 'rx', label: 'Largeur', type: 'range', min: 0.02, max: 1, step: 0.001, default: 0.4, group: 'Ellipse' },
        { key: 'ry', label: 'Hauteur', type: 'range', min: 0.02, max: 1, step: 0.001, default: 0.4, group: 'Ellipse' },
        { key: 'soft', label: 'Douceur des bords', type: 'range', min: 0.01, max: 0.5, step: 0.01, default: 0.08, group: 'Ellipse' },
        { key: 'mode', label: 'Arrière-plan', type: 'select', options: [{ value: 'transparent', label: 'Transparent' }, { value: 'color', label: 'Couleur' }, { value: 'dim', label: 'Assombri' }], default: 'transparent' },
        { ...bgParams[1] },
        { ...bgParams[2] },
      ],
      shader: SUBJECT_SHADER,
    });

    const cmd = (id, label, run, menuOrder) => {
      api.command({ id, label, run });
      if (menuOrder) api.menu({ menu: 'IA', label, command: id, order: menuOrder });
    };
    cmd('transcribe', 'Sous-titres automatiques', (ed) => transcribe(ed, rtOf(ed), { language: opts(ed).language }), 10);
    cmd('segment', 'Détourer le sujet', (ed) => isolateSubject(ed, rtOf(ed), { mode: opts(ed).mode }), 20);
    cmd('crop', 'Recadrage intelligent', (ed) => smartCrop(ed, rtOf(ed), { tight: opts(ed).tight }), 30);
    cmd('denoise', 'Débruiter la voix', (ed) => denoise(ed, rtOf(ed), { strength: opts(ed).strength }), 40);
    cmd('denoise-restore', 'Rétablir le son d’origine', (ed) => { if (!restoreOriginalAudio(ed)) ed.ui.toast('Aucun son débruité sur ce clip.'); }, 45);
    cmd('upscale', 'Améliorer l’image courante', (ed) => upscale(ed, rtOf(ed)), 50);
    cmd('scenes', 'Détecter les scènes', (ed) => detectScenes(ed, rtOf(ed), { sensitivity: opts(ed).sensitivity, split: opts(ed).split }), 60);
    const exportSubs = (vtt) => (ed) => {
      const tr = ed.project.ext.ia?.subtitleTracks?.at(-1);
      if (!tr) { ed.ui.toast('Aucun sous-titre à exporter.'); return; }
      downloadBlob(new Blob([subtitlesToText(tr, vtt)], { type: 'text/plain' }), `${safeName(tr.name)}.${vtt ? 'vtt' : 'srt'}`);
    };
    cmd('export-srt', 'Exporter les sous-titres (SRT)', exportSubs(false), 70);
    cmd('export-vtt', 'Exporter les sous-titres (VTT)', exportSubs(true), 75);

    api.panel({ id: 'panel', title: 'IA', icon: 'sparkles', zone: 'right', order: 80, mount: mountPanel });

    api.onMount(() => {
      const link = Object.assign(document.createElement('link'), { rel: 'stylesheet', href: new URL('./style.css', import.meta.url) });
      document.head.append(link);
      return () => link.remove();
    });
  },
};
