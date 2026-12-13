/**
 * edl.js — Liste de montage CMX3600 (simple : coupes, un événement par clip média).
 * Export : une ligne par clip des pistes vidéo/audio, timecodes image par image à partir de 01:00:00:00.
 * Import : événements appariés aux médias du projet par le nom de clip (« * FROM CLIP NAME »), sinon par la bobine.
 */
import { clipEnd, clipDuration, findMedia, clearRange, makeClip } from '../../core/project.js';
import { uid } from '../../core/util.js';

const pad = (n, w = 2) => String(n).padStart(w, '0');
export function tc(sec, fps) {
  const f = Math.round(sec * fps), r = Math.round(fps);
  return `${pad(Math.floor(f / (r * 3600)))}:${pad(Math.floor(f / (r * 60)) % 60)}:${pad(Math.floor(f / r) % 60)}:${pad(f % r)}`;
}
export function untc(s, fps) {
  const m = /^(\d+):(\d+):(\d+)[:;](\d+)$/.exec(s.trim());
  if (!m) return NaN;
  return (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) + Number(m[4]) / Math.round(fps);
}
const reelOf = (name) => (name.replace(/\.[^.]+$/, '').replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 8) || 'AX').padEnd(8, ' ');

export function exportEdl(p) {
  const fps = p.settings.fps, base = 3600;
  const lines = [`TITLE: ${p.name}`, 'FCM: NON-DROP FRAME', ''];
  const kind = (c) => p.tracks.find((t) => t.id === c.trackId)?.kind;
  const clips = p.clips.filter((c) => c.mediaId && c.enabled).sort((a, b) => a.start - b.start || p.tracks.findIndex((t) => t.id === a.trackId) - p.tracks.findIndex((t) => t.id === b.trackId));
  clips.forEach((c, i) => {
    const m = findMedia(p, c.mediaId);
    const reel = reelOf(m?.name || c.name);
    lines.push(`${pad(i + 1, 3)}  ${reel} ${kind(c) === 'audio' ? 'A       ' : 'V       '} C        ${tc(c.in, fps)} ${tc(c.out, fps)} ${tc(base + c.start, fps)} ${tc(base + clipEnd(c), fps)}`);
    if (c.speed !== 1) lines.push(`M2   ${reel} ${(c.speed * fps).toFixed(1).padStart(7)}                ${tc(c.in, fps)}`);
    lines.push(`* FROM CLIP NAME: ${m?.name || c.name}`);
    lines.push('');
  });
  return lines.join('\n');
}

/** Importe une EDL : renvoie { added: [ids], skipped: [description] }. Les clips sont posés en écrasement. */
export function importEdl(p, text) {
  const fps = p.settings.fps;
  const rows = text.split(/\r?\n/);
  const events = [];
  for (const line of rows) {
    const m = /^(\d{3,6})\s+(\S+)\s+(\S+)\s+(\S+)\s+(\d+:\d+:\d+[:;]\d+)\s+(\d+:\d+:\d+[:;]\d+)\s+(\d+:\d+:\d+[:;]\d+)\s+(\d+:\d+:\d+[:;]\d+)/.exec(line.trim());
    if (m) { events.push({ n: m[1], reel: m[2], track: m[3], si: untc(m[5], fps), so: untc(m[6], fps), ri: untc(m[7], fps), ro: untc(m[8], fps), name: '', speed: 1 }); continue; }
    const last = events.at(-1);
    if (!last) continue;
    const nm = /^\*\s*FROM CLIP NAME:\s*(.+)$/i.exec(line.trim());
    if (nm) last.name = nm[1].trim();
    const sp = /^M2\s+\S+\s+([\d.]+)/.exec(line.trim());
    if (sp) last.speed = Number(sp[1]) / fps;
  }
  const offset = events.length && Math.min(...events.map((e) => e.ri)) >= 3600 ? 3600 : 0;
  const added = [], skipped = [];
  for (const e of events) {
    const m = p.media.find((x) => x.name === e.name) || p.media.find((x) => reelOf(x.name).trim() === e.reel.trim());
    if (!m || !Number.isFinite(e.ri) || !Number.isFinite(e.si)) { skipped.push(`${e.n} ${e.name || e.reel}`); continue; }
    const audioOnly = /^A/i.test(e.track) && !/V/i.test(e.track);
    const kinds = audioOnly ? ['audio'] : /V/i.test(e.track) ? ['video'] : ['video', 'audio'];
    const link = kinds.length > 1 && m.hasVideo && m.hasAudio ? uid('lnk') : null;
    const speed = e.speed > 0 ? e.speed : 1;
    for (const k of kinds) {
      if ((k === 'video' && !m.hasVideo) || (k === 'audio' && !m.hasAudio)) continue;
      const tr = p.tracks.find((t) => t.kind === k && !t.locked);
      if (!tr) { skipped.push(`${e.n} ${m.name} (piste verrouillée)`); continue; }
      const dur = e.ro - e.ri;
      const c = makeClip(tr.id, e.ri - offset, { mediaId: m.id, name: m.name, in: e.si, out: e.si + dur * speed, speed, link });
      clearRange(p, tr.id, c.start, c.start + clipDuration(c));
      p.clips.push(c);
      added.push(c.id);
    }
  }
  // Un événement vidéo et un événement audio identiques (même média, même place) redeviennent liés.
  const made = p.clips.filter((c) => added.includes(c.id));
  for (const a of made) {
    if (a.link) continue;
    const mate = made.find((b) => b !== a && !b.link && b.mediaId === a.mediaId && Math.abs(b.start - a.start) < 1e-4 && Math.abs(b.in - a.in) < 1e-4 && b.trackId !== a.trackId);
    if (mate) a.link = mate.link = uid('lnk');
  }
  return { added, skipped };
}
