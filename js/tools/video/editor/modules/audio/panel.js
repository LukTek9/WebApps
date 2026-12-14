/** panel.js — Panneau « Audio » : table de mixage (mixage par piste du moteur), vumètres, mesure, outils, forme d'onde. */
import { h } from '../../core/util.js';
import { findClip, clipDuration } from '../../core/project.js';
import { measureBuffer } from './measure.js';
import { audioSel, BUSES, busOf, setParam, dbToVol, volToDb } from './ops.js';
import { renderMix } from '../../engine/audio.js';

const fmt = (x, u = '') => (Number.isFinite(x) ? `${x.toFixed(1)}${u}` : '—');
const dbToH = (db) => Math.max(0, Math.min(1, (db + 60) / 60));

export function mountPanel(el, ed) {
  el.classList.add('audio-mx');

  /* --- Vumètres : un par piste, sous-groupe et master (analyseurs du moteur pendant la lecture) --- */
  const vus = new Map(); // id du compteur → { l, p, box, hold }
  const vu = (id, label) => {
    const l = h('i'), p = h('i'), box = h('div', { class: 'audio-vu', role: 'img', 'aria-label': `Niveau ${label}` }, h('b', {}, l), h('b', {}, p));
    vus.set(id, { l, p, box, hold: -60 });
    return box;
  };
  let raf = 0, buf = null;
  const loop = () => {
    for (const [id, m] of vus) {
      const an = ed.audio.meter(id);
      let pk = 0, sq = 0;
      if (an) {
        buf = buf?.length === an.fftSize ? buf : new Float32Array(an.fftSize);
        an.getFloatTimeDomainData(buf);
        for (const v of buf) { const a = Math.abs(v); if (a > pk) pk = a; sq += v * v; }
        sq /= buf.length;
      }
      const pkDb = pk > 0 ? 20 * Math.log10(pk) : -60, rmsDb = sq > 0 ? 10 * Math.log10(sq) : -60;
      m.hold = Math.max(pkDb, m.hold - 0.6);
      m.l.style.height = `${dbToH(rmsDb) * 100}%`; m.p.style.height = `${dbToH(m.hold) * 100}%`;
      m.box.dataset.peak = m.hold.toFixed(1);
      m.box.title = `Efficace ${fmt(rmsDb, ' dB')} · crête ${fmt(m.hold, ' dB')}`;
    }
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
  const toggle = (text, title, pressed, onclick) => h('button', { type: 'button', class: 'audio-btn', 'aria-pressed': String(!!pressed), title, 'aria-label': title, onclick }, text);
  const vol = (rec) => volToDb(rec?.params?.volume ?? 1);
  // Modifie la piste / le sous-groupe / le mix dans le projet (une entrée d'historique).
  const onTrack = (id, label, fn) => ed.mutate(label, (p) => fn(p.tracks.find((x) => x.id === id), p));
  const onBus = (id, label, fn) => ed.mutate(label, (p) => fn(busOf(p, id), p));
  const onMix = (label, fn) => ed.mutate(label, (p) => fn((p.mix ||= {}), p));

  function drawStrips() {
    const p = ed.project, mix = p.mix || {};
    vus.clear();
    strips.replaceChildren();
    for (const t of p.tracks.filter((x) => x.kind === 'audio')) {
      const [f, fv] = fader(`Fader ${t.name}`, -60, 12, 0.1, vol(t.mix), (v) => onTrack(t.id, `Fader ${t.name}`, (tr) => setParam(tr, 'mix', 'volume', dbToVol(v))), dbv, 'audio-strip__fader');
      const [pn, pv] = fader(`Panoramique ${t.name}`, -1, 1, 0.01, t.mix?.params?.pan ?? 0, (v) => onTrack(t.id, `Panoramique ${t.name}`, (tr) => setParam(tr, 'mix', 'pan', v)), panv);
      const mute = toggle('M', `Muet ${t.name}`, t.muted, () => onTrack(t.id, `Muet ${t.name}`, (tr) => { tr.muted = !tr.muted; }));
      const solo = toggle('S', `Solo ${t.name}`, t.solo, () => onTrack(t.id, `Solo ${t.name}`, (tr) => { tr.solo = !tr.solo; }));
      const bus = h('select', { 'aria-label': `Sortie ${t.name}`, title: 'Sortie', class: 'audio-btn',
        onchange: (e) => onTrack(t.id, `Sortie ${t.name}`, (tr, pp) => { if (e.target.value) tr.bus = busOf(pp, e.target.value).id; else delete tr.bus; }) },
      h('option', { value: '' }, 'Master'), ...BUSES.map((b) => h('option', { value: b.id }, b.name)));
      bus.value = t.bus || '';
      strips.append(h('div', { class: 'audio-strip', dataset: { track: t.id } }, h('span', { class: 'audio-strip__name' }, t.name),
        h('div', { class: 'audio-row' }, f, vu(t.id, t.name)), fv, pn, pv, h('div', { class: 'audio-row' }, mute, solo), bus));
    }
    for (const b of BUSES) {
      const cur = mix.buses?.find((x) => x.id === b.id);
      const [f, fv] = fader(`Fader ${b.name}`, -60, 12, 0.1, vol(cur?.mix), (v) => onBus(b.id, b.name, (x) => setParam(x, 'mix', 'volume', dbToVol(v))), dbv, 'audio-strip__fader');
      const mute = toggle('M', `Muet ${b.name}`, cur?.muted, () => onBus(b.id, `Muet ${b.name}`, (x) => { x.muted = !x.muted; }));
      strips.append(h('div', { class: 'audio-strip', dataset: { bus: b.id } }, h('span', { class: 'audio-strip__name' }, b.name), h('div', { class: 'audio-row' }, f, vu(b.id, b.name)), fv, mute));
    }
    const [mf, mv] = fader('Fader Master', -60, 12, 0.1, vol(mix.master), (v) => onMix('Master', (m) => setParam(m, 'master', 'volume', dbToVol(v))), dbv, 'audio-strip__fader');
    const lim = mix.limiter || {};
    const limOn = h('input', { type: 'checkbox', id: 'audio-lim', checked: !!lim.enabled, onchange: (e) => onMix(e.target.checked ? 'Limiteur activé' : 'Limiteur désactivé', (m) => { m.limiter = { threshold: -1, release: 0.1, ...m.limiter, enabled: e.target.checked }; }) });
    const [lt, ltv] = fader('Plafond du limiteur', -24, 0, 0.1, lim.threshold ?? -1, (v) => onMix('Plafond du limiteur', (m) => { m.limiter = { enabled: false, release: 0.1, ...m.limiter, threshold: v }; }), (v) => `${v.toFixed(1)} dB`);
    const [lr, lrv] = fader('Relâchement du limiteur', 10, 1000, 1, Math.round((lim.release ?? 0.1) * 1000), (v) => onMix('Relâchement du limiteur', (m) => { m.limiter = { enabled: false, threshold: -1, ...m.limiter, release: v / 1000 }; }), (v) => `${v} ms`);
    strips.append(h('div', { class: 'audio-strip audio-strip--master', dataset: { master: '1' } }, h('span', { class: 'audio-strip__name' }, 'Master'),
      h('div', { class: 'audio-row' }, mf, vu('master', 'du mix')), mv,
      h('div', { class: 'audio-lim' }, h('label', { for: 'audio-lim' }, limOn, 'Limiteur'), lt, ltv, lr, lrv)));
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
