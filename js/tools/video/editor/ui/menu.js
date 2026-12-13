/**
 * menu.js — Barre de menus (role menubar) construite depuis le registre + raccourcis clavier globaux.
 */
import { h } from '../core/util.js';

const ORDER = ['Fichier', 'Édition', 'Lecture', 'Timeline', 'Effets', 'Affichage'];

/** Combinaison normalisée d'un événement clavier : « Ctrl+Shift+Z », « Space », « . ». */
export function comboOf(e) {
  let key = e.key;
  if (key === ' ') key = 'Space';
  const printable = key.length === 1;
  const letter = printable && /\p{L}|\d/u.test(key);
  if (letter) key = key.toUpperCase();
  const mods = [];
  if (e.ctrlKey || e.metaKey) mods.push('Ctrl');
  if (e.altKey) mods.push('Alt');
  // Pour la ponctuation, Maj fait déjà partie du caractère (« . » = Maj+; en AZERTY) : ignorée.
  if (e.shiftKey && !(printable && !letter)) mods.push('Shift');
  return [...mods, key].join('+');
}

/** Libellé lisible d'un raccourci (premier déclaré pour la commande). */
export function shortcutLabel(registry, command) {
  const s = registry.shortcuts.find((x) => x.command === command);
  return s ? s.keys.replace('Ctrl', 'Ctrl').replace('Space', 'Espace').replace('ArrowLeft', '←').replace('ArrowRight', '→').replace('ArrowUp', '↑').replace('ArrowDown', '↓').replace('Delete', 'Suppr') : '';
}

/** Raccourcis : actifs quand le focus est dans l'éditeur (ou sur la page sans focus précis). */
export function bindShortcuts(root, editor) {
  const onKey = (e) => {
    if (e.defaultPrevented || e.isComposing) return;
    const t = e.target;
    if (!(root.contains(t) || t === document.body)) return;
    if (t.closest?.('dialog[open]')) return;
    const combo = comboOf(e);
    const text = t.closest?.('input:not([type=range]):not([type=checkbox]):not([type=color]), textarea, select, [contenteditable=""], [contenteditable=true]');
    const widget = t.closest?.('input, [role=tab], [role=menuitem], [role=menu], [role=separator], [role=slider]');
    const button = t.closest?.('button, a, summary');
    if (text && !(e.ctrlKey && /^Ctrl\+(Shift\+)?[SEOI]$/.test(combo))) return;
    if (widget && /Arrow|Home|End|Space|Enter/.test(combo)) return;
    if (button && (combo === 'Space' || combo === 'Enter')) return;
    const hit = editor.registry.shortcuts.find((s) => s.keys === combo);
    if (!hit) return;
    e.preventDefault();
    editor.exec(hit.command);
  };
  document.addEventListener('keydown', onKey);
  return () => document.removeEventListener('keydown', onKey);
}

/**
 * Barre de menus. `extra(menu)` renvoie des entrées dynamiques supplémentaires
 * ({ label, run, checked? }) — ex. la liste des panneaux dans « Affichage ».
 */
export function buildMenubar(editor, extra = () => []) {
  const reg = editor.registry;
  const names = [...new Set([...ORDER.filter((m) => reg.menus.some((x) => x.menu === m) || extra(m).length), ...reg.menus.map((x) => x.menu)])];
  const bar = h('div', { class: 'vm-bar', role: 'menubar', 'aria-label': 'Menus du montage' });
  const tops = [];
  let openMenu = null;

  const close = (focusTop) => {
    if (!openMenu) return;
    openMenu.list.remove();
    openMenu.btn.setAttribute('aria-expanded', 'false');
    if (focusTop) openMenu.btn.focus();
    openMenu = null;
    document.removeEventListener('pointerdown', outside, true);
  };
  const outside = (e) => { if (openMenu && !openMenu.list.contains(e.target) && !bar.contains(e.target)) close(false); };

  const open = (i, focusFirst = true) => {
    close(false);
    const btn = tops[i], name = names[i];
    const items = reg.menus.filter((m) => m.menu === name).sort((a, b) => a.order - b.order).map((m) => {
      const cmd = reg.commands.get(m.command);
      return { label: m.label, run: () => editor.exec(m.command), disabled: !cmd || (cmd.enabled && !cmd.enabled(editor)), key: shortcutLabel(reg, m.command) };
    }).concat(extra(name));
    const list = h('div', { class: 'vm-list', role: 'menu', 'aria-label': name });
    for (const it of items) {
      const b = h('button', {
        type: 'button', role: it.checked == null ? 'menuitem' : 'menuitemcheckbox', class: 'vm-item',
        'aria-disabled': it.disabled ? 'true' : null, 'aria-checked': it.checked == null ? null : String(!!it.checked), tabindex: '-1',
      }, h('span', { class: 'vm-check', 'aria-hidden': 'true' }, it.checked ? '✓' : ''), h('span', {}, it.label), it.key ? h('kbd', {}, it.key) : null);
      b.addEventListener('click', () => { if (it.disabled) return; close(false); it.run(); });
      list.append(b);
    }
    list.addEventListener('keydown', (e) => {
      const all = [...list.children], k = all.indexOf(document.activeElement);
      if (e.key === 'ArrowDown') all[(k + 1) % all.length].focus();
      else if (e.key === 'ArrowUp') all[(k - 1 + all.length) % all.length].focus();
      else if (e.key === 'Home') all[0].focus();
      else if (e.key === 'End') all.at(-1).focus();
      else if (e.key === 'Escape') close(true);
      else if (e.key === 'ArrowRight') open((i + 1) % tops.length);
      else if (e.key === 'ArrowLeft') open((i - 1 + tops.length) % tops.length);
      else if (e.key === 'Tab') close(false);
      else return;
      e.preventDefault();
      e.stopPropagation();
    });
    const r = btn.getBoundingClientRect(), br = bar.getBoundingClientRect();
    list.style.left = `${r.left - br.left}px`;
    bar.append(list);
    btn.setAttribute('aria-expanded', 'true');
    openMenu = { btn, list };
    document.addEventListener('pointerdown', outside, true);
    if (focusFirst) list.firstElementChild?.focus();
  };

  names.forEach((name, i) => {
    const btn = h('button', { type: 'button', class: 'vm-top', role: 'menuitem', 'aria-haspopup': 'menu', 'aria-expanded': 'false', tabindex: i ? '-1' : '0' }, name);
    btn.addEventListener('click', () => (openMenu?.btn === btn ? close(false) : open(i, false)));
    btn.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(i); }
      else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault();
        const j = (i + (e.key === 'ArrowRight' ? 1 : -1) + tops.length) % tops.length;
        tops.forEach((t, k) => t.setAttribute('tabindex', k === j ? '0' : '-1'));
        if (openMenu) open(j); else tops[j].focus();
      }
    });
    tops.push(btn);
    bar.append(btn);
  });
  return bar;
}
