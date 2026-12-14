# Montage vidéo — socle et contrat des modules

Outil `video-editor` (catégorie Vidéo). 100 % client, sans dépendance : démultiplexeurs MP4/WebM, décodage
WebCodecs, rendu WebGL2, audio WebAudio, muxers MP4/WebM, GIF et ZIP écrits à la main. Seule exception :
l'export MP3 charge lamejs 1.2.1 depuis un CDN au premier usage (aucun navigateur n'encode le MP3), et les vidéos
H.265 que le navigateur ne décode pas chargent un décodeur WASM (voir « Vidéos H.265 »).

Firefox : son encodeur H.264 produit des images B en Main/High (`Mp4Muxer` écrit alors `ctts` et une liste
d'éditions) et n'encode pas l'AAC : le son d'un export MP4 y est en Opus (avertissement affiché), l'export AAC (M4A)
seul y est grisé. `node tests/editor/run.mjs --firefox` passe la suite principale dans Firefox (WebDriver BiDi).

## Arborescence

| Dossier | Rôle |
| --- | --- |
| `core/` | modèle de projet (`project.js`), historique, registre, `Editor`, commandes du cœur, modèles IA |
| `engine/` | démux MP4/WebM, `VideoSource` (WebCodecs), compositeur WebGL2, mixage audio, lecteur ; `engine/hevc/` : H.265 sans décodage natif |
| `export/` | export MP4/WebM/audio/GIF/images, muxers |
| `storage/` | sauvegarde auto (IndexedDB + OPFS), fichier projet |
| `ui/` | panneaux ancrables, menus, raccourcis, dialogues, panneaux du cœur |
| `modules/` | **les modules** (un dossier chacun) + `index.js` (la liste) |

## Ajouter un module (sans conflit de fusion)

1. Créer `modules/<nom>/index.js` (nom = id du module, en minuscules et tirets).
2. Ajouter **une ligne** `'<nom>',` dans `modules/index.js`.

`modules/index.js` est fusionné par git en mode `union` (voir `.gitattributes` à la racine) : deux branches
qui ajoutent chacune leur ligne fusionnent sans conflit. Ne touchez à rien d'autre dans ce fichier.

Ne modifiez pas les fichiers du cœur, `css/theme.css` ni `sw.js` (la `VERSION` du service worker est
incrémentée par l'intégrateur à la publication). Styles d'un module : dans son dossier, chargés par lui
(voir plus bas).

## Forme d'un module

```js
export default {
  id: 'mon-module',          // = nom du dossier
  name: 'Mon module',
  version: 1,
  setup(api) {               // appelé une fois au chargement ; tout passe par api
    api.effect({ ... });
  },
};
```

Les ids déclarés sont préfixés automatiquement : `api.effect({ id: 'flou' })` → `mon-module.flou`.
Pour viser un id d'un autre module ou du cœur, écrire l'id complet (`'core.split'`).

## API (`api.*`)

| Méthode | Déclaration |
| --- | --- |
| `effect(def)` | effet vidéo GLSL : `{ id, name, category?, params, shader, textures?, frames?, canvas?, hidden? }` |
| `audioEffect(def)` | effet audio : `{ id, name, params, create(audioCtx, values, info) → { input, output, latency? } }` |
| `audioWorklet(url)` | module AudioWorklet chargé avant tout mixage (lecture et export) |
| `mask(def)` | masque : `{ id, name, params, glsl: 'float mask(vec2 uv)', textures? }` → `clip.masks`, `fx.masks` |
| `clipDecoration(def)` | décoration des clips de la timeline : `{ id, render(clip, el, editor, track) → nettoyage? }` |
| `timelineOverlay(def)` | calque sur la timeline : `{ id, mount(layer, ctx) → nettoyage?, pointerdown?(e, hit, ctx) → true }` |
| `previewOverlay(def)` | calque sur l'aperçu (poignées) : `{ id, mount(layer, ctx) → nettoyage? }` |
| `generator(def)` | clip généré (titre, mire…) : `{ id, name, duration?, params, draw(ctx2d, { params, time, duration, width, height }) }` |
| `transition(def)` | transition d'entrée/sortie : `{ id, name, duration?, params?, glsl }` |
| `blend(def)` | mode de fusion : `{ id, name, glsl }` |
| `panel(def)` | panneau : `{ id, title, icon?, zone, order?, mount(el, editor) → nettoyage? }` ; zone : left, center, right ou bottom |
| `command(def)` | `{ id, label, run(editor, args), enabled?(editor) }` |
| `shortcut(def)` | `{ keys, command }` ; keys : `Ctrl+Shift+K`, `K`, `Alt+ArrowLeft`… |
| `menu(def)` | `{ menu, label, command, order? }` ; menu : Fichier, Édition, Lecture, Timeline, Effets, Affichage ou nouveau |
| `schema(def)` | données projet : `{ version, defaults(), migrate?(data, depuisVersion) }` → `project.ext['<module>']` |
| `model(def)` | modèle IA à télécharger : `{ id, name, url, size }` |
| `onMount(fn)` | code lancé au montage : `fn(editor) → nettoyage?` |

### Paramètres

`{ key, label, type, default, ... }` avec `type` : `range` (`min`, `max`, `step`), `checkbox`, `color` (`#rrggbb`),
`select` (`options: [{ value, label }]`), `text` (`multiline?`). `range` et `color` sont animables (images clés).
Inspecteur : `hidden: true` (ou `hidden: (valeurs) => booléen`, réévalué à chaque modification) masque le paramètre
(l'uniforme reste déclaré) ; `group: 'Nom'` range les paramètres consécutifs du même groupe dans un bloc repliable.
Une définition (effet, transition…) avec `hidden: true` n'apparaît pas dans la bibliothèque ni dans « Ajouter ».

### Shaders

Le cœur déclare l'en-tête ; le module écrit `main()` :

```glsl
// fournis : in vec2 v_uv; out vec4 outColor; uniform sampler2D u_src, u_orig;
// uniform vec2 u_res; uniform float u_time; uniform int u_pass; + uniform u_<clé> par paramètre
// (float pour range/checkbox/select, vec3 pour color)
void main() { vec4 c = texture(u_src, v_uv); outColor = vec4(1.0 - c.rgb, c.a); }
```

Plusieurs passes : `shader: [passe0, passe1]` (`u_src` = sortie précédente, `u_orig` = entrée de l'effet).
Couleurs non prémultipliées, repère GL (origine en bas à gauche).

### Textures (LUT 3D, masques, motifs)

`textures: { <nom>: descripteur }` sur un effet (et sur un masque) déclare `uniform sampler2D u_<nom>` ou
`uniform highp sampler3D u_<nom>`. Descripteur statique `{ type: '2d' | '3d', data, width, height, depth? | size,
filter?: 'linear' | 'nearest', wrap?: 'clamp' | 'repeat' }`, image `{ type: '2d', image }` (ImageBitmap, canvas…), ou
dynamique `{ type, get(ctx) }` → descripteur (ou promesse), `ctx = { clip, fx, values, time, width, height, project, scale }`.

- `data` : `Uint8Array` (8 bits) ou `Float32Array` (flottant 16 bits, filtrable : LUT exactes) ; canaux = longueur /
  nombre de texels (1 à 4). 2D : première ligne = haut de l'image. 3D : index `r + g·N + b·N²` (ordre des `.cube`).
- La texture est envoyée au GPU une fois par objet descripteur ; renvoyer le même objet = aucun envoi. Pour un
  contenu modifié en place (canvas), incrémenter `version`.
- Avec une texture 3D, l'en-tête fournit `vec3 ve_lut3d(highp sampler3D t, vec3 c)` (échantillonnage aux centres des
  texels). Les tableaux GLSL constants (LUT dans le shader) cassent ANGLE/Direct3D : passer par une texture.

```js
api.effect({ id: 'lut', name: 'LUT', params: [],
  textures: { lut: { type: '3d', size: 33, data: table /* Float32Array 33³×3 */ } },
  shader: 'void main() { vec4 c = texture(u_src, v_uv); outColor = vec4(ve_lut3d(u_lut, c.rgb), c.a); }' });
```

### Images voisines (flou de mouvement, débruitage temporel, ralenti par flux optique)

`frames: [-1, 1]` sur un effet déclare `uniform sampler2D u_prev, u_next` (±2 → `u_prev2`, `u_next2`… jusqu'à ±8),
`uniform float u_phase` et `u_frameDt`. Chaque voisine est la source du même clip à t ± k images du projet,
ajustée au même cadre que `u_src`, **sans les effets** du clip, bornée au clip (au bord : première/dernière image).
`frames: { offsets: [-1, 1], unit: 'source' }` : voisines en images **de la source** autour de l'image affichée, et
`u_phase` (0 à 1) = position du temps média entre l'image courante et la suivante (ralenti fluide : interpoler
`u_src` → `u_next` selon `u_phase`). Le tampon du décodeur est agrandi d'office pour la lecture continue.

```js
api.effect({ id: 'trainee', name: 'Flou temporel', params: [], frames: [-1, 1],
  shader: 'void main() { outColor = (texture(u_prev, v_uv) + texture(u_src, v_uv) + texture(u_next, v_uv)) / 3.0; }' });
```

### Débordement dans les bandes noires

`canvas: 'project'` sur un effet : avant lui, le calque (image ajustée) est placé au centre d'un calque à la taille
du projet, transparent autour. L'effet (et les suivants) dessinent partout ; `uniform vec4 u_content` (déclaré pour
cet effet) donne le rectangle de l'image en uv GL (x0, y0, x1, y1). La transformation du cœur s'applique ensuite au
calque entier.

### Masques (détourage, masque limité à un effet)

`api.mask({ id, name, params, glsl: 'float mask(vec2 uv)', textures? })` : couverture 0 à 1 dans le repère du calque
(uv GL, origine en bas à gauche ; `vec2(uv.x, 1.0 - uv.y)` pour partir du haut). Masques du cœur : `core.rect`,
`core.ellipse` (cx, cy, w, h, feather, de 0 à 1 depuis le haut à gauche). Instances dans le projet, format animable :

- `clip.masks = [{ id, type, enabled, mode?, invert?, params, keyframes }]` : multiplie l'alpha du calque après
  les effets (détourage) ;
- `fx.masks = [...]` (même format, sur un effet) : l'effet ne s'applique que dans le masque.

`mode` : `add` (union, défaut), `subtract`, `intersect`, dans l'ordre de la liste. Un masque par image (IA) :
`textures: { seg: { type: '2d', get: async ({ clip, time, width, height }) => ({ data, width, height }) } }` et
`glsl: 'float mask(vec2 uv) { return texture(u_seg, uv).r; }'`.

```js
editor.mutate('Masque', (p) => { p.clips.find((c) => c.id === id).masks = [
  { id: 'm1', type: 'core.ellipse', enabled: true, params: { cx: 0.5, cy: 0.4, w: 0.3, h: 0.5, feather: 0.05 }, keyframes: {} }]; });
```

### Fondu enchaîné entre deux clips voisins

`clip.transitions.in = { type, duration, params, cross: true }` sur le clip B qui suit **sans trou** un clip A de la
même piste : la transition est centrée sur la coupe (A prolongé de d/2 après sa fin avec les images au-delà de son
point de sortie, ou figé ; B commencé d/2 avant). `under` = image avec A, `over` = B posé dessus : toutes les
transitions existantes s'appliquent. Module de la transition absent : fondu simple. Sans voisin : entrée classique.

### Audio : automation des effets, mixage par piste, latence

`create(ctx, valeurs, info)` : `valeurs` = paramètres à l'instant de départ (images clés comprises) ; `info` =
`{ clip, fx, rate, start, end (temps local du clip), at(tLocal) → temps contexte, local(tContexte) → temps local,
value(clé, tLocal), automate(audioParam, clé, map?) }`. `automate` programme les images clés de l'effet sur un
AudioParam (rampes linéaires ; avec `map`, courbe échantillonnée toutes les 10 ms). Une image clé posée pile à la fin
du clip est jouée. Le nœud renvoyé peut déclarer `latency` (secondes) : la source part plus tôt d'autant.
Mesure : un ScriptProcessor de 512 échantillons retarde de **1024** échantillons (21 ms à 48 kHz).

```js
api.audioEffect({ id: 'niveau', name: 'Niveau', params: [{ key: 'db', label: 'Gain (dB)', type: 'range', min: -60, max: 12, default: 0 }],
  create(ctx, v, info) { const g = ctx.createGain(); info.automate(g.gain, 'db', (db) => 10 ** (db / 20)); return { input: g, output: g }; } });
```

`api.audioWorklet(url)` : module AudioWorklet chargé dans chaque contexte (lecture et export) avant le mixage ;
`new AudioWorkletNode(ctx, 'nom')` est alors utilisable dans `create`.

Mixage par piste dans le moteur (tous facultatifs, neutres par défaut ; un clip ajouté est mixé par sa piste) :
`track.mix = { params: { volume, pan }, keyframes }` (temps timeline), `track.solo`, `track.muted`, `track.bus` ;
`project.mix = { master: { params: { volume }, keyframes }, limiter: { enabled, threshold: dBFS, release }, buses:
[{ id, name, muted?, mix }] }`. Pendant la lecture, `editor.audio.meter(idPiste | idBus | 'master')` → AnalyserNode.

Transition : `glsl` définit `vec4 transition(vec4 under, vec4 over, float p, vec2 uv)` (p : 0 → 1 à l'entrée,
1 → 0 à la sortie). Fusion : `glsl` définit `vec3 blend(vec3 src, vec3 dst)`.

## L'objet `editor`

- `editor.project` : le projet (lecture). **Toute modification** passe par
  `editor.mutate('Libellé', (p) => { ... })` → annulable, sauvegardée, aperçu rafraîchi.
  Gestes continus : `editor.begin()`, modifications + `editor.touch()`, puis `editor.commit('Libellé')`.
- `editor.exec(id, args)`, `editor.select(ids)`, `editor.selectedClips()`, `editor.seek(t)`, `editor.time`.
- `editor.on('change' | 'selection' | 'time' | 'media' | 'play' | 'layout', fn)` → renvoie le désabonnement.
- `editor.pool.get(mediaId)` → `{ file, info, video, image, audio }` ; `editor.addMediaToTimeline(id, t)`,
  `editor.addGenerator(type, t)`, `editor.importFiles(files)`.
- `editor.ui.toast(msg, 'error'?)`, `await editor.ui.confirm({ title, body, ok })`.
- `await editor.models.ensure('<module>.<modèle>')` → `ArrayBuffer` : demande l'accord (nom + taille),
  télécharge une seule fois, garde en cache ; rejette `AbortError` si refus.
- Données libres par clip : `clip.ext['<module>']`.
- `editor.on('registry', ({ kind, id }) => …)` : déclaration faite après le montage (la bibliothèque, l'inspecteur,
  les calques et décorations se mettent à jour seuls).
- `editor.view.compare = { position: 0.5 }` (ou commande `core.compare`, bouton de l'aperçu) : aperçu partagé,
  gauche sans effets, droite avec ; hors projet, jamais exporté.

### Timeline et aperçu : décorations, poignées, calques

- `api.clipDecoration({ id, render(clip, el, editor, track) })` : appelé pour chaque clip à chaque rendu de la
  timeline ; ajouter des éléments à `el` (le nœud `.ve-clip`). Un élément portant `data-ve-handle` n'est jamais
  pris par la timeline (pas de sélection ni de glisser) : la poignée gère ses propres évènements.
- `api.timelineOverlay({ id, mount(layer, ctx), pointerdown?(e, hit, ctx) })` : `layer` couvre la grille (clics
  transparents : mettre `pointer-events: auto` sur ses propres éléments). `ctx = { editor, layer, headWidth, xOf(t),
  tOf(clientX), rows(), clipNode(id), onRender(fn) → désabonnement }`. `pointerdown` reçoit `hit = { t, track, clip,
  ruler }` avant la timeline ; renvoyer `true` consomme le clic (outil de module : glisser, slip…).
- `api.previewOverlay({ id, mount(layer, ctx) })` : `layer` est posé exactement sur l'image de l'aperçu.
  `ctx = { editor, layer, canvas, toScreen(x, y), fromScreen(clientX, clientY), clipBox(clipId), layerToProject(box,
  u, v), projectToLayer(box, x, y), onRender(fn) }` : px projet ↔ calque d'aperçu, et point (u, v) du calque d'un
  clip (repère des masques, depuis le haut à gauche) ↔ px projet, transformation du clip comprise.

```js
api.previewOverlay({ id: 'centre', mount(layer, ctx) {
  const dot = Object.assign(document.createElement('button'), { className: 'mon-module-poignee', ariaLabel: 'Centre du masque' });
  dot.style.pointerEvents = 'auto'; layer.append(dot);
  return ctx.onRender(() => {
    const id = ctx.editor.selectedClips()[0]?.id, box = id && ctx.clipBox(id);
    dot.hidden = !box; if (!box) return;
    const p = ctx.toScreen(...Object.values(ctx.layerToProject(box, 0.5, 0.5)));
    dot.style.transform = `translate(${p.left}px, ${p.top}px)`;
  });
} });
```

## Modèle de projet (v1)

`{ schema, version, id, name, settings: { width, height, fps, sampleRate, background }, media[], tracks[],
clips[], markers[], ext{} }`. Clip : `{ id, trackId, mediaId | generator, start, in, out, speed, enabled, link,
transform, audio, effects[], audioEffects[], blend, transitions: { in, out }, ext }`. Durée = `(out - in) / speed`.
Enregistrement animable : `{ params: {}, keyframes: { clé: [{ t, v }] } }` (t local au clip).
Changement de format : incrémenter `VERSION` dans `core/project.js` et ajouter la migration.

## Styles d'un module

Classes préfixées par l'id du module. Feuille propre chargée dans `onMount` :

```js
api.onMount(() => {
  const link = Object.assign(document.createElement('link'), { rel: 'stylesheet', href: new URL('./style.css', import.meta.url) });
  document.head.append(link);
  return () => link.remove();
});
```

Accessibilité attendue : focus visible, cibles 44 px au tactile, contraste AA, libellés en français.

## Exemples

`modules/base-adjust` (effet + commande + raccourci + menu) et `modules/simple-title` (générateur + panneau
+ schéma de données + commande).

## Vidéos H.265 (HEVC)

Si WebCodecs décode le H.265 (Edge/Chrome avec matériel), rien ne change. Sinon (Firefox…), à l'import :

1. Décodeur `@hevcjs/core` 1.9.2 (MIT) : `hevc-decode.js` (48 170 octets) + `hevc-decode.wasm` (344 949 octets) sur
   jsDelivr, version figée. Téléchargé après accord (nom + taille), vérifié par SHA-256 (`HEVC_DECODER` dans
   `engine/hevc/index.js`), gardé dans le cache `vedit-models-v1`. Changer de version = nouvelles empreintes.
2. Conversion dans un Worker (`engine/hevc/worker.js`, sans SharedArrayBuffer) en copie légère : petit côté 720 px
   max, H.264 Baseline en MP4 (sinon VP9/VP8 en WebM ; Main/High en dernier : images B sous Firefox), mêmes instants d'image.
   En arrière-plan, sans dialogue : le média entre tout de suite dans le projet et le panneau Médias affiche
   « En cours de conversion » (progression, temps restant, Annuler) ; une conversion à la fois, les autres
   « En attente » (`queueProxy`, état dans `editor.conversions`, événement `conversion`). Ses clips se posent
   aussitôt (hachurés sur la timeline) : son et export depuis l'original, pas d'image d'aperçu avant la fin.
   Annuler arrête le Worker et garde le média sans copie (bouton « Convertir » pour relancer).
3. La copie est stockée à côté de l'original (`<id>.proxy`, écrite une fois complète) : la reprise du projet ne
   reconvertit pas ; page fermée pendant une conversion : elle reprend seule à la réouverture.
4. L'aperçu, les modules et la timeline utilisent la copie (`pool.get(id).video`) ; `pool.get(id).hevc` garde
   l'original. L'export relit l'original en pleine qualité (`HevcSource`) ; en cas d'échec, il exporte depuis la
   copie et l'indique dans ses avertissements.

Limites : 4:2:0 seulement, 10 bits ramenés à 8 bits sans conversion HDR (PQ/HLG), rotation des vidéos de téléphone
ignorée comme pour le H.264, décodage sur un seul cœur. Vitesse mesurée (4 cœurs, sans matériel, Edge 159 et
Firefox 162) : conversion 720p ≈ 0,9× temps réel, 1080p ≈ 0,5 à 0,6× ; décodage pleine résolution 38–42 i/s en 720p,
18–23 i/s en 1080p. 4K : environ 4 fois plus lent que le 1080p.

## Tests

Lanceur commun : `tests/editor/harness.mjs` (serveur statique, Edge/Chrome headless, client DevTools). À la fermeture,
il arrête tout le navigateur lancé (sous Windows : arbre de processus, puis processus restants de son profil) et
vérifie que le port de débogage (`--port` + 1000) est libéré. Il refuse de démarrer sur un port déjà occupé.

```js
import { main } from './harness.mjs';
main({ name: 'mon-module', port: 8790 }, async (s) => {
  await s.open('#video-editor');
  s.report(await s.cdp.eval(`import('${s.base}tests/editor/ma-page.js').then((m) => m.run())`));
}); // bilan, erreurs console, fermeture propre, code de sortie
```

Encodage H.264 dans un module : `pickAvc(w, h, fps, { bitrate?, profiles? })` de `export/codecs.js` renvoie la première
configuration VideoEncoder acceptée (High → Main → Baseline ; `profiles: ['baseline']` évite les images B), ou null.

Extensions du moteur : `node tests/editor/moteur.mjs [--only textures,audio]` (ANGLE Direct3D 11 sous Windows).

`node tests/editor/run.mjs` (Edge ou Chrome headless, aucun paquet à installer). H.265 : `node tests/editor/hevc.mjs`
(télécharge le vrai décodeur ; vidéo de test `tests/editor/fixtures/hevc-1080p.mp4`, encodée par x265). Conversions en
arrière-plan et message de lenteur (hauteur de l'aperçu stable) : `node tests/editor/conv-fond.mjs`. Options : `--port`,
`--browser <chemin>`, `--shots <dossier>`, `--headed`.
