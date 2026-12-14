/**
 * algos.js — Algorithmes purs du module « Mouvement » (aucun accès DOM : utilisables dans un Worker).
 * Images = Float32Array de niveaux de gris (0-255) ou Uint8ClampedArray RGBA ; coordonnées image : y vers le bas.
 */

export const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

/** RGBA → niveaux de gris. */
export function toGray(rgba, w, h) {
  const g = new Float32Array(w * h);
  for (let i = 0, j = 0; i < g.length; i++, j += 4) g[i] = 0.299 * rgba[j] + 0.587 * rgba[j + 1] + 0.114 * rgba[j + 2];
  return g;
}

/** Échantillon bilinéaire (bords prolongés). */
export function bil(img, w, h, x, y) {
  x = clamp(x, 0, w - 1); y = clamp(y, 0, h - 1);
  const x0 = x | 0, y0 = y | 0, x1 = Math.min(w - 1, x0 + 1), y1 = Math.min(h - 1, y0 + 1);
  const fx = x - x0, fy = y - y0;
  const a = img[y0 * w + x0], b = img[y0 * w + x1], c = img[y1 * w + x0], d = img[y1 * w + x1];
  return (a + (b - a) * fx) * (1 - fy) + (c + (d - c) * fx) * fy;
}

/* ============================ Suivi (blocs + Lucas-Kanade) ============================ */

/** Recherche exhaustive d'un bloc (SSD à moyenne retirée) : { dx, dy, score, variance }. score ≈ 0 = parfait. */
export function blockSearch(prev, cur, w, h, cx, cy, r, R, ox = 0, oy = 0) {
  const n = (2 * r + 1) * (2 * r + 1);
  const tpl = new Float32Array(n);
  let mean = 0, k = 0;
  for (let j = -r; j <= r; j++) for (let i = -r; i <= r; i++) { const v = prev[clamp(cy + j, 0, h - 1) * w + clamp(cx + i, 0, w - 1)]; tpl[k++] = v; mean += v; }
  mean /= n;
  let variance = 0;
  for (let i = 0; i < n; i++) { tpl[i] -= mean; variance += tpl[i] * tpl[i]; }
  variance /= n;
  let best = Infinity, bx = 0, by = 0;
  const costs = new Float32Array((2 * R + 1) * (2 * R + 1)).fill(Infinity);
  for (let dy = -R; dy <= R; dy++) {
    for (let dx = -R; dx <= R; dx++) {
      const x0 = cx + ox + dx - r, y0 = cy + oy + dy - r;
      if (x0 < 0 || y0 < 0 || x0 + 2 * r >= w || y0 + 2 * r >= h) continue;
      let m = 0;
      for (let j = 0; j <= 2 * r; j++) { const row = (y0 + j) * w + x0; for (let i = 0; i <= 2 * r; i++) m += cur[row + i]; }
      m /= n;
      let s = 0;
      k = 0;
      for (let j = 0; j <= 2 * r; j++) { const row = (y0 + j) * w + x0; for (let i = 0; i <= 2 * r; i++) { const d = cur[row + i] - m - tpl[k++]; s += d * d; } }
      costs[(dy + R) * (2 * R + 1) + dx + R] = s;
      if (s < best) { best = s; bx = dx; by = dy; }
    }
  }
  // Raffinement parabolique sous le pixel.
  const at = (dx, dy) => (Math.abs(dx) > R || Math.abs(dy) > R ? Infinity : costs[(dy + R) * (2 * R + 1) + dx + R]);
  const par = (m, c, p) => { const d = m - 2 * c + p; return Number.isFinite(d) && d > 1e-9 ? clamp(0.5 * (m - p) / d, -0.5, 0.5) : 0; };
  const fx = par(at(bx - 1, by), best, at(bx + 1, by)), fy = par(at(bx, by - 1), best, at(bx, by + 1));
  return { dx: ox + bx + fx, dy: oy + by + fy, score: best / (n * (variance + 25)), variance };
}

/** Lucas-Kanade (translation, formulation inverse) autour de (x, y) de `prev`, départ (dx, dy) : renvoie { dx, dy, ok }. */
export function lucasKanade(prev, cur, w, h, x, y, r, dx = 0, dy = 0, iters = 10) {
  const n = (2 * r + 1) * (2 * r + 1);
  const T = new Float32Array(n), gx = new Float32Array(n), gy = new Float32Array(n);
  let hxx = 0, hxy = 0, hyy = 0, k = 0;
  for (let j = -r; j <= r; j++) for (let i = -r; i <= r; i++, k++) {
    const px = x + i, py = y + j;
    T[k] = bil(prev, w, h, px, py);
    gx[k] = (bil(prev, w, h, px + 1, py) - bil(prev, w, h, px - 1, py)) / 2;
    gy[k] = (bil(prev, w, h, px, py + 1) - bil(prev, w, h, px, py - 1)) / 2;
    hxx += gx[k] * gx[k]; hxy += gx[k] * gy[k]; hyy += gy[k] * gy[k];
  }
  const det = hxx * hyy - hxy * hxy;
  if (det < 1e-3 * n) return { dx, dy, ok: false };
  for (let it = 0; it < iters; it++) {
    let bx = 0, by = 0;
    k = 0;
    // Éclairage : on retire l'écart moyen pour supporter les variations de luminosité.
    let off = 0;
    for (let j = -r; j <= r; j++) for (let i = -r; i <= r; i++) off += bil(cur, w, h, x + i + dx, y + j + dy) - T[k++];
    off /= n;
    k = 0;
    for (let j = -r; j <= r; j++) for (let i = -r; i <= r; i++, k++) {
      const e = T[k] - (bil(cur, w, h, x + i + dx, y + j + dy) - off);
      bx += gx[k] * e; by += gy[k] * e;
    }
    const ux = (hyy * bx - hxy * by) / det, uy = (hxx * by - hxy * bx) / det;
    dx += ux; dy += uy;
    if (ux * ux + uy * uy < 1e-4) break;
    if (Math.abs(dx) > 40 || Math.abs(dy) > 40) return { dx, dy, ok: false };
  }
  return { dx, dy, ok: true };
}

/** Suit un point de `prev` vers `cur` : { x, y, score, ok }. */
export function trackPoint(prev, cur, w, h, x, y, { r = 8, R = 12, guess = null } = {}) {
  const ix = Math.round(x), iy = Math.round(y);
  const m = blockSearch(prev, cur, w, h, ix, iy, r, R, Math.round(guess?.[0] || 0), Math.round(guess?.[1] || 0));
  let dx = m.dx + (ix - x), dy = m.dy + (iy - y);
  const lk = lucasKanade(prev, cur, w, h, x, y, r, dx, dy);
  if (lk.ok && Math.hypot(lk.dx - dx, lk.dy - dy) < 1.5) { dx = lk.dx; dy = lk.dy; }
  return { x: x + dx, y: y + dy, score: m.score, variance: m.variance, ok: m.variance > 4 && m.score < 0.9 };
}

/** Ajuste une similitude dst = (a + ib)·src + t sur des paires de points ; rejet itératif des aberrants. */
export function fitSimilarity(src, dst, { rotate = true } = {}) {
  let idx = src.map((_, i) => i);
  let res = null;
  for (let pass = 0; pass < 4 && idx.length >= 2; pass++) {
    let sx = 0, sy = 0, dx = 0, dy = 0;
    for (const i of idx) { sx += src[i][0]; sy += src[i][1]; dx += dst[i][0]; dy += dst[i][1]; }
    const n = idx.length;
    sx /= n; sy /= n; dx /= n; dy /= n;
    let a = 1, b = 0;
    if (rotate) {
      let num1 = 0, num2 = 0, den = 0;
      for (const i of idx) {
        const px = src[i][0] - sx, py = src[i][1] - sy, qx = dst[i][0] - dx, qy = dst[i][1] - dy;
        num1 += px * qx + py * qy; num2 += px * qy - py * qx; den += px * px + py * py;
      }
      if (den > 1e-9) { a = num1 / den; b = num2 / den; }
    }
    const tx = dx - (a * sx - b * sy), ty = dy - (b * sx + a * sy);
    res = { a, b, tx, ty, n };
    const errs = src.map((p, i) => Math.hypot(a * p[0] - b * p[1] + tx - dst[i][0], b * p[0] + a * p[1] + ty - dst[i][1]));
    const sorted = idx.map((i) => errs[i]).sort((p, q) => p - q);
    const lim = Math.max(0.5, 2.5 * sorted[Math.floor(sorted.length / 2)]);
    const keep = idx.filter((i) => errs[i] <= lim);
    if (keep.length === idx.length || keep.length < 3) break;
    idx = keep;
  }
  return res ? { ...res, rot: Math.atan2(res.b, res.a), scale: Math.hypot(res.a, res.b) } : null;
}

/** Zone suivie : 4 sous-blocs, ajustement d'une similitude (position, rotation, échelle cumulées). */
export function createZoneTracker(x, y, half) {
  const q = [[-half, -half], [half, -half], [-half, half], [half, half]];
  return { cx: x, cy: y, rot: 0, scale: 1, q, half };
}
export function stepZoneTracker(st, prev, cur, w, h, opts = {}) {
  const pts = st.q.map(([qx, qy]) => {
    const c = Math.cos(st.rot) * st.scale, s = Math.sin(st.rot) * st.scale;
    return [st.cx + c * qx - s * qy, st.cy + s * qx + c * qy];
  });
  const r = Math.max(4, Math.round(st.half * 0.45));
  const moved = pts.map(([x, y]) => trackPoint(prev, cur, w, h, x, y, { r, R: opts.R ?? 12, guess: opts.guess }));
  const good = moved.map((m, i) => (m.ok ? i : -1)).filter((i) => i >= 0);
  if (good.length < 2) return { ...st, ok: false };
  const fit = fitSimilarity(good.map((i) => st.q[i]), good.map((i) => [moved[i].x, moved[i].y]), { rotate: good.length >= 3 });
  const centered = fit.n >= 2 ? fit : null;
  if (!centered) return { ...st, ok: false };
  return { ...st, cx: fit.tx, cy: fit.ty, rot: fit.rot, scale: fit.scale, ok: true };
}

/** Meilleur point à suivre (valeur propre minimale du tenseur de structure) ; renvoie { x, y }. */
export function bestFeature(gray, w, h, { margin = 14, win = 3, around = null } = {}) {
  let best = -1, bx = w >> 1, by = h >> 1;
  const gx = new Float32Array(w * h), gy = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    gx[y * w + x] = (gray[y * w + x + 1] - gray[y * w + x - 1]) / 2;
    gy[y * w + x] = (gray[(y + 1) * w + x] - gray[(y - 1) * w + x]) / 2;
  }
  for (let y = margin; y < h - margin; y += 2) for (let x = margin; x < w - margin; x += 2) {
    let a = 0, b = 0, c = 0;
    for (let j = -win; j <= win; j++) for (let i = -win; i <= win; i++) { const k = (y + j) * w + x + i; a += gx[k] * gx[k]; b += gx[k] * gy[k]; c += gy[k] * gy[k]; }
    const eig = (a + c) / 2 - Math.sqrt(((a - c) / 2) ** 2 + b * b);
    let score = eig;
    if (around) score *= 1 / (1 + (Math.hypot(x - around.x, y - around.y) / (w * 0.25)) ** 2);
    if (score > best) { best = score; bx = x; by = y; }
  }
  return { x: bx, y: by, score: best };
}

/* ============================ Mouvement global (stabilisation) ============================ */

/** Mouvement de la caméra de `prev` vers `cur` : { dx, dy, rot (rad), scale, n } en pixels, repère centré. */
export function globalMotion(prev, cur, w, h, { cols = 6, rows = 4, r = 7, R = Math.max(6, Math.round(w * 0.08)) } = {}) {
  const src = [], dst = [];
  const m = R + r + 2;
  for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
    const x = Math.round(m + ((w - 2 * m) * (i + 0.5)) / cols), y = Math.round(m + ((h - 2 * m) * (j + 0.5)) / rows);
    const t = trackPoint(prev, cur, w, h, x, y, { r, R });
    if (!t.ok) continue;
    src.push([x - w / 2, y - h / 2]);
    dst.push([t.x - w / 2, t.y - h / 2]);
  }
  if (src.length < 3) return { dx: 0, dy: 0, rot: 0, scale: 1, n: src.length };
  const f = fitSimilarity(src, dst);
  return { dx: f.tx, dy: f.ty, rot: f.rot, scale: f.scale, n: f.n };
}

/** Lissage gaussien (rayon en images, bords en miroir). */
export function smoothSeries(a, radius) {
  const n = a.length;
  if (radius < 1 || n < 2) return a.slice();
  const sigma = Math.max(0.5, radius / 2), R = Math.ceil(radius * 1.5);
  const wts = []; let tot = 0;
  for (let i = -R; i <= R; i++) { const v = Math.exp(-(i * i) / (2 * sigma * sigma)); wts.push(v); tot += v; }
  const refl = (i) => { const p = 2 * (n - 1); i = ((i % p) + p) % p; return i < n ? i : p - i; };
  return a.map((_, k) => { let s = 0; for (let i = -R; i <= R; i++) s += a[refl(k + i)] * wts[i + R]; return s / tot; });
}

/**
 * Plan de stabilisation. motions[k] = mouvement de l'image k-1 vers k (motions[0] ignoré).
 * mode : 'translation' | 'rotation' | 'complet'. Renvoie un tableau par image : { dx, dy (% de la largeur / hauteur), rot (°), zoom }.
 */
export function planStabilization(motions, { w, h, fps, smooth = 0.6, mode = 'rotation', crop = true } = {}) {
  const n = motions.length;
  const X = [0], Y = [0], A = [0], Z = [0];
  for (let k = 1; k < n; k++) {
    const m = motions[k];
    X.push(X[k - 1] + m.dx); Y.push(Y[k - 1] + m.dy);
    A.push(A[k - 1] + (mode === 'translation' ? 0 : m.rot));
    Z.push(Z[k - 1] + (mode === 'complet' ? Math.log(m.scale || 1) : 0));
  }
  const rad = Math.round(smooth * fps);
  const sx = smoothSeries(X, rad), sy = smoothSeries(Y, rad), sa = smoothSeries(A, rad), sz = smoothSeries(Z, rad);
  const frames = X.map((_, k) => ({ tx: sx[k] - X[k], ty: sy[k] - Y[k], a: sa[k] - A[k], z: sz[k] - Z[k] }));
  // Recadrage : zoom constant qui garde les coins de l'image couverts pour toutes les corrections.
  let crop0 = 1;
  if (crop) {
    for (const f of frames) {
      const c = Math.cos(f.a), s = Math.sin(f.a);
      let need = 0;
      for (const [ux, uy] of [[-w / 2, -h / 2], [w / 2, -h / 2], [-w / 2, h / 2], [w / 2, h / 2]]) {
        const px = ux - f.tx, py = uy - f.ty;
        const vx = c * px + s * py, vy = -s * px + c * py; // rotation inverse
        need = Math.max(need, Math.abs(vx) / (w / 2), Math.abs(vy) / (h / 2));
      }
      crop0 = Math.max(crop0, need / Math.exp(f.z));
    }
  }
  return frames.map((f) => ({ dx: (f.tx / w) * 100, dy: (f.ty / h) * 100, rot: (f.a * 180) / Math.PI, zoom: crop0 * Math.exp(f.z) }));
}

/** Réduit une série de points { t, v } (Ramer-Douglas-Peucker) : garde la forme à `tol` près. */
export function simplifyKeys(keys, tol) {
  if (keys.length < 3) return keys.slice();
  const keep = new Uint8Array(keys.length);
  keep[0] = keep[keys.length - 1] = 1;
  const stack = [[0, keys.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    let worst = -1, dist = tol;
    for (let i = a + 1; i < b; i++) {
      const p = keys[a].v + ((keys[b].v - keys[a].v) * (keys[i].t - keys[a].t)) / (keys[b].t - keys[a].t);
      const d = Math.abs(keys[i].v - p);
      if (d > dist) { dist = d; worst = i; }
    }
    if (worst >= 0) { keep[worst] = 1; stack.push([a, worst], [worst, b]); }
  }
  return keys.filter((_, i) => keep[i]);
}

/** Écart haute fréquence (gigue) d'une trajectoire : écart type de (x - lissé(x)). */
export function jitter(series, radius = 8) {
  const s = smoothSeries(series, radius);
  let v = 0;
  for (let i = 0; i < series.length; i++) v += (series[i] - s[i]) ** 2;
  return Math.sqrt(v / series.length);
}

/* ============================ Détection de plans ============================ */

/** Différence (0-1) entre deux petites images RGBA : histogrammes par canal + écart pixel à pixel. */
export function frameDifference(a, b, w, h) {
  const BINS = 16, ha = new Float32Array(BINS * 3), hb = new Float32Array(BINS * 3);
  let abs = 0;
  const n = w * h;
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    for (let c = 0; c < 3; c++) { ha[c * BINS + (a[j + c] >> 4)]++; hb[c * BINS + (b[j + c] >> 4)]++; }
    abs += Math.abs(a[j] - b[j]) + Math.abs(a[j + 1] - b[j + 1]) + Math.abs(a[j + 2] - b[j + 2]);
  }
  let hd = 0;
  for (let i = 0; i < ha.length; i++) hd += Math.abs(ha[i] - hb[i]) / n;
  hd /= 6;
  return 0.5 * hd + 0.5 * Math.min(1, abs / (3 * n) / 100);
}

/** Indices (k) des coupes : diffs[k] = écart entre l'image k-1 et k. sensitivity 0 (strict) → 1 (sensible). */
export function detectCuts(diffs, { sensitivity = 0.5, minGap = 3 } = {}) {
  const n = diffs.length, cuts = [];
  const minAbs = 0.3 - 0.2 * sensitivity;
  const K = 5 + 4 * (1 - sensitivity);
  for (let k = 1; k < n; k++) {
    const d = diffs[k];
    if (d < minAbs) continue;
    const near = [];
    for (let j = Math.max(1, k - 12); j <= Math.min(n - 1, k + 12); j++) if (j !== k) near.push(diffs[j]);
    near.sort((p, q) => p - q);
    const med = near.length ? near[near.length >> 1] : 0;
    const mad = near.length ? near.map((v) => Math.abs(v - med)).sort((p, q) => p - q)[near.length >> 1] : 0;
    if (d < med + K * Math.max(1.4826 * mad, 0.015)) continue;
    let peak = true;
    for (let j = Math.max(1, k - minGap + 1); j < Math.min(n, k + minGap); j++) if (j !== k && diffs[j] > d) peak = false;
    if (!peak) continue;
    if (cuts.length && k - cuts[cuts.length - 1] < minGap) continue;
    cuts.push(k);
  }
  return cuts;
}

/* ============================ Flux optique dense et interpolation ============================ */

function down2(img, w, h) {
  const nw = Math.max(1, w >> 1), nh = Math.max(1, h >> 1), out = new Float32Array(nw * nh);
  for (let y = 0; y < nh; y++) for (let x = 0; x < nw; x++) {
    const x0 = Math.min(w - 1, 2 * x), y0 = Math.min(h - 1, 2 * y), x1 = Math.min(w - 1, x0 + 1), y1 = Math.min(h - 1, y0 + 1);
    out[y * nw + x] = (img[y0 * w + x0] + img[y0 * w + x1] + img[y1 * w + x0] + img[y1 * w + x1]) / 4;
  }
  return { img: out, w: nw, h: nh };
}

/** Moyenne glissante (carré de rayon r) en O(n). */
function boxBlur(src, w, h, r) {
  const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    let s = 0; const row = y * w;
    for (let x = -r; x <= r; x++) s += src[row + clamp(x, 0, w - 1)];
    for (let x = 0; x < w; x++) { tmp[row + x] = s; s += src[row + clamp(x + r + 1, 0, w - 1)] - src[row + clamp(x - r, 0, w - 1)]; }
  }
  const k = 1 / ((2 * r + 1) ** 2);
  for (let x = 0; x < w; x++) {
    let s = 0;
    for (let y = -r; y <= r; y++) s += tmp[clamp(y, 0, h - 1) * w + x];
    for (let y = 0; y < h; y++) { out[y * w + x] = s * k; s += tmp[clamp(y + r + 1, 0, h - 1) * w + x] - tmp[clamp(y - r, 0, h - 1) * w + x]; }
  }
  return out;
}

/** Flux optique dense A → B par Lucas-Kanade pyramidal : { u, v, w, h } (déplacement en pixels de A). */
export function denseFlow(A, B, w, h, { levels = 4, iters = 4, win = 3 } = {}) {
  const pa = [{ img: A, w, h }], pb = [{ img: B, w, h }];
  while (pa.length < levels && Math.min(pa.at(-1).w, pa.at(-1).h) >= 24) { pa.push(down2(pa.at(-1).img, pa.at(-1).w, pa.at(-1).h)); pb.push(down2(pb.at(-1).img, pb.at(-1).w, pb.at(-1).h)); }
  let u = null, v = null;
  for (let L = pa.length - 1; L >= 0; L--) {
    const { w: lw, h: lh } = pa[L], a = pa[L].img, b = pb[L].img, n = lw * lh;
    let nu = new Float32Array(n), nv = new Float32Array(n);
    if (u) {
      const ow = pa[L + 1].w, oh = pa[L + 1].h;
      for (let y = 0; y < lh; y++) for (let x = 0; x < lw; x++) {
        const sx = clamp((x + 0.5) / 2 - 0.5, 0, ow - 1), sy = clamp((y + 0.5) / 2 - 0.5, 0, oh - 1);
        nu[y * lw + x] = 2 * bil(u, ow, oh, sx, sy); nv[y * lw + x] = 2 * bil(v, ow, oh, sx, sy);
      }
    }
    const Ix = new Float32Array(n), Iy = new Float32Array(n), It = new Float32Array(n);
    const xx = new Float32Array(n), xy = new Float32Array(n), yy = new Float32Array(n);
    for (let it = 0; it < iters; it++) {
      for (let y = 0; y < lh; y++) for (let x = 0; x < lw; x++) {
        const k = y * lw + x, fx = x + nu[k], fy = y + nv[k];
        const bw = bil(b, lw, lh, fx, fy);
        Ix[k] = (bil(b, lw, lh, fx + 1, fy) - bil(b, lw, lh, fx - 1, fy) + bil(a, lw, lh, x + 1, y) - bil(a, lw, lh, x - 1, y)) / 4;
        Iy[k] = (bil(b, lw, lh, fx, fy + 1) - bil(b, lw, lh, fx, fy - 1) + bil(a, lw, lh, x, y + 1) - bil(a, lw, lh, x, y - 1)) / 4;
        It[k] = bw - a[k];
        xx[k] = Ix[k] * Ix[k]; xy[k] = Ix[k] * Iy[k]; yy[k] = Iy[k] * Iy[k];
      }
      const Sxx = boxBlur(xx, lw, lh, win), Sxy = boxBlur(xy, lw, lh, win), Syy = boxBlur(yy, lw, lh, win);
      const ix = new Float32Array(n), iy = new Float32Array(n);
      for (let k = 0; k < n; k++) { ix[k] = Ix[k] * It[k]; iy[k] = Iy[k] * It[k]; }
      const Bx = boxBlur(ix, lw, lh, win), By = boxBlur(iy, lw, lh, win);
      const reg = 20;
      for (let k = 0; k < n; k++) {
        const a11 = Sxx[k] + reg, a22 = Syy[k] + reg, a12 = Sxy[k], det = a11 * a22 - a12 * a12;
        nu[k] += clamp(-(a22 * Bx[k] - a12 * By[k]) / det, -3, 3);
        nv[k] += clamp(-(a11 * By[k] - a12 * Bx[k]) / det, -3, 3);
      }
      nu = boxBlur(nu, lw, lh, 1); nv = boxBlur(nv, lw, lh, 1); // régularisation douce
    }
    u = nu; v = nv;
  }
  return { u, v, w: pa[0].w, h: pa[0].h };
}

/**
 * Image intermédiaire à la position alpha ∈ ]0,1[ entre A et B (RGBA w×h), guidée par le flux (A → B).
 * Le flux est « projeté » à l'instant alpha ; là où A et B déformées divergent (occlusions), on revient au fondu.
 */
export function interpolateFrame(A, B, w, h, flow, alpha) {
  const { w: fw, h: fh } = flow;
  const sx = fw / w, sy = fh / h;
  const { u: fu, v: fv } = projectFlow(flow, alpha);
  const out = new Uint8ClampedArray(w * h * 4);
  const samp = (img, x, y, c) => {
    x = clamp(x, 0, w - 1); y = clamp(y, 0, h - 1);
    const x0 = x | 0, y0 = y | 0, x1 = Math.min(w - 1, x0 + 1), y1 = Math.min(h - 1, y0 + 1), ax = x - x0, ay = y - y0;
    const p = (xx, yy) => img[(yy * w + xx) * 4 + c];
    return (p(x0, y0) * (1 - ax) + p(x1, y0) * ax) * (1 - ay) + (p(x0, y1) * (1 - ax) + p(x1, y1) * ax) * ay;
  };
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const fx = clamp(x * sx, 0, fw - 1), fy = clamp(y * sy, 0, fh - 1);
    const mu = bil(fu, fw, fh, fx, fy) / sx, mv = bil(fv, fw, fh, fx, fy) / sy;
    const ax = x - alpha * mu, ay = y - alpha * mv, bx = x + (1 - alpha) * mu, by = y + (1 - alpha) * mv;
    let err = 0;
    const pa = [0, 0, 0], pb = [0, 0, 0];
    for (let c = 0; c < 3; c++) { pa[c] = samp(A, ax, ay, c); pb[c] = samp(B, bx, by, c); err += Math.abs(pa[c] - pb[c]); }
    const conf = 1 / (1 + (err / 3 / 28) ** 2);
    const o = (y * w + x) * 4;
    for (let c = 0; c < 3; c++) {
      const warp = pa[c] * (1 - alpha) + pb[c] * alpha;
      const fade = A[o + c] * (1 - alpha) + B[o + c] * alpha;
      out[o + c] = fade + (warp - fade) * conf;
    }
    out[o + 3] = 255;
  }
  return out;
}

/** Flux A → B ramené à l'instant alpha : { u, v } sur la grille du flux (le ralenti en direct l'envoie au shader). */
export function projectFlow(flow, alpha) {
  const { u, v, w: fw, h: fh } = flow;
  // Flux au temps alpha par projection avant (la plus grande amplitude gagne), puis comblement des trous.
  const fu = new Float32Array(fw * fh), fv = new Float32Array(fw * fh), set = new Uint8Array(fw * fh), mag = new Float32Array(fw * fh);
  for (let y = 0; y < fh; y++) for (let x = 0; x < fw; x++) {
    const k = y * fw + x, qx = Math.round(x + alpha * u[k]), qy = Math.round(y + alpha * v[k]);
    if (qx < 0 || qy < 0 || qx >= fw || qy >= fh) continue;
    const q = qy * fw + qx, m = u[k] * u[k] + v[k] * v[k];
    if (!set[q] || m > mag[q]) { fu[q] = u[k]; fv[q] = v[k]; set[q] = 1; mag[q] = m; }
  }
  for (let pass = 0; pass < 6; pass++) {
    let holes = 0;
    const snap = set.slice();
    for (let y = 0; y < fh; y++) for (let x = 0; x < fw; x++) {
      const k = y * fw + x;
      if (snap[k]) continue;
      let su = 0, sv = 0, c = 0;
      for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
        const xx = x + i, yy = y + j;
        if (xx < 0 || yy < 0 || xx >= fw || yy >= fh || !snap[yy * fw + xx]) continue;
        su += fu[yy * fw + xx]; sv += fv[yy * fw + xx]; c++;
      }
      if (c) { fu[k] = su / c; fv[k] = sv / c; set[k] = 1; } else holes++;
    }
    if (!holes) break;
  }
  for (let k = 0; k < fu.length; k++) if (!set[k]) { fu[k] = u[k]; fv[k] = v[k]; }
  return { u: fu, v: fv };
}

/* ============================ Réduction de bruit temporelle ============================ */

/** Débruitage temporel récursif (gaté par le mouvement) : mélange l'image avec la sortie précédente là où rien ne bouge. */
export function temporalBlend(prev, rgba, strength = 0.6, threshold = 28) {
  const out = new Uint8ClampedArray(rgba.length);
  const st = clamp(strength, 0, 0.95);
  for (let i = 0; i < rgba.length; i += 4) {
    if (!prev) { out[i] = rgba[i]; out[i + 1] = rgba[i + 1]; out[i + 2] = rgba[i + 2]; out[i + 3] = 255; continue; }
    const d = (Math.abs(rgba[i] - prev[i]) + Math.abs(rgba[i + 1] - prev[i + 1]) + Math.abs(rgba[i + 2] - prev[i + 2])) / 3;
    const k = st * Math.exp(-((d / threshold) ** 2));
    for (let c = 0; c < 3; c++) out[i + c] = prev[i + c] * k + rgba[i + c] * (1 - k);
    out[i + 3] = 255;
  }
  return out;
}

/** Débruitage spatial CPU : flou 3×3 pondéré par la ressemblance des couleurs (bilatéral simple). */
export function spatialDenoise(rgba, w, h, strength = 0.5) {
  const out = new Uint8ClampedArray(rgba.length);
  const sig = 8 + 60 * strength;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const o = (y * w + x) * 4;
    let sr = 0, sg = 0, sb = 0, sw = 0;
    for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
      const xx = clamp(x + i, 0, w - 1), yy = clamp(y + j, 0, h - 1), q = (yy * w + xx) * 4;
      const d = (Math.abs(rgba[q] - rgba[o]) + Math.abs(rgba[q + 1] - rgba[o + 1]) + Math.abs(rgba[q + 2] - rgba[o + 2])) / 3;
      const k = Math.exp(-((d / sig) ** 2)) * (i === 0 && j === 0 ? 1.5 : 1);
      sr += rgba[q] * k; sg += rgba[q + 1] * k; sb += rgba[q + 2] * k; sw += k;
    }
    out[o] = sr / sw; out[o + 1] = sg / sw; out[o + 2] = sb / sw; out[o + 3] = 255;
  }
  return out;
}

/* ============================ Mise à l'échelle (Lanczos / bicubique) ============================ */

const sinc = (x) => (Math.abs(x) < 1e-8 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x));
const KERNELS = {
  lanczos: { a: 3, f: (x) => (Math.abs(x) < 3 ? sinc(x) * sinc(x / 3) : 0) },
  bicubique: { a: 2, f: (x) => { x = Math.abs(x); return x < 1 ? 1.5 * x ** 3 - 2.5 * x * x + 1 : x < 2 ? -0.5 * x ** 3 + 2.5 * x * x - 4 * x + 2 : 0; } },
  bilineaire: { a: 1, f: (x) => Math.max(0, 1 - Math.abs(x)) },
};

function taps(nIn, nOut, kernel) {
  const { a, f } = KERNELS[kernel] || KERNELS.lanczos;
  const scale = nIn / nOut, fs = Math.max(1, scale), res = [];
  for (let o = 0; o < nOut; o++) {
    const c = (o + 0.5) * scale - 0.5, lo = Math.floor(c - a * fs), hi = Math.ceil(c + a * fs);
    const idx = [], wt = []; let tot = 0;
    for (let i = lo; i <= hi; i++) { const v = f((i - c) / fs); if (!v) continue; idx.push(clamp(i, 0, nIn - 1)); wt.push(v); tot += v; }
    res.push({ idx, wt: wt.map((v) => v / tot) });
  }
  return res;
}

/** Redimensionne une image RGBA (kernel : 'lanczos' | 'bicubique' | 'bilineaire'). */
export function resizeRGBA(src, w, h, nw, nh, kernel = 'lanczos') {
  const tx = taps(w, nw, kernel), ty = taps(h, nh, kernel);
  const mid = new Float32Array(nw * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < nw; x++) {
    const { idx, wt } = tx[x];
    for (let c = 0; c < 4; c++) { let s = 0; for (let k = 0; k < idx.length; k++) s += src[(y * w + idx[k]) * 4 + c] * wt[k]; mid[(y * nw + x) * 4 + c] = s; }
  }
  const out = new Uint8ClampedArray(nw * nh * 4);
  for (let y = 0; y < nh; y++) {
    const { idx, wt } = ty[y];
    for (let x = 0; x < nw; x++) for (let c = 0; c < 4; c++) { let s = 0; for (let k = 0; k < idx.length; k++) s += mid[(idx[k] * nw + x) * 4 + c] * wt[k]; out[(y * nw + x) * 4 + c] = s; }
  }
  return out;
}

/* ============================ Recadrage intelligent ============================ */

/** Trajectoire de recadrage : lisse un centre suivi (x, y normalisés) et le garde dans les limites de la fenêtre. */
export function reframePath(points, { fps, smooth = 0.5, halfW = 0.2, halfH = 0.5 }) {
  const sx = smoothSeries(points.map((p) => p.x), Math.round(smooth * fps));
  const sy = smoothSeries(points.map((p) => p.y), Math.round(smooth * fps));
  return points.map((p, i) => ({ t: p.t, x: clamp(sx[i], halfW, 1 - halfW), y: clamp(sy[i], halfH, 1 - halfH) }));
}
