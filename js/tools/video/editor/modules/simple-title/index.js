/**
 * Module témoin « Titre simple » : un générateur (texte dessiné en Canvas 2D, apparition animée),
 * un panneau, une commande + menu, et des données projet versionnées (project.ext['simple-title']).
 */
const FONT = 'Inter, system-ui, sans-serif';

export default {
  id: 'simple-title',
  name: 'Titre simple',
  version: 1,
  setup(api) {
    api.generator({
      id: 'title',
      name: 'Titre',
      duration: 4,
      params: [
        { key: 'text', label: 'Texte', type: 'text', multiline: true, default: 'Titre' },
        { key: 'size', label: 'Taille', type: 'range', min: 12, max: 400, step: 1, default: 120 },
        { key: 'color', label: 'Couleur', type: 'color', default: '#ffffff' },
        { key: 'bold', label: 'Gras', type: 'checkbox', default: true },
        { key: 'align', label: 'Position', type: 'select', options: [{ value: 'center', label: 'Centre' }, { value: 'bottom', label: 'Bas' }, { value: 'top', label: 'Haut' }], default: 'center' },
        { key: 'fade', label: 'Fondu (s)', type: 'range', min: 0, max: 3, step: 0.05, default: 0.5 },
      ],
      /** Dessin en pixels projet (le cœur gère l'échelle du rendu). */
      draw(ctx, { params, time, duration, width, height }) {
        const fade = Number(params.fade) || 0;
        const a = fade > 0 ? Math.min(1, time / fade, (duration - time) / fade) : 1;
        const lines = String(params.text ?? '').split('\n');
        const size = Number(params.size) || 120;
        ctx.globalAlpha = Math.max(0, a);
        ctx.fillStyle = params.color || '#ffffff';
        ctx.font = `${params.bold ? 700 : 400} ${size}px ${FONT}`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.shadowColor = 'rgba(0,0,0,0.6)';
        ctx.shadowBlur = size * 0.08;
        const lh = size * 1.2, block = lh * lines.length;
        const y0 = params.align === 'top' ? height * 0.12 : params.align === 'bottom' ? height * 0.88 - block : (height - block) / 2;
        // Montée de quelques pixels pendant le fondu d'entrée.
        const rise = fade > 0 && time < fade ? (1 - time / fade) * size * 0.25 : 0;
        lines.forEach((l, i) => ctx.fillText(l, width / 2, y0 + lh * (i + 0.5) + rise));
      },
    });

    // Données projet du module : texte par défaut des nouveaux titres (annulable, sauvegardé avec le projet).
    api.schema({ version: 1, defaults: () => ({ defaultText: 'Titre' }) });

    api.command({
      id: 'add',
      label: 'Ajouter un titre',
      run(editor) {
        const id = editor.addGenerator('simple-title.title');
        const text = editor.project.ext['simple-title']?.defaultText;
        if (id && text) editor.mutate('Texte du titre', (p) => { p.clips.find((c) => c.id === id).generator.params.text = text; });
      },
    });
    api.shortcut({ keys: 'Alt+T', command: 'add' });
    api.menu({ menu: 'Effets', label: 'Ajouter un titre', command: 'add', order: 10 });

    api.panel({
      id: 'panel',
      title: 'Titres',
      icon: 'type',
      zone: 'right',
      order: 50,
      mount(el, editor) {
        const input = document.createElement('input');
        input.type = 'text';
        input.id = 'simple-title-default';
        const label = document.createElement('label');
        label.htmlFor = input.id;
        label.textContent = 'Texte par défaut';
        const add = document.createElement('button');
        add.type = 'button';
        add.className = 'btn btn-primary';
        add.textContent = 'Ajouter un titre';
        add.addEventListener('click', () => editor.exec('simple-title.add'));
        input.addEventListener('change', () => editor.mutate('Texte par défaut', (p) => { p.ext['simple-title'].defaultText = input.value; }));
        const sync = () => { input.value = editor.project.ext['simple-title']?.defaultText ?? ''; };
        el.classList.add('ve-insp');
        const box = document.createElement('div');
        box.className = 've-param';
        box.append(label, input);
        el.append(box, add);
        sync();
        return editor.on('change', (e) => e.reason !== 'live' && sync());
      },
    });
  },
};
