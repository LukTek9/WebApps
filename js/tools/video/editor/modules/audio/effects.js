/** effects.js — Déclaration des effets audio (paramètres + fabrique) via api.audioEffect. */
import * as D from './dsp.js';

const R = (key, label, min, max, step, def) => ({ key, label, type: 'range', min, max, step, default: def });

export const EFFECTS = [
  { id: 'strip', name: 'Voie de mixage', create: D.stripFx, params: [
    R('gain', 'Fader (dB)', -60, 12, 0.1, 0), R('pan', 'Panoramique', -1, 1, 0.01, 0), R('bus', 'Sous-groupe (dB)', -60, 12, 0.1, 0), R('master', 'Master (dB)', -60, 12, 0.1, 0),
    { key: 'silent', label: 'Silence (mute / solo)', type: 'checkbox', default: false }] },
  { id: 'gain', name: 'Gain et phase', create: D.gainFx, params: [R('gain', 'Gain (dB)', -48, 24, 0.1, 0), { key: 'invert', label: 'Inverser la phase', type: 'checkbox', default: false }] },
  { id: 'eq', name: 'Égaliseur paramétrique', create: D.eqFx, params: [
    R('hp', 'Passe-haut (Hz, 20 = off)', 20, 1000, 1, 20), R('lp', 'Passe-bas (Hz, 20000 = off)', 1000, 20000, 10, 20000),
    R('lowGain', 'Graves (dB)', -18, 18, 0.1, 0), R('midFreq', 'Médiums bas (Hz)', 100, 2000, 1, 400), R('midGain', 'Médiums bas (dB)', -18, 18, 0.1, 0), R('midQ', 'Médiums bas Q', 0.1, 10, 0.1, 1),
    R('hmidFreq', 'Médiums hauts (Hz)', 1000, 10000, 1, 3000), R('hmidGain', 'Médiums hauts (dB)', -18, 18, 0.1, 0), R('hmidQ', 'Médiums hauts Q', 0.1, 10, 0.1, 1),
    R('highGain', 'Aigus (dB)', -18, 18, 0.1, 0)] },
  { id: 'compressor', name: 'Compresseur', create: D.compressorFx, params: [
    R('threshold', 'Seuil (dB)', -60, 0, 0.5, -24), R('ratio', 'Ratio', 1, 20, 0.1, 4), R('knee', 'Coude (dB)', 0, 40, 1, 12),
    R('attack', 'Attaque (ms)', 0, 200, 1, 10), R('release', 'Relâchement (ms)', 10, 1000, 1, 150), R('makeup', 'Gain de compensation (dB)', 0, 24, 0.1, 0)] },
  { id: 'limiter', name: 'Limiteur', create: D.limiterFx, params: [R('ceiling', 'Plafond (dB)', -24, 0, 0.1, -1), R('release', 'Relâchement (ms)', 5, 500, 1, 80)] },
  { id: 'gate', name: 'Porte de bruit', create: D.gateFx, params: [
    R('threshold', 'Seuil (dB)', -80, 0, 0.5, -50), R('floor', 'Atténuation (dB)', -90, 0, 1, -60), R('attack', 'Attaque (ms)', 0.1, 100, 0.1, 2), R('release', 'Relâchement (ms)', 5, 1000, 1, 120)] },
  { id: 'deesser', name: 'De-esser', create: D.deesserFx, params: [R('freq', 'Fréquence (Hz)', 3000, 10000, 10, 6000), R('threshold', 'Seuil (dB)', -60, 0, 0.5, -30), R('reduction', 'Réduction max (dB)', 0, 24, 0.5, 8)] },
  { id: 'reverb', name: 'Réverbération', create: D.reverbFx, params: [R('decay', 'Durée (s)', 0.2, 6, 0.1, 1.8), R('predelay', 'Pré-délai (ms)', 0, 200, 1, 20), R('mix', 'Mélange', 0, 1, 0.01, 0.3)] },
  { id: 'delay', name: 'Délai / écho', create: D.delayFx, params: [R('time', 'Retard (ms)', 10, 1500, 1, 350), R('feedback', 'Répétitions', 0, 0.95, 0.01, 0.4), R('tone', 'Tonalité (Hz)', 500, 12000, 10, 5000), R('mix', 'Mélange', 0, 1, 0.01, 0.35)] },
  { id: 'chorus', name: 'Chorus', create: D.chorusFx, params: [R('rate', 'Vitesse (Hz)', 0.1, 5, 0.05, 0.8), R('depth', 'Profondeur (ms)', 0.5, 12, 0.1, 4), R('feedback', 'Réinjection', 0, 0.7, 0.01, 0), R('mix', 'Mélange', 0, 1, 0.01, 0.5)] },
  { id: 'flanger', name: 'Flanger', create: D.flangerFx, params: [R('rate', 'Vitesse (Hz)', 0.05, 5, 0.05, 0.25), R('depth', 'Profondeur (ms)', 0.2, 2.5, 0.1, 1.5), R('feedback', 'Réinjection', 0, 0.85, 0.01, 0.5), R('mix', 'Mélange', 0, 1, 0.01, 0.5)] },
  { id: 'distortion', name: 'Distorsion', create: D.distortionFx, params: [R('drive', 'Saturation', 0, 1, 0.01, 0.4), R('tone', 'Tonalité (Hz)', 500, 16000, 10, 8000), R('level', 'Niveau (dB)', -24, 6, 0.1, -6), R('mix', 'Mélange', 0, 1, 0.01, 1)] },
  { id: 'pitch', name: 'Hauteur (pitch)', create: D.pitchFx, params: [R('semitones', 'Demi-tons', -12, 12, 0.1, 0)] },
  { id: 'denoise', name: 'Réduction de bruit', create: D.denoiseFx, params: [R('reduction', 'Réduction max (dB)', 3, 40, 1, 18), R('sensitivity', 'Sensibilité', 0.5, 4, 0.05, 1.8)] },
];
