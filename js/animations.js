import { gsap } from 'gsap';
import { ScrollTrigger } from 'gsap/ScrollTrigger';

gsap.registerPlugin(ScrollTrigger);

let categoryScrollEntries = [];
let categoryResizeObserver = null;
let categoryRefreshCall = null;
/** Ligne de référence (part de la hauteur d'écran) qui décide de la catégorie active du fond. */
const CATEGORY_BG_LINE = '45%';

function prefersReducedMotion() {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
}

function getCategoryColor(section) {
  return resolveColor(getComputedStyle(section).getPropertyValue('--category-color').trim());
}

/** Résout une couleur CSS (variable, color-mix…) en valeur interpolable par GSAP. */
function resolveColor(color) {
  const probe = document.createElement('span');
  probe.style.color = color;
  probe.style.position = 'fixed';
  probe.style.visibility = 'hidden';
  document.body.append(probe);
  const resolvedColor = getComputedStyle(probe).color;
  probe.remove();
  const srgb = resolvedColor.match(/^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\)$/);
  if (!srgb) return resolvedColor;
  const [red, green, blue] = srgb.slice(1, 4).map((channel) => Math.round(Number(channel) * 255));
  return `rgba(${red},${green},${blue},${srgb[4] ?? 1})`;
}

function resetCategoryScrollBg(background) {
  if (!background) return;
  gsap.killTweensOf(background);
  background.classList.remove('is-active');
  delete background.dataset.activeCategory;
  if (prefersReducedMotion()) {
    gsap.set(background, { '--scroll-bg-color': 'transparent' });
    return;
  }
  gsap.to(background, {
    '--scroll-bg-color': 'transparent',
    duration: 0.45,
    ease: 'power2.out',
    overwrite: true,
  });
}

/**
 * Fond de catégorie. `container` : sections à suivre au scroll (accueil « Tout »).
 * `fixedCategory` ({ id, color }) : fond fixe d'une page catégorie, identique à sa section sur l'accueil.
 */
export function initCategoryScrollBg(container, fixedCategory = null) {
  categoryScrollEntries.forEach(({ trigger }) => trigger.kill());
  categoryScrollEntries = [];
  categoryResizeObserver?.disconnect();
  categoryResizeObserver = null;

  const background = document.getElementById('scroll-bg');
  if (!background) {
    ScrollTrigger.refresh();
    return;
  }
  gsap.killTweensOf(background);
  background.classList.remove('is-active');
  delete background.dataset.activeCategory;
  gsap.set(background, { '--scroll-bg-color': 'transparent' });

  if (fixedCategory) {
    background.classList.add('is-active');
    background.dataset.activeCategory = fixedCategory.id;
    const color = resolveColor(fixedCategory.color);
    if (prefersReducedMotion()) gsap.set(background, { '--scroll-bg-color': color });
    else gsap.to(background, { '--scroll-bg-color': color, duration: 0.75, ease: 'power2.out', overwrite: true });
    ScrollTrigger.refresh();
    return;
  }

  const sections = [...(container?.querySelectorAll('.category-section[data-category]') ?? [])];
  sections.forEach((section, index) => {
    const category = section.dataset.category;
    const color = getCategoryColor(section);
    const activate = () => {
      gsap.killTweensOf(background);
      background.classList.add('is-active');
      background.dataset.activeCategory = category;
      if (prefersReducedMotion()) {
        gsap.set(background, { '--scroll-bg-color': color });
        return;
      }
      gsap.to(background, {
        '--scroll-bg-color': color,
        duration: 0.75,
        ease: 'power2.out',
        overwrite: true,
      });
    };

    // Même ligne de référence à la descente et à la remontée : la catégorie active est celle
    // qui traverse CATEGORY_BG_LINE (entre le haut et le bas de sa section).
    const trigger = ScrollTrigger.create({
      trigger: section,
      // Dernière section : sa ligne peut dépasser le scroll max (section courte) ; départ ramené
      // juste avant le bas de page pour qu'elle s'active quand même.
      start: index === sections.length - 1
        ? () => Math.min(
          section.getBoundingClientRect().top + window.scrollY - window.innerHeight * parseFloat(CATEGORY_BG_LINE) / 100,
          ScrollTrigger.maxScroll(window) - 2,
        )
        : `top ${CATEGORY_BG_LINE}`,
      end: index === sections.length - 1 ? 'max' : `bottom ${CATEGORY_BG_LINE}`,
      onEnter: activate,
      onEnterBack: activate,
      // Remontée au-dessus du haut de la section : retour à la catégorie précédente (même si la
      // ligne se trouve dans l'espace entre deux sections) ou fond neutre avant la première.
      onLeaveBack: index === 0 ? () => resetCategoryScrollBg(background) : () => categoryScrollEntries[index - 1]?.activate(),
    });
    categoryScrollEntries.push({ trigger, activate });
  });
  ScrollTrigger.refresh();

  let currentEntry = null;
  categoryScrollEntries.forEach((entry) => {
    if (entry.trigger.start <= window.scrollY) currentEntry = entry;
  });
  if (currentEntry) currentEntry.activate();

  // Retour à l'accueil : animateHomeEnter décale la vue (y: 16) pendant ~0,4 s, ce qui fausse les
  // positions mesurées ; nouveau calcul une fois l'animation terminée.
  categoryRefreshCall?.kill();
  categoryRefreshCall = sections.length ? gsap.delayedCall(0.6, () => ScrollTrigger.refresh()) : null;

  // Les hauteurs de sections bougent après coup (animations d'entrée, polices, icônes) :
  // recalcul des positions de déclenchement à chaque changement de taille du catalogue.
  if (sections.length && 'ResizeObserver' in window) {
    let pending = 0;
    categoryResizeObserver = new ResizeObserver(() => {
      cancelAnimationFrame(pending);
      pending = requestAnimationFrame(() => ScrollTrigger.refresh());
    });
    categoryResizeObserver.observe(sections[0].parentElement);
  }
}

export function initMobileHeaderAutoHide(headerEl) {
  if (!headerEl) return;

  const media = gsap.matchMedia();
  media.add('(max-width: 640px)', () => {
    let isHidden = false;
    const show = () => {
      if (!isHidden) return;
      isHidden = false;
      gsap.to(headerEl, {
        yPercent: 0,
        duration: prefersReducedMotion() ? 0 : 0.28,
        ease: 'power2.out',
        overwrite: true,
      });
    };
    const hide = () => {
      if (isHidden) return;
      isHidden = true;
      gsap.to(headerEl, {
        yPercent: -110,
        duration: prefersReducedMotion() ? 0 : 0.28,
        ease: 'power2.out',
        overwrite: true,
      });
    };

    const trigger = ScrollTrigger.create({
      start: 0,
      end: 'max',
      onUpdate: (self) => {
        if (self.direction < 0 || self.scroll() <= 80) show();
        else if (self.scroll() > 120) hide();
      },
      onLeaveBack: show,
    });

    if (window.scrollY > 120) hide();

    return () => {
      trigger.kill();
      gsap.killTweensOf(headerEl);
      gsap.set(headerEl, { clearProps: 'transform' });
    };
  });

  return () => media.revert();
}

function animateGroups(groups) {
  const activeGroups = groups.filter(({ elements }) => elements.length);
  const targets = [...new Set(activeGroups.flatMap(({ elements }) => elements))];
  if (!targets.length) return;

  gsap.killTweensOf(targets);
  gsap.set(targets, { clearProps: 'transform,opacity,visibility' });
  if (prefersReducedMotion()) return;

  const timeline = gsap.timeline();
  activeGroups.forEach(({ elements, y, duration, stagger = 0 }) => {
    timeline.fromTo(elements, {
      y,
      autoAlpha: 0,
    }, {
      y: 0,
      autoAlpha: 1,
      duration,
      stagger,
      ease: 'power3.out',
      overwrite: 'auto',
      clearProps: 'transform,opacity,visibility',
    }, 0);
  });
  return timeline;
}

let cardRevealTriggers = [];

/**
 * Apparition des cartes au fil du scroll (par lots) : seules les cartes visibles s'animent,
 * au lieu d'un décalage global sur tout le catalogue.
 */
function revealCards(container) {
  cardRevealTriggers.forEach((trigger) => trigger.kill());
  cardRevealTriggers = [];
  const cards = [...(container?.querySelectorAll('.tool-card') ?? [])];
  if (!cards.length) return;
  gsap.killTweensOf(cards);
  gsap.set(cards, { clearProps: 'transform,opacity,visibility' });
  if (prefersReducedMotion()) return;
  gsap.set(cards, { autoAlpha: 0, y: 22, scale: 0.98 });
  cardRevealTriggers = ScrollTrigger.batch(cards, {
    start: 'top 94%',
    once: true,
    onEnter: (batch) => gsap.to(batch, {
      autoAlpha: 1,
      y: 0,
      scale: 1,
      duration: 0.5,
      stagger: 0.045,
      ease: 'power3.out',
      overwrite: 'auto',
      clearProps: 'transform,opacity,visibility',
    }),
  });
}

export function animateHeroAndGrid(container) {
  if (!container) return;
  animateGroups([
    {
      elements: [...container.querySelectorAll('.hero h1, .hero__intro')],
      y: 18,
      duration: 0.48,
      stagger: 0.08,
    },
    {
      elements: [...container.querySelectorAll('.cat-tile')],
      y: 14,
      duration: 0.4,
      stagger: 0.025,
    },
  ]);
  revealCards(container);
}

export function animateWorkspaceEnter(workspaceEl) {
  animateGroups([{
    elements: workspaceEl ? [workspaceEl] : [],
    y: 16,
    duration: 0.35,
  }]);
}

export function animateToolContent(container) {
  const root = container?.firstElementChild;
  if (!root) return;
  const children = [...root.children];
  const targets = children.length > 1 ? children : [...(children[0]?.children ?? [])];
  animateGroups([{
    elements: targets.filter((element) => !element.hidden),
    y: 12,
    duration: 0.36,
    stagger: 0.045,
  }]);
}

export function animateHomeEnter(homeEl) {
  if (!homeEl) return;
  animateGroups([
    {
      elements: [homeEl],
      y: 16,
      duration: 0.35,
    },
  ]);
  revealCards(homeEl);
}
