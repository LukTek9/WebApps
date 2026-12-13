/**
 * generators.js — Générateurs graphiques (Canvas 2D, fonction pure du temps) : couleur unie, dégradé,
 * formes, motifs, barres de couleur, mire, compte à rebours, minuteur / horloge, arrière-plans animés.
 */
import { FONT_OPTIONS, family } from './text.js';

const r = (key, label, min, max, step, def) => ({ key, label, type: 'range', min, max, step, default: def });
const c = (key, label, def) => ({ key, label, type: 'color', default: def });
const sel = (key, label, opts, def) => ({ key, label, type: 'select', options: opts.map(([value, l]) => ({ value, label: l })), default: def });
const TAU = Math.PI * 2;

/** Pseudo-aléa déterministe (mêmes particules à chaque rendu). */
const rand = (i) => { const x = Math.sin(i * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x); };

function rgba(hex, a) {
  const n = parseInt(String(hex || '#000000').slice(1), 16) || 0;
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

const DEFS = [
  {
    id: 'solid', name: 'Couleur unie', params: [c('color', 'Couleur', '#2563eb')],
    draw(ctx, { params: p, width: W, height: H }) { ctx.fillStyle = p.color; ctx.fillRect(0, 0, W, H); },
  },
  {
    id: 'gradient', name: 'Dégradé',
    params: [sel('kind', 'Type', [['linear', 'Linéaire'], ['radial', 'Radial']], 'linear'), c('color1', 'Couleur 1', '#7c3aed'), c('color2', 'Couleur 2', '#f97316'),
      r('angle', 'Angle (°)', 0, 360, 1, 0), r('cx', 'Centre X (%)', 0, 100, 1, 50), r('cy', 'Centre Y (%)', 0, 100, 1, 50), r('radius', 'Rayon (%)', 5, 200, 1, 75)],
    draw(ctx, { params: p, width: W, height: H }) {
      let g;
      if (p.kind === 'radial') {
        const x = (W * p.cx) / 100, y = (H * p.cy) / 100;
        g = ctx.createRadialGradient(x, y, 0, x, y, (Math.hypot(W, H) / 2) * (p.radius / 100));
      } else {
        const a = (Number(p.angle) * Math.PI) / 180, dx = Math.cos(a), dy = Math.sin(a);
        const len = (Math.abs(W * dx) + Math.abs(H * dy)) / 2;
        g = ctx.createLinearGradient(W / 2 - dx * len, H / 2 - dy * len, W / 2 + dx * len, H / 2 + dy * len);
      }
      g.addColorStop(0, p.color1); g.addColorStop(1, p.color2);
      ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
    },
  },
  {
    id: 'shape', name: 'Forme',
    params: [sel('shape', 'Forme', [['rect', 'Rectangle'], ['ellipse', 'Cercle / ellipse'], ['line', 'Ligne'], ['arrow', 'Flèche']], 'rect'),
      r('x', 'Position X (%)', 0, 100, 0.5, 50), r('y', 'Position Y (%)', 0, 100, 0.5, 50), r('w', 'Largeur', 1, 4000, 1, 600), r('h', 'Hauteur', 1, 4000, 1, 400),
      r('rotation', 'Rotation (°)', -180, 180, 0.5, 0), r('radius', 'Arrondi', 0, 500, 1, 0),
      { key: 'fill', label: 'Remplir', type: 'checkbox', default: true }, c('fillColor', 'Remplissage', '#22c55e'),
      r('strokeW', 'Contour (épaisseur)', 0, 100, 0.5, 0), c('strokeColor', 'Contour (couleur)', '#ffffff')],
    draw(ctx, { params: p, width: W, height: H }) {
      const w = Number(p.w), h = Number(p.h);
      ctx.translate((W * p.x) / 100, (H * p.y) / 100);
      ctx.rotate((Number(p.rotation) * Math.PI) / 180);
      ctx.fillStyle = p.fillColor; ctx.strokeStyle = p.strokeColor; ctx.lineWidth = Number(p.strokeW); ctx.lineJoin = 'round'; ctx.lineCap = 'round';
      ctx.beginPath();
      if (p.shape === 'line' || p.shape === 'arrow') {
        const lw = Math.max(1, Number(p.strokeW) || 12);
        ctx.lineWidth = lw; ctx.strokeStyle = p.fill ? p.fillColor : p.strokeColor;
        const head = p.shape === 'arrow' ? Math.min(w / 2, lw * 4) : 0;
        ctx.moveTo(-w / 2, 0); ctx.lineTo(w / 2 - head, 0); ctx.stroke();
        if (head) {
          ctx.fillStyle = ctx.strokeStyle;
          ctx.beginPath(); ctx.moveTo(w / 2, 0); ctx.lineTo(w / 2 - head, -head * 0.6); ctx.lineTo(w / 2 - head, head * 0.6); ctx.closePath(); ctx.fill();
        }
        return;
      }
      if (p.shape === 'ellipse') ctx.ellipse(0, 0, w / 2, h / 2, 0, 0, TAU);
      else ctx.roundRect(-w / 2, -h / 2, w, h, Math.min(Number(p.radius) || 0, w / 2, h / 2));
      if (p.fill) ctx.fill();
      if (Number(p.strokeW) > 0) ctx.stroke();
    },
  },
  {
    id: 'pattern', name: 'Motif',
    params: [sel('motif', 'Motif', [['checker', 'Damier'], ['stripes', 'Rayures'], ['dots', 'Points'], ['grid', 'Grille'], ['waves', 'Vagues']], 'checker'),
      c('color1', 'Couleur 1', '#0f172a'), c('color2', 'Couleur 2', '#38bdf8'), r('size', 'Taille', 4, 400, 1, 80), r('angle', 'Angle (°)', -90, 90, 1, 0), r('speed', 'Défilement (px/s)', -400, 400, 1, 0)],
    draw(ctx, { params: p, time, width: W, height: H }) {
      const s = Number(p.size) || 80, off = ((Number(p.speed) || 0) * time) % (s * 2);
      ctx.fillStyle = p.color1; ctx.fillRect(0, 0, W, H);
      ctx.translate(W / 2, H / 2); ctx.rotate((Number(p.angle) * Math.PI) / 180);
      const R = Math.hypot(W, H) / 2 + s * 2;
      ctx.translate(off, 0);
      ctx.fillStyle = p.color2; ctx.strokeStyle = p.color2;
      const n = Math.ceil(R / s);
      if (p.motif === 'waves') {
        ctx.lineWidth = s / 6;
        for (let j = -n; j <= n; j++) {
          ctx.beginPath();
          for (let x = -R; x <= R; x += 8) ctx.lineTo(x, j * s + Math.sin((x / s) * Math.PI) * s * 0.25);
          ctx.stroke();
        }
        return;
      }
      for (let i = -n - 2; i <= n; i++) for (let j = -n; j <= n; j++) {
        const x = i * s, y = j * s;
        if (p.motif === 'checker') { if ((i + j) & 1) ctx.fillRect(x, y, s, s); }
        else if (p.motif === 'stripes') { if (j === -n && (i & 1)) ctx.fillRect(x, -R, s, R * 2); }
        else if (p.motif === 'dots') { ctx.beginPath(); ctx.arc(x + s / 2, y + s / 2, s * 0.22, 0, TAU); ctx.fill(); }
        else { ctx.fillRect(x, y, Math.max(1, s * 0.06), s); ctx.fillRect(x, y, s, Math.max(1, s * 0.06)); }
      }
    },
  },
  {
    id: 'bars', name: 'Barres de couleur',
    params: [sel('level', 'Niveau', [['75', '75 %'], ['100', '100 %']], '75'), { key: 'tone', label: 'Afficher « 1 kHz » (visuel)', type: 'checkbox', default: false }],
    draw(ctx, { params: p, width: W, height: H }) {
      const v = p.level === '100' ? 255 : 191;
      const cols = [[v, v, v], [v, v, 0], [0, v, v], [0, v, 0], [v, 0, v], [v, 0, 0], [0, 0, v]];
      const bw = W / 7, h1 = H * 0.67, h2 = H * 0.08;
      cols.forEach((k, i) => { ctx.fillStyle = `rgb(${k})`; ctx.fillRect(Math.floor(i * bw), 0, Math.ceil(bw), h1); });
      [cols[6], [19, 19, 19], cols[4], [19, 19, 19], cols[2], [19, 19, 19], cols[0]].forEach((k, i) => { ctx.fillStyle = `rgb(${k})`; ctx.fillRect(Math.floor(i * bw), h1, Math.ceil(bw), h2); });
      const bot = [[0, 33, 76], [255, 255, 255], [50, 0, 106], [19, 19, 19], [9, 9, 9], [19, 19, 19], [29, 29, 29], [19, 19, 19]];
      const ws = [1.25, 1.25, 1.25, 1.25, 1 / 3, 1 / 3, 1 / 3, 1];
      let x = 0;
      bot.forEach((k, i) => { const w = ws[i] * bw; ctx.fillStyle = `rgb(${k})`; ctx.fillRect(Math.floor(x), h1 + h2, Math.ceil(w) + 1, H - h1 - h2); x += w; });
      if (p.tone) { ctx.fillStyle = '#000'; ctx.font = `700 ${H * 0.05}px sans-serif`; ctx.textAlign = 'right'; ctx.textBaseline = 'bottom'; ctx.fillText('1 kHz', W - 20, H - 10); }
    },
  },
  {
    id: 'testchart', name: 'Mire',
    params: [c('bg', 'Fond', '#3f3f46'), c('fg', 'Tracés', '#ffffff'), { key: 'label', label: 'Libellé', type: 'text', default: 'MIRE' }],
    draw(ctx, { params: p, width: W, height: H }) {
      ctx.fillStyle = p.bg; ctx.fillRect(0, 0, W, H);
      ctx.strokeStyle = p.fg; ctx.fillStyle = p.fg; ctx.lineWidth = 2;
      const g = H / 12;
      ctx.globalAlpha = 0.5;
      for (let x = (W / 2) % g; x < W; x += g) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke(); }
      for (let y = (H / 2) % g; y < H; y += g) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke(); }
      ctx.globalAlpha = 1;
      ctx.lineWidth = 4;
      ctx.beginPath(); ctx.arc(W / 2, H / 2, H * 0.42, 0, TAU); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(W, H); ctx.moveTo(W, 0); ctx.lineTo(0, H); ctx.stroke();
      ctx.strokeRect(W * 0.05, H * 0.05, W * 0.9, H * 0.9);
      ctx.setLineDash([12, 8]); ctx.strokeRect(W * 0.1, H * 0.1, W * 0.8, H * 0.8); ctx.setLineDash([]);
      for (let i = 0; i < 11; i++) { const v = Math.round((i / 10) * 255); ctx.fillStyle = `rgb(${v},${v},${v})`; ctx.fillRect(W * 0.2 + (i * W * 0.6) / 11, H * 0.72, W * 0.6 / 11 + 1, H * 0.08); }
      ctx.fillStyle = p.fg; ctx.font = `700 ${H * 0.06}px monospace`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(`${p.label || ''} ${W}×${H}`.trim(), W / 2, H * 0.3);
    },
  },
  {
    id: 'countdown', name: 'Compte à rebours', duration: 5,
    params: [r('from', 'Départ (s)', 1, 99, 1, 5), { key: 'ring', label: 'Anneau', type: 'checkbox', default: true },
      c('color', 'Chiffres', '#ffffff'), c('ringColor', 'Anneau', '#f59e0b'), c('bg', 'Fond', '#18181b'), { key: 'font', label: 'Police', type: 'select', options: FONT_OPTIONS, default: 'sans-serif' }],
    draw(ctx, { params: p, time, width: W, height: H }) {
      ctx.fillStyle = p.bg; ctx.fillRect(0, 0, W, H);
      const left = Math.max(0, Number(p.from) - time);
      const n = Math.ceil(left - 1e-6), frac = left - Math.floor(left);
      const R = H * 0.32;
      if (p.ring) {
        ctx.strokeStyle = rgba(p.ringColor, 0.25); ctx.lineWidth = H * 0.03;
        ctx.beginPath(); ctx.arc(W / 2, H / 2, R, 0, TAU); ctx.stroke();
        ctx.strokeStyle = p.ringColor;
        ctx.beginPath(); ctx.arc(W / 2, H / 2, R, -Math.PI / 2, -Math.PI / 2 + TAU * (frac || (n ? 1 : 0))); ctx.stroke();
      }
      const pop = 1 + 0.15 * Math.max(0, frac - 0.85) / 0.15;
      ctx.fillStyle = p.color; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.font = `700 ${Math.round(H * 0.36 * pop)}px ${family(p.font)}`;
      ctx.fillText(String(n), W / 2, H / 2 + H * 0.02);
    },
  },
  {
    id: 'timer', name: 'Minuteur / horloge', duration: 10,
    params: [sel('mode', 'Mode', [['up', 'Chronomètre'], ['down', 'Décompte'], ['clock', 'Horloge']], 'up'),
      { key: 'start', label: 'Départ (hh:mm:ss)', type: 'text', default: '00:00:00' },
      sel('format', 'Format', [['mss', 'm:ss'], ['hms', 'hh:mm:ss'], ['cs', 'm:ss.cc']], 'mss'),
      { key: 'analog', label: 'Cadran (horloge)', type: 'checkbox', default: false },
      r('size', 'Taille', 12, 600, 1, 160), r('x', 'Position X (%)', 0, 100, 0.5, 50), r('y', 'Position Y (%)', 0, 100, 0.5, 50),
      c('color', 'Couleur', '#ffffff'), { key: 'bg', label: 'Fond', type: 'checkbox', default: true }, c('bgColor', 'Fond (couleur)', '#000000'),
      { key: 'font', label: 'Police', type: 'select', options: FONT_OPTIONS, default: 'monospace' }],
    draw(ctx, { params: p, time, width: W, height: H }) {
      const base = String(p.start || '0').split(':').reduce((a, x) => a * 60 + (Number(x) || 0), 0);
      let v = p.mode === 'down' ? Math.max(0, base - time) : base + time;
      if (p.mode === 'clock') v %= 86400;
      const x = (W * p.x) / 100, y = (H * p.y) / 100, size = Number(p.size);
      if (p.bg) { ctx.fillStyle = p.bgColor; ctx.fillRect(0, 0, W, H); }
      ctx.fillStyle = p.color; ctx.strokeStyle = p.color;
      if (p.mode === 'clock' && p.analog) {
        const R = size * 1.2;
        ctx.lineWidth = size * 0.06; ctx.lineCap = 'round';
        ctx.beginPath(); ctx.arc(x, y, R, 0, TAU); ctx.stroke();
        const hand = (a, l, w) => { ctx.lineWidth = w; ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x + Math.sin(a) * l, y - Math.cos(a) * l); ctx.stroke(); };
        hand(((v / 3600) % 12) / 12 * TAU, R * 0.5, size * 0.08);
        hand(((v / 60) % 60) / 60 * TAU, R * 0.8, size * 0.05);
        hand((Math.floor(v) % 60) / 60 * TAU, R * 0.9, size * 0.02);
        return;
      }
      const p2 = (n) => String(Math.floor(n)).padStart(2, '0');
      const txt = p.format === 'hms' || p.mode === 'clock' ? `${p2(v / 3600)}:${p2((v / 60) % 60)}:${p2(v % 60)}`
        : p.format === 'cs' ? `${Math.floor(v / 60)}:${p2(v % 60)}.${p2((v * 100) % 100)}` : `${Math.floor(v / 60)}:${p2(v % 60)}`;
      ctx.font = `700 ${size}px ${family(p.font)}`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(txt, x, y);
    },
  },
  {
    id: 'animated', name: 'Arrière-plan animé',
    params: [sel('style', 'Style', [['aurora', 'Aurore'], ['waves', 'Vagues'], ['particles', 'Particules'], ['grid', 'Grille rétro'], ['rays', 'Rayons']], 'aurora'),
      c('color1', 'Couleur 1', '#0f172a'), c('color2', 'Couleur 2', '#6366f1'), c('color3', 'Couleur 3', '#ec4899'), r('speed', 'Vitesse', 0, 4, 0.05, 1)],
    draw(ctx, { params: p, time, width: W, height: H }) {
      const t = time * (Number(p.speed) || 0);
      ctx.fillStyle = p.color1; ctx.fillRect(0, 0, W, H);
      if (p.style === 'aurora') {
        [[p.color2, 0], [p.color3, 2.1], [p.color2, 4.2]].forEach(([col, ph], i) => {
          const x = W * (0.5 + 0.35 * Math.sin(t * 0.5 + ph)), y = H * (0.5 + 0.3 * Math.cos(t * 0.4 + ph * 1.3));
          const g = ctx.createRadialGradient(x, y, 0, x, y, H * (0.6 + 0.1 * i));
          g.addColorStop(0, rgba(col, 0.7)); g.addColorStop(1, rgba(col, 0));
          ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
        });
      } else if (p.style === 'waves') {
        for (let k = 0; k < 4; k++) {
          ctx.fillStyle = rgba(k & 1 ? p.color3 : p.color2, 0.35);
          ctx.beginPath(); ctx.moveTo(0, H);
          for (let x = 0; x <= W; x += 10) ctx.lineTo(x, H * (0.45 + k * 0.12) + Math.sin(x / (W / (2 + k)) * TAU + t * (1 + k * 0.3)) * H * 0.05);
          ctx.lineTo(W, H); ctx.closePath(); ctx.fill();
        }
      } else if (p.style === 'particles') {
        for (let i = 0; i < 120; i++) {
          const x = rand(i) * W, y = ((rand(i + 500) * H - t * (20 + rand(i + 900) * 60)) % H + H) % H;
          ctx.fillStyle = rgba(i & 1 ? p.color2 : p.color3, 0.4 + 0.6 * rand(i + 77));
          ctx.beginPath(); ctx.arc(x, y, 2 + rand(i + 33) * 6, 0, TAU); ctx.fill();
        }
      } else if (p.style === 'grid') {
        const hor = H * 0.45;
        const g = ctx.createLinearGradient(0, 0, 0, hor); g.addColorStop(0, p.color1); g.addColorStop(1, p.color3);
        ctx.fillStyle = g; ctx.fillRect(0, 0, W, hor);
        ctx.strokeStyle = p.color2; ctx.lineWidth = 2;
        for (let i = -20; i <= 20; i++) { ctx.beginPath(); ctx.moveTo(W / 2 + i * W * 0.02, hor); ctx.lineTo(W / 2 + i * W * 0.15, H); ctx.stroke(); }
        for (let k = 0; k < 14; k++) {
          const z = ((k + (t % 1)) / 14) ** 2, y = hor + (H - hor) * z;
          ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
        }
      } else {
        ctx.translate(W / 2, H / 2); ctx.rotate(t * 0.2);
        const R = Math.hypot(W, H);
        for (let i = 0; i < 16; i++) {
          ctx.fillStyle = i & 1 ? rgba(p.color2, 0.5) : rgba(p.color3, 0.5);
          ctx.beginPath(); ctx.moveTo(0, 0); ctx.arc(0, 0, R, (i / 16) * TAU, ((i + 1) / 16) * TAU); ctx.closePath(); ctx.fill();
        }
      }
    },
  },
];

export const GENERATOR_LIST = DEFS.map((d) => ({ id: d.id, name: d.name }));

export function registerGenerators(api) {
  for (const d of DEFS) api.generator({ duration: 5, ...d });
}
