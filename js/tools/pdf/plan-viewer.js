/**
 * plan-viewer.js — Visionneuse d'une page extraite (extractPage) : tous les tracés, zoom, déplacement, repères numérotés.
 * Le dessin est rendu dans un canvas de fond par tranches de quelques ms ; pendant un geste, le dernier fond est
 * étiré puis remplacé : le geste reste fluide avec plus de 100 000 tracés.
 */
const SLICE = 9; // ms de rendu par image
const RE_RENDER = 90; // ms d'attente après un geste avant de redessiner net
const MAX_ZOOM = 120; // px par mm : un pixel vaut moins de 0,01 mm
const MARK = '#d22924';
const css = (c) => `rgb(${c.join(',')})`;

/**
 * onPlace(point [xmm, ymm]) : clic dans la page ; onMove(i, point) : repère i glissé ; onSelect(i) : clic sur un repère.
 * → { setPage(page), setMarks(marks | null, actif), zoom(facteur), fit() }. Tout s'arrête avec `signal`.
 */
export function createPlanViewer(canvas, { signal, onPlace, onMove, onSelect }) {
  const g = canvas.getContext('2d');
  let page = null, boxes = null, marks = null, active = 0;
  let W = 0, H = 0, dpr = 1, fitted = true; // fitted : page entière affichée, à recadrer si la taille change
  let view = { k: 1, x: 0, y: 0 }; // écran = x + xmm·k ; y + (h − ymm)·k
  let front = null, job = 0, timer = 0, frame = 0;
  const opts = { signal };

  const toScreen = ([x, y]) => [view.x + x * view.k, view.y + (page.h - y) * view.k];
  const toPaper = (sx, sy) => [(sx - view.x) / view.k, page.h - (sy - view.y) / view.k];
  const inPage = ([x, y]) => x >= 0 && y >= 0 && x <= page.w && y <= page.h;

  /* ---------- Rendu ---------- */

  /** Dessine la page par tranches dans un nouveau canvas, puis l'échange avec le fond affiché. */
  function render() {
    clearTimeout(timer);
    const id = ++job;
    if (!page || !W) return;
    const c = document.createElement('canvas');
    c.width = canvas.width; c.height = canvas.height;
    const b = c.getContext('2d'), v = { ...view }, k = v.k * dpr, ox = v.x * dpr, oy = v.y * dpr, h = page.h;
    b.fillStyle = '#fff';
    b.fillRect(ox, oy, page.w * k, h * k);
    b.lineCap = b.lineJoin = 'round';
    const first = !front;
    if (first) front = { c, v };
    const { paths, texts } = page;
    let i = 0, t = 0, open = 0, style = '';
    const flush = () => { if (open) { b.stroke(); open = 0; } };
    const trace = (pts, closed) => {
      b.moveTo(ox + pts[0][0] * k, oy + (h - pts[0][1]) * k);
      for (let n = 1; n < pts.length; n++) b.lineTo(ox + pts[n][0] * k, oy + (h - pts[n][1]) * k);
      if (closed) b.closePath();
    };
    const drawPath = (s, n) => {
      const x0 = ox + boxes[4 * n] * k, y0 = oy + (h - boxes[4 * n + 3]) * k, x1 = ox + boxes[4 * n + 2] * k, y1 = oy + (h - boxes[4 * n + 1]) * k;
      const lw = Math.max(s.lw * k, 0.7 * dpr);
      if (x1 < -lw || y1 < -lw || x0 > c.width + lw || y0 > c.height + lw) return;
      if (s.fill) { flush(); style = ''; b.fillStyle = css(s.fill); b.beginPath(); trace(s.pts, true); b.fill(); }
      if (!s.stroke) return;
      const next = `${s.stroke}|${lw}`;
      if (next !== style || open > 200) { flush(); style = next; b.strokeStyle = css(s.stroke); b.lineWidth = lw; }
      if (!open) b.beginPath();
      trace(s.pts, s.closed);
      open += s.pts.length;
    };
    const drawText = (s) => {
      const size = (s.h / 0.7) * k, x = ox + s.x * k, y = oy + (h - s.y) * k, reach = size * (s.str.length + 1);
      if (size < 2.5 * dpr || x < -reach || y < -reach || x > c.width + reach || y > c.height + reach) return;
      b.save();
      b.translate(x, y); b.rotate((-s.rot * Math.PI) / 180);
      b.font = `${size}px Arial, sans-serif`; b.fillStyle = css(s.color);
      b.fillText(s.str, 0, 0);
      b.restore();
    };
    const step = () => {
      if (id !== job || signal.aborted) return;
      const end = performance.now() + SLICE;
      while (i < paths.length && (i & 31 || performance.now() < end)) drawPath(paths[i], i++);
      flush(); style = '';
      if (i === paths.length) while (t < texts.length && (t & 31 || performance.now() < end)) drawText(texts[t++]);
      const done = i === paths.length && t === texts.length;
      canvas.dataset.ready = String(done);
      if (done) front = { c, v };
      if (done || first) paint();
      if (!done) requestAnimationFrame(step);
    };
    canvas.dataset.ready = 'false';
    step();
  }

  /** Fond (étiré si la vue a changé depuis son rendu) + repères. */
  function compose() {
    frame = 0;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, canvas.width, canvas.height);
    if (!page) return;
    if (front) {
      const r = view.k / front.v.k;
      g.drawImage(front.c, (view.x - front.v.x * r) * dpr, (view.y - front.v.y * r) * dpr, front.c.width * r, front.c.height * r);
    }
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    marks?.forEach((m, i) => {
      if (!m) return;
      const [x, y] = toScreen(m), on = i === active;
      for (const [w, color] of [[5, '#fff'], [2, MARK]]) {
        g.lineWidth = w; g.strokeStyle = color;
        g.beginPath();
        g.arc(x, y, 11, 0, 7);
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) { g.moveTo(x + dx * 3, y + dy * 3); g.lineTo(x + dx * 16, y + dy * 16); }
        g.stroke();
      }
      g.fillStyle = on ? MARK : '#fff'; g.strokeStyle = MARK; g.lineWidth = 2;
      g.beginPath(); g.arc(x + 17, y - 17, 10, 0, 7); g.fill(); g.stroke();
      g.fillStyle = on ? '#fff' : MARK; g.font = 'bold 13px Arial, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
      g.fillText(String(i + 1), x + 17, y - 16.5);
    });
    if (marks && canvas.matches(':focus-visible')) { // viseur du placement au clavier
      g.strokeStyle = MARK; g.lineWidth = 1;
      g.beginPath(); g.moveTo(W / 2 - 14, H / 2); g.lineTo(W / 2 + 14, H / 2); g.moveTo(W / 2, H / 2 - 14); g.lineTo(W / 2, H / 2 + 14); g.stroke();
    }
  }
  const paint = () => { frame ||= requestAnimationFrame(compose); };
  const moved = () => { paint(); job++; canvas.dataset.ready = 'false'; clearTimeout(timer); timer = setTimeout(render, RE_RENDER); };

  /* ---------- Vue ---------- */

  const fitScale = () => Math.min((W - 16) / page.w, (H - 16) / page.h);
  function fit() {
    if (!page || !W) return;
    const k = fitScale();
    view = { k, x: (W - page.w * k) / 2, y: (H - page.h * k) / 2 };
    fitted = true;
    moved();
  }
  function zoom(f, sx = W / 2, sy = H / 2) {
    if (!page) return;
    const k = Math.min(MAX_ZOOM, Math.max(fitScale() * 0.5, view.k * f)), r = k / view.k;
    view = { k, x: sx - (sx - view.x) * r, y: sy - (sy - view.y) * r };
    fitted = false;
    moved();
  }
  const pan = (dx, dy) => { view.x += dx; view.y += dy; fitted = false; moved(); };

  const ro = new ResizeObserver(() => {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    const dx = (w - W) / 2, dy = (h - H) / 2;
    W = w; H = h;
    if (fitted) fit(); else if (page) pan(dx, dy);
  });
  ro.observe(canvas);
  signal.addEventListener('abort', () => { ro.disconnect(); clearTimeout(timer); job++; });

  /* ---------- Gestes ---------- */

  const pointers = new Map();
  let drag = null; // { mark, off, travel }
  const at = (e) => { const r = canvas.getBoundingClientRect(); return [e.clientX - r.left - canvas.clientLeft, e.clientY - r.top - canvas.clientTop]; }; // hors bordure, comme le dessin
  const hit = (s, reach) => {
    let best = -1, d = reach;
    marks?.forEach((m, i) => { if (!m) return; const [x, y] = toScreen(m), e = Math.hypot(x - s[0], y - s[1]); if (e <= d) { d = e; best = i; } });
    return best;
  };
  canvas.addEventListener('pointerdown', (e) => {
    if (!page || (e.pointerType === 'mouse' && e.button > 1)) return;
    canvas.setPointerCapture(e.pointerId);
    const s = at(e);
    pointers.set(e.pointerId, s);
    if (pointers.size > 1) { drag = null; return; } // pincement
    const mark = e.button ? -1 : hit(s, e.pointerType === 'mouse' ? 14 : 24);
    const m = mark >= 0 ? toScreen(marks[mark]) : null;
    drag = { mark, off: m && [m[0] - s[0], m[1] - s[1]], start: s, slack: e.pointerType === 'mouse' ? 4 : 10, moved: false, button: e.button };
  }, opts);
  canvas.addEventListener('pointermove', (e) => {
    const last = pointers.get(e.pointerId);
    if (!last) return;
    const s = at(e);
    if (pointers.size === 2) {
      const other = [...pointers].find(([id]) => id !== e.pointerId)[1];
      const mid = (p) => [(p[0] + other[0]) / 2, (p[1] + other[1]) / 2];
      const gap = (p) => Math.max(1, Math.hypot(p[0] - other[0], p[1] - other[1]));
      const [ax, ay] = mid(last), [bx, by] = mid(s);
      view.x += bx - ax; view.y += by - ay;
      zoom(gap(s) / gap(last), bx, by);
    } else if (drag) {
      if (!drag.moved && Math.hypot(s[0] - drag.start[0], s[1] - drag.start[1]) <= drag.slack) return;
      drag.moved = true;
      if (drag.mark >= 0) { const p = toPaper(s[0] + drag.off[0], s[1] + drag.off[1]); if (inPage(p)) onMove(drag.mark, p); }
      else pan(s[0] - last[0], s[1] - last[1]);
    }
    pointers.set(e.pointerId, s);
  }, opts);
  const release = (e) => {
    if (!pointers.delete(e.pointerId)) return;
    const d = drag;
    drag = null;
    if (e.type !== 'pointerup' || !d || d.moved || d.button || !marks) return;
    if (d.mark >= 0) { onSelect(d.mark); return; }
    const p = toPaper(...d.start);
    if (inPage(p)) onPlace(p);
  };
  canvas.addEventListener('pointerup', release, opts);
  canvas.addEventListener('pointercancel', release, opts);
  canvas.addEventListener('wheel', (e) => {
    if (!page) return;
    e.preventDefault();
    zoom(Math.exp(-e.deltaY * (e.deltaMode ? 0.05 : 0.0018)), ...at(e));
  }, { signal, passive: false });
  canvas.addEventListener('keydown', (e) => {
    if (!page || e.ctrlKey || e.metaKey || e.altKey) return;
    const d = e.shiftKey ? 2 : 40;
    const act = {
      ArrowLeft: () => pan(d, 0), ArrowRight: () => pan(-d, 0), ArrowUp: () => pan(0, d), ArrowDown: () => pan(0, -d),
      '+': () => zoom(1.4), '=': () => zoom(1.4), '-': () => zoom(1 / 1.4), 0: fit,
      Enter: () => { const p = toPaper(W / 2, H / 2); if (marks && inPage(p)) onPlace(p); },
    }[e.key];
    if (!act) return;
    e.preventDefault();
    act();
  }, opts);
  canvas.addEventListener('focus', paint, opts);
  canvas.addEventListener('blur', paint, opts);

  return {
    setPage(p) {
      page = p; front = null; job++;
      if (!p) { boxes = null; paint(); return; }
      boxes = new Float32Array(4 * p.paths.length);
      p.paths.forEach((s, n) => {
        let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
        for (const [x, y] of s.pts) { if (x < a) a = x; if (x > c) c = x; if (y < b) b = y; if (y > d) d = y; }
        boxes.set([a, b, c, d], 4 * n);
      });
      fit();
    },
    setMarks(list, i) { marks = list; active = i; paint(); },
    zoom, fit,
  };
}
