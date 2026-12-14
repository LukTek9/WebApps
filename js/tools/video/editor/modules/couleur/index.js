/**
 * Module « Étalonnage couleur » : primaires (roues lift/gamma/gain/offset, balance des blancs), courbes RVB
 * et teinte, sélection secondaire (qualificateur HSL + fenêtres + flou), LUT 3D, scopes, comparaison avant/après,
 * copie et réinitialisation. Tout est rendu en direct par des shaders du compositeur.
 *
 * LUT : chaque LUT importée devient un effet `couleur.lut<empreinte>` qui lit sa table en texture 3D flottante
 * (rendu exact, taille du fichier gardée : 17³, 33³, 65³). La table est gardée en demi-flottants dans
 * project.ext.couleur.luts pour réenregistrer l'effet à la réouverture du projet. Version 1 du module (table 8 bits
 * 17³ + polynôme) : migrée à l'ouverture vers le format actuel, mêmes identifiants d'effet.
 */
import { PRIMAIRE, COURBES, TEINTE_VS, SECONDAIRE, lutEffect } from './glsl.js';
import { parseLut, packF16, lutTable, lutHash, shrink } from './lut.js';
import { copyGrade, pasteGrade, resetGrade, setSplit, splitValue, firstVideoClip, videoClips, newFx } from './grade.js';
import { mountPrimaires, mountCourbes, mountSecondaire, mountLut, mountScopes } from './panels.js';

export default {
  id: 'couleur',
  name: 'Étalonnage couleur',
  version: 2,
  setup(api) {
    for (const def of [PRIMAIRE, COURBES, TEINTE_VS, SECONDAIRE]) api.effect(def);
    api.schema({
      version: 2,
      defaults: () => ({ luts: {} }),
      // v1 : { name, size (≤ 17), data (8 bits, base64), coef, sqrt, err } → { name, size, f16 }.
      migrate: (data) => ({ ...data, luts: Object.fromEntries(Object.entries(data.luts || {}).map(([id, l]) => [id, l.f16 ? l : { name: l.name, size: l.size, f16: packF16(lutTable(l)) }])) }),
    });

    /** Enregistre (une fois) l'effet d'une LUT du projet (ancien ou nouveau format). */
    const registerLut = (ed, id, l) => {
      if (!ed.registry.effects.has(`couleur.${id}`)) api.effect(lutEffect(id, l.name, { size: l.size, data: lutTable(l) }));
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
        const raw = parseLut(args.text, args.name || 'lut.cube'), lut = { ...raw, ...shrink(raw) };
        const f16 = packF16(lut.data);
        const id = `lut${lutHash(f16)}`;
        const entry = { name: lut.name, size: lut.size, f16 };
        registerLut(ed, id, entry);
        const ids = new Set(videoClips(ed).map((c) => c.id));
        ed.mutate(`Importer la LUT ${lut.name}`, (p) => {
          (p.ext.couleur ||= { v: 2, luts: {} }).luts[id] = entry;
          for (const c of p.clips) if (ids.has(c.id)) c.effects.push(newFx(ed, `couleur.${id}`));
        });
        ed.ui.toast(`LUT « ${lut.name} » (${lut.size}³) importée${ids.size ? ' et appliquée' : ''}.`);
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
        registerLut(ed, id, l);
        applyLut(ed, id, `Appliquer la LUT ${l.name}`);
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
