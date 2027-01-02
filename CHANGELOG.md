# Changelog

## The AoN logo, everywhere, with its own frame as the only edge
No migration. The artwork is the owner's file (`brand/source/aon-role-bot-logo.png`), untouched: every size below is a plain downscale of it. Branch `feat/cards-and-ticket-channels` (not merged).
**Changed**
- The site carries the AoN logo instead of the placeholder marks: the hero, the header of the landing and the two legal pages, the dashboard rail and the dashboard's phone header. `scripts/make-brand-assets.py` regenerates every size (PNG + WebP, favicons, apple-touch-icon, the Discord avatar and banner, the OG image) from the two source files.
- The logo is drawn with nothing of ours around it: no card, padding, radius, border or shadow. The page also clips the artwork to its own thin gold frame, because the file has a few percent of flat black outside that frame which otherwise reads as a card behind the logo. The frame is the only edge.
- `site.webmanifest` and an OG image so a shared link and an installed app both show the logo.

## One card style for every answer, and a decided ticket that keeps its channel
No migration. New text in Arabic and English. Branch `feat/cards-and-ticket-channels` (not merged).
**Added**
- `cards.ts`: one frame for every answer that is not a data card (tone icon and colour, heading, sentence, fields, footer), with a plain-text fallback. The help menu is now a card with one section per audience; link status, the pending list, diagnostics and the verification ticket are cards with real fields.
- Role-log entries are cards (member, role, added/removed, by) instead of one text line.
- One event badge per log entry (linked, waiting, approved, rejected, role added / removed, sync), drawn in the bot's own palette and served from `/static/brand/log/`. `scripts/make-log-images.py` regenerates them; the badge is the log card's thumbnail, and no other card carries one.
**Changed**
- A server that approves new citizens writes TWO verification-log entries: "linked, waiting for administrator approval" (with the request number) and "approved, roles granted". Both, and every other verification-log entry, now carry the player's game profile link.
- A DECIDED application (approved, rejected, expired or withdrawn) keeps its review channel in every case: nothing closes it automatically. It is removed only when an administrator presses **Close channel** on the review message, and the hourly orphan sweep never deletes a kept channel.
**Fixed**
- `AON_PUBLIC_BASE_URL` accepts http for localhost, the rule `APP_BASE_URL` already had, so a self-hosted container check can start the bot.
- The two application-claim tests that assumed approving queues a channel delete now follow the kept-channel rule.
- A channel whose creation was in flight when the ticket was decided is ADOPTED and recorded (`review_channel_id`), instead of being left as an orphan the sweep has to find: the adoption no longer requires the row to still be `pending_create`, which the decision had already changed.

## Plan status: party and unit role cards checked in a browser
Documentation only: no code, no migration, no new text.
- The dashboard side of the country-wide party and unit roles was tried in Chromium; no defect found.
- The plan row for the template permission rule now records the owner's decision.

## Bot administrators page: the right words
No migration. One new text in Arabic and English (recorded in `docs/DECISIONS.md`).
**Fixed**
- Pressing Add with no role chosen asked to choose a country.
- A role above the bot's own was marked "the bot cannot manage it". The bot never gives or takes a trusted role, so the mark is gone here.

## Role fields line up
No migration, no new text.
**Fixed**
- Every role field sat a little low, with the edge of a second box showing above it and the chosen name off centre.

## Roles of an ended link are removed even if Discord fails
**Contains migration `0031_role_removal_queue.sql` (one new table). The owner approved it. It is applied at startup (`AON_MIGRATIONS=auto`).** New text in Arabic and English.
**Fixed**
- After an unlink or a move by proof, a role that could not be removed at once was forgotten. It is now queued with the unlink itself and retried until it is off.

**Added**
- Players page: roles waiting to be removed, with the number of failed attempts and why.

## Confirmation buttons answer in time
No migration, no new text.
**Fixed**
- The force-link and self-unlink buttons did their slow work (a database transaction, the game API, Discord role writes) before the first response, so Discord showed "This interaction failed" after 3 seconds while the link or the unlink still happened. Both are acknowledged first now, and the answer edits that acknowledgement.
- Note: the old name-claim confirmation (`lc:`) can no longer be produced by any command, so its branch is left in place but unreachable.

## A server sync reports even when the run outlives the interaction
No migration. New text in Arabic and English (recorded in `docs/DECISIONS.md`).
**Fixed**
- `/sync all` sent its summary by editing the deferred reply, which Discord stops accepting 15 minutes after the command; on a large server the whole result was lost. The summary is now a message of its own in the channel, and the reply only says where it went.

## The game-API response cache is bounded
No migration, no new text.
**Fixed**
- The HTTP cache kept every URL it had ever fetched for the life of the process. It now holds at most 2000 responses and drops the oldest first.

## Confirmation tokens are capped and cleaned
No migration, no new text.
**Fixed**
- Link, unlink and force-link confirmations stayed in memory until the next command swept them, and an expired one was not removed when it was read. The map is capped at 500 (oldest first) and an expired token is deleted as soon as it is read.

## Role picker: names visible, keyboard
No migration, no new text.
**Fixed**
- When a role carried a long warning (for example one the bot cannot manage), its name was squeezed out of the list. The warning now goes under the name.
- Moving through a long role list with the arrow keys did not scroll it.
- Tab from the role search lost the focus.

## Player details on a phone, legal pages, reasons in words
No migration. New text in Arabic and English (recorded in `docs/DECISIONS.md`).
**Fixed**
- The table in the player details window scrolled sideways on a phone. Tables in dialogs now stack like the others.
- Why the bot gives or withholds a role showed as an internal code for 33 reasons.
- `/terms` and `/privacy` answered "not found" when the Node server serves the site itself.

## Verification history: role names and nationality as recorded
No migration, no new text.
**Fixed**
- The details of an attempt did not show the nationality, and a role renamed or deleted afterwards lost its name, although both are saved with the event. Events already saved with them now show them.
- The country is shown by name.

## Verification page: details, timeline and log reasons
No migration. New text in Arabic and English (recorded in `docs/DECISIONS.md`).
**Fixed**
- "Details" opened the card below the whole list, off screen. The page now scrolls to it.
- Pressing "load more" twice in the attempt timeline showed a page twice.
- Why a log message was not sent showed as an internal code.
- The 30-day card counted locked attempts without saying so.

## Verification panel editor: text direction
No migration, no new text.
**Fixed**
- An Arabic panel previewed in the English dashboard had its words out of order, and an English one in the Arabic dashboard showed its full stop in front. The preview and the text boxes now follow the text.
- In Arabic, the panel status showed "#" behind the channel name.

## Audit log: names instead of codes
No migration. New text in Arabic and English (recorded in `docs/DECISIONS.md`).
**Fixed**
- 22 kinds of entry (applications, template results, Unverified-role removal and restore, embassy panel, review approval) showed their internal code, also under recent activity on the overview.
- The target of application, re-sync, nickname, Unverified-role, embassy authorisation and player-message entries showed a number where a name can be shown.

## Server templates can be built in the dashboard
No migration. New text in Arabic and English.
**Added**
- Dashboard → Server templates: build categories, channels and roles, choose for each channel who sees it and who writes, preview, then Apply once. Roles are created with no server permission; no administrative, kick, mute, ban or settings permission can be expressed.

**Changed**
- "Confirm and create" is now "Apply", without a second confirmation window.
- The preview also reports a missing bot permission when a channel would only deny it (Discord refuses that too).

## Entity picker: "Show more" and Retry can be used
No migration, no new text.
**Fixed**
- The open list of countries, parties or units covered "Show more": clicking there chose a row, and Tab did not reach the button, so only the first 20 results could be listed.
- When loading more failed, the error and Retry were hidden under the list.
- Retry after a failed first load fetched the list but did not show it.

**Added**
- `scripts/browser-check/picker_stale.py`: a manual check in Chromium of the picker and of "the newest request wins" on the dashboard lists (needs Python Playwright; not run by CI).

## Dashboard: a real-browser pass in Arabic and English, desktop to phone
No migration, no new text.
**Fixed**
- The word "null" was printed on the sync page, the embassies ticket panel and the player details window.
- On a phone, long player and role names were cut off in the players list and the player details window.
- The player details window labelled rows "skipped:" / "blocked:" in English, also in Arabic.
- The description boxes of the embassy ticket panel and review message did not use the full width.

## Audit log: order and paging
No migration.
**Fixed**
- The audit log was ordered by the entry number as text, so once numbers passed 99, 999 and so on, newer entries fell below older ones and "Load more" could skip or repeat entries. The overview's recent activity used the same query. Stored entries were never affected.
- A negative or fractional page size, or a very large cursor, answered with a server error.

## Logs, part 4: request log
No migration.
- A new dashboard tab lists citizenship and embassy applications, locked verification attempts and reviewed link requests together, with search by name or number, type, date and decider filters, and the steps of each.

## Logs, part 3: embassies
No migration.
- The ambassador table shows who revoked, and filters by member or player, country, who acted, and date.
- A new table lists changes to the embassies with the value before and after. Entries older than this change keep no earlier value for panel and review-message saves.

## Role log: permission in the invite, and catch-up after downtime
No new migration (0030 is approved and runs with the normal release).
- The invite link asks for View Audit Log. Servers that already have the bot must grant it themselves. The site text that said "Manage Roles only" is corrected.
- After a restart or a fresh gateway session, role changes newer than the last recorded one are read back from Discord (45 days at most), with their real time; they are not posted to the channel.

## Logs, part 2: verification and citizenship
No migration; does not use 0030.
- The verification page lists every attempt (including expired and cancelled) with the citizenship decision and who took it.
- New verification events keep role names and nationality as they were.
- Moving a verified link is no longer recorded as displacing an unproven claim.

## Keep the Discord-unavailable reason; keep the verification log for good
No migration.
- Every "Discord is unavailable" dashboard answer is recorded in `audit_events` with its reason (throttled).
- The verification log is no longer pruned after 90 days. Rows already deleted do not come back.

## A company-code proof moves the account in every server (owner's decision, replaces the suspended-link model)
- Every server's link of the player moves to the Discord account that proved it; the old account's granted roles are removed. The new account's older row in such a server is ended and logged (`link.merged_by_proof`).
- Ambassador authorizations move with the person: revoked on the old account (roles and channel access removed), reopened on the new one.
- "Held until the administrator or the member acts" now applies only to an administrator's unlink, and follows the player across a move.

## Logs, part 1: role change log
**Migration `0030_role_log.sql`**: needs the owner's approval before any redeploy (it runs at start).
- Every role added or removed, by anyone, is recorded from Discord's audit log with member name, role name and who did it; kept one year. New dashboard tab, with its own channel and send switch.
- Needs the View Audit Log permission in each server, and the non-privileged GuildModeration intent.
- Not recorded: changes made while the bot is offline. Changes made by background workers show as System.

## Site: the Age of Nations identity, and a design pass over every page

No migration. Static site only (`packages/web/public/`), plus a session-profile backfill in `packages/web/src/app.ts` and `packages/db/src/sessions-repo.ts`.

The owner's brief: the dashboard and the landing page should look like the game, measured from the game itself rather than described. The values below were read from the live client's computed styles on 2026-12-27.

**Changed**
- Tokens from the game: neutrals `#0d0d0e` through `#f4f0e6`, hairlines `#e9e5db14` / `#e9e5db24`, brass `#c9a15c` / `#dcb876` with ink `#17130a`, radii 4/6/8/12/16, buttons 36px at an 8px radius (28px small, 44px large).
- Type: Saira (the game's own Latin face) with IBM Plex Sans Arabic behind it, both self-hosted with their OFL licences, and JetBrains Mono for every number, currency and counter. The scale is now whole pixels (11/12/13/14): fractional rem values were landing on 10.08px and 12.18px.
- The landing page carries the game's world map as a fixed layer behind the whole page, drawn from `world-atlas` (public domain) and clipped at the antimeridian so no cut edge is drawn across it. `body.has-map` toggles it; without the class the page is flat ink.
- The contact button uses Discord's `#5865f2` (`#4752c4` on hover) in the header and in the contact popover, with the game's fill and corner treatment.
- A session written before the avatar was stored kept showing an initial for ever. `/api/session` now refetches the profile at most once every six hours with the session's own token and updates the row; a revoked token leaves the initial and never fails the session.
- The design pass: the review card is a flat warm panel instead of a gradient wash, the select arrow is an SVG instead of two CSS gradients, the landing FAQ column is centred, stat tiles and diagnostics key/value rows no longer overflow their card on a phone (one stat per row below 480px), and the contact button takes the button's own size and weight instead of the top bar's.

**Tests**
- `m4-ui`, `redesign-ui`, `arabic-review`, `contact-card`: 49 assertions. The one that pinned the select chevron's two gradients now pins the SVG arrow and its RTL mirror.
- `auth`: the avatar reaches the session, an old row is backfilled on its own, and a revoked token leaves the initial without failing the session.

## Unlink is per server; a proven account moves only by a new proof
**Migration `0029_link_transfer.sql`**: needs the owner's approval before any redeploy (it runs at start).
- An administrator's unlink no longer releases the global proof. The link stays removed in that server until the member runs `/link`. Links removed before this change are not covered.
- `/link` for an account proven elsewhere asks to replace it, then verifies with a company code.
- Other servers keep the old link as **suspended** until their administrator unlinks it. Nothing there changes automatically.

## Admin unlink also releases the proven global link

No migration. `packages/db/src/links-repo.ts`, its two callers, `docs/VERIFICATION.md`.

The owner's decision of 2026-12-23: when an administrator unlinks a player in a server, the **proven** (`company_verified`) global link for that player is released with it, so the game account is free to be linked again from a new Discord account. Before this, only the server-scoped `account_links` row ended while the global row survived, which is what left JMK unable to relink while the dashboard showed him unlinked.

**Changed**
- `unlinkWithRoles` takes `releaseProvenGlobal`. When set, it ends the player's active `company_verified` global link in the same transaction (`unlinked_by` = the acting administrator, `unlink_reason` = released by an administrator unlink) and writes a `link.global_released` audit row naming the player, the released Discord id and the method. The existing `link.unlinked` row still names who unlinked.
- Both administrator paths pass it: the bot's `/admin unlink` and the dashboard's `POST /api/guilds/:id/links/unlink`. A member's own unlink does not (self-service already releases the global link through `unlinkGlobalSelf`).
- Only a proof is released. An unproven link (self-claim, staff approval, forced link) is left alone: the real owner replaces it by proving ownership, which is already audited.
- Links in **other** servers are untouched, by the same decision: the scope is the global identity, not a cross-server sweep.

**Tests**
- `packages/db/test/features.test.ts`: an admin unlink releases the proof, records `unlinked_by` and the audit rows, and the player can then be claimed from a different Discord account; without the flag the proof stays; an unproven global link is never released. With the release disabled the first test fails.

## Site: the owner's accent decisions, as they apply here

No migration. Static site only (`packages/web/public/`).

The five accent decisions were taken on the WarEra dashboard. On this site only the shared pieces change; the violet identity already carries one accent, so the title bars, the active nav item and the notices keep their current shape.

**Changed**
- The empty state is a status message: a quiet panel with a circular mark, its line of explanation and room around it, instead of a dashed placeholder box.
- On a phone the language button is the globe alone; the label moves into its own span and the globe carries the accessible name. The violet accent is untouched.
- The role field shows the chosen role inside itself and hides its placeholder while a role is shown, so the two can never overlap; the search text returns on focus and the role returns when the search is abandoned. Same component as the WarEra site.


## Site: one page width, the role inside its field, and a mapping row on one line

No migration. Static site only (`packages/web/public/`).

**Changed**
- Both sites share one page width, wider than this site was: the dashboard content is 1440px (was 1240) and the landing pages 1280px (was 1120), the same numbers as the WarEra site.
- The chosen Discord role is drawn inside the search field itself; the second box under the input is gone from every page that uses the role picker. The field shows the role until it is focused, and an abandoned search puts the role back.
- The mapping row keeps its three controls on one line: the role-kind select, the role field and the add button share a baseline, and the button takes its own width instead of filling a column.
- The security checklist on the landing page runs in two columns instead of one full-width column, so the card no longer reads as an empty full-width block.
- The legal pages' footer carries only the credit, the privacy policy and the terms; the read-only note and the Discord handle are gone, as the landing footer already was.
- The legal body text is 15px on a 65ch measure (it was 12.76px), and the date line above it is larger.
- On a phone the user pill in the bar shows the avatar only, with no truncated name.

## Site: a contact card, a three-item footer, translated audit rows, and the owner's design review

No migration. Static site only (`packages/web/public/`); no bot or API change.

**Added**
- The contact button opens a small card instead of leaving the site: the handle `@abudujana15` in a clear left-to-right line, a Copy button that becomes "Copied" for a second, an Open Discord button to the profile, and one line offering to help. It closes on Escape, on an outside click and on resize, and stays inside the viewport on a phone. Same shape as the WarEra site, in this site's own colours.
- 35 Arabic and English labels for audit actions (`embassy.*`, `template.*`, `profile_card.*`, `applications.settings.set`, `players.resync`, `review.attempt_dismissed`, `sync.nickname_changed` and the `sync.<kind>.<status>` family), plus a fallback that translates an action segment by segment, so an action that arrives before its label can never show as a raw dotted key.

**Changed**
- The footer is three things: the developer credit (AbuDujana, linked to the player profile), the privacy policy and the terms. The read-only note and the duplicate contact link are gone, and the two links sit in a nav so a support link is one more line. On a phone the footer is centred.
- The dashboard credit in the sidebar is gone; the footer already carries it.
- The server name in the switcher wraps to two lines instead of being cut to "Egypt (Age Of Na...", and the button carries the full name as its title.
- `--faint` is `#8a8aa3`: the event times were 4.2:1 on the panel at 12px, under the 4.5 floor; they are 5.68:1 now.
- On a phone the drawer takes the whole width instead of 320 of 390, the scrim is darker so page text no longer shows through it, the drawer carries its own X at the top, and the top bar is tighter so the language button is not cut.

**Tests**
- `contact-card` pins the button/card markup on both pages, the five strings in both languages, and the three footer items with room for a fourth link.
- `audit-labels` walks every `action:` string the server writes and fails on an action with no label and no mapped segments.


## Site: legal pages, the developer credit as a profile link, one header bar with a contact button, the account after sign-in, a rewritten FAQ

No migration. Static site only (`packages/web/public/`); no bot or API change.

**Added**
- Terms of Service and Privacy Policy pages (`terms.html`, `privacy.html`, `legal.css`, `legal.js`), served at `/terms` and `/privacy`, with the developer's Discord handle and the owner credited in both languages.
- A developer contact button in the header and the footer of the landing page and the dashboard. It opens a Discord DM with @abudujana15 directly (`https://discord.com/channels/@me/1528418313527492658`), not just the profile card.

**Changed**
- The header is one bar: contact, language, dashboard, account. On a phone it keeps four targets: the dashboard button is hidden there (the hero and the account both lead to it) and the sign-in label shortens to "دخول ديسكورد".
- A signed-in visitor sees their Discord avatar and username where the sign-in button was, linking to the dashboard. The avatar hash is validated before it goes into a CDN URL and the initial is the fallback.
- The developer credit ("Developed by AbuDujana") in both footers and in the dashboard sidebar opens the player profile `app.ageofnations.world/player/usr_r9s8exrd8arivqrq`.
- FAQ rewritten from what the bot actually does: /link and ownership, the 3/6/12/24 h schedule and manual sync, no role removed on incomplete data, Manage Roles only plus the role-position requirement, and the three server types with the optional 17 military ranks. The old third answer was about Discord verification, which is not something the bot does.

**Behaviour to know**
- The contact link needs the visitor signed in to Discord; Discord then opens the DM and keeps that redirect.
- The bar is CSS only: `.top-actions`, `.contact-btn`, `.btn.user-pill` at the end of `app.css`. The Discord mark is the one filled glyph in an otherwise stroked icon set, painted through `data-icon-fill`.

## One Citizen role per server
No migration.
**Changed**
- Adding a second Citizen role is refused (`citizen_already_set`, HTTP 409). The message names the role that already is the Citizen role. To move it, remove that link and add it again.
**Behaviour to know**: proxy countries stay on the old role until saved again. Two Citizen roles stored before this change are kept and keep synchronising. Embassy roles stay outside the one-role rule, and removing a shared Citizen link is still allowed.

## One Discord role serves one office or membership
No migration.
**Changed**
- Linking a role that already holds another office or membership is refused (`role_in_use` or the earlier conflict code, HTTP 409). The answer adds `roleName` and `linkedTo`, and the dashboard says which office holds the role. Only the Citizen role may also serve proxy countries.
- Two proxy countries can no longer share a role unless it is the Citizen role.
**Behaviour to know**: links stored before this change are kept and keep synchronising. Embassy roles are not covered. See `docs/DECISIONS.md`.

## Server-type setup: three gaps between the documentation and the behaviour
No migration.
**Fixed**
- Modules the new type does not offer were not reported when the dashboard changed the type, and stayed stored as on when an API request changed the type without sending `modules`.
- Confirming the removal list also removed incompatible mappings created after the list was shown. The dashboard now sends the ids it showed; anything new returns the new list.
- A legacy `alliance` server that picked another type in the dashboard was told "saved" while the type did not change.
**Behaviour to know**: the dashboard now says what was removed and what was switched off in one notice. A dashboard page opened before the update sends no ids and behaves as before until reloaded.

## Build roles: swapping them in one save works
No migration.
**Fixed**
- A save that swapped or rotated War / Eco / Hybrid roles failed on `role_mappings_build_role_unique`. `setBuildRoles` now clears every build it was sent before writing any, in the same transaction and under the guild lock.

## Dashboard: a late answer no longer replaces a newer one
No migration. Dashboard scripts only.
**Fixed**
- Pickers, player search and verification history showed the previous query's answer if it arrived during the debounce of the next one.
- Lists without any guard (sync status, review queue, embassy history, template panel, profile-card messages, member details, history detail, audit "load more", server switcher and rail) could be overwritten by an older answer.
- A failed reload no longer clears results already shown for the same query. A picker's Retry after a failed "Show more" asks for that page again.

## Role-mapping writers: one lock, one winner
No migration.
**Fixed**
- `setBuildRoles` and `saveLadder` read and checked before their transaction and without the guild lock. Two saves could take one Discord role for two purposes, and concurrent build-role saves could forget a role that still had to be taken off members.
- A build role could be given to another mapping afterwards (only `setBuildRoles` and the ladder refused the overlap). `addRoleMapping` now returns `ROLE_CONFLICT`, the proxy, identity and entity writers `ROLE_IN_USE`.
- Adding a second role for a build through the role-mappings endpoint answered "saved" and saved nothing. It is now `ROLE_CONFLICT`.
**Behaviour to know**: an overlap that is already stored is not changed, but saving it again is refused.

## Phase 6.5: container build and graceful shutdown
No migration.
**Fixed**
- Shutdown closed the database without waiting for running work, and a signal during startup was not handled (as PID 1 it would be ignored). The image's `npx` wrapper kept the shutdown from running at all.
- The image installed `tsx` outside the lockfile, which also pulled the development dependencies back in.
**Added**
- `packages/bot/src/lifecycle.ts`: bounded stop, drain and release; workers' `stop()` now resolves when the running pass has finished; a stopping scheduler leaves unstarted servers due.
- `docker-compose.yml`, `scripts/container-check.sh`, CI job `container`, `docs/CONTAINER.md`, tests.
**Changed**
- `Dockerfile`: Node 22.24.0, `scripts/` included, `node` is PID 1. `tsx` is a production dependency of `@aon/bot` (no version changes in the lockfile).

## Phase 6.2 closure: Application Engine clock, documentation, deployment checklist
No migration. No change to the Dockerfile or the package files.
**Fixed**
- The Application Engine used the application server's clock for stored timestamps and for time-based decisions whenever no test injected one (`nowOf` in `packages/sync/src/applications.ts`; the review button in `packages/bot/src/applications.ts`), because `dbNow(db, injected)` returns any value it is given. It now uses the database clock; `deps.now` still overrides it in tests. Affected: the 2-minute settle window before a second review channel is created, which applications expire, whether a Reject / Approve click finds the request expired, `channel_next_attempt_at`, `completed_at`, the scheduled channel checks. Measured before the fix: an instance whose clock was 130 s ahead created a second review channel for an intent that was seconds old.
**Added**
- `packages/sync/test/application-clock.test.ts` and `packages/bot/test/application-clock.test.ts` (real PostgreSQL required; `Date` moved with fake timers, PostgreSQL's `now()` untouched), including static guards against reading the application clock in the two engine files.
- `docs/DEPLOYMENT.md`: checklist and environment variables (not verified against production services).
**Documentation**
- `docs/CONCURRENCY.md`: Phase 5 / 6.1 statements that the panel guard is in memory marked historical; lease lengths corrected (review channel 5 min, DM 2 min, completion 10 min); new closure section with guarantee levels, the single-interaction-instance constraint (`pending` and `cooldowns` are per process), and the application-clock uses that remain. `README.md`, `PROJECT_STATUS.md`, `docs/MIGRATION_0024.md`: stale or over-confident statements corrected (Supabase compatibility is unverified; nothing recorded about deployment).
**Not changed (deliberately)**: migrations, the Dockerfile and package files (packaging issues are documented as a separate task), `ADMIN_UNFENCED`, panel-claim renewal, interaction state in memory.

## Phase 6.2: ownership of sync jobs, panel publishing and outbox across instances; database clock; migration lock
**Migrations 0025 and 0026 (additive, forward-only; docs/MIGRATION_0025_0026.md).** Stop all Phase 6.1 instances before starting 6.2 (6.1's startup fails every running sync job).
**Added**
- **Sync job ownership**: lease + heartbeat + fence on `sync_jobs`; every worker write is conditional on still owning the job; recovery by lease expiry (scheduler tick and new runs), not at startup.
- **Panel publish guard in PostgreSQL** (`panel_publish_claims`): lease + fence + intent, nonce, adoption of a message created before a crash; replaces the in-process `Set`.
- **Outbox fencing** (`verification_log_events.fence`): result writes and releases are conditional on the claim's fence.
- **Ambassador streak ordering**: a run counts once, only if it is a recorded succeeded scheduled run of that server, and never if older than the last counted run.
- **Migration lock** (transaction-level advisory lock + ledger re-check), `AON_MIGRATIONS=auto|check|off`, `npm run migrate`, and a secret-free startup line naming the DB connection kind.
- `dbNow()`: PostgreSQL time for every lease/claim/schedule (embassy, template, outbox, grants, panel, and the claims of the Application Engine); tests inject `now`. *(Correction: the Application Engine's own stored timestamps and decisions still used the application clock until the closure entry above.)*
**Fixed**
- A worker that finished after an administrator's cancel (or after its job was recovered) overwrote the job's state with `succeeded`; it can no longer write.
- A new instance's startup failed the healthy running jobs of other instances (`recoverStaleJobs`, removed).
- A stale outbox worker could clear the lease of the worker that re-claimed an event.
- Docker healthcheck port now follows `SERVER_PORT` then `PORT` like the application.
- Test suite: removed a dependency on a fixed calendar date (38 sync tests started failing on 2026-12-13); the embassy tests now start from the real time of the run.
- Panel adoption is stricter (same author, same channel, same embed incl. colour/thumbnail, same button; several matches: newest adopted, others reported, none deleted). Discord failures are classified: 4xx except 408/429 = nothing created; 429 = `rate_limited` (HTTP 429 with the wait in the dashboard API); 408 / 5xx / network = ambiguous (intent kept).
- A sync worker re-proves ownership before every member (a frozen worker that wakes up touches at most the member it was in).
- `AON_INTERACTIONS=on|off`, `DATABASE_STATEMENT_TIMEOUT_MS`, `npm run verify:gateway`.
**Not changed / not settled**: gateway interaction delivery across instances (unverified, documented, `npm run verify:gateway`); shared game-API budget, permanent Auto-Sync (6.3); guild-isolation review (6.4); Docker build and production hardening (6.5).

## Phase 6.1: Application Engine across instances (claims, fencing, recovery, manual notice retry)
**Migration 0024 (additive, forward-only; see docs/MIGRATION_0024.md).** Apply it from ONE instance before starting the others; there is no migration lock between instances.
**Added**
- Review-channel, DM and completion work is **claimed atomically** (`FOR UPDATE SKIP LOCKED`) with a lease (5 / 2 / 10 minutes, database clock) and a per-row **fence** that grows with every claim. Every worker write carries its fence; a stale worker changes nothing. The fence is a required argument; `ADMIN_UNFENCED` is used only by the orphan sweep and is refused while a worker holds a live lease.
- **Intent records** before Discord calls (`channel_creating_since`, `notice_sending_since`). Channel creation adopts a channel found by its marker, waits 2 minutes after an *ambiguous* failure, withdraws the intent only after a definitive rejection by the attempt that recorded it, and reports (never deletes) a second channel with the same marker.
- A DM whose send was interrupted is **never resent automatically**: it becomes `failed / interrupted_unconfirmed`. New audited **manual retry**: `POST /api/guilds/:guildId/applications/:applicationId/retry-notice` (`{acknowledgeDuplicate: true}` required; idempotent; `write: true` authority scoped to that server) and a dashboard button with a duplicate warning (Arabic / English). The original history stays (`application_events` is append-only).
- Tests: competing claimers, lease expiry and takeover, stale fences, crash and in-flight scenarios, manual retry concurrency, per-server isolation, a source audit of fenced writes, and the upgrade from the exact 0023 schema.
**Fixed**
- The bot's role-assignment filter silently skipped roles with Administrator / Manage Server / Manage Roles although the dashboard and API already allowed mapping them (approved policy: only `@everyone`, integration roles and roles at or above the bot are excluded). Removed; regression-tested. Dead `dangerous_permissions` branches, the unused `isDangerousRole` and their strings were removed from the dashboard code. Phase 5 template permission validation is unrelated and unchanged.
- A DM delivered by Discord whose result could not be written to the database could be sent again; it is now left as an interrupted (unconfirmed) send.
- A rate-limited server kept its other claimed rows leased for the lease duration; they are now returned immediately (fenced release).
- Four web tests that still asserted the old sensitive-role restriction were rewritten to the approved policy; an intermittent `phase2-ui` failure was a test race (it acted on the page while the post-save re-render was still replacing it) and now waits for the re-rendered row; it failed 6 of 6 runs under CPU load before and passes 8 of 8 after.
**Not changed / not verified:** the panel publish guard, the scheduler, Auto-Sync, the other workers, Docker and startup/migration coordination (later Phase 6 stages). Not tested: several OS processes, Docker, real Discord, the live game API.

## Phase 5: embassy ticket (manual approval), embassy lifecycle, server template engine
**Migration 0023 (additive, forward-only; see docs/MIGRATION_0023.md).** Apply it fresh.
**Embassy ticket**
- `/embassy` is removed from the command list. Members open an **embassy ticket** with the button of a dashboard-published **embassy panel** (`em:open`, same publisher / interaction pattern as the verification panel). The old Phase 4 Apply button is answered with a pointer and acts on nothing.
- Identity (proven global link), game profile (country DERIVED), government office (President / Vice President / Minister of Foreign Affairs), own-country refusal; any unreadable answer decides nothing.
- **Always manual:** a numbered private review channel with Approve / Reject; nothing is granted or created before a reviewer decides. `embassy_approval_required` is ignored (shown as always on; the API refuses to switch it off) and the database refuses new automatic (`system`) embassy approvals / authorizations. The review message wording is configurable in the dashboard (placeholders); verified facts are always shown.
**Embassy resources:** registered embassy = used as is, a missing resource / inconsistent registry is flagged "needs attention", never silently repaired. New country: role `Ambassador | <Country>` and a private channel `<flag>│<country>-embassy` in the configured Embassies category, visible only to the country's embassy role and the server country's Foreign Minister / President / Vice President roles. Same-named existing resources are conflicts (never adopted); unknown country flag, unmapped government roles, missing general role / category are reported, nothing is created.
**Lifecycle:** each successful scheduled synchronization run is one eligibility check (the configured sync schedule; no embassy timers). Two consecutive negative runs revoke; unknown never counts and breaks a streak. Revocation is database first, then removes the general / country roles (shared ones stay), the member's channel overwrite, restores the Unverified role per the existing rules, DMs the member. Deactivation removes nothing (revoke-existing is explicit). Missing resources are detected (definite only) and recovered by an explicit admin action.
**Dashboard:** category setting, ticket panel, review-message editor, authorization history (paging, revoke, retry clean-up), health / origin badges, Recover, deactivate-with-choice; Server templates page; Arabic / English, RTL.
**Server template engine (no templates shipped):** versioned definitions with validation; preview / plan-hash confirmation / resumable execution / rate-limit and partial-failure handling; **creation-only** (conflicts instead of reuse, no delete or edit in the gateway); Country / Party / Unit kinds, all "not configured" until the owner supplies definitions (docs/SERVER_TEMPLATES.md).
**Multi-process safety (docs/CONCURRENCY.md):** database leases with fencing tokens for embassy provisioning, template runs, lifecycle checks, grants and revocation clean-up; durable intent records; evidence-based crash recovery; the unsafe startup "recovery" of running template runs is removed.
**Tests:** core 198, client 74, db 252, sync 367 (+1 real-PostgreSQL-only test, passing when `TEST_DATABASE_URL` is set), bot 196, web 477, all on PGlite; typecheck clean. Also run on a local PostgreSQL 16: embassy ticket + lifecycle (59), multi-process + templates (34), strict-membership incl. the real-PG test (12), db migrate + embassies (15), web phase 5 API (25). Mocked Discord and game API only; no real Discord, live game API or browser.

## Phase 4: embassy registry and embassy applications
**Migration 0022 (additive, forward-only):** `guilds.embassy_general_role_id`, tables `embassies` and `embassy_authorizations`. Nothing existing changes; a server that registers no embassy behaves as before. Tested by upgrading a database that already held Phase 1/2/3 data.
**Embassy registry (dashboard "Embassies")**
- Register an EXISTING embassy: represented country (picked by name from the game), ambassador role, embassy channel, optional category, active / inactive. Edit, deactivate and remove. One embassy per country and server; a role or channel serves one embassy; the general Ambassador role can never be an embassy role.
- Every write is validated against Discord for this server (role exists, is not managed / @everyone / above the bot; channel is a text channel of this server; category is a category of this server). An unreadable Discord refuses the write (503) and is shown as "could not check", never as "missing". Deleted resources are reported live. An embassy can only be activated when everything it needs exists. An embassy with live ambassadors cannot swap role or channel or be removed (deactivate it instead).
- A country server only; an embassy cannot represent the server's own country.
- Creating a new role and channel automatically is NOT included (see docs/EMBASSIES.md for what is needed to do it safely).
**Applying (`/embassy`)**
- Uses the existing global identity (a company-verified link only; forced / self-claimed links do not qualify). Eligibility comes only from the game: profile (country) + that country's government roster. President, Vice President and Minister of Foreign Affairs qualify; other ministers, Congress and anything uncertain (API error, missing country, profile and roster disagreeing, unknown office) do not. The country is derived, never chosen.
- Checked at start (`/embassy`), at submit (button), when a reviewer approves, and immediately before access is granted.
- Approval OFF: authorized at once (recorded in the database first), roles and channel access granted idempotently. Approval ON: an `embassy` application on the shared engine (same review channel, buttons, reviewer rules, expiry, duplicate and race protection as citizenship). Approval needs live game access; the dashboard refuses an embassy approval it cannot verify.
- Granting: general Ambassador role + the country role + one user overwrite on the embassy channel. Idempotent; the authorization is `active` only when all of it succeeded; failures are stored, retried with back-off by the worker and can be retried from the dashboard.
- The Applications page now shows citizenship or embassy requests and has the embassy approval switch.
**Phase 3 correction: Treasurer and Council** are invisible to every country-server consumer: `listRoleMappings` no longer returns the retired kinds, so the dashboard, APIs and sync can neither show nor act on a leftover row (the row and its Discord role are untouched). Party servers are unchanged.
**Tests:** +21 sync, +10 web API, +6 web UI, +7 bot, +7 db. Typecheck clean; all suites pass on PostgreSQL 16 (core 168, client 74, sync 296, bot 196, db 251, web 453). Mocked Discord and game only.

## Phase 3: dashboard and role-management cleanup
**No database migration.** Nothing was added to or removed from the schema; existing mappings and rank names are read as they are.
**Party roles (country servers)**
- Unchanged and now covered by tests: one membership role per party (a member gets only the role of their current party, switching removes the old one, leaving removes it) plus the ONE shared Party President role. A leader holds both; losing leadership removes only Party President.
- Party Treasurer and Party Council are removed from country servers (`RETIRED_COUNTRY_KINDS`): not offered in the dashboard, refused by the identity-roles and mappings APIs, and never evaluated by the sync. A leftover row is inert: roles are not granted, not removed, not touched. They remain a party-server feature (`party_role`).
**Game Value removed**
- Role mapping no longer has a Game Value field or column. Party roles are chosen from a list (Treasurer, Council, Officer; the API validates it, `partyRoleValues`), party / unit mappings use the named picker, and `government_role` is offered only when the game reported an office no dedicated role covers (chosen from those observed codes). Existing mappings keep working; the table shows what each applies to inside the first column.
- The raw-ID fallback of the pickers is hidden in the Country Roles and role-mapping forms.
**Military ranks**
- One localized name column. Untouched ranks show the default in the dashboard language; a name the administrator types is stored for both languages and shown exactly as written everywhere (dashboard and profile card, `rankDisplayName`). Per-row button restores the default. Older data with a single customised language is kept and shown. `GET /ranks` now also returns the default names.
- Fixed: switching language no longer overwrites an untouched default name with the previous language's text.
**Dashboard**
- Sidebar: the navigation scrolls inside its own box and the account block no longer overlaps it (Sync, Audit log and Diagnostics stay reachable). Cause: `.nav` could shrink below its content and spill under a sticky footer.
- Server rail: built once per server list instead of on every navigation; an icon that fails to load is retried once before falling back to initials.
- `pm_global_link` is translated (EN/AR); status and kind labels fall back to readable text, never a raw key.
- Party / unit / proxy forms and the mapping form share one aligned layout (input directly under its label, button level with the inputs, no height shifts when an item is selected).
**Tests:** +8 core, +8 sync (party roles rewritten), +6 web UI, +1 web API; updated tests that assumed country-level Treasurer/Council. Typecheck clean in all packages; all suites pass on PostgreSQL 16 (db 244, sync 275, bot 189, web 438, core 168, client 74).

## Phase 2: citizenship approval
Migration **0021** (additive; `0020` is unchanged from Phase 1). **Default OFF: with the setting off, verification behaves exactly as before.**
**Added**
- Per-server setting *Require administrator approval for citizenship verification* (dashboard: Community > Citizenship requests), with expiry days and an optional review-channel category.
- With it ON: verification records the global identity but creates no server link and no roles; a `citizenship-NNNN` application opens, the member is told, and a private review channel (applicant, administrator roles, trusted roles, bot) carries the review message with Approve / Reject buttons. Without Manage Channels the request is decided from the dashboard.
- Decisions from the buttons or the dashboard share one rule set (`reviewApplication`): Manage Server / Administrator or trusted role, never the applicant, one winner, same server only, approval refused if the applicant's game-account link changed. Completion (server link, role sync, Unverified role, log event) is separate and retried, so a crash cannot leave an approved member without roles. The review channel is deleted and the applicant gets a DM (closed DMs are recorded).
- discord.js `ReviewGateway` adapter (refuses to delete any channel without the application marker), `startApplicationWorker`, English and Arabic messages, dashboard page and API (`/applications`, `/applications/settings`, `/categories`, decision / retry / reopen).
- Waiting-for-approval notes in `/link status`, `/sync me` and `/profile`.
**Changed**
- Bot invite permissions: Manage Roles + Manage Channels + View Channels + Send Messages + Embed Links + Read Message History (`268520464`).
- `ensureGuildLink` / `completeVerification` return `approval_required` / `approvalRequired` when the server requires approval and the member has no link there.
**Tests:** +8 db (gate), +16 sync, +17 bot flows, +16 bot adapter / rendering, +20 web API, +6 web UI (EN/AR). Updated: migration lists (0021), sidebar item count (14), invite value. Full suites pass on real PostgreSQL 16 (core 162, aon-client 74, db 244, sync 278, bot 189, web 430). No real Discord, no live game API, no real browser.

## Phase 1: application engine and identity audit (no visible change)
Migration **0020** (additive). No existing behaviour changes: both approval switches default to OFF and nothing calls the engine yet.
**Added**
- Shared application / approval engine for citizenship and (later) embassy requests: `applications`, `application_counters`, `application_events`; atomic per-server per-type numbering (`citizenship-0001`); one open application per member / type / subject; final, race-safe decisions with reviewer, time and reason; expiry; cancellation; reopening as a new linked application; DM notice bookkeeping; completion tracking for crash recovery.
- Per-server settings `citizenship_approval_required`, `embassy_approval_required` (default false), `application_expiry_days` (7), `application_review_category_id`, with audited getters and setters.
- `ReviewGateway` port and a reconciler: creates / adopts / deletes review channels, repairs hand-deleted channels and messages, honours back-off and Discord rate limits, delivers DMs, re-runs idempotent completions, sweeps orphan channels.
- Pure rules in core: state machine, channel names, expiry, reviewer authorization (`canReview`), channel marker, button ids.
- `getProvenGlobalLinkForUser`: the only identity helper authority across servers may use.
- Docs: `docs/APPLICATIONS.md`, `docs/IDENTITY_AUDIT.md`.
**Tests:** +15 core, +37 db, +6 identity invariants, +24 sync. Existing migration-list tests updated for 0020. Full suites pass on real PostgreSQL 16 (core 162, aon-client 74, db 236, sync 262, bot 156, web 404). No real Discord and no live game API involved.
**Unchanged:** verification, linking, sync, dashboard, bot commands.

## M5c internal dashboard redesign (frontend only)
No migration, no API or backend change.
- **Shell:** server rail (real Discord icons, initials fallback), server header with blurred icon banner and access level, collapsible nav groups, solid violet current-page pill, user pill with sign-out at the bottom of the sidebar, minimal topbar (breadcrumb + language). Phones keep the drawer.
- **Visual language:** near-black neutral surfaces, violet brand, Poppins for Latin text with IBM Plex Sans Arabic for Arabic, large bold page titles with a hairline, icon section titles, restrained dot-grid + glow atmosphere.
- **Overview rebuilt:** four stat tiles with a colour baseline (green / amber / violet / blue by meaning, real values only, count-up), warnings with an *Open* shortcut to the page that fixes them, recent activity, six management shortcuts.
- **Layout and content:** Verification and Synchronization use a multi-column layout for their small cards; empty sync reports are one line instead of three headings + "None"; the review queue has a warm accent and alert icon; ~20 long descriptions shortened in Arabic and English (meaning unchanged); table words no longer break mid-word.
- **Tests:** new M5c cases in `redesign-ui.test.ts`; `m4-ui`, `m5c-ui`, `ui` updated for the new markup / wording.

## Redesign v2 — complete dashboard + landing redesign (frontend only)
No migration, no API change, no backend behaviour change. The only server-side edit is two entries in the static MIME map (`.woff2`, `.txt`) so the self-hosted fonts and their licence are served correctly.
**Added**
- New design system (`app.css` rewritten): tokens, components, shell, page patterns, landing, responsive, scrollbar. One dark theme, logical properties only (Arabic RTL and English LTR from the same rules), no inline styles, no remote assets.
- Self-hosted **IBM Plex Sans Arabic** (Arabic + Latin, 4 weights, OFL licence included) and **GSAP 3.15.1 + ScrollTrigger** (`public/vendor`, no-charge standard licence).
- `motion.js`: optional GSAP layer (page entrance, dialog / toast / menu entrances, landing scroll reveal). Absent GSAP or `prefers-reduced-motion` ⇒ no animation, nothing breaks; transform + opacity only; no inline styles left behind.
- Data presentation helpers in `common.js`: unified `fmtDate`, `fmtRel`, `fmtCompact`, `timeNode`, `numNode`, copyable technical-ID chips (`idChip`), automatic table labelling for the phone card layout.
- Topbar breadcrumb (server › page) and per-page document title.
**Changed**
- Sidebar, topbar, page heads, stat tiles, cards, tables, forms, switches, dialogs (bottom sheets on phones), toasts, pickers, verification panel editor, landing page.
- Tables become labelled cards below 641 px. Job status / kind show localized labels; game-API counters on Diagnostics are labelled rows; the API data probe is collapsed under Diagnostics; raw IDs appear only as a discreet copy chip (or in full when a name cannot be resolved).
- Landing: asymmetric hero, anchor navigation, scroll reveal; the duplicate "Dashboard" button is hidden when signed in.
**Tests**
- New `test/redesign-ui.test.ts` (11). Updated: `m3-ui` and `ui` (script list now includes the two deferred motion scripts), `m4-ui` (CSS layer markers).
**Unchanged:** backend, database, authentication, Discord / game integration, sync and role logic, M5b / M5c behaviour.

## M5c — party roles, nickname sync, players / diagnostics / review queue, profile card, Arabic review
Migrations **0017** (country-wide Party Treasurer / Council role kinds), **0018** (`guilds.nickname_sync_enabled`, default false), **0019** (`verification_attempts.review_dismissed_at`, `guilds.profile_card_settings`, table `profile_card_messages`). All additive.
**Added**
- Country-wide **Party Treasurer** and **Party Council Member** roles from the player's `party.role` (fallback `roles.party`); the leader gets only the President role; no Officer role.
- **Nickname sync** (opt-in, off by default): exact in-game username, never truncated (> 32 characters skipped and reported), skips members the bot cannot edit, idempotent, unlink leaves the nickname; sync results report `nicknames` per kind.
- **Players**: search by name / game id / Discord id; per-player explanation (read-only dry run of the real sync code) and per-player re-sync. **Diagnostics**: last sync, role problems (deleted / unmanageable), bot permissions, nickname outcomes. **Admin review queue** (pending approvals and locked verification attempts; approve through the existing force-link safeguards, dismiss).
- **Profile card** customisation (hidden sections, accent colour, footer) and admin-written player messages; new "Profile card" dashboard tab.
**Changed**
- Profile card shows the party role with a label (Treasurer / Council member / Officer) and a label for the Foreign Affairs minister.
- Arabic: Latin digits in the verification ticket, Discord-role terminology, translated job status, card labels aligned with the bot; regression test added.
- Sync: `member-sync` can run explain-only (`dryRun`), the gateway gained `setNickname`, member reads carry the nickname and the bot's edit access.
**Verified against the live API:** party member roles, government role codes (incl. `ministerForeignAffairs`), profile `party.role`.
**Not included (owner decision):** staff-visible ticket threads, linking on member join.
**Unchanged:** M5b build classification, existing role mappings and sync behaviour, Unit Owner (country-specific), government roles.

## M5b — skill-point War / Economy / Hybrid classification
**Changed**
- `@aon/core` `classifyBuild` now classifies from skill POINTS: war / economic points from the wiki cost schedule (1,1,2,3,4,5,6,8,9,10 per level) against the budget `4 × (level − 1)`, 70 % inclusive, integer arithmetic only. Groups: economic = energy, companies, entrepreneurship, production, management; war = health, hunger, attack, criticalChance, criticalDamages, armor, precision, dodge, lootChance; `stamina` counts for neither. Result: `war` | `eco` | `hybrid` | `insufficient` (with a machine-readable `reason`). The old level-progress formula and the `unclassified` class are removed.
- Sync build block (`member-sync.ts`) passes `skills`, `level` and `prestige`; unchanged safety: only a definite class changes roles, one role granted and the other two removed, nothing on doubt, nothing when the class's role is not configured. Skipped reasons are `build_insufficient:<reason>`.
- `@aon/client` `PlayerProfile` gains `level` and `prestige` (JSON numbers only, else `null`).
- `/profile` card: class plus war / eco share of the budget (whole percent). Dashboard "How is the build decided?" texts (AR + EN) describe the new rule.
**Added**
- `scripts/preview-builds.mts`: read-only operator preview of the classification for real usernames (no database, no Discord).
- `docs/M5B_BUILD_CLASSIFICATION.md`.
**Prestige:** not supported by owner decision (2026-11-28): `prestige > 0`, missing or invalid ⇒ `insufficient`, roles untouched.
**Tests:** core 30 new (file replaced), sync 22 new, client +3, bot 2 replace 2. Replaced assertions of the removed formula: `core/test/builds.test.ts`, `bot/test/profile-card.test.ts` (block "skill-based build on the card").
**Unchanged:** database (no migration), role mappings, every other role family, M5c, `minister_foreign`, `government_role`.

## M4 — dashboard redesign and scrollbar
**Added**
- Custom scrollbar: thin, dark, themed (standard `scrollbar-width` / `scrollbar-color`), hover colour on inner scrollers, `scrollbar-gutter: stable`, WebKit fallback where needed, forced-colours reset; shared by dashboard and landing page.
- Page head with server eyebrow, gradient icon tile and divider on every dashboard page; the eyebrow is refreshed when server names arrive.
- Toggle-switch styling for existing checkboxes, custom select chevron (mirrored in RTL), sticky table headers, row hover / zebra, stat-card icon tiles, active-nav edge indicator, username chip, styled diagnostics code blocks.
- Tests: `test/m4-ui.test.ts` (stylesheet, scrollbar, CSP-safe styling, RTL rules, "every used class is styled"), `test/m4-pages.test.ts` (page head in AR / EN, language switch, malformed-history guard).
- `docs/M4_DASHBOARD_REDESIGN.md`.

**Changed**
- `app.css`: additive M4 layer (sections 8–15); refined paddings / sizes for tablet and phone; phone top bar no longer wraps or clips.
- `common.js` `el()`: `style` declarations are applied through the CSSOM instead of a `style` attribute.
- Three older assertions (`panel-ui`, `phase2-ui`) read the CSSOM value instead of the `style` attribute.

**Fixed**
- Role colour dots and the panel embed-preview colour were blocked by the production CSP (`style-src 'self'`) and never rendered; invisible to jsdom, caught in a real browser.
- Verification history: a malformed 200 response raised an unhandled rejection and left the status stuck; it now shows the localised error (this also removes the 4 unhandled rejections the M3 baseline suite reported).
- Classes used by the scripts without any rule (`probe-pre`, `probe-part`, `role-chip`, `rp-search`, `picker-value`) are now styled.

**Unchanged:** database (no migration), API, translations, M5b / M5c, `minister_foreign`, `government_role`.

## M3 — names instead of IDs; searchable verification history
**Added**
- Migration `0016` (additive): `verification_log_events.discord_username / discord_display_name / search_key` (length CHECKs), SQL function `aon_search_norm`, trigger `verification_log_search_key_bi`, indexes `verification_log_history_idx`, `_member_idx`, `_player_idx`.
- `@aon/core`: `normalizeSearch`, `parseSearchQuery`, `escapeLike`, `buildSearchKey`, `auditTargetKind`, `shortId`.
- `@aon/db`: `searchVerificationHistory` (keyset pagination, filters, whitelist payload), `getVerificationHistoryEvent`, `playerNamesForGuild`, `discordUsersKnownToGuild`; `enqueueVerificationEvent` records Discord names.
- `@aon/web`: `GET /api/guilds/:g/names`, `GET /api/guilds/:g/verification/history[/:eventId]`, quiet `userInfo` Discord lookup, `targetKind` on audit rows; verification history card; localised audit action labels.
- Bot: Discord username / display name of the caller are captured from the interaction and stored with verification events.
- `docs/M3_NAMES_AND_HISTORY.md`.

**Changed**
- Raw ids replaced by names on Players, Role mappings, Sync errors, Audit, Overview, Verification, Proxy countries, the staff log embed and 7 bot messages (AR + EN); unresolvable names show a localised fallback plus the id.
- Entity pickers use the shared Arabic-aware normaliser.

**Unchanged on purpose**: `minister_foreign`, `government_role`, M5b specification, all M1–M2b behaviour.

## M2b — verification log channel + durable outbox; shared sync-result embeds; general Ministers role; Dashboard Discord reliability fix
**Added**
- Migration `0014` (additive): `guilds.verification_log_enabled / verification_log_channel_id` (CHECKs: enabled needs a channel, id format), table `verification_log_events` (event history AND outbox: status, attempts, `next_attempt_at`, lease, last error, message id; no code / hash column; unique `(guild, attempt, kind)` for idempotency). Existing servers: log disabled, behaviour unchanged.
- `@aon/db`: `setVerificationLog` (guild lock; channel must differ from the ticket panel channel, both directions via `PanelChannelIsLogChannelError`), outbox repository (`enqueueVerificationEvent`, `claimDueVerificationEvents` with lease + per-server cap, `markEvent*`, `requeueFailedEvents`, `getOutboxSummary`, `pruneVerificationEvents`), `GlobalLink.verifiedInGuild`.
- `@aon/sync` `verification-log.ts`: `recordVerificationEvent` (never throws), `deliverDueVerificationEvents` (backoff 30 s ... 6 h, 7 attempts, permanent vs transient classification reusing `classifyDiscordError`, rate limit delays only that server), `sendVerificationLogTest`.
- Bot: events `verified` / `activated` / `locked` recorded from the real ticket flow (Discord nonce for duplicate suppression); discord.js sink with channel-ownership and permission checks; in-process worker (15 s + wake-up) with 90-day retention; AR / EN log embeds; `onVerificationEvent` hook.
- Dashboard *Verification*: **Verification log** card (toggle, channel picker, delivery status, test message that reports the exact missing permission); API `GET|PUT /api/guilds/:g/verification/log`, `POST .../log/test` (5 per minute per server).
- Shared sync-result embeds (`bot/src/sync-embed.ts`, `embed-kit.ts`): `/sync all`, `/sync me`, the link-confirmation note and both verification success replies now send an embed (status, totals, updated / unchanged / partial / failed / skipped / not processed, roles added / removed, blocked members, error and reason breakdowns, RTL-anchored Arabic, Discord limits enforced). `sendWithEmbedFallback` re-sends the ORIGINAL plain sentence if the embed is invalid or refused. Public / ephemeral behaviour unchanged.
- Migration `0015` (additive): role kind `ministers` (one per server); `@aon/core` `MINISTERIAL_OFFICES`, `isMinisterialOffice`, `MINISTRY_KIND_OFFICE`. A player holding at least one ministerial office gets `Ministers` in addition to the ministry role; leaving one ministry keeps it, leaving the last removes it; unreadable / incomplete / empty rosters and unrecognised offices never remove anything; the same Discord role cannot be both `Ministers` and a ministry role. Roster mapper knows `ministerForeignAffairs`; profile mapper also reads `roles.offices` when top-level `offices` is absent. Dashboard: AR / EN labels, `Ministers` in the country group.
- Docs: `docs/INVESTIGATIONS_M2b.md` (Dashboard errors, scalability, Ministers, M5b / Prestige), `docs/VERIFICATION.md`, `docs/ROADMAP.md` (status, section 10).
**Changed**
- Dashboard reliability (`web/src/discord.ts`, `app.ts`): single in-flight request per route / session, one bounded retry (429 / 5xx / timeout / network), last-known-good fallback only on transient failure (bot reads < 5 min, user guild list < 2 min), 3 s fresh cache, `botTopRolePosition` reuses the roles read, every failure classified + logged (no token) + returned as `reason` in the 503 body; reason-specific AR / EN messages.
- `minister_foreign` no longer requires an administrator-typed game value (default code `ministerForeignAffairs`; its absence is used for removal only after the roster has shown that code); the dashboard no longer insists on a value for it.
- `/sync` and verification replies carry an embed; four existing assertions were updated from `reply.content` to `reply.fallback` (the original sentence) plus an embed check: `bot/test/handlers.test.ts` (3), `bot/test/verification.test.ts` (1). `web/test/ui.test.ts` expectations updated for the `ministers` kind and the Foreign Affairs value; `db/test/migrate.test.ts` migration lists extended.
**Not changed / not started:** M3, M4, M5b (specification preserved), M5c; no hosting or infrastructure change. **Nothing was verified against live Discord, the live game API, a real browser or production.**

## M2a — optional "Unverified" role removal after a successful verification
**Added**
- Migration `0013` (additive): `guilds.unverified_role_enabled boolean NOT NULL DEFAULT false`, `guilds.unverified_role_id text`, CHECKs (enabled needs a role; id format). Existing servers: disabled, behaviour unchanged.
- `@aon/db`: `setUnverifiedRole` (under the guild lock), `roleIsManagedByBot`; `GuildConfig.unverifiedRoleEnabled / unverifiedRoleId`. Once enabled, the role is reserved: `addRoleMapping`, `setProxyCountry`, `setIdentityRole`, `setEntityMemberRole`, `setBuildRoles` and `saveLadder` refuse it (`ROLE_CONFLICT`); enabling a role that is already managed is refused.
- `@aon/sync`: `removeUnverifiedRole` (reuses `classifyDiscordError`): removes only the configured role, only when the role synchronisation completed, only if the member holds it and the bot can remove it; never a role the bot manages; one retry for rate limits / transient errors; never throws; audited (`verification.unverified_removed`, `_removal_skipped`, `_removal_failed`; settings change: `verification.unverified_role.set`).
- Bot: `verification.ts` runs it after the role synchronisation at both success points (new verification, existing global link activated in this server). The reply text is unchanged.
- Dashboard *Verification*: toggle + searchable role picker, warnings, AR / EN; API `PUT /api/guilds/:g/verification/unverified-role` (422 `role_invalid` / `role_required` / `role_not_removable`, 409 `role_conflict`, 503 when Discord is unavailable); `GET .../verification` includes the setting.
- Docs: `docs/VERIFICATION.md` section; `docs/ROADMAP.md` 5.6 / 5.7 (M5a evidence: skill data confirmed, groups, cost schedule, rule, Prestige open point) and section 9 (sync-result embeds placed in M2b).
**Tests:** db (setting, both directions of role exclusivity, migration upgrade, PG16 race), sync `unverified.test.ts` (10), bot `unverified-flow.test.ts` (7, real ticket flow), web API (4) and jsdom (2).
**Unchanged:** Delivery A, Delivery B, M1, M1.1 behaviour; no existing test needed changing.

## M1.1 — strict one-party / one-unit membership; read-only API data probe (M5a)
**Changed**
- Sync (`member-sync.ts`): `enforceOneMembershipRole` — if more than one DIFFERENT Discord role of a membership family (party: `party_member` + `country_party_member`; unit: `unit_member` + `country_unit_member`; mappings with a game reference) would qualify at once, none is granted, nothing is removed, `membership_conflict:<family>` is reported. Roles of entities the player is not in stay "not qualifies" and are removed as before.
- Sync: before WRITING a membership role change the profile is re-read once; if party / unit membership differs, the plan is recomputed from the fresh data (`rechecked`); a failed re-read keeps the first read (`profile_recheck` lookup). Runs without a membership change make no extra request.
- Mapping writers (`addRoleMapping`, `setEntityMemberRole`) refuse a second membership role for one party / unit across the generic and country kinds (`ROLE_ENTITY_DUPLICATE`, HTTP 409 `role_entity_duplicate`, AR/EN message); re-saving the identical mapping stays idempotent; dedicated party / unit servers (no game reference) are unchanged. No migration.
**Added**
- `@aon/core`: `MEMBERSHIP_FAMILIES`, `membershipFamilyOf`, `describeShape` (pure shape describer; never copies strings).
- Read-only API data probe (roadmap M5a): `AonClient.playerRaw`, `GET /api/guilds/:g/diagnostics/api-shape` (own linked account only, audited), Diagnostics page card with copy-to-clipboard JSON; AR/EN.
**Tests:** new `sync/test/strict-membership.test.ts` (two exhaustive matrices of 144 combinations, swap / leave / foreign / unknown, conflicts, re-check, overlapping syncs on real PG), db duplicate + concurrency tests, web API + jsdom tests, `core/test/shape.test.ts`. Updated: the M1 sync test that mapped one party through both kinds (now asserts the refusal). Fixed a flaky pre-existing test (`reconcile › two simultaneous /sync all`: now deterministic).
**Unchanged:** Delivery A, Delivery B, M1 behaviour, all migrations.

## Roadmap v3 — planning only (no code change)
- Added `docs/ROADMAP.md`: the updated complete roadmap (M1.1, M2a, M2b, M3, M4, M5a, M5b, M5c) with design, affected files, database / API changes, test plans, measurable acceptance criteria and open questions for the three new requirements: strict one-party / one-unit membership, optional Unverified-role removal after verification, skill-point based War / Economy / Hybrid classification.
- `PROJECT_STATUS.md`: pointer to the roadmap, builds row updated (the old formula is superseded; blocked on missing skill data).
- No source, test or migration file changed; Delivery A, Delivery B and M1 are untouched.

## M1 — role-system corrections: shared citizen role, per-party / per-unit membership roles, server-side country isolation
**Fixed / changed**
- **Shared citizen role.** The own-country citizen role and proxy-country roles (any number) may now be the same Discord role (previously refused in `addRoleMapping`, `setProxyCountry` and by a unique index). Still refused: a proxy role that is a party / unit / president / leader / owner role, a military-rank role, or the citizen role of another specific country. Synchronisation already merged rules that point at one role (qualifies > unknown > not-qualifies); new tests prove grant / removal / nationality changes / unreadable data.
- **Party membership is now ONE ROLE PER PARTY**, **unit membership ONE ROLE PER UNIT** (`country_party_member` / `country_unit_member` rows now carry the party / unit id in `game_ref`). **Party President, Unit Leader and Unit Owner stay one shared role each.** Evaluated independently; a player can hold membership + leader + owner at once. Commander (profile role) and owner (`ownerId`) remain separate.
- **Country isolation enforced on the server.** New `GET /api/guilds/:g/country-entities/:party|unit` (the server's own country only; a browser-supplied `countryId` is refused; units must have `countryId` equal to the server's country). Saving a role re-checks that the party / unit is in the country's list. `POST /mappings` applies the same check to country servers (`party_member|party_leader|unit_member|unit_leader` with a `gameRef`). The setup-time `/entities` lookup and `/game/units` no longer return units of a different country.
- Sync: a membership role is granted only when the player is in THAT party / unit and the country's list proves it belongs to the country; a mapping to an entity that is not in the (complete) country list never grants and is removed; incomplete lists never remove.
**Added**
- Migration `0012` (additive, no row changed or deleted): replaces the indexes `role_mappings_one_per_identity` and `role_mappings_identity_proxy_role_unique` with narrower ones (one row per shared kind; one row per party / unit; identity roles never reuse a role among themselves; proxy roles deliberately not in that index) and a `NOT VALID` check requiring `game_ref` for new membership rows. Legacy "any party / any unit" rows are kept, ignored by sync, flagged in the dashboard and removable.
- `@aon/db`: `setEntityMemberRole`, `removeEntityMemberRole`, `listEntityMemberRoles`. `@aon/core`: `SHARED_IDENTITY_KINDS`, `ENTITY_MEMBER_KINDS`.
- API: `GET /api/guilds/:g/entity-roles`, `PUT|DELETE /api/guilds/:g/entity-roles/:party|unit/:entityId` (`legacy` removes the old general row). `identity-roles` now handles the three shared kinds only (membership kinds answer 422).
- Dashboard *Country roles*: party and unit membership cards (searchable scoped selector with name + logo / initials, role picker, change, remove, legacy notice), shared-roles card reduced to president / leader / owner; Arabic + English; proxy role picker no longer blocks the citizen role.
**Test changes to existing tests** (the model changed on purpose): db `proxy-identity-admin` (shared citizen role replaces the "dedicated proxy role" assertions; membership kinds no longer set through `setIdentityRole`; a rank insert that silently failed because of wrong column names is now real), db `migrate` (migration list), sync `proxy-identity` (party / unit sections rewritten), web `phase2-api` / `phase2-ui` (three shared kinds). New: db migration-upgrade test with legacy rows, entity-role repo + concurrency tests, sync shared-citizen tests, web `entity-roles-api.test.ts`, jsdom tests for the new cards.
**Unchanged:** Delivery A (verification panel), global linking, company-name verification, ticket flow, dedicated party / unit server mappings, trusted administrators.

## Delivery B — proxy countries, country-wide party/unit roles, pickers, trusted bot administrators, concurrency fix
**Added**
- **Proxy countries** (dashboard page *Country roles*): add several, pick each country from the game's list, one dedicated Discord role per country, edit and remove. Synchronisation gives the proxy role to players whose current nationality is a proxy country; they are never given the citizen role; nothing is removed when a lookup fails.
- **Country-wide roles** for country servers: Party Member, Party President, Unit Member, Unit Leader, Unit Owner. A party/unit counts only if it belongs to the server's country (from the country's own lists); nationality is never used for units, so an Egyptian in a foreign unit gets nothing. Separate from the per-party / per-unit roles of party and unit servers.
- **Role picker** (name + real Discord colour, search, keyboard, blocked roles disabled) replacing the native role dropdowns on every page; entity pickers show a unit logo when the API gives an https one, otherwise initials.
- **Trusted bot administrators** (dashboard page *Bot administrators*): chosen roles may manage the bot in the dashboard and slash commands without any Discord permission. They may not change the trusted roles, the server type/country/party/unit, or release the country. All changes audited.
- Migration `0011` (additive): new role kinds, indexes for the new kinds, table `bot_admin_roles`.
**Fixed**
- Mapping writes and server-type changes now take the same guild row lock and re-check the kind against the server type inside the transaction (a concurrent update could previously bypass the type restriction). Proven on PostgreSQL 16.
- Entity picker: switching the country filter now discards in-flight requests.
- A literal "null" no longer appears on the Overview page or in the panel status row (null children were passed to `replaceChildren`).
- The language switch keeps an unsaved role choice (needed because the role picker is not a native control).
**Changed**
- `addRoleMapping` refuses proxy/identity kinds (they use their own replace-semantics functions) and kinds the server type does not allow.
- Slash-command "not allowed" message mentions the trusted bot-administrator role.
**Unchanged:** Delivery A (verification panel), global linking, company-name verification, the ticket flow.

## Delivery A — customizable verification ticket panel, publishable from the dashboard
**Added**
- Panel settings (title, description, colour, footer, thumbnail link, button text/emoji/colour, default-text language), stored per server in `verification_panels` (migration `0010`, additive).
- Dashboard: panel editor with live preview, save, reset, publish / update / post-as-new, status ("published in #channel", "up to date" or "changed since publishing", link to the message). Arabic + English, RTL.
- API: `GET/PUT /api/guilds/:g/verification/panel`, `POST .../panel/publish`.
- `@aon/core` `panel.ts` (validation, defaults, fingerprint), `@aon/db` `panel-repo.ts`, `@aon/sync` `panel.ts` (one publish service), `@aon/bot` `panel-publisher.ts` (discord.js adapter).
**Changed**
- `/admin verify-panel` now runs the same service as the dashboard (edits the existing message instead of posting a duplicate). The bot's `postPanel` hook is replaced by `panelPublisher`; messages `vt_panel`/`vt_open_btn` removed (defaults live in core); new `vt_panel_updated/busy/perms`.
- Verification page: the channel hint no longer tells admins to run a slash command.
**Fixed (found by the new tests)**
- Removing an old panel from a channel that no longer exists is silent instead of an error.
- A failed/malformed panel response can no longer break the rest of the Verification page.
**Unchanged:** global linking, company-name verification, ticket flow and its security checks, every other dashboard page.

# CHANGELOG — Phase 1: global account linking + company-name verification tickets

**Base:** the repository as uploaded after the dashboard hotfix (`AoN-role-bot-main (2).zip`; it has no `.git`, so no commit hash can be stated — please note your current commit when you apply this). **Migration:** `0009_global_links_verification.sql` runs automatically at bot start (forward-only, additive, preserves every existing link; conflicts are unlinked with an audit event, never deleted). No new environment variables. After deploying, re-register slash commands (the bot does this at start) so `/verify` and `/admin verify-panel` appear.

## What it does
* **Global links.** `global_links` (unique per Discord user and per game account, enforced by partial unique indexes) is the identity. Per-server `account_links` rows stay for sync state; a DB trigger forbids an active one that disagrees with the global link. Verify once; in another server the link is created on the member's first explicit use (`/sync me`, `/profile`, `/link-status`, `/verify`, panel button) with no second ownership check.
* **Company-name verification.** Ticket shows a one-time code `AON-XXXXXXXXXX`; the member puts it in the name of one of their own companies; **Check verification** reads `GET /players/{id}/companies?limit=50&offset=N` (paginated) and looks for the code. Only a hash of the code is stored; 30-minute expiry; 10 checks / 20 s apart / 8 tickets per day; owner-only buttons; double-click and cross-member races produce exactly one link (tested). `/link` is now an alias of `/verify`; the name-only claim is removed.
* **Ticket UX (AR/EN):** panel with *Open verification ticket*, name modal, instructions + code, *Check verification*, *New code*, *Close ticket*, clear messages for success / wrong code / expired / locked / API down / unreadable data / already linked.
* **Dashboard:** new **Verification** tab: channel selector (validated against Discord: text channels of this server only), 30-day statistics, linked members by method, recent attempts. `/admin verify-panel` posts the panel into that channel.
* **Admin/operator controls:** server `/admin unlink` is server-level; `/unlink` by the member ends the link everywhere; a proven link cannot be broken by `/force link` (409 `global_conflict`); a real proof replaces an unproven (legacy/staff/forced) link and strips the old claimant's roles; operator recovery `scripts/recover-link.ts` (reason mandatory, audited).
* Design, decisions and limits: `docs/VERIFICATION.md`. Checklist: `PROJECT_STATUS.md`.

## Existing behaviour changed (on purpose)
* A game account can no longer be linked to different Discord users in different servers, and one Discord user can no longer hold different accounts in different servers. Existing conflicting links are resolved by migration 0009 (strongest/oldest kept; the others set to `unlinked` + audit `link.migration_conflict_unlinked`; roles they granted stay until removed by hand).
* Old name-only links stay valid, marked `legacy_unverified`, until the real owner verifies (then they are replaced) .
* `forceLink` returns `displaced` and may refuse with `GLOBAL_CONFLICT`; the member's own `/unlink` is global.
* Five existing tests were rewritten for these rules (db: direct-link independence per guild, relink after unlink, force-link result, migration lists; sync: cross-guild test now uses one member in two servers; bot: the removed name-only `/link` tests replaced by ticket-flow tests; web: nav count 9→10).
* Also fixed: a cooldown map treated a clock moving backwards as "on cooldown".
* Includes the one-file typing fix for `dashboard-resilience.test.ts` from the previous message (already in this file; do not apply that ZIP separately).

## Tests actually run (sandbox)
| Suite | Backend | Result |
|---|---|---|
| `tsc --noEmit` core, client, db, sync, bot, web | – | all exit 0 |
| core (91) · client (66) | pure | all passed |
| db (107) | PGlite | 107 passed |
| db (107) | **real PostgreSQL 16** | 107 passed (incl. concurrency/race tests, migration with conflicting legacy data) |
| sync (81) | PGlite and PostgreSQL 16 | 81 passed on both |
| bot (90, mocked Discord and game API) | PGlite and PostgreSQL 16 | 90 passed on both |
| web API/auth/setup/verification/resilience (115) + UI (72, jsdom) | PGlite | 187 passed |
| web API/auth/setup/verification (102) | PostgreSQL 16 | 102 passed |

**Not run:** real Discord (the discord.js adapters `interactions.ts`/`main.ts` and the panel/modal were never exercised against Discord), the live game API, a real browser, the production host, Docker, your production database.

## Known limitations and unverified assumptions
* **The `/players/{id}/companies` response shape is unverified** (free-form in the OpenAPI file, no sample). Parsing is strict and fails closed; see `docs/VERIFICATION.md`. Run `scripts/probe-api.sh` and send `api-samples/player_companies.json` to confirm.
* Whether companies can be renamed freely in the game (length/characters) is assumed; the code is 14 characters.
* Per-server link on first explicit use, not on join (no privileged intent).
* No interactive admin review queue yet (history + force/unlink + operator script).

## Changed / new files
New: `docs/VERIFICATION.md`, `scripts/recover-link.ts`, `packages/db/migrations/0009_global_links_verification.sql`, `packages/db/src/{global-links-repo,verification-repo}.ts`, `packages/core/src/verification.ts`, `packages/bot/src/{verification,shared}.ts`, tests: `core/test/verification.test.ts`, `aon-client/test/companies.test.ts`, `db/test/verification.test.ts`, `bot/test/verification.test.ts`, `web/test/verification-api.test.ts`.
Modified: `PROJECT_STATUS.md`, `docs/LINKING.md`, `scripts/probe-api.sh`, `core/src/index.ts`, `aon-client/src/{client,mappers}.ts`, `db/src/{guild-repo,index,links-repo}.ts`, `bot/src/{commands,handlers,interactions,main,messages}.ts`, `web/src/{app,discord}.ts`, `web/public/{app,common,i18n}.js`, tests `bot/test/{bot-harness,handlers.test}.ts`, `db/test/{features,migrate,repos}.test.ts`, `sync/test/guild-sync.test.ts`, `web/test/{dashboard-resilience,harness,ui}.test.ts`.

---

# CHANGELOG — Incident fix: `/app` stuck on the loading skeleton (hotfix, front-end only)

**Base:** the uploaded `AoN-role-bot-main.zip` (it contains no `.git` metadata, so the exact commit could not be read from it; the files match Delivery 2 + Delivery 4 with Delivery 3's three front-end files missing). Extract over the project. **No migration, no new environment variable, no backend change, no files deleted.** Restart is not required (static files), but browsers may keep the old scripts for up to 5 minutes (`cache-control: max-age=300`) — hard-refresh once.

## Root cause (confirmed in the repository, not yet confirmed on the live host)
`packages/web/public/common.js`, `landing.html` and `landing.js` were still the **Delivery 2** versions, while `app.js`, `app.css`, `app.html` and `i18n.js` were the **Delivery 4** versions. Delivery 4 requires Delivery 3 ("Prerequisite" in its changelog), and Delivery 3's `common.js` is the file that defines `window.AON.icon` / `paintIcons` and the `aon:lang-before` event. Without it `app.js` runs `icon('server')` → `TypeError: icon is not a function` inside `route()`, which had no error handling, so the three-bar loading skeleton painted by `route()` was never replaced. The landing page keeps working because the Delivery 2 landing files are self-consistent. `/api/session` succeeds first, which is why the user is "logged in" yet sees nothing. The Discord bot is unaffected (separate code path).
Evidence: `Object.keys(window.AON)` after loading the repo's `i18n.js` + `common.js` was `t,el,applyLang,setLang,getLang,toggleTheme,fmtNum,fmtDate` (no `icon`, no `paintIcons`); with the old `common.js` the repo's own tests "renders grouped sidebar navigation with icons…" and "landing page > has the two primary actions…" fail.

## What changed
- `common.js` restored/rewritten to the Delivery 3 contract: inline SVG icons (`createElementNS`, no markup strings; unknown names fall back to a dot), `paintIcons()`, `data-i18n-aria`, `aon:lang-before` / `aon:lang` events around a language switch, **no theme toggle** (single dark theme). `landing.html` / `landing.js` rebuilt for the Delivery 3/4 design using the dictionary keys and CSS that already ship (hero, features, three server types, steps, safety, FAQ, closing call to action; credit "Developed by AbuDujana" static English text). No alliance / ticket / proxy / nickname claims.
- `app.js` hardening (so no future failure can look like "loading forever"): every API call has a 20 s timeout (`timeout` vs `network` distinguished); the session check is time-boxed; `route()` and page rendering catch exceptions; failures show a localized message with a **Retry** button; a malformed guild-list response is treated as an error. 401 still redirects to `/auth/login` — authentication, CSRF and guild isolation are untouched.
- `i18n.js`: `e_network`, `e_timeout`, `e_server`, `retry` in Arabic and English (key parity kept).
- New `packages/web/test/dashboard-resilience.test.ts` (11 tests).

## Tests actually run (sandbox; fake Discord/game, in-memory PGlite database; **no real Postgres, no real browser, no production access**)
- `@aon/web` `tsc --noEmit`: 0 errors.
- `@aon/web` `ui.test.ts`: 72/72. `api.test.ts` + `auth.test.ts` + `setup.test.ts`: 97/97. New `dashboard-resilience.test.ts`: 11/11 (empty account, one server, 503 + Retry recovery, hanging API timeout, hanging session, network error, malformed body, AR/EN error text, script-contract regression).
- Negative check: with the old `common.js` the two tests named above fail.
- The default multi-file `vitest run` crashed the worker in this sandbox ("Worker exited unexpectedly" after 20 tests); the same files pass with `--pool=forks --poolOptions.forks.singleFork=true`. Treated as a sandbox limitation, not investigated.
- **Not run:** other packages (untouched), real PostgreSQL, real Chromium, real Discord OAuth, the live site, Docker.

## Not done / still to verify on the live host
- Production commit, startup command, logs, OAuth redirect URI and environment variables could not be inspected (no access). See the report for the manual checks.
- Phase 2 (regression audit, role-mapping lock, picker stale requests) and Phase 3 have **not** been started; they wait for confirmation that `/app` works in production.

## Changed / new files
Modified: `packages/web/public/common.js`, `landing.html`, `landing.js`, `app.js`, `i18n.js`, `CHANGELOG.md`
New: `packages/web/test/dashboard-resilience.test.ts`

---

# CHANGELOG — Delivery 4: Phase 3 — type-driven setup, searchable selectors, country reservation

**Prerequisite:** Delivery 3 (Phase 2) must already be applied: this ZIP contains full replacements of `app.css`, `app.html`, `app.js`, `i18n.js` and `ui.test.ts`, which build on Delivery 3.
Base used for this delivery: repository `4b5f4da736ba4479de29e61afbe697fcd8059d4b` **plus the complete Delivery 3 ZIP** (GitHub `main` was still `4b5f4da` when this was prepared). Delivery 3 itself was not modified; no Phase 2 and Phase 3 changes are mixed in the changed-files list below.
Extract over the project. **No files are deleted.** One new forward-only migration (`0008`) runs automatically at startup.

## Migration 0008_country_reservation.sql
Creates `country_reservations` (PK `guild_id`, unique `lower(country_id)`), a trigger on `guilds` that maintains it atomically, and back-fills it from existing **country**-type servers (oldest wins; duplicates are left untouched and flagged in the dashboard, nothing is deleted). Idempotent on restart. See `docs/SETUP_AND_RESERVATION.md` for the model, the duplicate-finding query and the unverified API assumptions.

## Complete and verified
- **Server types**: General / Country / Party / Military unit; Alliance not offered, legacy alliance data preserved. One rules table (`@aon/core` `community.ts`) decides role kinds and modules; the API rejects mappings the type does not offer (`kind_not_allowed_for_type`) and the roles page only lists allowed kinds.
- **Type change safety**: refused with the exact list of affected mappings until explicitly confirmed (dialog with acknowledgement tick, focus trap, Escape/Cancel change nothing); on confirmation the mappings are removed in the same DB transaction (locked, audited). Build-role and legacy alliance mappings are never removed. Switched-off modules are reported.
- **Searchable selectors** (`picker.js`, new): accessible combobox (label, listbox, `aria-activedescendant`, live status, arrow/Home/End/Enter/Escape), server-side search and pagination ("Show more"), loading / empty / error+retry / rate-limit / "unrecognised response" states, manual-ID fallback, selected item shown by **name**, raw IDs never listed, stale searches ignored. Country, party (needs a country filter) and unit (country list, or the game's search with 2+ characters).
- **Country reservation**: database-enforced (see migration), atomic with the settings update (a failed claim rolls back the whole save), case-insensitive, country-type only, audited (`country.reserved` / `country.released`), explicit authorized release (`DELETE /api/guilds/:id/country`), saving an empty country is refused, the other server is never identified in any response. The dashboard states that a reservation is not proof of in-game authority and shows the support contact (`abudujana15`) on conflict.
- Quality: design system, RTL/LTR and the language-switch state restore keep working (the restore now follows a restored type change that rebuilds the form); dialogs now trap focus (closes a Phase 2 limitation); `[hidden]` always wins in CSS; Arabic and English strings are in parity (418 keys each).

## Tests actually run
- `tsc --noEmit`: core, db, aon-client, sync, bot, web: 0 errors.
- **Real PostgreSQL 16 (installed in the sandbox)**: `@aon/db` 91/91 (75 existing + 16 new: uniqueness, case-insensitivity, atomic rollback, true concurrent claims, legacy-duplicate migration, authorized release, cascade, type-change protection); `@aon/web` 169/169; `@aon/core` 85/85; `@aon/client` 60/60; `@aon/bot` 84/84; `@aon/sync` 81/81 (one earlier run showed a single failure in "two simultaneous /sync all"; it passed 3 of 3 re-runs and on the unmodified baseline; not reproduced, treated as a flake, not investigated further).
- **PGlite (the default `npm test` backend)**: `@aon/db` 91/91 and `@aon/web` 169/169.
- **Real Chromium against the real app** (real routes and database; fake Discord/game): keyboard selection of a country, save, reservation shown; a second server gets the 409 conflict message and nothing is saved; type change shows the dialog, Escape keeps everything, confirmation removes only the incompatible mapping and releases the reservation; mobile (390 px, Arabic) has no horizontal overflow. Screenshots reviewed; they found the "ID" label, the stray empty bar and the premature "no results" text, all fixed.
- Test infrastructure fix: DB test helpers now close each real-PostgreSQL pool and drop its database after every test (a long run used to exhaust the server's connection limit).

## Unverified API assumptions (isolated, never presented as confirmed)
`GET /countries` shape; `GET /units?search=` response shape; `GET /parties/{id}` and `/units/{id}` name field. Each degrades to "name unavailable" or the manual-ID fallback. No flag/image is shown (no verified field; unit `logoUrl` is null in the only sample and its host would be blocked by the CSP).

## Manual deployment steps
None required: migration 0008 runs at startup. After deploying, run the duplicate query from `docs/SETUP_AND_RESERVATION.md` to see servers that already shared a country; the oldest keeps the reservation, the others see a notice.

## Not done / limitations
- The `unit_owner` kind, a dedicated treasurer/council kind, proxy citizens, ticket verification, nickname sync, rank/player/audit/diagnostics redesign and the profile designer are later phases.
- A *general*-type server may store a country (needed for government roles) without reserving it; only country-type servers reserve. Say if general servers should be blocked from using a reserved country's government roles.
- No owner-only override and no automatic DM/dispute workflow exists (only the documented contact).
- Names shown by the selectors for the unverified sources depend on the real response shape; if it differs the dashboard falls back to manual ID entry.
- Not run: live Discord, the live game API, Docker, Firefox/Safari, screen readers.

## Changed / new files
New: `docs/SETUP_AND_RESERVATION.md`, `packages/core/src/community.ts`, `packages/core/test/community.test.ts`, `packages/db/migrations/0008_country_reservation.sql`, `packages/db/test/reservation.test.ts`, `packages/aon-client/test/entities.test.ts`, `packages/web/public/picker.js`, `packages/web/test/setup.test.ts`
Modified: `packages/core/src/index.ts`, `packages/db/src/guild-repo.ts`, `packages/db/test/helpers.ts`, `packages/db/test/migrate.test.ts`, `packages/aon-client/src/mappers.ts`, `packages/aon-client/src/client.ts`, `packages/web/src/app.ts`, `packages/web/public/app.css`, `app.html`, `app.js`, `i18n.js`, `packages/web/test/harness.ts`, `packages/web/test/ui.test.ts`, `CHANGELOG.md`

---

# CHANGELOG — Delivery 3: Phase 2 — design system, landing page, dashboard shell

Base: repository `Shahbour2000/AoN-role-bot` at commit `4b5f4da` (Delivery 2 applied). Extract over it. **No files deleted, no migration, no new environment variable, no backend change** (front-end only: `packages/web/public/*` + its tests).
Verified before starting: Delivery 2 changes present; Phase 1 (build roles, migration 0007, `/builds` routes, branding) intact; `SERVER_PORT` handling untouched.

## Complete and verified
- **Design system** (`app.css`, rewritten): dark premium theme (navy/near-black, electric blue, violet, cyan accents), tokens, buttons, cards, stat cards, badges, callouts, forms, tables (always scroll inside their container), dialogs, toasts, skeletons. Logical CSS properties only; no inline styles, no remote assets. The light theme and its toggle were **removed** (single dark theme, per the brief). Every existing page inherits the new look through the same class names.
- **Landing page** (`landing.html/js`): hero with logo and glow, "Open dashboard" / "Add to Discord" actions (invite URL from `/api/public` applied to both buttons), features, server types, getting started, safety/permissions, FAQ, closing CTA. It only describes what exists today (no tickets, proxy citizens, nicknames, alliances).
- **App shell** (`app.html`, `app.js`): sidebar with grouped, icon navigation (General / Roles / Community / Operations), server switcher (current server + other installed servers + "all servers"), page header with title and one-line description, top bar, footer. Mobile/tablet (<1024 px): off-canvas drawer with scrim, Escape and navigation close it, `aria-expanded` maintained. Routes (`#/g/<id>/<tab>`), OAuth, API calls and page logic are unchanged.
- **Language switching keeps state** (previously a switch re-rendered the page and discarded unsaved input): the app captures form controls, open `<details>`, focus and scroll before the switch and restores them afterwards; server and tab stay in the URL. A switch never saves anything.
- **Localization**: new `i18n.js` sections (shell, landing, per-page descriptions, job statuses); Arabic and English have identical keys/placeholders (357 each); icons are built with `createElementNS`, so no markup strings. Overview shows translated job statuses (it showed raw `succeeded` before).
- **Credit**: `Developed by AbuDujana` is static English text in both HTML files (survives without JS) and the dictionary value is the same English string in Arabic and English (the Arabic dictionary used to translate it).
- Accessibility: skip link, focus rings, labelled controls, reduced-motion support.
- Concise copy: alliance wording removed from the landing page; hero/feature/page descriptions rewritten short.

## Tests actually run
- `@aon/web` (vitest, jsdom, real backend with in-memory Postgres): **128 passed** (114 before + 14 new: shell nav/switcher/drawer, language-state preservation, landing behaviour, credit, design-system static checks). `tsc --noEmit` on `@aon/web`: 0 errors.
- **Real browser (headless Chromium) screenshots** of landing (AR/EN, 1366 and 390 px), dashboard overview (AR/EN, desktop and mobile), setup (820 px), server list, and the open mobile drawer, against the real `public/` files with a mocked API. They found and I fixed: RTL drawer would not open (CSS specificity), hard-cut hero arc, orphan headline word, orphan feature row, off-centre hero logo, three-row mobile header, English server names truncated at the wrong end in RTL. Document width equalled viewport width in every capture (no horizontal overflow).
- Not run: other packages (not touched), real Discord OAuth, real API, Docker, real PostgreSQL, Safari/Firefox, a screen reader.

## Known limitations / not done in this delivery
- Individual pages (setup, roles, ranks, players, sync, audit, diagnostics) were **restyled through the shared components but not redesigned or reorganised**; only overview got stat cards. Setup still uses raw ID text boxes (next phase: searchable selectors).
- Language-switch restore matches controls by position and only when the page structure is unchanged; transient state not held in form controls (e.g. an in-progress drag) is not restored. An open modal stays in its old language until closed.
- Dialogs have `role="dialog"` but no focus trap yet.
- Screenshots used system fonts of the sandbox; Arabic glyph shaping in your browsers may differ slightly.
- The unused dictionary keys for the old alliance wording and theme toggle remain (harmless).

## Changed files
`packages/web/public/app.css`, `app.html`, `app.js`, `common.js`, `i18n.js`, `landing.html`, `landing.js`, `packages/web/test/ui.test.ts`, `CHANGELOG.md`

---

# CHANGELOG — Delivery 2: audit + alliance/country-name corrections

Base: repository `Shahbour2000/AoN-role-bot` at commit `5d36246`. Extract over it; **no files are deleted**. No migration, no new environment variable, no manual step.
This is a small, verified correction delivery. **The large redesign / verification / proxy / reservation / designer work is NOT in this ZIP and is not started** (see docs/AUDIT.md).

## Complete and verified (by tests listed below)
- **Alliance is no longer offered in setup.** The type selector now lists General / Country / Party / Military unit; the disabled "alliance" module checkbox, the
  "alliance not available yet" notes and the alliance group in the role-mapping selector are gone. A guild that already stores `alliance` shows it only as a
  disabled, localized **Closed** option (`مغلق` / `Closed`). Data and backend code are untouched. This also removes the frontend/backend mismatch (saving failed
  because the API rejects `alliance`).
- **`/profile` never shows a country ID.** It shows the country **name** when it can be resolved and omits the row otherwise (name is escaped and clipped).
  `AonClient.countryName(id)` resolves it from `GET /countries` with a 6 h cache and serves the stale cache on failure.
- Audit document `docs/AUDIT.md` (findings, evidence limits, requirements checklist).

## Not done / limitations (honest)
- **Country flag: not implemented.** `GET /countries` has never been sampled; no verified flag/ISO field exists. The name extractor (`extractCountryNames`) is
  **tolerant and UNVERIFIED** (array or `{countries:[{id,name}]}`); if the real shape differs the country row is simply omitted. Please send one real
  `GET /countries` response.
- **War/Eco/Hybrid is unverified**: the real profile sample in the fixtures has **no `skills` array**, and the skill groups/thresholds are provisional. Behaviour is
  non-destructive (no skills → no change). Needs a real profile containing skills and your approval of the formula.
- The game API was unreachable from the sandbox: nothing was run against the live API, real Discord, a real browser, or Docker.

## Tests actually run (this session)
- `npm run typecheck` (tsc --strict, all packages): 0 errors.
- `@aon/client` (vitest): 53 passed (51 before + 2 new). `@aon/bot`: 84 passed (80 + 4 new). `@aon/web`: 114 passed (includes 1 new + 2 updated UI tests, jsdom).
- `@aon/core` (79 passed) was run before the changes, on unchanged code. `@aon/db` and `@aon/sync` were **not changed and their full run did not finish within the sandbox time limit** → not re-verified in this session.
- Not run: real PostgreSQL, real browser, live API.

## Changed / new files
- `docs/AUDIT.md` (new)
- `packages/aon-client/src/mappers.ts`, `src/client.ts`, `test/mappers.test.ts` — `extractCountryNames`, `countryName()`
- `packages/bot/src/profile-card.ts`, `src/handlers.ts`, `test/profile-card.test.ts`, `test/handlers.test.ts`, `test/bot-harness.ts` — name-only country row
- `packages/web/public/app.js`, `public/i18n.js`, `test/ui.test.ts` — alliance removal, `closed` string

---

# CHANGELOG — Phase 1: Player Build Roles (War / Eco / Hybrid) + new logo

Base: the project as last delivered (commit `1213f3f`). Extract this ZIP over it; **no files are deleted**.
If you changed `packages/bot/src/config.ts` or `packages/bot/src/main.ts` locally (e.g. for `SERVER_PORT`), merge by hand: this ZIP adds
`SERVER_PORT`-first port handling and `0.0.0.0` binding there.

## Complete (implemented and tested)
- **Shared classifier** `packages/core/src/builds.ts`: one pure function used by the bot, the sync engine, `/profile` and the tests. Formula, groups,
  thresholds and boundary rules are documented in the file header. War ≥ 60 and 15 ahead of Eco; Eco mirrors it; Hybrid both ≥ 50 and gap < 15; else
  `unclassified`; missing/invalid skills, zero `maxLevel`, duplicate codes or too few usable skills → `insufficient` (never forced).
- **Three permanent build roles per server** (War / Eco / Hybrid), independent of server type and modules. Stored per server; one Discord role per build;
  a role cannot serve two builds, nor also be a military-rank role or a mapped office role (checked in code **and** by the database).
- **Automatic assignment in the existing sync** (scheduled, manual, `/sync me`): only a definite War/Eco/Hybrid changes roles; the other two build roles are
  removed; unrelated roles are never touched; `unclassified` / `insufficient` data / failed profile requests change **nothing** (documented non-destructive policy);
  a build with no configured Discord role grants nothing and reports why; no change → no Discord call; build roles need only the profile request.
  Replacing a build role in the dashboard queues the old one for cleanup by the next complete sync.
- **Dashboard**: new **Player builds** page (three permanent entries, role picker, "not set" explanation, duplicate validation, hierarchy hint, rules in a collapsible),
  Arabic + English; overview payload reports configured builds. Alliance is no longer selectable as a server type; build rows are hidden from the ordinary mapping list.
- **API** `GET/PUT /api/guilds/:id/builds` (server-side validation against the real Discord roles of that server, sensitive roles refused, CSRF, per-guild authorization).
- **`/profile`** card shows the build (War / Economy / Hybrid + scores) only for a definite result.
- **Hosting**: `SERVER_PORT` is read first, `PORT` is the fallback; the fallback health server binds `0.0.0.0` (the dashboard server already did).
- **Logo**: the new neon-crown logo replaces the preliminary one; every variant (hero, header mark without lettering, favicons, apple-touch, bot avatar) regenerated with
  `python3 scripts/make-brand-assets.py` (source in `packages/web/public/brand/source/`). Upload `brand/bot-avatar-1024.png` to the Discord Developer Portal yourself.

## NOT done yet (later phases — nothing below is claimed as finished)
- The **Nova-inspired redesign** (new landing page, app shell, design system, responsive/RTL polish) and the **concise-copy pass**: started but not completed or tested
  in this phase, so **no redesign files are in this ZIP**; the dashboard keeps its current look. The new Player builds page uses the current styles.
- Everything from the earlier large brief that is still open: type-driven setup with searchable country/party/unit selectors, proxy countries, country reservation,
  ticket-based ownership verification, Discord nickname sync, role-mapping/ranks/players/audit/diagnostics redesign, profile-card designer and per-player messages.
- **No real browser is available here**, so mobile/RTL/overlap behaviour could only be checked with jsdom and static CSS rules, never visually.

## Unverified assumptions (please confirm)
- The `skills` array shape `{ code, level, maxLevel }` on `GET /players/{id}` is **as you described**; I could not call the live API. The War/Eco skill groups are your
  **provisional** candidate mapping (not verified against any game documentation); change `WAR_SKILLS` / `ECO_SKILLS` in `builds.ts` to change them everywhere.
- "Sufficient data" = at least 4 of 8 war skills and 2 of 4 eco skills usable (my rule; documented in the file header).

## Migration
`packages/db/migrations/0007_player_build_roles.sql` — runs automatically at startup (forward-only, checksummed). It only widens the allowed mapping kinds and adds two
partial unique indexes over the new kinds, so existing data cannot violate it. Back up the database before upgrading as usual. No environment variable added.

## Changed / new files
- `packages/core/src/builds.ts` (new), `src/index.ts`, `test/builds.test.ts` (new) — classifier + tests
- `packages/db/migrations/0007_player_build_roles.sql` (new), `src/guild-repo.ts` (build-role functions), `test/builds.test.ts` (new), `test/migrate.test.ts`
- `packages/aon-client/src/mappers.ts`, `test/mappers.test.ts` — `skills` passed through from the profile
- `packages/sync/src/member-sync.ts`, `src/guild-sync.ts`, `test/builds.test.ts` (new) — build evaluation, job details (counts only)
- `packages/web/src/app.ts`, `public/app.js`, `public/i18n.js`, `test/api.test.ts`, `test/ui.test.ts` — API, Player builds page, translations
- `packages/bot/src/profile-card.ts`, `src/config.ts`, `src/main.ts`, `test/profile-card.test.ts`, `test/misc.test.ts` — card field, `SERVER_PORT`
- `packages/web/public/brand/*` (regenerated variants + new source), `scripts/make-brand-assets.py`

## Tests actually run (this session, after a sandbox reset I rebuilt the base from the delivered ZIP and re-ran everything)
`tsc --strict`: 0 errors (the project has no bundler/build step and no separate linter).
In-process PostgreSQL (PGlite): core 79 · client 51 · db 75 · sync 102 · bot 80 · web auth 23 · web API 51 · web UI (jsdom) 39 — all passing (500 tests).
Real PostgreSQL 16.15: db 75 · sync build tests 21 · web API 51 — all passing.
Not run: real Discord, the live game API, a real browser, Docker.
