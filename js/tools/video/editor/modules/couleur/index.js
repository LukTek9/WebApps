/**
 * Module « Étalonnage couleur » : primaires (roues lift/gamma/gain/offset, balance des blancs), courbes RVB
 * et teinte, sélection secondaire (qualificateur HSL + fenêtres + flou), LUT 3D, scopes, comparaison avant/après,
 * copie et réinitialisation. Tout est rendu en direct par des shaders du compositeur.
 *
 * LUT : l'API d'effet n'accepte que des uniformes scalaires (pas de texture). Chaque LUT importée devient donc
 * un effet `couleur.lut<empreinte>` dont le shader porte un polynôme ajusté sur la table (voir lut.js) ; table et
 * coefficients sont gardés dans project.ext.couleur.luts pour réenregistrer l'effet à la réouverture du projet.
 * Avant tout enregistrement, le shader est compilé à part : s'il échoue, message et aucun effet (pas d'erreur de rendu).
 */
import { PRIMAIRE, COURBES, TEINTE_VS, SECONDAIRE, lutEffect } from './glsl.js';
import { parseLut, packLut, unpackLut, lutHash, shrink, fitLut, MONOMIALS } from './lut.js';
import { copyGrade, pasteGrade, resetGrade, setSplit, splitValue, firstVideoClip, videoClips, newFx } from './grade.js';
import { mountPrimaires, mountCourbes, mountSecondaire, mountLut, mountScopes } from './panels.js';

export default {
  id: 'couleur',
  name: 'Étalonnage couleur',
  version: 1,
  setup(api) {
    for (const def of [PRIMAIRE, COURBES, TEINTE_VS, SECONDAIRE]) api.effect(def);
    api.schema({ version: 1, defaults: () => ({ luts: {} }) });

    /** Compile le shader d'un effet dans un contexte à part : faux si ce GPU le refuse (aucune erreur console). */
    let probe = null;
    const compiles = (ed, def) => {
      if (!ed.compositor) return true; // pas d'aperçu : le cœur affichera son propre message WebGL
      probe ||= new OffscreenCanvas(1, 1).getContext('webgl2');
      if (!probe) return true;
      const gl = probe, prog = gl.createProgram(), shaders = [];
      const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); gl.attachShader(prog, s); shaders.push(s); };
      sh(gl.VERTEX_SHADER, '#version 300 es\nin vec2 a_pos; out vec2 v_uv;\nvoid main() { v_uv = a_pos * 0.5 + 0.5; gl_Position = vec4(a_pos, 0.0, 1.0); }');
      sh(gl.FRAGMENT_SHADER, ed.compositor.effectShader(def, 0));
      gl.bindAttribLocation(prog, 0, 'a_pos');
      gl.linkProgram(prog);
      const good = !!gl.getProgramParameter(prog, gl.LINK_STATUS) && !gl.isContextLost();
      shaders.forEach((s) => gl.deleteShader(s));
      gl.deleteProgram(prog);
      return good;
    };
    const refused = new Set();
    /** Enregistre (une fois) l'effet d'une LUT du projet ; faux si le shader ne compile pas ici. */
    const registerLut = (ed, id, l) => {
      if (ed.registry.effects.has(`couleur.${id}`)) return true;
      if (refused.has(id)) return false;
      const fit = l.coef ? l : fitLut({ size: l.size, data: unpackLut(l.data) }); // projets sans coefficients
      const def = lutEffect(id, l.name, fit, MONOMIALS);
      if (!compiles(ed, def)) {
        refused.add(id);
        ed.ui.toast(`LUT « ${l.name} » : ce processeur graphique ne sait pas l’afficher.`, 'error');
        return false;
      }
      api.effect(def);
      return true;
    };
    const syncLuts = (ed) => { for (const [id, l] of Object.entries(ed.project.ext.couleur?.luts || {})) registerLut(ed, id, l); };
    const applyLut = (ed, id, label) => {
      const ids = new Set(videoClips(ed).map((c) => c.id));
      ed.mutate(label, (p) => { for (const c of p.clips) if (ids.has(c.id)) c.effects.push(newFx(ed, `couleur.${id}`)); });
    };

    api.command({
      id: 'importer-lut',
      label: 'Importer une LUT…',
      /** args facultatifs { name, text } (sinon : sélecteur de fichier). */
      async run(ed, args) {
        if (!args?.text) {
          const input = Object.assign(document.createElement('input'), { type: 'file', accept: '.cube,.3dl' });
          input.addEventListener('change', async () => {
            const f = input.files?.[0];
            if (f) ed.exec('couleur.importer-lut', { name: f.name, text: await f.text() });
          });
          input.click();
          return;
        }
        const lut = parseLut(args.text, args.name || 'lut.cube');
        const small = shrink(lut);
        const data = packLut(small.data);
        const id = `lut${lutHash(data)}`;
        const fit = fitLut(lut);
        const entry = { name: lut.name, size: small.size, data, coef: fit.coef, sqrt: fit.sqrt, err: Math.round(fit.rms * 2550) / 10 };
        if (!registerLut(ed, id, entry)) return null;
        const ids = new Set(videoClips(ed).map((c) => c.id));
        ed.mutate(`Importer la LUT ${lut.name}`, (p) => {
          (p.ext.couleur ||= { v: 1, luts: {} }).luts[id] = entry;
          for (const c of p.clips) if (ids.has(c.id)) c.effects.push(newFx(ed, `couleur.${id}`));
        });
        const approx = fit.max * 255 > 8 ? ` (approchée : écart moyen ${entry.err}/255)` : '';
        ed.ui.toast(`LUT « ${lut.name} » importée${ids.size ? ' et appliquée' : ''}${approx}.`);
        return id;
      },
    });
    api.command({
      id: 'appliquer-lut',
      label: 'Appliquer une LUT',
      run(ed, { id } = {}) {
        const l = ed.project.ext.couleur?.luts?.[id];
        if (!l) return;
        if (!firstVideoClip(ed)) { ed.ui.toast('Sélectionnez un clip vidéo.'); return; }
        if (registerLut(ed, id, l)) applyLut(ed, id, `Appliquer la LUT ${l.name}`);
      },
    });
    api.command({ id: 'copier', label: 'Copier l’étalonnage', run: (ed) => copyGrade(ed) });
    api.command({ id: 'coller', label: 'Coller l’étalonnage', run: (ed) => pasteGrade(ed) });
    api.command({ id: 'reinitialiser', label: 'Réinitialiser l’étalonnage', run: (ed) => resetGrade(ed) });
    api.command({
      id: 'comparer',
      label: 'Comparer avant/après',
      run: (ed, args) => setSplit(ed, args?.value ?? (splitValue(firstVideoClip(ed)) > 0 ? 0 : 0.5)),
    });
    api.command({
      id: 'etalonner',
      label: 'Étalonner le clip',
      run: (ed) => ed.exec('core.apply-effect', { kind: 'effect', type: 'couleur.primaire' }),
    });

    api.menu({ menu: 'Couleur', label: 'Étalonner le clip', command: 'etalonner', order: 10 });
    api.menu({ menu: 'Couleur', label: 'Copier l’étalonnage', command: 'copier', order: 20 });
    api.menu({ menu: 'Couleur', label: 'Coller l’étalonnage', command: 'coller', order: 21 });
    api.menu({ menu: 'Couleur', label: 'Réinitialiser l’étalonnage', command: 'reinitialiser', order: 22 });
    api.menu({ menu: 'Couleur', label: 'Comparer avant/après', command: 'comparer', order: 30 });
    api.menu({ menu: 'Couleur', label: 'Importer une LUT…', command: 'importer-lut', order: 40 });

    api.panel({ id: 'primaires', title: 'Couleur', icon: 'palette', zone: 'right', order: 20, mount: mountPrimaires });
    api.panel({ id: 'courbes', title: 'Courbes', icon: 'spline', zone: 'right', order: 21, mount: mountCourbes });
    api.panel({ id: 'secondaire', title: 'Secondaire', icon: 'pipette', zone: 'right', order: 22, mount: mountSecondaire });
    api.panel({ id: 'lut', title: 'LUT', icon: 'box', zone: 'right', order: 23, mount: mountLut });
    api.panel({ id: 'scopes', title: 'Scopes', icon: 'activity', zone: 'left', order: 30, mount: mountScopes });

    api.onMount((ed) => {
      const link = Object.assign(document.createElement('link'), { rel: 'stylesheet', href: new URL('./style.css', import.meta.url) });
      document.head.append(link);
      syncLuts(ed);
      // Projet rouvert, annulation… : l'effet de chaque LUT doit exister avant le rendu.
      const off = ed.on('change', (e) => { if (e.reason !== 'live') syncLuts(ed); });
      return () => { off(); link.remove(); };
    });
  },
};
