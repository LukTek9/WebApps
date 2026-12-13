/**
 * scopes.js — Calcul (pur, testable) et dessin des scopes : waveform, parade RVB, vectorscope, histogramme.
 * Entrée : { data: Uint8ClampedArray RGBA, width, height } (ImageData).
 */
const luma = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/** Waveform : colonne = position horizontale, ligne = niveau (0 en bas). Renvoie { w, h, counts }. */
export function waveform({ data, width, height }, w = 256, h = 128, channel = 'y') {
  const counts = new Float32Array(w * h);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = (y * width + x) * 4;
    const v = channel === 'y' ? luma(data[i], data[i + 1], data[i + 2]) : data[i + channel];
    counts[(h - 1 - Math.round((v / 255) * (h - 1))) * w + Math.min(w - 1, Math.floor((x / width) * w))]++;
  }
  return { w, h, counts };
}

/** Parade : trois waveforms côte à côte (R, V, B). */
export function parade(img, w = 256, h = 128) {
  const third = Math.floor(w / 3);
  return [0, 1, 2].map((c) => waveform(img, third, h, c));
}

/** Vectorscope : plan Cb/Cr, point = (u, v) ∈ [−0.5, 0.5]², sortie size×size (rouge en haut à droite). */
export function vectorscope({ data, width, height }, size = 160) {
  const counts = new Float32Array(size * size);
  for (let k = 0; k < width * height; k++) {
    const r = data[k * 4] / 255, g = data[k * 4 + 1] / 255, b = data[k * 4 + 2] / 255;
    const cb = -0.1146 * r - 0.3854 * g + 0.5 * b, cr = 0.5 * r - 0.4542 * g - 0.0458 * b;
    const x = Math.min(size - 1, Math.max(0, Math.round((cb + 0.5) * (size - 1))));
    const y = Math.min(size - 1, Math.max(0, Math.round((0.5 - cr) * (size - 1))));
    counts[y * size + x]++;
  }
  return { w: size, h: size, counts };
}

/** Histogramme : 256 cases par canal (r, g, b) et luma. */
export function histogram({ data, width, height }) {
  const out = { r: new Uint32Array(256), g: new Uint32Array(256), b: new Uint32Array(256), y: new Uint32Array(256) };
  for (let k = 0; k < width * height; k++) {
    const r = data[k * 4], g = data[k * 4 + 1], b = data[k * 4 + 2];
    out.r[r]++; out.g[g]++; out.b[b]++; out.y[Math.round(luma(r, g, b))]++;
  }
  return out;
}

/** Peint une grille de comptages en niveaux de couleur sur ctx (tons additifs). */
function paintCounts(ctx, { w, h, counts }, rgb, x0, y0) {
  let max = 1;
  for (const c of counts) if (c > max) max = c;
  const img = ctx.getImageData(x0, y0, w, h);
  // Échelle logarithmique : les cases peu peuplées restent visibles à côté des pics.
  const norm = 1 / Math.log(1 + max);
  for (let i = 0; i < counts.length; i++) {
    if (!counts[i]) continue;
    const a = Math.min(1, 0.35 + 0.65 * Math.log(1 + counts[i]) * norm);
    for (let c = 0; c < 3; c++) img.data[i * 4 + c] = Math.min(255, img.data[i * 4 + c] + rgb[c] * a);
  }
  ctx.putImageData(img, x0, y0);
}

const GRID = 'rgba(255,255,255,0.22)';

/** Dessine le scope `mode` ('waveform' | 'parade' | 'vectorscope' | 'histogram') pour une image. */
export function drawScope(canvas, mode, img) {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const W = canvas.width, H = canvas.height;
  ctx.fillStyle = '#0b0b0e';
  ctx.fillRect(0, 0, W, H);
  ctx.lineWidth = 1;
  ctx.strokeStyle = GRID;
  ctx.fillStyle = '#c9c9d2';
  ctx.font = '11px system-ui, sans-serif';
  if (mode === 'vectorscope') {
    const s = Math.min(W, H), x0 = Math.floor((W - s) / 2);
    const v = vectorscope(img, s);
    paintCounts(ctx, v, [190, 230, 255], x0, 0);
    ctx.beginPath(); ctx.arc(x0 + s / 2, s / 2, s * 0.45, 0, 7); ctx.moveTo(x0 + s / 2, 0); ctx.lineTo(x0 + s / 2, s); ctx.moveTo(x0, s / 2); ctx.lineTo(x0 + s, s / 2); ctx.stroke();
    return v;
  }
  if (mode === 'histogram') {
    const hist = histogram(img);
    let max = 1;
    for (const k of ['r', 'g', 'b']) for (let i = 1; i < 255; i++) max = Math.max(max, hist[k][i]);
    ctx.globalCompositeOperation = 'lighter';
    for (const [k, col] of [['r', 'rgba(255,70,70,0.75)'], ['g', 'rgba(60,230,90,0.75)'], ['b', 'rgba(80,130,255,0.75)']]) {
      ctx.fillStyle = col;
      for (let i = 0; i < 256; i++) {
        const bh = Math.min(1, hist[k][i] / max) * (H - 4);
        ctx.fillRect((i / 256) * W, H - bh, Math.ceil(W / 256), bh);
      }
    }
    ctx.globalCompositeOperation = 'source-over';
    return hist;
  }
  const levels = [0, 0.25, 0.5, 0.75, 1];
  const drawGrid = () => { for (const l of levels) { ctx.beginPath(); ctx.moveTo(0, H - 1 - l * (H - 1)); ctx.lineTo(W, H - 1 - l * (H - 1)); ctx.stroke(); } };
  if (mode === 'parade') {
    const third = Math.floor(W / 3), cols = [[255, 90, 90], [90, 255, 120], [110, 160, 255]];
    const p = parade(img, W, H);
    p.forEach((wf, c) => paintCounts(ctx, { ...wf, w: wf.w, h: H }, cols[c], c * third, 0));
    drawGrid();
    return p;
  }
  const wf = waveform(img, W, H, 'y');
  paintCounts(ctx, wf, [210, 240, 210], 0, 0);
  drawGrid();
  return wf;
}
