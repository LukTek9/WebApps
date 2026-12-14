/**
 * text.js — Moteur de texte Canvas 2D partagé par les titres, tiers inférieurs, génériques et sous-titres :
 * mise en page multi-lignes, police, contour, ombre, fond, animations d'entrée/sortie.
 * Tout se dessine en pixels projet (le cœur applique l'échelle du rendu) et ne dépend que du temps :
 * le même résultat sort de l'aperçu et de l'export.
 */

/** Polices système proposées ; les polices importées sont ajoutées en place par fonts.js. */
export const FONT_OPTIONS = [
  { value: 'sans-serif', label: 'Sans empattement' },
  { value: 'serif', label: 'Avec empattement' },
  { value: 'monospace', label: 'Chasse fixe' },
  { value: 'Arial', label: 'Arial' },
  { value: 'Verdana', label: 'Verdana' },
  { value: 'Trebuchet MS', label: 'Trebuchet MS' },
  { value: 'Georgia', label: 'Georgia' },
  { value: 'Times New Roman', label: 'Times New Roman' },
  { value: 'Courier New', label: 'Courier New' },
  { value: 'Impact', label: 'Impact' },
  { value: 'Comic Sans MS', label: 'Comic Sans MS' },
];
const GENERIC = new Set(['sans-serif', 'serif', 'monospace', 'cursive', 'fantasy', 'system-ui']);
export const family = (name) => (GENERIC.has(name) ? name : `"${String(name || 'sans-serif').replace(/"/g, '')}", sans-serif`);

export const ANIM_OPTIONS = [
  { value: 'none', label: 'Aucune' },
  { value: 'fade', label: 'Apparition' },
  { value: 'slide-left', label: 'Glissement depuis la gauche' },
  { value: 'slide-right', label: 'Glissement depuis la droite' },
  { value: 'slide-up', label: 'Glissement depuis le bas' },
  { value: 'slide-down', label: 'Glissement depuis le haut' },
  { value: 'zoom', label: 'Zoom' },
  { value: 'blur', label: 'Flou' },
  { value: 'bounce', label: 'Rebond' },
  { value: 'typewriter', label: 'Machine à écrire' },
  { value: 'words', label: 'Mot par mot' },
  { value: 'letters', label: 'Lettre par lettre' },
];

export const clamp01 = (x) => Math.min(1, Math.max(0, x));
export const easeOut = (x) => 1 - (1 - x) ** 3;
const bounceOut = (x) => {
  if (x < 1 / 2.75) return 7.5625 * x * x;
  if (x < 2 / 2.75) { x -= 1.5 / 2.75; return 7.5625 * x * x + 0.75; }
  if (x < 2.5 / 2.75) { x -= 2.25 / 2.75; return 7.5625 * x * x + 0.9375; }
  x -= 2.625 / 2.75; return 7.5625 * x * x + 0.984375;
};

/** Paramètres de mise en forme communs (titres, sous-titres) — clés identiques partout. */
export const textStyleParams = (d = {}) => [
  { key: 'font', label: 'Police', type: 'select', options: FONT_OPTIONS, default: d.font ?? 'sans-serif' },
  { key: 'size', label: 'Taille', type: 'range', min: 8, max: 600, step: 1, default: d.size ?? 120 },
  { key: 'bold', label: 'Gras', type: 'checkbox', default: d.bold ?? true },
  { key: 'italic', label: 'Italique', type: 'checkbox', default: d.italic ?? false },
  { key: 'color', label: 'Couleur', type: 'color', default: d.color ?? '#ffffff' },
  { key: 'align', label: 'Alignement', type: 'select', options: [{ value: 'center', label: 'Centré' }, { value: 'left', label: 'À gauche' }, { value: 'right', label: 'À droite' }], default: d.align ?? 'center' },
  { key: 'x', label: 'Position X (%)', type: 'range', min: 0, max: 100, step: 0.5, default: d.x ?? 50 },
  { key: 'y', label: 'Position Y (%)', type: 'range', min: 0, max: 100, step: 0.5, default: d.y ?? 50 },
  { key: 'lineHeight', label: 'Interligne', type: 'range', min: 0.6, max: 3, step: 0.05, default: d.lineHeight ?? 1.2, group: 'Mise en page' },
  { key: 'spacing', label: 'Espacement des lettres', type: 'range', min: -10, max: 100, step: 0.5, default: d.spacing ?? 0, group: 'Mise en page' },
  { key: 'strokeW', label: 'Contour (épaisseur)', type: 'range', min: 0, max: 40, step: 0.5, default: d.strokeW ?? 0, group: 'Contour' },
  { key: 'strokeColor', label: 'Contour (couleur)', type: 'color', default: d.strokeColor ?? '#000000', group: 'Contour', hidden: (v) => !(Number(v.strokeW) > 0) },
  { key: 'shadow', label: 'Ombre (flou)', type: 'range', min: 0, max: 80, step: 1, default: d.shadow ?? 10, group: 'Ombre' },
  { key: 'shadowX', label: 'Ombre X', type: 'range', min: -60, max: 60, step: 1, default: d.shadowX ?? 0, group: 'Ombre' },
  { key: 'shadowY', label: 'Ombre Y', type: 'range', min: -60, max: 60, step: 1, default: d.shadowY ?? 4, group: 'Ombre' },
  { key: 'shadowColor', label: 'Ombre (couleur)', type: 'color', default: d.shadowColor ?? '#000000', group: 'Ombre', hidden: (v) => !(Number(v.shadow) > 0 || Number(v.shadowX) || Number(v.shadowY)) },
  { key: 'bg', label: 'Fond', type: 'checkbox', default: d.bg ?? false, group: 'Fond' },
  { key: 'bgColor', label: 'Fond (couleur)', type: 'color', default: d.bgColor ?? '#000000', group: 'Fond', hidden: (v) => !v.bg },
  { key: 'bgOpacity', label: 'Fond (opacité)', type: 'range', min: 0, max: 1, step: 0.01, default: d.bgOpacity ?? 0.6, group: 'Fond', hidden: (v) => !v.bg },
  { key: 'bgPad', label: 'Fond (marge)', type: 'range', min: 0, max: 200, step: 1, default: d.bgPad ?? 24, group: 'Fond', hidden: (v) => !v.bg },
  { key: 'bgRadius', label: 'Fond (arrondi)', type: 'range', min: 0, max: 100, step: 1, default: d.bgRadius ?? 12, group: 'Fond', hidden: (v) => !v.bg },
];

export const animParams = (d = {}) => [
  { key: 'animIn', label: 'Animation d’entrée', type: 'select', options: ANIM_OPTIONS, default: d.animIn ?? 'fade', group: 'Animation' },
  { key: 'animOut', label: 'Animation de sortie', type: 'select', options: ANIM_OPTIONS, default: d.animOut ?? 'fade', group: 'Animation' },
  { key: 'animDur', label: 'Durée d’animation (s)', type: 'range', min: 0.1, max: 5, step: 0.05, default: d.animDur ?? 0.8, group: 'Animation' },
];

const setFont = (ctx, p) => {
  ctx.font = `${p.italic ? 'italic ' : ''}${p.bold ? 700 : 400} ${Number(p.size) || 100}px ${family(p.font)}`;
  if ('letterSpacing' in ctx) ctx.letterSpacing = `${Number(p.spacing) || 0}px`;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
};

/** Coupe un texte aux retours à la ligne et à la largeur max (px projet) ; renvoie les lignes. */
export function wrapLines(ctx, text, p, maxWidth) {
  setFont(ctx, p);
  const out = [];
  for (const raw of String(text ?? '').split('\n')) {
    if (!maxWidth) { out.push(raw); continue; }
    let line = '';
    for (const word of raw.split(/\s+/).filter(Boolean)) {
      const test = line ? `${line} ${word}` : word;
      if (line && ctx.measureText(test).width > maxWidth) { out.push(line); line = word; } else line = test;
    }
    out.push(line);
  }
  return out;
}

/** État d'animation d'une unité à la progression u (0 caché → 1 visible). */
function unitState(kind, u, size) {
  const e = easeOut(clamp01(u));
  const s = { a: 1, dx: 0, dy: 0, s: 1, blur: 0 };
  switch (kind) {
    case 'fade': s.a = clamp01(u); break;
    case 'slide-left': s.a = clamp01(u * 2); s.dx = -(1 - e) * size * 3; break;
    case 'slide-right': s.a = clamp01(u * 2); s.dx = (1 - e) * size * 3; break;
    case 'slide-up': s.a = clamp01(u * 2); s.dy = (1 - e) * size * 2; break;
    case 'slide-down': s.a = clamp01(u * 2); s.dy = -(1 - e) * size * 2; break;
    case 'zoom': s.a = clamp01(u * 2); s.s = 0.2 + 0.8 * e; break;
    case 'blur': s.a = clamp01(u * 1.5); s.blur = (1 - e) * size * 0.35; break;
    case 'bounce': s.a = clamp01(u * 5); s.dy = -(1 - bounceOut(clamp01(u))) * size * 3; break;
    case 'typewriter': s.a = u >= 1 ? 1 : 0; break;
    case 'words': s.a = clamp01(u * 1.5); s.dy = (1 - e) * size * 0.6; break;
    case 'letters': s.a = clamp01(u * 3); s.dy = -(1 - bounceOut(clamp01(u))) * size * 1.2; break;
    default: break;
  }
  return s;
}

const SPLIT = { typewriter: 'chars', letters: 'chars', words: 'words' };

/**
 * Dessine un bloc de texte. p = paramètres de style (voir textStyleParams) ; lines = lignes déjà coupées ;
 * progress = { inKind, inU, outKind, outU } (u : 0 → 1) ; frame = { width, height }.
 * Renvoie le rectangle englobant { x, y, w, h } (utile aux tests et aux fonds).
 */
export function drawBlock(ctx, p, lines, progress, frame) {
  const size = Number(p.size) || 100;
  ctx.save();
  setFont(ctx, p);
  const lh = size * (Number(p.lineHeight) || 1.2);
  const widths = lines.map((l) => ctx.measureText(l).width);
  const bw = Math.max(0, ...widths), bh = lh * lines.length;
  const ax = frame.width * (Number(p.x ?? 50) / 100), ay = frame.height * (Number(p.y ?? 50) / 100);
  const left = p.align === 'left' ? ax : p.align === 'right' ? ax - bw : ax - bw / 2;
  const top = ay - bh / 2;
  const box = { x: left, y: top, w: bw, h: bh };

  // Animation d'entrée ou de sortie en cours (la sortie prend le pas si elle est commencée).
  const out = progress.outKind && progress.outKind !== 'none' && progress.outU < 1;
  const kind = out ? progress.outKind : progress.inKind;
  const u = out ? progress.outU : progress.inU;
  const split = SPLIT[kind];
  const whole = kind && kind !== 'none' && !split ? unitState(kind, u, size) : { a: 1, dx: 0, dy: 0, s: 1, blur: 0 };

  ctx.translate(whole.dx, whole.dy);
  if (whole.s !== 1) { ctx.translate(left + bw / 2, ay); ctx.scale(whole.s, whole.s); ctx.translate(-(left + bw / 2), -ay); }
  ctx.globalAlpha *= whole.a;
  if (whole.blur > 0.3 && 'filter' in ctx) ctx.filter = `blur(${whole.blur.toFixed(1)}px)`;

  if (p.bg && bw > 0) {
    const pad = Number(p.bgPad) || 0;
    ctx.save();
    if (split) ctx.globalAlpha *= clamp01(u * 3);
    ctx.globalAlpha *= Number(p.bgOpacity ?? 0.6);
    ctx.fillStyle = p.bgColor || '#000000';
    ctx.shadowColor = 'transparent';
    ctx.beginPath();
    ctx.roundRect(left - pad, top - pad * 0.6, bw + pad * 2, bh + pad * 1.2, Number(p.bgRadius) || 0);
    ctx.fill();
    ctx.restore();
  }

  if (Number(p.shadow) > 0 || p.shadowX || p.shadowY) {
    ctx.shadowColor = p.shadowColor || '#000000';
    ctx.shadowBlur = Number(p.shadow) || 0;
    ctx.shadowOffsetX = Number(p.shadowX) || 0;
    ctx.shadowOffsetY = Number(p.shadowY) || 0;
  }
  ctx.fillStyle = p.color || '#ffffff';
  ctx.strokeStyle = p.strokeColor || '#000000';
  ctx.lineWidth = Number(p.strokeW) || 0;
  ctx.lineJoin = 'round';
  const paint = (text, x, y) => {
    if (ctx.lineWidth > 0) ctx.strokeText(text, x, y);
    ctx.fillText(text, x, y);
  };

  // Unités : lignes entières, mots ou caractères (positions mesurées sur la ligne pour garder les crénages).
  const all = [];
  lines.forEach((line, li) => {
    const lx = p.align === 'left' ? left : p.align === 'right' ? left + bw - widths[li] : left + (bw - widths[li]) / 2;
    const y = top + lh * (li + 0.5);
    if (!split) { all.push({ t: line, x: lx, y }); return; }
    if (split === 'chars') {
      const chars = Array.from(line);
      let prefix = '';
      for (const c of chars) { all.push({ t: c, x: lx + ctx.measureText(prefix).width, y }); prefix += c; }
    } else {
      for (const m of line.matchAll(/\S+/g)) all.push({ t: m[0], x: lx + ctx.measureText(line.slice(0, m.index)).width, y });
    }
  });
  const visible = all.filter((x) => x.t.trim());
  const n = visible.length;
  visible.forEach((un, i) => {
    let st = whole;
    if (split) {
      const ov = split === 'chars' && kind === 'typewriter' ? 1 / Math.max(1, n) : 0.35;
      const start = (i / n) * (1 - ov);
      const lu = kind === 'typewriter' ? (u * n > i ? 1 : 0) : clamp01((u - start) / ov);
      st = unitState(kind, lu, size);
    }
    if (st.a <= 0.001) return;
    ctx.save();
    ctx.globalAlpha *= st.a;
    if (st.blur > 0.3 && 'filter' in ctx) ctx.filter = `blur(${st.blur.toFixed(1)}px)`;
    if (split && (st.s !== 1 || st.dx || st.dy)) {
      const w = ctx.measureText(un.t).width;
      ctx.translate(un.x + w / 2 + st.dx, un.y + st.dy);
      ctx.scale(st.s, st.s);
      paint(un.t, -w / 2, 0);
    } else paint(un.t, un.x, un.y);
    ctx.restore();
  });
  ctx.restore();
  return box;
}

/** Progression d'entrée et de sortie à l'instant `time` d'un clip de durée `duration`. */
export function animProgress(p, time, duration) {
  const d = Math.max(0.05, Number(p.animDur) || 0.8);
  return { inKind: p.animIn, outKind: p.animOut, inU: clamp01(time / d), outU: clamp01((duration - time) / d) };
}

/** Générateur « titre » : texte multi-lignes stylé et animé. */
export function drawTitle(ctx, { params: p, time, duration, width, height }) {
  const lines = wrapLines(ctx, p.text, p, 0);
  drawBlock(ctx, p, lines, animProgress(p, time, duration), { width, height });
}
