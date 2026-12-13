# Module « ia » — fonctions IA à modèles téléchargés à la demande

| Fichier | Rôle |
| --- | --- |
| `index.js` | déclaration du module : schéma, masque « Sujet (IA) », effets cachés, commandes, menu « IA », panneau « IA » |
| `masks.js` | masques de détourage par image : mémoire + stockage local (OPFS), texture de masque du moteur |
| `runtime.js` | couche d'abstraction : fonctions, backends (modèle + moteur), tâche unique annulable avec progression |
| `assets.js` | fichiers des vrais modèles (URL figées, taille, SHA-256) ; téléchargement confirmé, vérifié, annulable, mis en cache |
| `engines.js` | les cinq vrais moteurs, chacun dans son Worker (annuler = arrêter le Worker) |
| `worker.js` | Worker module : charge bibliothèque + modèle depuis des URL blob: (aucun accès réseau), calcule |
| `features.js` | les six fonctions (lecture du clip → moteur → écriture annulable dans le projet) |
| `frames.js` | images et son d'un clip (échantillonnage, rééchantillonnage 16 kHz, WAV) |
| `style.css` | styles du panneau (classes `ia-*`) |

Tests : `node tests/editor/ia.mjs` (moteurs factices, réseau simulé : aucun vrai téléchargement) ;
`node tests/editor/ia.mjs --real <dossier>` ajoute les VRAIS modèles (≈ 470 Mo téléchargés dans un profil
temporaire supprimé à la fin) sur `<dossier>/parole.wav` (parole française) et `<dossier>/portrait.jpg` (une personne
de face), avec mesure des vitesses. Chaque fonction a un délai maximal (au-delà : échec signalé, Worker arrêté,
fonction suivante) ; les résultats s'affichent au fil de l'eau et un navigateur arrêté fait échouer la suite aussitôt.
Côté outil, un téléchargement sans données pendant 60 s échoue avec un message (`STALL_MS`).

## Modèles (téléchargés à la demande, confirmation nom + taille, contrôle SHA-256, calcul local)

| Fonction | Modèle | Bibliothèque | Licence |
| --- | --- | --- | --- |
| Sous-titres | Whisper small (défaut), base ou tiny, ONNX q8 (`onnx-community/whisper-*`, révision figée) | transformers.js 4.3.2 + onnxruntime-web (WASM CPU) | Apache-2.0 / MIT |
| Détourage | MediaPipe `selfie_segmenter` (float16, v1) | `@mediapipe/tasks-vision` 0.10.35 | Apache-2.0 |
| Recadrage | `blaze_face_short_range` + `efficientdet_lite2` float16 (personne si aucun visage) | `@mediapipe/tasks-vision` 0.10.35 | Apache-2.0 |
| Débruitage | RNNoise (modèle 0.2, intégré) | `@jitsi/rnnoise-wasm` 0.2.1 | Apache-2.0 + BSD-3 |
| Résolution | Swin2SR classique ×2 (défaut) ou léger ×2 (fp32, tuiles de 128 px) | transformers.js 4.3.2 | Apache-2.0 |

MediaPipe reste en 0.10.x : les versions 1.x envoient des statistiques d'usage à `odml.pa.googleapis.com`.
De plus, `worker.js` bloque tout accès réseau (fetch, XHR, WebSocket, EventSource, WebTransport) sauf `blob:`/`data:` :
les bibliothèques ne reçoivent que des octets déjà vérifiés et ne peuvent rien envoyer.

URL, tailles et empreintes : `assets.js`. Mono-thread (pas de SharedArrayBuffer). Le cache Storage
`vedit-models-v1` garde les fichiers ; transformers.js et onnxruntime ne sont téléchargés qu'une fois pour Whisper
et Swin2SR. Sous-titres : en plus de `project.ext.ia`, un clip générateur « Sous-titres » du module
`transitions-titres` est créé (ou mis à jour) pour l'incrustation dans l'aperçu et l'export.

Détourage : le modèle segmente CHAQUE image du projet couverte par le clip (masque 256 px de grand côté, en niveaux
de confiance). Les masques sont gardés hors du projet (trop gros pour le JSON) : mémoire de la page puis stockage
privé du navigateur (OPFS, dossier `vedit-ia-masks`, gzip), et rendus par le moteur comme texture de masque
(`api.mask` `ia.sujet`, réglages Seuil et Douceur des bords). Fond transparent : masque du clip ; fond coloré ou
assombri : effet caché `ia.fond` limité au masque inversé. Limites : un projet ouvert sur une autre machine (fichier
.json) n'a pas les masques (le clip reste entier, relancer « Détourer le sujet ») ; mémoire ≈ 50 Ko par image
(1 min à 30 i/s ≈ 90 Mo) ; les anciens masques restent dans le stockage (historique d'annulation).
Les projets existants gardent leur effet `ia.subject` (ellipse), toujours rendu mais retiré de la bibliothèque.

Limite : Swin2SR en WASM mono-thread est lent (Pentium Gold 7505, 2 cœurs : léger 34 s pour une image 320×240
au calme, 8 min machine chargée ; classique ≈ 6× plus lent). Un usage confortable en 1080p demande WebGPU
(onnxruntime « asyncify ») ou le multi-thread (en-têtes COOP/COEP), non branchés ici. Mémoire : les Workers
partagent le processus de la page ; avec peu de RAM, garder un seul gros modèle chargé à la fois.

## Brancher un autre modèle

Les vrais moteurs sont branchés au démarrage (`installEngines`). Pour en remplacer un :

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
- détourage : `clip.ext.ia.seg = { id, n, w, h }` (masques dans `vedit-ia-masks/<id>`) + masque `ia.sujet` dans
  `clip.masks` (fond transparent) ou dans `fx.masks` (inversé) de l'effet `ia.fond` ; ancien format : effet `ia.subject` ;
- recadrage : images clés `x`, `y`, `scale` de `clip.transform`.
