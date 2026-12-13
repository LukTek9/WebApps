/** État partagé entre les panneaux du module (hors projet : sélection, presse-papiers d'attributs). */
export const state = {
  mediaSel: new Set(),   // médias cochés dans Chutiers
  media: null,           // média courant (champs source)
  attrs: null,           // attributs copiés d'un clip
};
export const resetState = () => { state.mediaSel = new Set(); state.media = null; state.attrs = null; };
