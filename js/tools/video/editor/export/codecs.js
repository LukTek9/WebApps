/**
 * codecs.js — Choix d'une configuration VideoEncoder H.264 (profil + niveau) acceptée par ce navigateur.
 * Partagé par l'exporteur et les modules (rendus intermédiaires, « cuisson »).
 *
 *   const cfg = await pickAvc(1920, 1080, 30, { bitrate: 8e6 });           // High → Main → Baseline
 *   const cfg = await pickAvc(w, h, fps, { profiles: ['baseline'] });     // sans images B (Firefox)
 */

/** Niveaux H.264 : [idc, macroblocs max par image, macroblocs max par seconde, débit max en kbit/s (Baseline/Main ; High ×1,25)]. */
export const AVC_LEVELS = [[0x1f, 3600, 108000, 14000], [0x28, 8192, 245760, 20000], [0x29, 8192, 245760, 50000], [0x2a, 8704, 522240, 50000], [0x33, 36864, 983040, 240000], [0x34, 36864, 2073600, 240000], [0x3c, 139264, 4177920, 240000], [0x3d, 139264, 8355840, 480000], [0x3e, 139264, 16711680, 800000]];
export const AVC_PROFILES = { high: '6400', main: '4d00', baseline: '42e0' };

/** Chaînes `avc1.PPCCLL` possibles pour w×h à fps (et au débit donné), du meilleur profil au plus simple, niveau minimal d'abord. */
export function avcCandidates(w, h, fps, profiles = ['high', 'main', 'baseline'], bitrate = 0) {
  const mb = Math.ceil(w / 16) * Math.ceil(h / 16);
  return profiles.map((p) => AVC_PROFILES[p] || p).flatMap((p) => AVC_LEVELS
    .filter(([, f, s, br]) => mb <= f && mb * fps <= s && bitrate <= br * (p === '6400' ? 1250 : 1000))
    .map(([l]) => `avc1.${p}${l.toString(16).padStart(2, '0')}`));
}

/**
 * Première configuration H.264 acceptée par VideoEncoder.isConfigSupported, ou null.
 * opts : bitrate (défaut 0,15 bit par pixel et par image), profiles, et tout champ VideoEncoderConfig (latencyMode…).
 */
export async function pickAvc(w, h, fps, { bitrate, profiles, ...extra } = {}) {
  if (typeof VideoEncoder === 'undefined') return null;
  bitrate ??= Math.round(w * h * fps * 0.15);
  for (const codec of avcCandidates(w, h, fps, profiles, bitrate)) {
    const cfg = { codec, width: w, height: h, bitrate, framerate: fps, avc: { format: 'avc' }, ...extra };
    try { if ((await VideoEncoder.isConfigSupported(cfg)).supported) return cfg; } catch { /* suivant */ }
  }
  return null;
}
