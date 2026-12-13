# Module « ia » — fonctions IA à modèles téléchargés à la demande

| Fichier | Rôle |
| --- | --- |
| `index.js` | déclaration du module : schéma, effet « Sujet isolé », commandes, menu « IA », panneau « IA » |
| `runtime.js` | couche d'abstraction : fonctions, backends (modèle + moteur), tâche unique annulable avec progression |
| `features.js` | les six fonctions (lecture du clip → moteur → écriture annulable dans le projet) |
| `frames.js` | images et son d'un clip (échantillonnage, rééchantillonnage 16 kHz, WAV) |
| `style.css` | styles du panneau (classes `ia-*`) |

Tests : `node tests/editor/ia.mjs` (moteurs factices, réseau simulé : aucun vrai téléchargement).

## Brancher un modèle

Aucune URL réelle n'est codée dans cette version : les cinq fonctions à modèle affichent « Modèle pas encore
activé ». Seule la détection de scènes (calcul local) fonctionne sans téléchargement. Pour brancher un moteur :

```js
editor.ia.register('transcribe', {
  model: { id: 'whisper-base', name: 'Whisper base', url: 'https://…', size: 12345678 },
  create: async (bytes, { signal }) => ({ transcribe: async (pcm16k, { language, onProgress, signal }) => [...] }),
});
```

Le modèle passe par `editor.models.ensure` : confirmation (nom + taille) avant chaque téléchargement, puis
cache du navigateur. Interfaces des moteurs : voir l'en-tête de `runtime.js`.

## Données projet : `project.ext.ia` (version 1)

```js
{
  v: 1,
  subtitleTracks: [{
    id: 'sub_…',
    name: 'Sous-titres — clip.mp4',
    lang: 'fr',            // code ISO 639-1, ou 'auto'
    clipId: 'clp_…',       // clip transcrit (informatif)
    mediaId: 'med_…',
    cues: [{ id: 'cue_…', start: 1.0, end: 1.9, text: 'Bonjour' }], // secondes de TIMELINE, triées, sans chevauchement
  }],
}
```

Lecture par un autre module (titres, export) : `editor.project.ext.ia?.subtitleTracks ?? []`. Les temps sont
absolus sur la timeline : ils ne suivent pas le clip s'il est déplacé après la transcription.

Autres écritures :
- marqueurs de scènes : `project.markers[]` avec `source: 'ia.scenes:<clipId>'` ;
- débruitage : `clip.ext.ia.originalMediaId` (son d'origine, pour « Son d'origine ») ;
- détourage : effet `ia.subject` (ellipse animée `cx, cy, rx, ry`, repère GL 0..1) ;
- recadrage : images clés `x`, `y`, `scale` de `clip.transform`.
