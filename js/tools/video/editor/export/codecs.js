/**
 * codecs.js — Choix d'une configuration VideoEncoder H.264 (profil + niveau) acceptée par ce navigateur.
 * Partagé par les modules (rendus intermédiaires, « cuisson ») ; l'exporteur garde pour l'instant sa propre copie.
 *
 *   const cfg = await pickAvc(1920, 1080, 30, { bitrate: 8e6 });           // High → Main → Baseline
 *   const cfg = await pickAvc(w, h, fps, { profiles: ['baseline'] });     // sans images B (Firefox)
 */

/** Niveaux H.264 : [idc, macroblocs max par image, macroblocs max par seconde]. */
export const AVC_LEVELS = [[0x1f, 3600, 108000], [0x28, 8192, 245760], [0x2a, 8704, 522240], [0x33, 36864, 983040], [0x34, 36864, 2073600], [0x3c, 139264, 4177920], [0x3d, 139264, 8355840], [0x3e, 139264, 16711680]];
export const AVC_PROFILES = { high: '6400', main: '4d00', baseline: '42e0' };

/** Chaînes `avc1.PPCCLL` possibles pour w×h à fps, du meilleur profil au plus simple, niveau minimal d'abord. */
export function avcCandidates(w, h, fps, profiles = ['high', 'main', 'baseline']) {
  const mb = Math.ceil(w / 16) * Math.ceil(h / 16);
  const levels = AVC_LEVELS.filter(([, f, s]) => mb <= f && mb * fps <= s).map(([l]) => l.toString(16).padStart(2, '0'));
  return profiles.map((p) => AVC_PROFILES[p] || p).flatMap((p) => levels.map((l) => `avc1.${p}${l}`));
}

/**
 * Première configuration H.264 acceptée par VideoEncoder.isConfigSupported, ou null.
 * opts : bitrate (défaut 0,15 bit par pixel et par image), profiles, et tout champ VideoEncoderConfig (latencyMode…).
 */
export async function pickAvc(w, h, fps, { bitrate, profiles, ...extra } = {}) {
  if (typeof VideoEncoder === 'undefined') return null;
  for (const codec of avcCandidates(w, h, fps, profiles)) {
    const cfg = { codec, width: w, height: h, bitrate: bitrate ?? Math.round(w * h * fps * 0.15), framerate: fps, avc: { format: 'avc' }, ...extra };
    try { if ((await VideoEncoder.isConfigSupported(cfg)).supported) return cfg; } catch { /* suivant */ }
  }
  return null;
}
