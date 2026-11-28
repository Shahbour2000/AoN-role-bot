# M4 — dashboard redesign and scrollbar

Scope source: `docs/ROADMAP.md` row **M4** — "professional dashboard redesign on every page + custom scrollbar". No migration, no API change, no new dependency. M5b, M5c, `minister_foreign` and `government_role` are untouched.

## Approach

The dashboard already had a design system (tokens, shell, responsive drawer, RTL/LTR from one stylesheet). M4 refines it as one additive layer at the end of `packages/web/public/app.css` (sections 8–15) so that **every page inherits the redesign** and no page renderer was rewritten. The DOM contracts that tests, language switching and state preservation rely on are unchanged.

## What changed

| Area | Change |
|---|---|
| Scrollbar | Thin, dark, themed scrollbar on the page and every inner scroller (sidebar, tables, menus, pickers, dialogs, code blocks, textareas) via the standard `scrollbar-width` / `scrollbar-color`; brighter thumb on hover for inner scrollers; `scrollbar-gutter: stable` on the page (no layout shift); WebKit pseudo-element fallback only where the standard properties are missing; reset to system colours in forced-colours mode. RTL: the browser places it on the reading-end side. The landing page shares it (one stylesheet). |
| Page head | Server eyebrow (name, `<bdi>`), gradient icon tile, divider. Names arrive after first paint; the eyebrow is refreshed when they do. |
| Cards / stats | Section headings with accent bar and divider, elevated surface, stat cards with icon tile, accent edge, tabular numerals. |
| Forms | Custom select chevron (mirrored in RTL), disabled / placeholder states, **toggle switches** for the existing `label.check` checkboxes (still real checkboxes; keyboard and click behaviour unchanged). |
| Tables | Sticky header, zebra rows, hover, compact action buttons; horizontal scrolling stays inside the table container. |
| Shell | Active-item indicator on the reading edge (mirrored in RTL), username chip, phone top bar that no longer wraps or clips. |
| Diagnostics | `pre` / probe output styled, bounded height, scrolls inside itself, never widens the page. |
| Responsive | Tighter paddings below 1024 px, 2-column stats below 640 px, 1-column below 380 px. |

## Defects found while verifying, fixed here

1. **CSP blocked every dynamic colour.** `style` attributes (role colour dots in the role picker and proxy rows, the colour of the panel embed preview) are refused by the production CSP (`style-src 'self'`). jsdom does not enforce CSP, so this was invisible to the existing tests; a real browser logged the violation on every page load. `el()` in `common.js` now applies `style` declarations through the CSSOM, which the CSP permits. Three older assertions that read the `style` attribute now read the CSSOM value.
2. **Malformed history response.** `historyCard.run()` (M3) called `.map` on `items` without checking it; a malformed 200 produced an unhandled rejection (the baseline suite reported 4 of them) and a stuck status line. It now shows the localised error.
3. Classes used by scripts but never styled (`probe-pre`, `probe-part`, `role-chip`, `rp-search`, `picker-value`) now have rules; a test fails if a script-used class loses its rule.

## Not changed

Verification, history/search, role mappings, sync, audit, Discord integration, multi-server isolation, translations (no new keys), API, database.
