/** worker.js — Calculs lourds du module « Mouvement » hors du fil principal (sans SharedArrayBuffer). */
import * as A from './algos.js';

const ALLOWED = new Set(['globalMotion', 'trackPoint', 'stepZoneTracker', 'denseFlow', 'projectFlow', 'interpolateFrame', 'temporalBlend', 'spatialDenoise', 'resizeRGBA', 'frameDifference', 'bestFeature']);

self.onmessage = (e) => {
  const { id, fn, args } = e.data;
  try {
    if (!ALLOWED.has(fn)) throw new Error(`fonction inconnue : ${fn}`);
    const result = A[fn](...args);
    const buf = result?.buffer instanceof ArrayBuffer ? [result.buffer] : [];
    self.postMessage({ id, result }, buf);
  } catch (err) {
    self.postMessage({ id, error: err.message || String(err) });
  }
};
