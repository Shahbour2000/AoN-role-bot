# Redesign v2 (dashboard + landing)

Frontend-only. Vanilla JS, served as static files; no build step.

## Structure
- `public/app.css` — sections 0 fonts · 1 tokens · 2 base · 3 components · 4 shell · 5 page patterns · 6 landing · 7 responsive · 8 scrollbar / motion / accessibility.
- `public/common.js` — icons, translation, formatting (`fmtDate`, `fmtRel`, `fmtCompact`, `timeNode`, `numNode`), `idChip`, `labelTables` / `watchTables`.
- `public/motion.js` — optional GSAP layer (`AON.motion`); app code calls it only through `window.AON.motion || null`.
- `public/vendor/` GSAP + ScrollTrigger; `public/fonts/` IBM Plex Sans Arabic + OFL licence. All same-origin (CSP).

## Rules for new pages
1. Put tables inside `.scroll` with a `<thead>`; labelling and the phone layout are automatic.
2. Show names, never IDs; use `idChip` when an ID is genuinely useful. Dates through `timeNode`, big numbers through `numNode`.
3. Logical CSS properties only; no `style=` attributes.
4. Motion is enhancement: never gate content or focus on an animation.

## Verification performed
Headless Chromium over every dashboard page and the landing page at 1366, 820 and 390 px in English and Arabic: no horizontal overflow, no console / CSP errors; drawer, server menu, confirm dialog and bottom sheet inspected. Data was seeded fake data; nothing was checked against the live game API or real Discord.
