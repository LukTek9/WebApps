/** panel.js — Panneau « Audio » : table de mixage, niveaux, mesure, outils, forme d'onde. */
import { h } from '../../core/util.js';
import { findClip, clipDuration } from '../../core/project.js';
import { meters } from './dsp.js';
import { measureBuffer } from './measure.js';
import { audioSel, trackMix, setMix } from './ops.js';
import { renderMix } from '../../engine/audio.js';

const fmt = (x, u = '') => (Number.isFinite(x) ? `${x.toFixed(1)}${u}` : '—');
const dbToH = (db) => Math.max(0, Math.min(1, (db + 60) / 60));

export function mountPanel(el, ed) {
  el.classList.add('audio-mx');
  const mixState = () => ed.project.ext.audio || { tracks: {}, buses: [0, 0], master: 0 };

  /* --- Niveaux en direct (voies de mixage de la lecture) --- */
  const bars = { l: h('i'), p: h('i') };
  let peakHold = -60, raf = 0, buf = null;
  const loop = () => {
    let pk = 0, sq = 0;
    for (const an of meters.list) {
      buf = buf?.length === an.fftSize ? buf : new Float32Array(an.fftSize);
      an.getFloatTimeDomainData(buf);
      let m = 0, s = 0; for (const v of buf) { const a = Math.abs(v); if (a > m) m = a; s += v * v; }
      pk = Math.max(pk, m); sq += s / buf.length;
    }
    const pkDb = pk > 0 ? 20 * Math.log10(pk) : -60, rmsDb = sq > 0 ? 10 * Math.log10(sq) : -60;
    peakHold = Math.max(pkDb, peakHold - 0.6);
    bars.l.style.height = `${dbToH(rmsDb) * 100}%`; bars.p.style.height = `${dbToH(peakHold) * 100}%`;
    bars.l.parentElement.title = `Efficace ${fmt(rmsDb, ' dB')} · crête ${fmt(peakHold, ' dB')}`;
    raf = requestAnimationFrame(loop);
  };

  /* --- Voies --- */
  const strips = h('div', { class: 'audio-strips', role: 'group', 'aria-label': 'Table de mixage' });
  const fader = (label, min, max, step, value, onChange, fmtv, cls = '') => {
    const val = h('span', { class: 'audio-strip__val' }, fmtv(value));
    const inp = h('input', { type: 'range', class: cls, min, max, step, value, 'aria-label': label, title: label });
    inp.addEventListener('input', () => { val.textContent = fmtv(Number(inp.value)); });
    inp.addEventListener('change', () => onChange(Number(inp.value)));
    return [inp, val];
  };
  const dbv = (v) => (v <= -60 ? '−∞' : `${v.toFixed(1)} dB`);
  const panv = (v) => (Math.abs(v) < 0.01 ? 'C' : v < 0 ? `G ${Math.round(-v * 100)}` : `D ${Math.round(v * 100)}`);

  function drawStrips() {
    const p = ed.project, mix = mixState();
    strips.replaceChildren();
    for (const t of p.tracks.filter((x) => x.kind === 'audio')) {
      const m = mix.tracks[t.id] || { gain: 0, pan: 0, bus: 0, solo: false };
      const [f, fv] = fader(`Fader ${t.name}`, -60, 12, 0.1, m.gain, (v) => setMix(ed, `Fader ${t.name}`, (s) => { trackMix(s, t.id).gain = v; }), dbv, 'audio-strip__fader');
      const [pn, pv] = fader(`Panoramique ${t.name}`, -1, 1, 0.01, m.pan, (v) => setMix(ed, `Panoramique ${t.name}`, (s) => { trackMix(s, t.id).pan = v; }), panv);
      const mute = h('button', { type: 'button', class: 'audio-btn', 'aria-pressed': String(!!t.muted), title: 'Muet', onclick: () => ed.mutate(`Muet ${t.name}`, (pp) => { const tr = pp.tracks.find((x) => x.id === t.id); tr.muted = !tr.muted; }) }, 'M');
      const solo = h('button', { type: 'button', class: 'audio-btn', 'aria-pressed': String(!!m.solo), title: 'Solo', onclick: () => setMix(ed, `Solo ${t.name}`, (s) => { const x = trackMix(s, t.id); x.solo = !x.solo; }) }, 'S');
      const bus = h('select', { 'aria-label': `Sous-groupe ${t.name}`, title: 'Sous-groupe', class: 'audio-btn', onchange: (e) => setMix(ed, `Sous-groupe ${t.name}`, (s) => { trackMix(s, t.id).bus = Number(e.target.value); }) },
        h('option', { value: 0 }, 'Direct'), h('option', { value: 1 }, 'Bus 1'), h('option', { value: 2 }, 'Bus 2'));
      bus.value = String(m.bus);
      strips.append(h('div', { class: 'audio-strip', dataset: { track: t.id } }, h('span', { class: 'audio-strip__name' }, t.name), f, fv, pn, pv, h('div', { class: 'audio-row' }, mute, solo), bus));
    }
    for (const [i, g] of mix.buses.entries()) {
      const [f, fv] = fader(`Fader Bus ${i + 1}`, -60, 12, 0.1, g, (v) => setMix(ed, `Bus ${i + 1}`, (s) => { s.buses[i] = v; }), dbv, 'audio-strip__fader');
      strips.append(h('div', { class: 'audio-strip', dataset: { bus: i + 1 } }, h('span', { class: 'audio-strip__name' }, `Bus ${i + 1}`), f, fv));
    }
    const [mf, mv] = fader('Fader Master', -60, 12, 0.1, mix.master, (v) => setMix(ed, 'Master', (s) => { s.master = v; }), dbv, 'audio-strip__fader');
    strips.append(h('div', { class: 'audio-strip audio-strip--master', dataset: { master: '1' } }, h('span', { class: 'audio-strip__name' }, 'Master'),
      h('div', { class: 'audio-row' }, mf, h('div', { class: 'audio-vu', role: 'img', 'aria-label': 'Niveau du mix' }, h('b', {}, bars.l), h('b', {}, bars.p))), mv));
  }

  /* --- Mesure --- */
  const meas = h('div', { class: 'audio-meas', 'aria-live': 'polite' }, 'Non mesuré.');
  const measure = async () => {
    meas.textContent = 'Mesure…';
    try {
      const b = await renderMix(ed.project, ed.pool, ed.registry, 0, Math.max(0.1, ed.duration));
      const r = measureBuffer(b);
      meas.textContent = `Loudness ${fmt(r.lufs, ' LUFS')} · court terme max ${fmt(r.shortTermMax, ' LUFS')} · crête ${fmt(r.samplePeak, ' dBFS')} · true peak ${fmt(r.truePeak, ' dBTP')}`;
      meas.dataset.lufs = r.lufs; meas.dataset.tp = r.truePeak;
    } catch (e) { meas.textContent = `Mesure impossible : ${e.message || e}`; }
  };

  /* --- Outils --- */
  const num = (label, value, step = 1, min, max) => { const i = h('input', { type: 'number', value, step, min, max }); return { i, row: h('label', {}, label, i) }; };
  const btn = (text, fn, extra = {}) => h('button', { type: 'button', class: 'audio-btn', onclick: fn, ...extra }, text);
  const fd = num('Durée (s)', 0.5, 0.1, 0.05, 30);
  const tg = num('Cible (dB)', -1, 0.5, -30, 0);
  const th = num('Seuil (dB)', -40, 1, -80, 0), mn = num('Durée min (s)', 0.4, 0.1, 0.05, 10), pd = num('Marge (s)', 0.05, 0.01, 0, 1);
  const of = num('Décalage (ms)', 0, 10, -5000, 5000);
  const silInfo = h('div', { class: 'audio-meas', 'aria-live': 'polite' });
  const rec = h('button', { type: 'button', class: 'audio-btn audio-rec', 'aria-pressed': 'false' }, 'Enregistrer une voix off');
  rec.addEventListener('click', async () => {
    try {
      await ed.exec('audio.record');
      const on = !!ed.audioRec;
      rec.setAttribute('aria-pressed', String(on)); rec.textContent = on ? 'Arrêter l’enregistrement' : 'Enregistrer une voix off';
    } catch (e) { ed.audioRec = null; ed.ui.toast(e.name === 'NotAllowedError' ? 'Accès au micro refusé.' : `Micro indisponible : ${e.message || e}`, 'error'); }
  });
  const wave = h('canvas', { class: 'audio-wave', width: 600, height: 70, role: 'img', 'aria-label': 'Forme d’onde du clip sélectionné' });
  const tool = (title, ...rows) => h('section', { class: 'audio-tool' }, h('h4', {}, title), ...rows);
  const tools = h('div', { class: 'audio-tools' },
    tool('Fondus', fd.row, h('div', { class: 'audio-row' }, btn('Entrée', () => ed.exec('audio.fade-in', { d: Number(fd.i.value) })), btn('Sortie', () => ed.exec('audio.fade-out', { d: Number(fd.i.value) })), btn('Enchaîné', () => ed.exec('audio.crossfade', { d: Number(fd.i.value) })))),
    tool('Niveau', tg.row, btn('Normaliser', () => ed.exec('audio.normalize', { target: Number(tg.i.value) })), btn('Mesurer le mix', measure), meas),
    tool('Silences', th.row, mn.row, pd.row, h('div', { class: 'audio-row' }, btn('Détecter', () => ed.exec('audio.detect-silences', { threshold: Number(th.i.value), min: Number(mn.i.value), out: silInfo })), btn('Couper', () => ed.exec('audio.cut-silences', { threshold: Number(th.i.value), min: Number(mn.i.value), pad: Number(pd.i.value) }))), silInfo),
    tool('Synchronisation', of.row, btn('Décaler l’audio', () => ed.exec('audio.sync', { ms: Number(of.i.value) })), btn('Garder la hauteur (vitesse)', () => ed.exec('audio.keep-pitch'))),
    tool('Voix off', rec),
    tool('Forme d’onde', wave));

  function drawWave() {
    const c = audioSel(ed)[0], g = wave.getContext('2d');
    g.clearRect(0, 0, wave.width, wave.height);
    const buf = c && ed.pool.get(c.mediaId)?.audio;
    if (!buf) return;
    const sr = buf.sampleRate, W = wave.width, H = wave.height, d = buf.getChannelData(0), i0 = Math.floor(c.in * sr), n = Math.floor((c.out - c.in) * sr);
    const css = getComputedStyle(wave);
    g.fillStyle = css.getPropertyValue('--ve-wave').trim() || '#1b5e6e';
    for (let x = 0; x < W; x++) {
      let mn2 = 0, mx = 0; const a = i0 + Math.floor((x / W) * n), b = i0 + Math.floor(((x + 1) / W) * n);
      for (let i = a; i < b && i < d.length; i += Math.max(1, ((b - a) >> 4))) { if (d[i] < mn2) mn2 = d[i]; if (d[i] > mx) mx = d[i]; }
      g.fillRect(x, H / 2 - mx * (H / 2), 1, Math.max(1, (mx - mn2) * (H / 2)));
    }
    g.strokeStyle = css.getPropertyValue('--ve-video-line').trim() || '#b23b96'; g.lineWidth = 2; g.beginPath();
    const dur = clipDuration(c);
    for (let x = 0; x <= W; x += 4) { const v = Math.min(1.5, ed.project.clips.length && (findClip(ed.project, c.id)?.audio.keyframes?.volume ? interp(c, (x / W) * dur) : c.audio.params.volume ?? 1)); g.lineTo(x, H - (v / 1.5) * H); }
    g.stroke();
  }
  const interp = (c, t) => { const k = c.audio.keyframes.volume; if (t <= k[0].t) return k[0].v; for (let i = 1; i < k.length; i++) if (t <= k[i].t) return k[i - 1].v + ((k[i].v - k[i - 1].v) * (t - k[i - 1].t)) / (k[i].t - k[i - 1].t); return k[k.length - 1].v; };

  el.append(strips, tools);
  const redraw = () => { drawStrips(); drawWave(); };
  redraw();
  raf = requestAnimationFrame(loop);
  const offs = [ed.on('change', (e) => { if (e.reason !== 'live') redraw(); }), ed.on('selection', drawWave), ed.on('media', drawWave)];
  return () => { cancelAnimationFrame(raf); offs.forEach((o) => o?.()); };
}
