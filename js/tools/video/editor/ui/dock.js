/**
 * dock.js — Panneaux ancrables : 4 zones (gauche, centre, droite, bas), onglets par zone, séparateurs
 * redimensionnables (souris et clavier), déplacement d'un panneau par glisser son onglet ou par le
 * bouton « Déplacer » (clavier). Disposition mémorisée dans localStorage.
 */
import { h, icon, refreshIcons, clamp } from '../core/util.js';

const KEY = 'vedit.layout.v1';
export const ZONES = { left: 'Gauche', center: 'Centre', right: 'Droite', bottom: 'Bas' };
const DEFAULT_SIZES = { left: 300, right: 340, bottom: 300 };

export class Dock {
  constructor(root, editor) {
    this.root = root;
    this.ed = editor;
    this.panels = editor.registry.panels;
    this.mounted = new Map(); // id → { el, cleanup }
    this.state = this.#load();
    this.el = h('div', { class: 'vd' });
    root.append(this.el);
    this.render();
  }

  #defaults() {
    const zones = { left: [], center: [], right: [], bottom: [] };
    for (const p of [...this.panels.values()].sort((a, b) => (a.order ?? 100) - (b.order ?? 100))) zones[p.zone].push(p.id);
    return { zones, active: {}, sizes: { ...DEFAULT_SIZES }, hidden: [] };
  }

  #load() {
    let s = null;
    try { s = JSON.parse(localStorage.getItem(KEY)); } catch { /* disposition corrompue */ }
    const d = this.#defaults();
    if (!s?.zones) return d;
    // Réconcilie : panneaux disparus retirés, nouveaux panneaux (modules ajoutés) placés dans leur zone.
    const known = new Set();
    for (const z of Object.keys(ZONES)) {
      s.zones[z] = (s.zones[z] || []).filter((id) => this.panels.has(id) && !known.has(id));
      s.zones[z].forEach((id) => known.add(id));
    }
    s.hidden = (s.hidden || []).filter((id) => this.panels.has(id) && !known.has(id));
    s.hidden.forEach((id) => known.add(id));
    for (const [id, p] of this.panels) if (!known.has(id)) s.zones[p.zone].push(id);
    s.sizes = { ...DEFAULT_SIZES, ...(s.sizes || {}) };
    s.active ||= {};
    return s;
  }

  save() { try { localStorage.setItem(KEY, JSON.stringify(this.state)); } catch { /* stockage plein */ } }

  reset() { this.state = this.#defaults(); this.save(); this.render(); }

  zoneOf(id) { return Object.keys(ZONES).find((z) => this.state.zones[z].includes(id)) || null; }

  move(id, zone, index = Infinity) {
    for (const z of Object.keys(ZONES)) this.state.zones[z] = this.state.zones[z].filter((x) => x !== id);
    this.state.hidden = this.state.hidden.filter((x) => x !== id);
    const list = this.state.zones[zone];
    list.splice(Math.min(index, list.length), 0, id);
    this.state.active[zone] = id;
    this.save();
    this.render();
    this.#tab(id)?.focus();
  }

  toggle(id) {
    const z = this.zoneOf(id);
    if (z) {
      this.state.zones[z] = this.state.zones[z].filter((x) => x !== id);
      this.state.hidden.push(id);
      this.save();
      this.render();
    } else this.move(id, this.panels.get(id).zone);
  }

  /** Affiche un panneau (le rend actif dans sa zone). */
  show(id) {
    const z = this.zoneOf(id);
    if (!z) return this.move(id, this.panels.get(id).zone);
    this.state.active[z] = id;
    this.save();
    this.render();
  }

  #tab(id) { return this.el.querySelector(`[data-tab="${CSS.escape(id)}"]`); }

  #panelEl(id) {
    let m = this.mounted.get(id);
    if (!m) {
      const def = this.panels.get(id);
      const el = h('div', { class: 'vd-panel', id: `vd-panel-${id.replace(/\W/g, '-')}`, role: 'tabpanel', tabindex: '-1' });
      m = { el, cleanup: null };
      this.mounted.set(id, m);
      try { m.cleanup = def.mount(el, this.ed) || null; } catch (err) {
        console.error(`[montage] panneau ${id}`, err);
        el.append(h('p', { class: 'vd-error' }, `Panneau indisponible : ${err.message}`));
      }
    }
    return m.el;
  }

  render() {
    const { zones, sizes } = this.state;
    const empty = (z) => !zones[z].length;
    this.el.style.setProperty('--vd-left', empty('left') ? '0px' : `${sizes.left}px`);
    this.el.style.setProperty('--vd-right', empty('right') ? '0px' : `${sizes.right}px`);
    this.el.style.setProperty('--vd-bottom', empty('bottom') ? '0px' : `${sizes.bottom}px`);
    // Les panneaux montés sont détachés puis rattachés (leur état, canvas WebGL compris, est conservé).
    for (const m of this.mounted.values()) m.el.remove();
    this.el.replaceChildren();
    for (const z of Object.keys(ZONES)) this.el.append(this.#zone(z));
    this.el.append(this.#splitter('left'), this.#splitter('right'), this.#splitter('bottom'));
    // Panneaux masqués : démontés.
    for (const id of this.state.hidden) {
      const m = this.mounted.get(id);
      if (m) { try { m.cleanup?.(); } catch (e) { console.error(e); } this.mounted.delete(id); }
    }
    refreshIcons(this.el);
    this.ed.emit('layout');
  }

  #zone(z) {
    const ids = this.state.zones[z];
    const zone = h('section', { class: `vd-zone vd-zone--${z}`, dataset: { zone: z }, 'aria-label': `Zone ${ZONES[z]}` });
    if (!ids.length) { zone.classList.add('is-empty'); zone.append(h('p', { class: 'vd-drop-hint' }, 'Déposer un panneau ici')); return zone; }
    let active = ids.includes(this.state.active[z]) ? this.state.active[z] : ids[0];
    const tablist = h('div', { class: 'vd-tabs', role: 'tablist', 'aria-label': `Panneaux ${ZONES[z]}` });
    const body = h('div', { class: 'vd-body' });
    ids.forEach((id) => {
      const def = this.panels.get(id);
      const panel = this.#panelEl(id);
      const selected = id === active;
      panel.hidden = !selected;
      panel.setAttribute('aria-labelledby', `vd-tab-${panel.id}`);
      body.append(panel);
      const tab = h('button', {
        type: 'button', role: 'tab', class: 'vd-tab', id: `vd-tab-${panel.id}`, dataset: { tab: id },
        'aria-selected': String(selected), 'aria-controls': panel.id, tabindex: selected ? '0' : '-1',
      }, def.icon ? icon(def.icon) : null, h('span', {}, def.title));
      tab.addEventListener('click', () => { this.state.active[z] = id; this.save(); this.render(); this.#tab(id)?.focus(); });
      tab.addEventListener('keydown', (e) => {
        const i = ids.indexOf(id);
        const next = e.key === 'ArrowRight' ? ids[(i + 1) % ids.length] : e.key === 'ArrowLeft' ? ids[(i - 1 + ids.length) % ids.length] : null;
        if (next) { e.preventDefault(); this.state.active[z] = next; this.save(); this.render(); this.#tab(next)?.focus(); }
      });
      this.#dragTab(tab, id);
      tablist.append(tab);
    });
    const moveBtn = h('button', { type: 'button', class: 've-icon-btn', 'aria-haspopup': 'menu', 'aria-label': `Déplacer le panneau « ${this.panels.get(active).title} »`, title: 'Déplacer le panneau' }, icon('move'));
    moveBtn.addEventListener('click', () => this.#moveMenu(moveBtn, active, z));
    zone.append(h('header', { class: 'vd-head' }, tablist, moveBtn), body);
    return zone;
  }

  #moveMenu(btn, id, from) {
    this.root.querySelector('.vd-menu')?.remove();
    const items = Object.entries(ZONES).filter(([z]) => z !== from).map(([z, label]) =>
      h('button', { type: 'button', role: 'menuitem', class: 'vd-menu-item', onclick: () => { close(); this.move(id, z); } }, `Vers : ${label}`));
    items.push(h('button', { type: 'button', role: 'menuitem', class: 'vd-menu-item', onclick: () => { close(); this.toggle(id); btn.isConnected && btn.focus(); } }, 'Masquer le panneau'));
    const menu = h('div', { class: 'vd-menu', role: 'menu', 'aria-label': 'Déplacer le panneau' }, ...items);
    const r = btn.getBoundingClientRect(), rr = this.root.getBoundingClientRect();
    menu.style.top = `${r.bottom - rr.top + 4}px`;
    menu.style.left = `${Math.max(0, Math.min(r.right - rr.left - 200, rr.width - 210))}px`;
    const close = () => { menu.remove(); document.removeEventListener('pointerdown', outside, true); };
    const outside = (e) => { if (!menu.contains(e.target) && e.target !== btn) close(); };
    menu.addEventListener('keydown', (e) => {
      const list = [...menu.children], i = list.indexOf(document.activeElement);
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); btn.focus(); }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); list[(i + (e.key === 'ArrowDown' ? 1 : list.length - 1)) % list.length].focus(); }
    });
    document.addEventListener('pointerdown', outside, true);
    this.root.append(menu);
    items[0].focus();
  }

  #dragTab(tab, id) {
    tab.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const x0 = e.clientX, y0 = e.clientY;
      let ghost = null, over = null;
      const move = (ev) => {
        if (!ghost) {
          if (Math.hypot(ev.clientX - x0, ev.clientY - y0) < 6) return;
          ghost = h('div', { class: 'vd-ghost' }, this.panels.get(id).title);
          document.body.append(ghost);
          this.el.classList.add('is-dragging');
          // Zones vides : élargies le temps du glisser pour servir de cibles (render() rétablit les tailles).
          for (const z of ['left', 'right', 'bottom']) if (!this.state.zones[z].length) this.el.style.setProperty(`--vd-${z}`, '140px');
        }
        ghost.style.transform = `translate(${ev.clientX + 12}px, ${ev.clientY + 8}px)`;
        const zone = document.elementFromPoint(ev.clientX, ev.clientY)?.closest('.vd-zone');
        if (zone !== over) { over?.classList.remove('is-over'); over = zone; over?.classList.add('is-over'); }
      };
      const up = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        window.removeEventListener('pointercancel', up);
        if (!ghost) return;
        ghost.remove();
        this.el.classList.remove('is-dragging');
        over?.classList.remove('is-over');
        if (over) this.move(id, over.dataset.zone); else this.render();
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
      window.addEventListener('pointercancel', up);
    });
  }

  #splitter(which) {
    const vertical = which !== 'bottom';
    const label = { left: 'Largeur de la zone gauche', right: 'Largeur de la zone droite', bottom: 'Hauteur de la zone du bas' }[which];
    const max = () => (vertical ? this.el.clientWidth * 0.45 : this.el.clientHeight * 0.75);
    const min = 160;
    const s = h('div', {
      class: `vd-split vd-split--${which}`, role: 'separator', tabindex: '0', 'aria-label': label,
      'aria-orientation': vertical ? 'vertical' : 'horizontal', 'aria-valuenow': String(Math.round(this.state.sizes[which])),
      'aria-valuemin': String(min),
    });
    if (!this.state.zones[which].length) s.hidden = true;
    const set = (v) => {
      this.state.sizes[which] = Math.round(clamp(v, min, Math.max(min, max())));
      this.el.style.setProperty(`--vd-${which}`, `${this.state.sizes[which]}px`);
      s.setAttribute('aria-valuenow', String(this.state.sizes[which]));
      this.ed.emit('layout');
    };
    s.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      s.setPointerCapture(e.pointerId);
      const start = vertical ? e.clientX : e.clientY, size0 = this.state.sizes[which];
      const sign = which === 'left' ? 1 : -1;
      const move = (ev) => set(size0 + sign * ((vertical ? ev.clientX : ev.clientY) - start));
      const up = () => { s.removeEventListener('pointermove', move); s.removeEventListener('pointerup', up); this.save(); };
      s.addEventListener('pointermove', move);
      s.addEventListener('pointerup', up);
    });
    s.addEventListener('keydown', (e) => {
      const grow = { left: 'ArrowRight', right: 'ArrowLeft', bottom: 'ArrowUp' }[which];
      const shrink = { left: 'ArrowLeft', right: 'ArrowRight', bottom: 'ArrowDown' }[which];
      const step = e.shiftKey ? 64 : 16;
      if (e.key === grow) set(this.state.sizes[which] + step);
      else if (e.key === shrink) set(this.state.sizes[which] - step);
      else return;
      e.preventDefault();
      this.save();
    });
    return s;
  }

  destroy() {
    for (const m of this.mounted.values()) { try { m.cleanup?.(); } catch (e) { console.error(e); } }
    this.mounted.clear();
    this.el.remove();
  }
}
