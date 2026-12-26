# CLAUDE_CHANGELOG

What changed in this repository and why, written for the Claude session that develops the AoN Role Bot. Read the
newest entry first, then the open decisions at the end of it, before you touch anything.

How to use this file:

- Newest entry at the top, dated `YYYY-MM-DD`, one entry per branch or delivery.
- Each entry says what changed, why, which files, what it replaced, and what is still open.
- "Verified" means these were actually run on the branch: `npm run typecheck` and the vitest suites named in the
  entry, plus the CI run id when one exists. No entry claims a Docker build, a deploy or a Discord run unless it
  names the evidence.
- An entry marked **by the reviewer, not by Claude** was written by hand outside a delivery: a small fix applied
  during review. Those are the ones to check most carefully, because no second model reviewed them.
- An open decision is a decision nobody has made yet. Do not close one by guessing: ask the owner, or leave it.

---

## 2026-12-26 — one Citizen role per server

- **What:** `addRoleMapping` refuses a second own-country `citizen` role (`CITIZEN_ALREADY_SET`, with `heldByRoleId`); web answers 409 `citizen_already_set`; new `e_citizen_already_set` text (AR/EN) chosen in `linkedText` (`app.js`). No migration.
- **Why:** owner answers of 2026-12-26 (`docs/DECISIONS.md`). Embassy roles and removal of a shared Citizen link are recorded as unchanged.
- **Replaced:** a test step in `db/test/proxy-identity-admin.test.ts` added a second Citizen role; it now removes the first one before adding.
- **Note:** `setIdentityRole` never handled `citizen`; a move is remove then add, by decision.
- **Known wording gap:** `e_role_linked_citizen` still says to link the role to Citizen in order to share it, which is refused when another role already is the Citizen role.
- **Verified:** typecheck; PGlite core 201, client 95, db 391 (13 skipped), sync 449 (20 skipped), bot 264 (4 skipped), web 542; PostgreSQL 16 db 404, sync 468 (1 skipped), bot 268. `web/test/phase2-ui.test.ts` and `ui.test.ts` were run one `describe` group at a time; `phase2-ui` run whole loses its worker, on untouched `6220b38` too. Not run on real Discord.

---

## 2026-12-25 — one Discord role serves one office or membership

- **What:** `linkForbidding` in `guild-repo.ts` is called by every office / membership writer. Only the Citizen role (`citizen`, empty game reference) may also serve `proxy_citizen`. Refusals carry `linkedTo`; the dashboard names the role and the office. Decision record: `docs/DECISIONS.md`.
- **Closes:** the open decision in the build-role entry below.
- **Tests changed on purpose:** two assertions in `sync/test/ministers.test.ts` now include `linkedTo`.
- **Verified:** typecheck; PostgreSQL 16: db 399, sync 465 (3 skipped), bot 268, web 540; core 198 and aon-client 95; the new db and web tests also on PGlite. Not run: real Discord, live game API, a real browser, CI.
- **Open at the time:** embassy roles; removing the Citizen mapping while proxies share it; several own-country citizen roles. Answered 2026-12-26 (entry above).

## 2026-12-25 — build roles can be swapped in one save

- **What:** `setBuildRoles` deletes all touched build rows first, then inserts. It used to delete and insert one build at a time, so a swap hit `role_mappings_build_role_unique` (23505).
- **Why not deferral:** that index is partial, and PostgreSQL cannot defer a partial unique index.
- **Files:** `packages/db/src/guild-repo.ts`, `packages/db/test/builds.test.ts`, `PROJECT_STATUS.md`, `CHANGELOG.md`.
- **Checked, unchanged:** `saveLadder` already clears the whole ladder first; rotating rank roles works.
- **Open (owner decision):** whether ordinary office / membership mappings may share one Discord role.

## 2026-12-24: web config, a blank variable must mean "use the default" (by the reviewer, not by Claude)

Base: `main` at `9d6500b`. Small fix applied during review of the CI-coverage delivery, on its own branch, because
Claude found it and correctly left it out of that change's scope.

**Changed:** `packages/web/src/config.ts`.
- `DISCORD_OAUTH_REDIRECT_URI` used `??`, so a blank line in `.env` became `''` instead of the default
  `${APP_BASE_URL}/auth/callback`, and every OAuth login would have redirected to nothing. Now `||`.
- `SESSION_TTL_HOURS` used `Number(env[...] ?? 6)`, so a blank line became `0` and every session expired the moment
  it was created. Now a blank or missing value means 6 hours, and a value that is present but is not a positive
  number is refused at startup with a message naming the variable.
- Both are the same defect the WarEra audit fixed in `packages/web/src/config.ts` and `packages/warera-bot/src/config.ts`
  there, and that `9d6500b` fixed in `packages/bot/src/config.ts` here.

**Added:** `packages/web/test/config.test.ts` - blank values give the defaults, a set value is used unchanged, and a
non-positive `SESSION_TTL_HOURS` is refused.

**Unchanged on purpose:** every other variable, the `??` on `APP_BASE_URL` (a blank value is already rejected as a
missing required variable before it is read), and all defaults.

**Verified:** `npx vitest run packages/web/test/config.test.ts` (3 passed) and `packages/web/test/auth.test.ts`
(23 passed) on the branch, plus `tsc --noEmit -p packages/web`.

**Open:** none for this change. The schema/content questions live in the other repositories.
