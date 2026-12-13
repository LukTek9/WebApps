/**
 * Module « Audio » (niveau Fairlight) : table de mixage, effets audio, mesure LUFS / true peak, fondus,
 * normalisation, silences, voix off, synchronisation. Les effets passent par api.audioEffect (images clés via
 * info.automate, AudioWorklet de ./worklet.js) et la table de mixage pilote le mixage par piste du moteur
 * (track.mix, solo, muet, sous-groupes, master, limiteur) : même graphe en lecture et à l'export.
 * Voir ./ops.js (opérations) et ./dsp.js (traitements).
 */
import { EFFECTS } from './effects.js';
import { mountPanel } from './panel.js';
import { convertLegacy, fade, crossfade, normalize, cutSilences, silencesOf, audioSel, syncOffset, keepPitch, startRecording } from './ops.js';

export default {
  id: 'audio',
  name: 'Audio',
  version: 1,
  setup(api) {
    api.audioWorklet(new URL('./worklet.js', import.meta.url).href);
    for (const fx of EFFECTS) api.audioEffect(fx);
    // v1 : mixage recopié sur chaque clip (ext.audio) ; v2 : mixage par piste du moteur, conversion au montage.
    api.schema({ version: 2, defaults: () => ({}), migrate: (d, from) => (from < 2 && d.tracks ? { legacy: d } : d) });

    api.command({ id: 'fade-in', label: 'Fondu d’entrée audio', run: (ed, a = {}) => fade(ed, 'in', a.d ?? 0.5) });
    api.command({ id: 'fade-out', label: 'Fondu de sortie audio', run: (ed, a = {}) => fade(ed, 'out', a.d ?? 0.5) });
    api.command({ id: 'crossfade', label: 'Fondu enchaîné audio', run: (ed, a = {}) => crossfade(ed, a.d ?? 0.5) });
    api.command({ id: 'normalize', label: 'Normaliser l’audio', run: (ed, a = {}) => normalize(ed, a.target ?? -1) });
    api.command({ id: 'cut-silences', label: 'Couper les silences', run: (ed, a = {}) => cutSilences(ed, a.threshold ?? -40, a.min ?? 0.4, a.pad ?? 0.05) });
    api.command({
      id: 'detect-silences', label: 'Détecter les silences',
      run(ed, a = {}) {
        const all = audioSel(ed).flatMap((c) => silencesOf(ed, c, a.threshold ?? -40, a.min ?? 0.4));
        const total = all.reduce((s, r) => s + r.b - r.a, 0);
        const msg = all.length ? `${all.length} silence${all.length > 1 ? 's' : ''} (${total.toFixed(1)} s)` : 'Aucun silence.';
        if (a.out) a.out.textContent = msg; else ed.ui.toast(msg);
        return all;
      },
    });
    api.command({ id: 'sync', label: 'Décaler l’audio', run: (ed, a = {}) => syncOffset(ed, a.ms ?? 0) });
    api.command({ id: 'keep-pitch', label: 'Conserver la hauteur malgré la vitesse', run: (ed) => keepPitch(ed) });
    api.command({ id: 'record', label: 'Enregistrer une voix off', async run(ed, a = {}) { if (ed.audioRec) { const s = ed.audioRec; ed.audioRec = null; return s.stop(); } ed.audioRec = await startRecording(ed, a.stream); } });
    api.menu({ menu: 'Timeline', label: 'Fondu d’entrée audio', command: 'fade-in', order: 70 });
    api.menu({ menu: 'Timeline', label: 'Fondu de sortie audio', command: 'fade-out', order: 71 });
    api.menu({ menu: 'Timeline', label: 'Couper les silences', command: 'cut-silences', order: 72 });
    api.menu({ menu: 'Timeline', label: 'Normaliser l’audio', command: 'normalize', order: 73 });
    api.panel({ id: 'panel', title: 'Audio', icon: 'sliders-vertical', zone: 'bottom', order: 60, mount: mountPanel });
    api.onMount((ed) => {
      const convert = () => { if (!ed.project.ext.audio?.legacy) return; ed.mutate('Conversion du mixage audio', convertLegacy); ed.history.clear(); };
      convert();
      return ed.on('change', (e) => { if (e.reason === 'open') convert(); });
    });
    api.onMount(() => {
      const link = Object.assign(document.createElement('link'), { rel: 'stylesheet', href: new URL('./style.css', import.meta.url) });
      document.head.append(link);
      return () => link.remove();
    });
  },
};
