/**
 * titles.js — Générateurs de texte : titre animé, tiers inférieur (lower third), générique défilant.
 * Préréglages de titres appliqués par la commande « add-title » ({ preset }).
 */
import { FONT_OPTIONS, family, textStyleParams, animParams, drawTitle, wrapLines, clamp01, easeOut } from './text.js';

export const TITLE_PRESETS = {
  classique: { label: 'Classique', params: {} },
  machine: { label: 'Machine à écrire', params: { font: 'Courier New', bold: false, size: 90, animIn: 'typewriter', animOut: 'fade', animDur: 1.5, shadow: 0 } },
  mots: { label: 'Mot par mot', params: { animIn: 'words', animOut: 'words', animDur: 1.2 } },
  rebond: { label: 'Rebond', params: { animIn: 'letters', animOut: 'fade', animDur: 1.2, color: '#facc15', strokeW: 6, strokeColor: '#1f2937' } },
  neon: { label: 'Néon', params: { color: '#f0abfc', shadow: 40, shadowY: 0, shadowColor: '#d946ef', strokeW: 2, strokeColor: '#ffffff', animIn: 'blur' } },
  bandeau: { label: 'Bandeau', params: { size: 80, bg: true, bgColor: '#111827', bgOpacity: 0.85, y: 80, shadow: 0, animIn: 'slide-up', animOut: 'slide-up' } },
};

const LT_STYLES = [{ value: 'bar', label: 'Barre d’accent' }, { value: 'band', label: 'Bandeau' }, { value: 'line', label: 'Soulignement' }];

function drawLowerThird(ctx, { params: p, time, duration, width: W, height: H }) {
  const d = Math.max(0.05, Number(p.animDur) || 0.6);
  const e = easeOut(clamp01(Math.min(time / d, (duration - time) / d)));
  const size = Number(p.size) || 56;
  const fam = family(p.font);
  const nameFont = `700 ${size}px ${fam}`, roleFont = `400 ${Math.round(size * 0.6)}px ${fam}`;
  ctx.font = nameFont;
  const nw = ctx.measureText(p.name || '').width;
  ctx.font = roleFont;
  const rw = ctx.measureText(p.role || '').width;
  const pad = size * 0.45, accent = size * 0.18;
  const pw = Math.max(nw, rw) + pad * 2 + (p.style === 'bar' ? accent : 0);
  const ph = size * 1.9 + pad;
  const x0 = W * (Number(p.x ?? 6) / 100), y0 = H * (Number(p.y ?? 78) / 100) - ph / 2;
  ctx.save();
  if (p.anim === 'fade') ctx.globalAlpha *= e;
  else if (p.anim === 'slide') ctx.translate(-(x0 + pw) * (1 - e), 0);
  else { const cx0 = p.style === 'band' ? 0 : x0 - 2; ctx.beginPath(); ctx.rect(cx0, y0 - 2, (x0 + pw + 4 - cx0) * e, ph + 4); ctx.clip(); }
  if (p.style !== 'line') {
    ctx.globalAlpha *= Number(p.panelOpacity ?? 0.9);
    ctx.fillStyle = p.panelColor || '#111827';
    ctx.fillRect(p.style === 'band' ? 0 : x0, y0, p.style === 'band' ? x0 + pw : pw, ph);
    ctx.globalAlpha /= Number(p.panelOpacity ?? 0.9) || 1;
  }
  ctx.fillStyle = p.accent || '#f59e0b';
  if (p.style === 'bar') ctx.fillRect(x0, y0, accent, ph);
  else if (p.style === 'line') ctx.fillRect(x0, y0 + ph - accent * 0.5, pw * e, accent * 0.5);
  else ctx.fillRect(0, y0 + ph - accent * 0.4, x0 + pw, accent * 0.4);
  const tx = x0 + pad + (p.style === 'bar' ? accent : 0);
  ctx.globalAlpha *= clamp01((e - 0.35) / 0.65);
  ctx.textBaseline = 'middle';
  ctx.fillStyle = p.color || '#ffffff';
  ctx.font = nameFont;
  ctx.fillText(p.name || '', tx, y0 + pad / 2 + size * 0.6);
  ctx.fillStyle = p.roleColor || '#d1d5db';
  ctx.font = roleFont;
  ctx.fillText(p.role || '', tx, y0 + pad / 2 + size * 1.45);
  ctx.restore();
}

/** Lignes du générique : « # Titre », « Rôle | Nom », texte libre, ligne vide = espace. */
export function parseCredits(text) {
  return String(text ?? '').split('\n').map((l) => {
    const s = l.trim();
    if (!s) return { kind: 'gap' };
    if (s.startsWith('#')) return { kind: 'head', text: s.replace(/^#+\s*/, '') };
    const i = s.indexOf('|');
    if (i >= 0) return { kind: 'pair', role: s.slice(0, i).trim(), name: s.slice(i + 1).trim() };
    return { kind: 'text', text: s };
  });
}

function drawCredits(ctx, { params: p, time, duration, width: W, height: H }) {
  const size = Number(p.size) || 48;
  const fam = family(p.font);
  const items = parseCredits(p.text);
  const lh = size * (Number(p.lineHeight) || 1.5);
  const hOf = (it) => (it.kind === 'head' ? lh * 1.6 : it.kind === 'gap' ? lh * 0.7 : lh);
  const total = items.reduce((s, it) => s + hOf(it), 0);
  const speed = Number(p.speed) || 0;
  let y = speed > 0 ? H - speed * time : H - (H + total) * clamp01(time / Math.max(0.1, duration));
  const cx = W / 2, gap = size * 0.6;
  ctx.textBaseline = 'middle';
  for (const it of items) {
    const h = hOf(it), mid = y + h / 2;
    y += h;
    if (mid < -h || mid > H + h || it.kind === 'gap') continue;
    if (it.kind === 'head') {
      ctx.font = `700 ${Math.round(size * 1.3)}px ${fam}`; ctx.fillStyle = p.headColor || '#facc15'; ctx.textAlign = 'center';
      ctx.fillText(it.text, cx, mid);
    } else if (it.kind === 'pair') {
      ctx.font = `400 ${size}px ${fam}`; ctx.fillStyle = p.roleColor || '#cbd5e1'; ctx.textAlign = 'right';
      ctx.fillText(it.role, cx - gap, mid);
      ctx.font = `700 ${size}px ${fam}`; ctx.fillStyle = p.color || '#ffffff'; ctx.textAlign = 'left';
      ctx.fillText(it.name, cx + gap, mid);
    } else {
      ctx.font = `400 ${size}px ${fam}`; ctx.fillStyle = p.color || '#ffffff'; ctx.textAlign = 'center';
      ctx.fillText(it.text, cx, mid);
    }
  }
}

export function registerTitles(api) {
  api.generator({
    id: 'title',
    name: 'Titre animé',
    duration: 5,
    params: [
      { key: 'text', label: 'Texte', type: 'text', multiline: true, default: 'Votre titre' },
      ...textStyleParams(),
      ...animParams(),
    ],
    draw: drawTitle,
  });
  api.generator({
    id: 'lower-third',
    name: 'Tiers inférieur',
    duration: 5,
    params: [
      { key: 'name', label: 'Nom', type: 'text', default: 'Prénom Nom' },
      { key: 'role', label: 'Fonction', type: 'text', default: 'Fonction' },
      { key: 'style', label: 'Style', type: 'select', options: LT_STYLES, default: 'bar' },
      { key: 'anim', label: 'Animation', type: 'select', options: [{ value: 'wipe', label: 'Révélation' }, { value: 'slide', label: 'Glissement' }, { value: 'fade', label: 'Apparition' }], default: 'wipe' },
      { key: 'animDur', label: 'Durée d’animation (s)', type: 'range', min: 0.1, max: 3, step: 0.05, default: 0.6 },
      { key: 'font', label: 'Police', type: 'select', options: FONT_OPTIONS, default: 'sans-serif' },
      { key: 'size', label: 'Taille', type: 'range', min: 16, max: 200, step: 1, default: 56 },
      { key: 'x', label: 'Position X (%)', type: 'range', min: 0, max: 90, step: 0.5, default: 6 },
      { key: 'y', label: 'Position Y (%)', type: 'range', min: 0, max: 100, step: 0.5, default: 80 },
      { key: 'color', label: 'Couleur du nom', type: 'color', default: '#ffffff' },
      { key: 'roleColor', label: 'Couleur de la fonction', type: 'color', default: '#d1d5db' },
      { key: 'accent', label: 'Accent', type: 'color', default: '#f59e0b' },
      { key: 'panelColor', label: 'Fond', type: 'color', default: '#111827' },
      { key: 'panelOpacity', label: 'Fond (opacité)', type: 'range', min: 0, max: 1, step: 0.01, default: 0.9 },
    ],
    draw: drawLowerThird,
  });
  api.generator({
    id: 'credits',
    name: 'Générique défilant',
    duration: 12,
    params: [
      { key: 'text', label: 'Lignes (# titre, rôle | nom)', type: 'text', multiline: true, default: '# Générique\n\nRéalisation | Prénom Nom\nMontage | Prénom Nom\nMusique | Prénom Nom\n\n# Merci\nÀ toutes et à tous' },
      { key: 'font', label: 'Police', type: 'select', options: FONT_OPTIONS, default: 'sans-serif' },
      { key: 'size', label: 'Taille', type: 'range', min: 12, max: 200, step: 1, default: 48 },
      { key: 'lineHeight', label: 'Interligne', type: 'range', min: 1, max: 3, step: 0.05, default: 1.5 },
      { key: 'speed', label: 'Vitesse (px/s, 0 = auto)', type: 'range', min: 0, max: 800, step: 5, default: 0 },
      { key: 'color', label: 'Couleur des noms', type: 'color', default: '#ffffff' },
      { key: 'roleColor', label: 'Couleur des rôles', type: 'color', default: '#cbd5e1' },
      { key: 'headColor', label: 'Couleur des titres', type: 'color', default: '#facc15' },
    ],
    draw: drawCredits,
  });
}

export { wrapLines };
