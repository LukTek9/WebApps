/**
 * subtitles.js — Sous-titres : lecture/écriture SRT et VTT, générateur d'incrustation.
 * Les répliques vivent dans le paramètre `cues` du clip (texte SRT, temps relatifs au début du clip) :
 * annuler/refaire, sauvegarde et export suivent sans code dédié.
 */
import { textStyleParams, wrapLines, drawBlock } from './text.js';

const TS = /(?:(\d+):)?(\d{1,2}):(\d{2})[,.](\d{1,3})/;
const toSec = (m) => (Number(m[1]) || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4].padEnd(3, '0')) / 1000;

/** SRT ou VTT → [{ start, end, text }] triées (balises retirées). */
export function parseSubs(input) {
  const blocks = String(input ?? '').replace(/^﻿/, '').replace(/\r\n?/g, '\n').split(/\n{2,}/);
  const cues = [];
  for (const b of blocks) {
    const lines = b.split('\n').filter((l) => l.trim() !== '');
    const i = lines.findIndex((l) => l.includes('-->'));
    if (i < 0) continue;
    const [a, z] = lines[i].split('-->');
    const ma = a.match(TS), mz = z.match(TS);
    if (!ma || !mz) continue;
    const text = lines.slice(i + 1).join('\n').replace(/<[^>]*>/g, '').replace(/\{\\[^}]*\}/g, '');
    cues.push({ start: toSec(ma), end: toSec(mz), text });
  }
  return cues.sort((x, y) => x.start - y.start);
}

const stamp = (s, sep) => {
  const ms = Math.max(0, Math.round(s * 1000));
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)}${sep}${p(ms % 1000, 3)}`;
};

export const toSrt = (cues) => cues.map((c, i) => `${i + 1}\n${stamp(c.start, ',')} --> ${stamp(c.end, ',')}\n${c.text}`).join('\n\n') + (cues.length ? '\n' : '');
export const toVtt = (cues) => `WEBVTT\n\n${cues.map((c) => `${stamp(c.start, '.')} --> ${stamp(c.end, '.')}\n${c.text}`).join('\n\n')}\n`;

let cache = { src: null, cues: [] };
const cuesOf = (src) => { if (cache.src !== src) cache = { src, cues: parseSubs(src) }; return cache.cues; };

export const SUB_TYPE = 'transitions-titres.subtitles';

export function registerSubtitles(api) {
  api.generator({
    id: 'subtitles',
    name: 'Sous-titres',
    duration: 10,
    params: [
      { key: 'cues', label: 'Répliques (SRT)', type: 'text', multiline: true, default: '1\n00:00:00,500 --> 00:00:03,000\nPremière réplique\n' },
      ...textStyleParams({ size: 54, bold: false, y: 88, shadow: 6, shadowY: 2, strokeW: 0, bg: true, bgOpacity: 0.55, bgPad: 16, bgRadius: 6 }),
      { key: 'maxWidth', label: 'Largeur max (%)', type: 'range', min: 20, max: 100, step: 1, default: 80 },
    ],
    draw(ctx, { params: p, time, width, height }) {
      const active = cuesOf(p.cues).filter((c) => time >= c.start && time < c.end);
      if (!active.length) return;
      const lines = wrapLines(ctx, active.map((c) => c.text).join('\n'), p, (width * (Number(p.maxWidth) || 80)) / 100);
      drawBlock(ctx, p, lines, {}, { width, height });
    },
  });
}
