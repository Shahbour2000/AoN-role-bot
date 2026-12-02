/*
 * Motion layer (GSAP, self-hosted in /static/vendor). Pure progressive enhancement:
 *  - loaded with `defer`, after the page scripts; if GSAP is missing or the user prefers reduced motion, nothing here runs and every page works unchanged;
 *  - animates only transform and opacity, finishes in <= 0.45 s, never blocks input (no pointer-events changes, no visibility:hidden on focusable content);
 *  - one orchestrated entrance per page change, one short entrance for dialogs / toasts / menus, one scroll reveal on the landing page;
 *  - buttons and admin actions get no animation delay at all (their feedback is CSS and immediate).
 */
(() => {
  const g = window.gsap;
  if (!g || !window.AON) return;
  const reduced = () => !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const phone = () => !!(window.matchMedia && window.matchMedia('(max-width: 640px)').matches);
  g.defaults({ ease: 'power3.out', duration: 0.35 });
  g.config({ nullTargetWarn: false });
  const CLEAR = 'opacity,transform,visibility';

  /** The first cards, tiles and tables of a page, flattened one level (a .stats / .grid contributes its children). */
  const pageTargets = (container) => {
    const out = [];
    for (const n of container.children) {
      if (n.classList && (n.classList.contains('stats') || n.classList.contains('grid'))) out.push(...n.children); else out.push(n);
    }
    const vh = window.innerHeight || 800;
    return out.filter((n) => n.getBoundingClientRect && n.getBoundingClientRect().top < vh * 1.1).slice(0, 12);   // below-the-fold content needs no entrance
  };

  let lastKey = null;
  /** Entrance after a page change. `quiet` (language switch, same-page refresh after a save) animates nothing. */
  const pageIn = (container, opts = {}) => {
    const key = location.hash || '#/'; const changed = key !== lastKey; lastKey = key;
    if (opts.quiet || !changed || reduced() || !container || !container.isConnected) return;
    const head = container.parentElement && container.parentElement.querySelector(':scope > .page-head');
    const items = pageTargets(container);
    const tl = g.timeline({ defaults: { overwrite: 'auto', clearProps: CLEAR } });
    if (head) tl.from(head, { opacity: 0, y: -6, duration: 0.28 }, 0);
    if (items.length) tl.from(items, { opacity: 0, y: 10, duration: 0.4, stagger: { each: 0.04, amount: 0.3 } }, 0.04);
    // counters climb to their real value once (0.7 s); the final text is always the exact formatted number
    container.querySelectorAll('.stat .big').forEach((n) => {
      const txt = n.textContent.trim(); if (!/^[\d,]+$/.test(txt)) return;
      const target = Number(txt.replace(/,/g, '')); if (!target || target > 1e7) return;
      const o = { v: 0 }; g.to(o, { v: target, duration: 0.7, ease: 'power2.out', onUpdate: () => { n.textContent = window.AON.fmtNum(Math.round(o.v)); }, onComplete: () => { n.textContent = window.AON.fmtNum(target); } });
    });
  };

  // dialogs, toasts and the server menu: one short entrance each, started the moment they exist
  const enterDialog = (ov) => {
    if (reduced()) return;
    const box = ov.firstElementChild;
    g.from(ov, { opacity: 0, duration: 0.16, clearProps: 'opacity' });             // opacity only: focus is already inside and must stay valid
    if (box) g.from(box, phone() ? { yPercent: 8, opacity: 0, duration: 0.28, clearProps: 'transform,opacity' } : { y: 12, scale: 0.98, opacity: 0, duration: 0.24, clearProps: 'transform,opacity' });
  };
  const enterToast = (n) => { if (!reduced()) g.from(n, { y: 14, opacity: 0, duration: 0.26, clearProps: 'transform,opacity' }); };
  const enterMenu = (m) => { if (!reduced()) g.from(m, { y: -6, opacity: 0, duration: 0.16, clearProps: 'transform,opacity' }); };

  new MutationObserver((list) => {
    for (const m of list) for (const n of m.addedNodes) {
      if (n.nodeType !== 1) continue;
      if (n.classList.contains('overlay')) enterDialog(n); else if (n.classList.contains('toast')) enterToast(n);
    }
  }).observe(document.body, { childList: true });
  const sw = document.getElementById('switcher');
  if (sw) new MutationObserver((list) => { for (const m of list) { const t = m.target; if (t.classList && t.classList.contains('menu') && !t.hidden) enterMenu(t); } }).observe(sw, { attributes: true, attributeFilter: ['hidden'], subtree: true });

  /** Landing page: the hero assembles once; sections below the fold reveal as they are reached (ScrollTrigger, once). */
  let landingDone = false;
  const landingIn = () => {
    if (landingDone) return; landingDone = true;
    const hero = document.querySelector('.hero'); if (!hero) return;
    const mm = g.matchMedia();
    mm.add('(prefers-reduced-motion: no-preference)', () => {
      const copy = hero.querySelectorAll('.hero-copy > *'); const logo = hero.querySelector('.hero-logo');
      const tl = g.timeline({ defaults: { clearProps: CLEAR } });
      if (copy.length) tl.from(copy, { opacity: 0, y: 14, duration: 0.5, stagger: 0.07 }, 0);
      if (logo) tl.from(logo, { opacity: 0, scale: 0.94, duration: 0.7, ease: 'power2.out' }, 0.1);
      const ST = window.ScrollTrigger;
      if (ST) {
        g.registerPlugin(ST);
        const vh = window.innerHeight || 800;
        const below = [...document.querySelectorAll('.section .feature, .section .steps li, .section ul.checks li, .section .faq details, .final-cta > *')].filter((n) => n.getBoundingClientRect().top > vh);
        g.set(below, { opacity: 0, y: 16 });
        ST.batch(below, { start: 'top 90%', once: true, onEnter: (els) => g.to(els, { opacity: 1, y: 0, duration: 0.5, stagger: 0.07, overwrite: 'auto', clearProps: CLEAR }) });
      }
      return () => { /* matchMedia cleans the tweens and triggers up if the preference changes */ };
    });
  };
  document.addEventListener('DOMContentLoaded', landingIn);
  if (document.readyState !== 'loading') landingIn();

  window.AON.motion = { pageIn, enterDialog, enterToast, landingIn };
})();
