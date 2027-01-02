# AoN Role Bot — project status

## Phase 6 — multi-instance reliability (in progress: Phases 6.1 and 6.2 are delivered)
**Phase 6.2 — sync job ownership, PostgreSQL panel publish guard, fenced outbox, database clock, migration lock** (migrations 0025, 0026: `docs/MIGRATION_0025_0026.md`; design and evidence: `docs/CONCURRENCY.md`, "Phase 6.2"; changes: `CHANGELOG.md`). Gateway interaction duplication across instances is **unverified** (see the same section).

**Phase 6.2 closure (after an independent audit).** (1) The Application Engine's stored timestamps and time-based decisions now use the database clock (`dbNow`) instead of the application server's clock; tests inject a clock exactly as before. Evidence: real PostgreSQL 16 + fake Discord, with only the application `Date` moved (`sync/test/application-clock.test.ts`, `bot/test/application-clock.test.ts`); skipped on PGlite. (2) Documentation corrected: `docs/CONCURRENCY.md` now separates guaranteed / mitigated / known limitation / unverified, and states that **exactly one instance may answer interactions** (confirmation tokens and cooldowns live in process memory). (3) `docs/DEPLOYMENT.md` added: a checklist and the environment variables; it has **not** been verified against any production service. Unchanged and still open: the Dockerfile has never been built and its packaging problems are a separate task; `ADMIN_UNFENCED` and panel-claim renewal were left as they are; Supabase compatibility, real Discord, the live API and a real browser session are unverified.

**Phase 6.1 — Application Engine claims, fencing, recovery and manual notice retry (delivered before 6.2; its limitations about the panel guard and startup recovery are superseded by 6.2).** Migration 0024 (additive; `docs/MIGRATION_0024.md`).
Phases 6.3 and 6.4 are merged; the production bot runs `619c1cb` (6.4). Phase 6.5 (container build and hardening) is **prepared, not merged or deployed**: see below.

**Phase 6.5: container path and graceful shutdown (prepared).** No migration. Details and limits: `docs/CONTAINER.md`.
- Verified with podman, stand-in base images and a fake Discord: image build, non-root PID 1, healthcheck, 28 migrations on an empty database then none, SIGTERM, Compose run with PostgreSQL, rollback to the `619c1cb` image.
- Tests (PostgreSQL 16): core 198, aon-client 95, db 350, sync 464 (2 skipped), bot 267, web 493; TypeScript clean.
- Not performed: Docker Engine, official base images, the CI `container` job, real Discord, live game API, a real host.

**Phase 6.4 — per-server isolation (merged).** No migration. Behaviour rules: `docs/LINKING.md`, "What travels between servers".
- Closed: unproven links copied between servers; cross-server `/force link replace`; verification tickets usable from another server; other server IDs in a server's audit log; review gateway channel ownership; confirmation buttons not bound to a server.
- Every by-id repository statement now also constrains `guild_id`. `packages/db/test/guild-scope-audit.test.ts` parses the SQL of db, sync, bot and web and fails on any unscoped statement outside its listed exceptions. It checks that a constraint is written, not where the bound value came from.
- Tests (PostgreSQL 16): core 198, aon-client 95, db 350, sync 464 (2 skipped), bot 260, web 493. CI does not run core or sync.
- Not performed: real Discord, live game API, Supabase, a real browser. Production rows already copied across servers were not inspected or changed.

| Item | Evidence level |
|---|---|
| Atomic claims (`FOR UPDATE SKIP LOCKED`), leases, monotonically increasing fences for the review-channel, DM and completion queues | PGlite + real PostgreSQL 16 (UTF-8), concurrent sessions of one test process over a pool |
| Every worker write carries its fence; `ADMIN_UNFENCED` only in the orphan sweep | compile-time types + a source-scanning test + mutation checks |
| Channel creation: intent before the call, marker adoption, settle window after ambiguous failures, conflict reporting | fake Discord (`FakeReview`) + PGlite + PostgreSQL 16 |
| DMs: no automatic resend after an ambiguous send; audited manual retry (API + dashboard) | fake Discord + PGlite + PostgreSQL 16 + web API tests + jsdom |
| Upgrade from the exact 0023 schema with representative data | PGlite + PostgreSQL 16 |
| Role policy aligned in dashboard, API and **bot gateway** (permissions alone never exclude a role; hierarchy, @everyone, integration roles do) | unit + API + jsdom tests; the bot filter fix is tested against fake discord.js objects |
| Separate OS processes, Docker, real Discord, live game API | **not performed** |

Final regression (PostgreSQL 16.16 UTF-8 for every database-backed suite; TypeScript clean in all six packages): core 198, aon-client 74, db 272, sync 408, bot 199,
web 488 = 1639 tests, 0 failed, 0 skipped. Details and residual risks: docs/CONCURRENCY.md (last section), docs/APPLICATIONS.md, docs/MIGRATION_0024.md.

## Phase 5 — embassy ticket, lifecycle, template engine
| Item | Evidence level |
|---|---|
| Embassy ticket via panel button, always manual approval, DB-enforced | mock Discord/game + PGlite + real PostgreSQL 16 (bot, sync, web, db) |
| Embassy role/channel provisioning (registered reuse, new country, conflicts, flag name, private overwrites) | mock Discord (the Discord adapter itself is NOT tested against real Discord) |
| Lifecycle: per scheduled sync run, two consecutive negatives, unknown breaks chain, revocation + Unverified restore | mock + PGlite + PostgreSQL 16 |
| Review message wording from dashboard | mock + UI (jsdom) |
| Template engine, creation-only, no definitions shipped | mock Discord gateway + PGlite + PostgreSQL 16 |
| Template builder in the dashboard (decision 6): categories, channels, roles, who sees and writes; one Apply; no permissions expressible; no migration | COMPLETE (sandbox) | `core/test/access-template.test.ts`, `web/test/template-builder.test.ts` (API, engine, jsdom AR/EN); built and applied once by hand-driven Chromium against the app with its CSP, fake Discord. All suites pass in batches on PGlite (client 95, core 213, db 392, sync 450, bot 275, web 578), typecheck clean. **Not tried against real Discord** |
| Multi-process safety (leases + fences) | simulated callers on PGlite and pooled connections on PostgreSQL 16; NOT several OS processes, NOT production |
| Real Discord / live game API / real browser | **not performed** |
Waiting for the owner: absolute role-position rules; confirmation of the game's country names for flags. Known limitation: the panel publish guard is still per process. Details: docs/EMBASSIES.md, docs/SERVER_TEMPLATES.md, docs/CONCURRENCY.md, docs/MIGRATION_0023.md.

Updated for **M5c (see "M5c — this delivery")** on top of **M5b (skill-point War / Economy / Hybrid classification; section "M5b — this delivery")**, on top of **M4 (dashboard redesign + scrollbar; section "M4 — this delivery")**, on top of **M3 (names instead of IDs, verification history search; section "M3 — this delivery")**, on top of **M2b (verification log + outbox, sync-result embeds, Ministers role, Dashboard reliability; in production)**, on top of **M2a (optional Unverified-role removal)**, on top of **M1.1 (strict one-party / one-unit membership + API data probe)**, on top of **M1 (role-system corrections)**, on top of **Delivery B: proxy countries, country-wide party/unit roles, searchable role & entity pickers, trusted bot administrators, guild-lock concurrency fix** (on top of Delivery A, which the owner tested on the live server and accepted, and Phase 1). Base: the repository as uploaded after the dashboard hotfix
(no `.git` metadata in the upload, so no commit hash can be stated). Statuses: **COMPLETE** implemented and verified · **PARTIAL** implemented but
incomplete · **UNVERIFIED** implemented but not sufficiently tested (see "Evidence") · **BLOCKED** genuine external limitation · **NOT STARTED**.

**Evidence levels used below:** *mock* = fakes for Discord / game API · *PGlite* = in-process PostgreSQL · *PG16* = real PostgreSQL 16 server ·
*jsdom* = simulated browser. **Nothing has been verified against real Discord, the live game API, a real browser, or the production host.**

> **ROADMAP v3 (approved):** three requirements were added after M1 (strict one-party / one-unit membership, optional Unverified-role removal, skill-point War / Eco / Hybrid). M1.1 and the probe M5a are in production; M2a is delivered; M2b, M3, M4, M5b, M5c are not implemented. The probe output UNBLOCKED M5b (skill data confirmed; the Prestige budget is the one open point): see `docs/ROADMAP.md` section 5.6. The owner's sync-result-embed request is placed in M2b (section 9). The complete updated roadmap, design, test plan, acceptance criteria and open questions are in **`docs/ROADMAP.md`**. New order: M1.1 → M2a → M2b → M3 → M4 → M5a → M5b → M5c. The skill-based classification (M5b) is **BLOCKED on data**: the API reference and the real profile samples contain no skill information.

## M5c — this delivery (one integrated implementation)

Full reference: `docs/M5C_FINAL.md`. Migrations **0017, 0018, 0019** (additive). Staff-visible ticket threads and linking on member join are **not** part of it and were not touched.

| Item | Status |
|---|---|
| Party Treasurer / Council roles, Unit Owner (country-specific), government roles (real roster shape verified) | COMPLETE (mock + PGlite) |
| Nickname sync (opt-in, off by default) | COMPLETE (mock + PGlite); needs Manage Nicknames when enabled |
| Players management, Diagnostics, Admin review queue | COMPLETE (mock + PGlite) |
| Profile card customisation + player messages | COMPLETE (mock) |
| Arabic review (terminology, digits, status labels, RTL, regression test) | COMPLETE |
| Real Discord, live sync, browser, PostgreSQL 16, production | **NOT VERIFIED** |

## M5b — this delivery (skill-point build classification)

Full reference: `docs/M5B_BUILD_CLASSIFICATION.md`. No migration, no new dependency, no endpoint change.

| Item | Status | Evidence |
|---|---|---|
| Rule: war / economic points ÷ `4 × (level − 1)`, 70 % inclusive, integers only | COMPLETE | core unit tests (30) incl. exact boundaries |
| Cost schedule 1,1,2,3,4,5,6,8,9,10 and budget 4 per level above 1 | COMPLETE (owner-confirmed wiki values) | not checked against live data by the developer |
| Prestige | **Unsupported by owner decision**: `prestige > 0` / missing ⇒ `insufficient`, no role change | tests |
| Sync: one role granted, others removed, nothing on doubt, nothing when class role unconfigured | COMPLETE (mock + PGlite) | `sync/test/builds.test.ts` (22) |
| `/profile` card, dashboard texts AR/EN | COMPLETE (mock / jsdom) | bot + web tests |
| Real-data check | **OPEN — owner action** | `npx tsx scripts/preview-builds.mts <username> ...` (read-only) |

Typecheck: all 6 packages clean. PGlite only (no PostgreSQL server here; no database change): core 136, aon-client 74, bot 150, db 184, sync 197 passed + 1 PG-only skip (pre-existing), web 358 — all passed. Real PostgreSQL 16 was not run.

**Production-sensitive:** the Egypt server already has build roles mapped. After deployment the next sync re-classifies everyone by the new rule: classes can change, previously unclassified players with valid data become Hybrid, and Prestige / level-1 / bad-data players keep their current build role. Run the preview first.

## Roadmap requested by the owner (priority order) — where each item stands
| # | Requirement | Status |
|---|---|---|
| 1 | Verification dashboard + customizable ticket panel published from the dashboard | **COMPLETE — accepted by the owner after testing on the live Discord server (Delivery A)**. A stray "null" text seen in the owner's screenshots was fixed in Delivery B. |
| 2 | Proxy countries | **Delivery B + M1 (proxy roles may share the citizen role).** Tested on mock / PGlite / PG16 / jsdom. Not yet run on real Discord. |
| 3 | Country party / military-unit roles | **M1: corrected model — one membership role per party / unit + shared Party President, Unit Leader, Unit Owner; server-side country isolation.** Same evidence level. Depends on two unverified API facts, see "Known limitations". |
| 4 | Searchable role / party / unit / country selectors | **Delivery B: role picker (real names + colours) and image-or-initials entity pickers.** Role picker is used on the Roles, Builds, Ranks, Country-roles and Bot-administrators pages. |
| 5 | Trusted bot administrators | **Delivery B: implemented (dashboard + slash commands); never run on real Discord.** |
| 6 | Guild-level lock (server type vs mappings); stale-response protection in pickers | **Delivery B: both fixed.** Lock proven on real PostgreSQL 16 (red/green); stale-response handling was extended later (see the row "Stale-response protection"; still no real browser). |
| – | Phase 3-6 items from the older plan (nickname sync, build roles formula, alliance, …) | unchanged, see the older phase tables below |

## M4 — this delivery (dashboard redesign + custom scrollbar)

Reference: `docs/M4_DASHBOARD_REDESIGN.md`. No migration (baseline schema stays at `0016`), no API change, no new dependency. M5b, M5c, `minister_foreign` and `government_role` are untouched.

| Item | Status | Evidence |
|---|---|---|
| Custom dark scrollbar (page + all inner scrollers, hover, gutter, fallback, forced-colours) | COMPLETE | static tests + computed style in headless Chromium 158 |
| Redesign applied to every dashboard page (head, cards, stats, forms, tables, shell, diagnostics) | COMPLETE | static tests + screenshots reviewed (AR + EN) |
| Arabic RTL / English LTR | COMPLETE | logical-property test + Chromium (`dir` checked on every page) |
| Responsive 1280 / 768 / 360 px | COMPLETE | Chromium: 0 horizontal-overflow offenders, 0 console / CSP errors over 78 page-states (before M4: CSP violations on every load) |
| CSP-safe dynamic colours (role dots, embed preview) | COMPLETE (defect fix) | jsdom (no style attribute written) + Chromium (no CSP errors) |
| Malformed history response guard | COMPLETE (defect fix) | jsdom, with a negative control |
| M1.1 – M3 behaviour (verification, history, mappings, sync, audit, isolation) | unchanged | all earlier suites pass |
| Firefox / Safari / real devices / production host | **UNVERIFIED** | not tested |

### Test results of M4 (exact)

Typecheck: all packages clean. PGlite only (no PostgreSQL server in this environment; M4 has no database change, so PG16 was not run): client 71, bot 150, core 126, db 184, sync 175 passed + 1 skipped, web 358 passed (341 baseline + 17 new; exit 0, no unhandled rejections). Baseline web before M4: 341 passed with 4 unhandled rejections (pre-existing, now removed).
Real-browser checks used one temporary harness (headless Chromium 158 driven against the real app with seeded data); it is not part of the delivery.

### Production-only checks for M4 (not performed here)

1. Hard-refresh the dashboard; scrollbars are thin and dark on the page, sidebar, tables and server menu.
2. Role picker and proxy rows show role colours; the ticket-panel preview follows the chosen colour.
3. Switch Arabic / English on Verification and Role mappings; layout mirrors, nothing overflows on a phone.

## M3 (previous delivery: names instead of IDs, verification history search)

Reference: `docs/M3_NAMES_AND_HISTORY.md`. Migration `0016` (additive). M2b is the accepted production baseline; its log, outbox, sync-result embeds and Ministers role are unchanged. M5b and the two government role kinds are unchanged.

| Item | Status | Evidence |
|---|---|---|
| Migration 0016 on top of the 0015 production schema (rows preserved, backfill, trigger, indexes, idempotent) | COMPLETE | PGlite + PG16 |
| Shared Arabic / English normaliser; SQL twin agrees with the JavaScript one | COMPLETE | unit + PGlite + PG16 |
| History search: text, type, date range, member / player, keyset pagination, detail, whitelist payload | COMPLETE | PGlite + PG16 (real planner plans checked) |
| Discord names recorded with new verification events | COMPLETE | mock (full ticket flow) + PGlite |
| `GET /names` (users, players, roles, channels, countries, parties, units) with caching, caps, isolation, auth, rate limit | COMPLETE | mock + PGlite + PG16 |
| History card in the dashboard (AR / EN, RTL), names on Players / Role mappings / Sync / Audit / Overview / Verification / Proxy | COMPLETE | jsdom (shipped scripts, real API) |
| Staff log embed and 7 bot messages without raw ids | COMPLETE | mock |
| Live Discord name lookups, real browser rendering, production data volume | **UNVERIFIED** | not tested |

### Test results of M3 (exact)

Typecheck: all 6 packages clean. Real PostgreSQL 16.15 (`TEST_DATABASE_URL`): core 126, aon-client 71, db 184, sync 176, bot 150, web 341 — **all passed**. PGlite (no `TEST_DATABASE_URL`): core 126, aon-client 71, db 184, sync 175 passed + 1 skipped (the PG-only test), bot 150, web 341 — **all passed**. New tests: core 16, db 24, bot 8 (+2 updated assertions), web 35 (20 API, 15 jsdom). One web UI test (`phase2-ui`) failed once during a full parallel run on PG16 (load-related, as in earlier deliveries) and passed on two reruns and in the final full run.

### Production-only checks for M3 (not performed here)

1. After migrating, open Verification: the history lists existing events; older ones show the player name and "Discord name not recorded".
2. Verify one account: the new event shows your Discord name; search it by Discord name, by player name and by an Arabic spelling variant.
3. Players / Audit / Role mappings show names; a deleted role shows "Deleted role".
4. The staff log message shows names without raw ids.

## M2b — this delivery
| Requirement | What exists now | Status | Evidence |
|---|---|---|---|
| Verification log channel per server | migration `0014`; `setVerificationLog`; dashboard card; API `GET|PUT .../verification/log`; off by default; must differ from the panel channel (both directions) | COMPLETE (code) | db 16, web API + jsdom, **PG16** |
| Durable outbox, retry, auditability | `verification_log_events` (history + queue), lease claims, backoff 30 s-6 h / 7 attempts, permanent vs transient, Discord nonce, per-server caps, audit actions, kept for good (no pruning, owner decision), auto re-queue after the admin fixes the setting | COMPLETE (mock Discord) | db, sync 14, bot flow 9, **PG16** concurrency |
| Events | `verified` (new global link), `activated` (existing link activated here; origin this / another server, other server never named), `locked`, `test`; no code / hash stored | COMPLETE | bot flow tests |
| Logging never breaks verification | recording never throws; reply does not wait; tested with the table dropped and a throwing hook | COMPLETE | bot tests |
| Sync-result embeds | one shared AR / EN formatter for `/sync all`, `/sync me`, link confirmation, both verification replies; plain-text fallback; limits enforced | COMPLETE (mock) | bot 19 + 4 updated assertions |
| General Ministers role | migration `0015`; allow-list `ministerDefense / ministerEconomy / ministerForeignAffairs`; grant, keep, remove rules; conservative on unknown data; role separation enforced | COMPLETE (code), **roster code for Foreign Affairs UNVERIFIED** | sync 15, db, core 3, client 3 |
| Dashboard "Discord unavailable" | classified reasons on the page, and now **kept in the database** (`audit_events`, action `discord.unavailable`; `guild_id='*'` when no server is involved; one row per server and reason per 15 min). Owner decision 2026-12-27 17:03, replacing the 2026-12-26 "no schema change" one; no migration needed. The original external cause is still unknown | PARTIAL (cause unconfirmed; the next occurrence is recorded) | `web/test/discord-unavailable-record.test.ts` |
| Scalability analysis | `docs/INVESTIGATIONS_M2b.md`; estimates derived from code constants, no benchmarks | DOCUMENTED | – |
| M5b specification | preserved in `docs/ROADMAP.md` 5.6 / 5.7; NOT started; Prestige open; cost schedule not re-verifiable here | NOT STARTED | – |

**Open decisions:** which two government roles are "unnecessary" (nothing removed); Prestige budget; wiki check of the cost schedule.
**Production-only checks (never run):** the log channel with real permissions (missing Embed Links, deleted channel, rate limit), a real verification producing one embed, Arabic right-to-left rendering in Discord, the sync embeds on desktop and mobile, `/sync all` on a large server, the Ministers role with a real Foreign Affairs minister (and the roster's actual code), the dashboard Verification page under load with the new log lines.
**Known limitations:** delivery is at-least-once with duplicate suppression; `locked` events depend on the attempt row; the Foreign Affairs default code is trusted for removal only after the roster showed it; one unexplained worker crash was seen once in `web/test/ui.test.ts` (passed on two reruns and on the baseline).

## Test results of M2b (this delivery)
| Suite | Baseline (my run, PG16) | Final, **PG16** | Final, PGlite |
|---|---|---|---|
| core | 107 | 110 | 110 |
| aon-client | 68 | 71 | 71 |
| db | 143 | 160 | 160 |
| sync | 147 | 176 | 175 (+1 PG-only skipped) |
| bot | 114 | 142 | 142 |
| web | 282 | 306 | 306 |
| **total** | **861** | **965, 0 failed** | all passed |
Typecheck: 6 packages clean. Real PostgreSQL 16.15. Existing tests changed: 4 bot assertions (`content` -> `fallback` + embed), `web/test/ui.test.ts` (Ministers kind, Foreign Affairs value), `db/test/migrate.test.ts` (migration lists). **Not run:** real Discord, the live game API, a real browser, production.

## M2a (previous delivery, optional Unverified-role removal after verification)
| Requirement (docs/ROADMAP.md §4) | What exists now | Status | Evidence |
|---|---|---|---|
| Optional, disabled by default | migration `0013`: `guilds.unverified_role_enabled` (default false) + `unverified_role_id`; DB checks (enabled needs a role, id format) | COMPLETE (code) | db migration upgrade test on **PG16 and PGlite** |
| Dashboard setting: toggle + searchable role selector | *Verification* page card; API `PUT /api/guilds/:g/verification/unverified-role`; `GET .../verification` returns the setting; AR / EN | COMPLETE (code) | API 4, jsdom 2 |
| Validation | role must exist in THIS server, not @everyone / integration (its permissions never block it), below the bot and manageable (`role_not_removable`), not a role the bot manages (409 `role_conflict`); a disabled setting may keep a deleted role | COMPLETE | API matrix, db tests |
| Template permission rule (`DANGEROUS_PERMISSIONS`, `allowDangerousPermissions`) | Decided by the owner: the rule stays as it is (`docs/DECISIONS.md`, 2026-12-30 server templates). A dashboard-built template cannot express any permission | COMPLETE (code) | `core/test/templates.test.ts`, `core/test/access-template.test.ts` |
| Never removes the citizen role or other managed roles | refused when saving; mapping / proxy / identity / entity / build / rank writers refuse the role once enabled; a last guard before removing re-checks `role_mappings` + ranks. All those writers decide under the guild lock (build roles and the rank ladder only since the change below) | COMPLETE | db tests incl. a concurrent-writer race on **PG16**, sync tests (settings bypassed => skipped) |
| Order: existing verification and citizen role first, then removal | `verification.ts`: `syncNote` (grants roles) then `removeUnverifiedRole`; call log shows grant before removal | COMPLETE | bot flow tests (real ticket flow) |
| Both success points | new verification (`checkTicket`) and an existing global link activated in this server (`openTicket`), each with that server's own setting | COMPLETE | bot flow test |
| Retry-safe, idempotent, never breaks verification | absent role = no call; second run no-op; transient errors retried once; permanent errors not retried; unexpected throw caught; reply text identical to the disabled case | COMPLETE | sync 10, bot 7 |
| Hierarchy / permission / deleted role / Discord outage handling | `role_not_removable` skip without an attempt; 50013 `missing_permissions`, 10011 and 10007 moot; every outcome audited | COMPLETE (mock Discord) | sync tests |
| Existing behaviour preserved | disabled => call log and reply identical to before; Delivery A, B, M1, M1.1 tests unchanged and green | COMPLETE | all suites |
| Roadmap docs updated with the M5a evidence | `docs/ROADMAP.md` 5.6 / 5.7 (skill groups, cost schedule, rule, Prestige open point), section 9 (sync embeds in M2b) | COMPLETE (docs) | – |

**Decisions taken (defaults you approved):** removal at both verification points; kept when the role synchronisation did not complete; no extra line in the reply; removal only at verification time (not at every sync).

**Limitations (M2a)**
1. A member who is not verified through the bot (admin force-link, legacy links) keeps the Unverified role: the feature runs only on verification / link activation.
2. If the removal fails (e.g. the bot lost Manage Roles) the member keeps the role until an administrator removes it by hand; the failure is in the audit log (`verification.unverified_removal_failed`), not shown in the dashboard yet (the verification log channel in M2b will show it).
3. "Sync did not complete" is decided from the role synchronisation result of that member (error, or any role the bot could not write); a role blocked for an unrelated reason also keeps the Unverified role (conservative).
4. Not run: real Discord, the live game API, a real browser, production.
5. Not done in this delivery by design: the sync-result embeds (M2b), M3, M4, M5b.

## M1.1 (previous delivery: strict one-party / one-unit membership + read-only API data probe)
| Requirement (docs/ROADMAP.md §3, §5.3) | What exists now | Status | Evidence |
|---|---|---|---|
| A player holds at most ONE party membership role and ONE unit membership role | sync: if more than one DIFFERENT role of a membership family would qualify (legacy / ambiguous data) none is granted, nothing is removed, `membership_conflict` is reported; writers refuse a second membership role for one entity (`ROLE_ENTITY_DUPLICATE`, HTTP 409) across the generic (`party_member` / `unit_member`) and country (`country_*_member`) kinds | COMPLETE (code) | sync, db, API tests on PG16 |
| Move party / unit → old role removed, new granted; leave → all removed; never on unknown data | exhaustive matrices: 6 profile states × 8 starting role subsets × 3 list states for parties and for units (144 combinations each) compared with an independent oracle; swap = exactly 1 remove + 1 add, next run 0 Discord calls | COMPLETE (code) | sync (mock Discord / mock game) |
| Shared Party President / Unit Leader / Unit Owner independent of membership | tests: president survives a party switch and goes only with leadership; owner outside a unit; commander keeps Leader across a unit switch | COMPLETE (code) | sync |
| Membership changing while a sync runs | when a membership role change is about to be written the profile is re-read ONCE (no extra request otherwise); if the membership differs the plan is recomputed; a failed re-read keeps the first read and reports `profile_recheck` | COMPLETE (code) | sync; overlapping syncs of one member on **real PG16** converge and never hold two party roles |
| Malformed / incomplete / conflicting data | profile error / rate-limited / malformed `party` / `militaryUnit` and list error / incomplete: nothing removed (matrices) | COMPLETE (code) | sync |
| Dedicated party / unit servers | mappings without a game reference are outside the new rules (two roles for the dedicated party still both granted) | COMPLETE (code) | sync |
| Concurrency of mapping writers | generic and country writers racing for one party leave exactly one distinct role (guild lock) | COMPLETE | db tests on **PG16** (and PGlite); `db/test/mapping-concurrency.test.ts`: "one party: country role vs generic role" |
| M5a: read-only API data probe (new) | Diagnostics page button -> `GET /api/guilds/:g/diagnostics/api-shape`: for the administrator's OWN linked account (player id from the global link, never from the browser) it calls the documented `/players/{id}` and `/players/{id}/stats` and returns only key paths and types plus skill-related numbers (`@aon/core` `describeShape`); strings are never copied; audited; AR/EN | COMPLETE (code), **not run against the live game** | core 4, API 2, jsdom 1 |

**What to do with the probe (blocks M5b):** after deploying, open *Diagnostics -> Inspect my linked account*, press *Copy result (JSON)* and send it to me. It contains no name, id or text value. It will show whether the game exposes skills (and in which fields). M5b (skill-point War / Eco / Hybrid) cannot be finished without it.

**Decisions taken (defaults you approved):** profile decides which entity the player is in, the country's party / unit list only proves the entity belongs to the country; no extra database index (guild-lock application check instead, no migration in this delivery); the probe ships inside M1.1; no migration.

**Limitations (M1.1)**
1. Membership changes are noticed only by periodic / manual / single-user syncs (the documented `/history` feed has no party / unit join or leave events).
2. If a legacy configuration gives one party two different roles the bot grants neither and reports `membership_conflict`; the dashboard does not show that report yet (visible in sync results / audit); new duplicates are refused at save time.
3. Not run: real Discord, the live game API (so the probe's real output is unknown), a real browser, production.
4. A flaky test was fixed: `reconcile.test.ts › two simultaneous /sync all` now holds the first run open (`delayMs`) instead of racing; it failed intermittently before M1.1 on the untouched code.

## M1 (previous delivery, role-system corrections)
| Requirement | What exists now | Status | Evidence |
|---|---|---|---|
| Shared citizen role for proxy countries | exception limited to own-country `citizen` (no game ref) with `proxy_citizen`; it is the only exception to the one-role rule; one own-country Citizen role per server, a second is refused (`citizen_already_set`), a move is remove then add (`docs/DECISIONS.md`) | COMPLETE (code) | db 20 + sync 29 + web API; **PG16 and PGlite** |
| Sync of the shared role: grant, removal, nationality change, no removal while uncertain, no churn | union rule of `planRoleChanges`; proxy→proxy change makes no Discord call | COMPLETE (code) | sync tests (mock Discord / mock game) |
| Party membership: one role per party | `country_party_member`, `game_ref` = party id; unique per (server, party); NOT VALID check for new rows | COMPLETE (code) | db, sync, API, jsdom |
| Party President: one shared role | `country_party_president` unchanged | COMPLETE (code) | sync |
| Unit membership: one role per unit | `country_unit_member`, `game_ref` = unit id | COMPLETE (code) | db, sync, API, jsdom |
| Unit Leader (commander) and Unit Owner (`ownerId`): one shared role each, independent | unchanged evaluation; tests for member+leader+owner of one unit, leader-not-owner, owner-not-leader, owner outside the unit | COMPLETE (code) | sync |
| Dashboard selectors: only the server's country, name + logo/initials, searchable | `GET /country-entities/:type`, scoped `AON.entityPicker`; shared roles have no selector | COMPLETE (code) | API 13, jsdom 5 |
| Strict server-side isolation | server uses its configured country; `countryId` from the browser → 422; PUT / POST re-check membership in the country list; a foreign unit inside the list is refused; game down → 503 (never saved on a guess) | COMPLETE (code) | API tests incl. smuggled unit |
| Safe sync: incomplete data, idempotency, switching party / unit / leadership / ownership / nationality | see tests; lists fetched once per run | COMPLETE (code) | sync (25-member run, second run = 0 Discord calls) |
| Migration 0012 on an existing database | additive; legacy rows preserved byte-for-byte (test upgrades a Delivery-B-shaped schema with legacy rows) | COMPLETE (code) | db migrate test on **PG16 and PGlite** |
| Dedicated party / unit server configurations | unchanged; new kinds refused there | COMPLETE (code) | sync + db tests |
| Real-PostgreSQL concurrency | same entity saved by 3 admins ⇒ 1 row; 3 writers grab one Discord role ⇒ exactly 1 wins; existing guild-lock race tests | COMPLETE | **PG16** (also pass on PGlite) |

**Remaining limitations (M1)**
1. Legacy "any party / any unit" rows are not auto-deleted and members keep the old Discord role until the admin removes it by hand (deliberate: no destructive change on deploy). Your screenshot shows them unset, so this should be a no-op in production.
2. Removing or replacing a party / unit role stops managing the old Discord role; members keep it until removed by hand (same behaviour as proxy roles).
3. A party / unit mapped before it left the country is flagged "no longer part of this country" and stops granting, but is not deleted automatically.
4. The generic per-party / per-unit mappings on the Role mappings page still exist for country servers (now with the same country check); the Country roles page is the intended place for the whole-country model.
5. Parties and countries have no image in any API sample ⇒ initials; units show `logoUrl` only if https. Nothing here was verified against the live API.
6. **Pre-existing flaky test** (not caused by M1): `reconcile.test.ts › two simultaneous /sync all` failed in 2 of 10 runs on the untouched upload on this single-CPU sandbox (timing: the second sync sometimes starts after the first finished).
7. Not run: real Discord, the live game API, a real browser, production.
8. Next milestones are not started: M2 verification log channel, M3 names instead of IDs + history, M4 dashboard redesign + scrollbar, M5 remaining roadmap (nickname sync, build classification evidence).

## Delivery B (previous delivery)
| Requirement | What exists now | Status | Evidence |
|---|---|---|---|
| Migration 0011 | additive: kind list only grows; indexes cover only new kinds; new table `bot_admin_roles` | COMPLETE (code) | `db/test/migrate.test.ts`; `proxy-identity-admin.test.ts` (PGlite **and PG16**) |
| **Proxy countries**: add / edit (replace role) / remove, multiple, country chosen from the game's country list, one dedicated role per country | stored as role mappings of kind `proxy_citizen` (game reference = country id) with replace semantics; dashboard page *Country roles*; `GET/PUT/DELETE /api/guilds/:g/proxy-countries[/:id]` | COMPLETE (sandbox) | db 15 (PGlite+PG16), web API 15, jsdom 19, sync 21. Real browser (2026-12-31, one-off): Chromium against the app with its CSP, fake Discord and game, English at 1280 px and Arabic at 360 px: add, a role already in use refused with words, change and save, remove (and Escape), a very long country name, no sideways scroll, no codes on screen. Found and fixed: every role field sat 7 px low with a shadow box above it. Not tried in Safari or Firefox, or against real Discord |
| Proxy sync: nationality = proxy country ⇒ proxy role; never the citizen role; survives later syncs; never removed when the lookup fails; unrelated roles untouched; scheduled + manual + single-user; global link untouched | `proxy_citizen` evaluation in `member-sync.ts` (uses the player's CURRENT in-game country) | UNVERIFIED | `sync/test/proxy-identity.test.ts`: citizen/proxy swap, idempotency (no Discord calls on re-run), failures (500, rate limit, not found, incomplete), guild-wide run, cross-server isolation |
| A proxy role cannot be the citizen role, another proxy/identity role, or a military-rank role; proxy ≠ own country; only country servers | enforced in the database transaction (and again in the API) | COMPLETE (code) | db + API tests |
| **Country-wide party roles**: Party Member (any party of the server's country, any rank), Party President | kinds `country_party_member` / `country_party_president`, evaluated against the country's own party list (`/countries/{id}/parties`) | UNVERIFIED | sync tests: any party, any rank, foreign party grants nothing, stale roles removed, president via list or profile, failures never remove. Dashboard side in a real browser (2026-12-31, one-off; Chromium against the app with its CSP, fake Discord and game, English at 1280 px and Arabic at 360 px): add, change and remove a party role, the shared party role saved; no sideways scroll, no codes on screen, no console errors, no defect found. Syncing with real Discord is still untested |
| **Country-wide unit roles**: Unit Member / Leader / Owner | kinds `country_unit_*`, evaluated against the country's unit list (`/countries/{id}/units`: `countryId`, `ownerId`); **nationality is never used** | UNVERIFIED | sync tests: Egyptian citizen in a foreign unit gets nothing; foreign national in an Egyptian unit does; owner of a foreign unit gets nothing; list with gaps can grant but never remove. Dashboard side in a real browser (2026-12-31, one-off; Chromium against the app with its CSP, fake Discord and game, English at 1280 px and Arabic at 360 px): add and remove a unit role, a role already in use cannot be chosen; no sideways scroll, no codes on screen, no console errors, no defect found. Syncing with real Discord is still untested |
| Separate from party-server / unit-server mappings | new kinds are rejected for those server types; their own member/leader/role mappings are unchanged | COMPLETE (code) | sync + db tests |
| Party/unit lists fetched once per run, failures not cached | `memoizeCountryData` (in-flight promise cached) | COMPLETE (code) | 25-member guild run ⇒ 1 request each |
| **Role picker**: real name, real Discord colour, search, only this server's roles, blocked roles disabled, keyboard | `AON.rolePicker`; drop-in for the old `<select>` (same `.value` / `change`), also keeps unsaved choices across a language switch | COMPLETE (sandbox) | jsdom (`web/test/phase2-ui.test.ts`, `role-picker-browser.test.ts`). Real browser (2026-12-30, one-off): Chromium against the app with its CSP, fake Discord, 30 roles, English at 1280 px and Arabic at 360 px: arrows, Enter, Escape, typed search, Tab, colour; the choice kept across a language switch (English run). Found and fixed: a long warning hid the role name; the highlight left the visible part of the list; Tab went into the list and lost the focus. Not tried in Safari or Firefox, or against real Discord |
| **Entity pickers**: name, image when the API gives one, otherwise initials; parties/units filtered by country | units: `logoUrl` only if an absolute https URL; parties/countries: **no image field exists in any API sample** ⇒ initials | PARTIAL | jsdom; see limitation 3 |
| **Trusted bot administrators**: roles chosen in the dashboard, add/remove, view; audited | table `bot_admin_roles`; roles read from Discord by the bot, never from the browser; works in the dashboard and in slash commands | COMPLETE (sandbox) | db 3, web API 8, bot 3, jsdom 5. Dashboard in a real browser (2026-12-31, one-off): Chromium against the app with its CSP, fake Discord, English at 1280 px and Arabic at 360 px: add, remove (and Escape), a very long role name, read-only view for a trusted administrator, no sideways scroll, no codes on screen. Found and fixed: adding with nothing chosen asked for a country; roles above the bot carried a warning that does not apply here. Slash commands not run against real Discord; not tried in Safari or Firefox |
| Trusted scope (exact) | see `docs/COUNTRY_ROLES_AND_ADMINS.md`. Trusted = everything the dashboard/commands offer EXCEPT: changing the trusted roles, server type/country/party/unit, releasing the country. Grants no Discord permission. | COMPLETE (code) | API tests (`owner_only`) |
| **Concurrency**: every writer of role mappings and rank roles, and server-type changes, share the guild row lock; checks are decided under it | `lockGuild()` in `guild-repo.ts`, used by `addRoleMapping`, `removeRoleMapping`, `setProxyCountry`, `removeProxyCountry`, `setIdentityRole`, `setEntityMemberRole`, `removeEntityMemberRole`, `setBuildRoles`, `saveLadder`, `setUnverifiedRole`, `addAdminRole`; `updateGuildSettings` locks the same row. **Correction:** `setBuildRoles` and `saveLadder` decided outside the lock until the change described here | COMPLETE | **PG16**: `proxy-identity-admin.test.ts` "guild-level locking"; `db/test/mapping-concurrency.test.ts`. Overlap of two PostgreSQL sessions is what these prove; PGlite runs one transaction at a time |
| **Stale-response protection** in entity pickers and every dashboard list load | one rule, `AON.latest` (common.js): the newest request wins, the one it replaces is aborted, a late answer is dropped; a picker also abandons its request at the keystroke, not when the debounce fires. A failed request keeps what is shown for the same query | COMPLETE (sandbox) | `web/test/stale-response.test.ts` (jsdom, answers released by hand): "an answer arriving inside the debounce window of a newer query is ignored, and its request is aborted", "switching country while a party search is in flight leaves only the new country's parties, and aborts the old search", "a failed \"show more\" keeps the results shown, and Retry asks for that page again"; plus `phase2-ui.test.ts` "entity picker: stale responses never overwrite newer results". The visible country-switch result and a late failure were already correct before this change. Not proven: real network ordering, abort behaviour in a real browser. Real browser (2026-12-30): `scripts/browser-check/picker_stale.py`, the shipped files in Chromium 159 against a local HTTP server that holds answers: 22/22, including the browser closing the connection of an aborted request. Two cases (name lookup, server list on the overview) repeat the same GET, which Chromium queues, so the late-old-answer order is covered there by jsdom only. Not tried in Safari or Firefox; not run by CI |
| Regression fixed: literal "null" shown on pages | null children are filtered before `replaceChildren` (3 places) | COMPLETE | red/green jsdom test |

**Known limitations / unverified assumptions (Delivery B)**
1. The party/unit **list shapes are real samples** (`leaderId`; `countryId`, `ownerId`), but the exact meaning of `/countries/{id}/units` ("units owned by that country") and the profile role words (`leader`, `commander`) come from the same samples and have not been checked live.
2. If a unit has no `ownerId` or `countryId`, the bot can still *grant* roles but will never *remove* them (it treats that as unknown). So an incomplete API response is safe, but roles may linger until the data is complete.
3. **Images:** only units can have one (`logoUrl`, null in the only sample). A relative path is ignored. The dashboard may load images only from the game API host and the optional media host (no new setting). Parties and countries have no image field in any sample.
4. A proxy mapping that is removed stops being managed: members keep the Discord role until it is removed by hand (if that role is also the citizen role, citizens keep it as before).
5. Trusted-role membership is cached for 15 seconds per user on the dashboard; slash commands use the interaction's own role list.
6. Never run against real Discord, the live game API, a real browser or production.

## Delivery A — verification ticket panel (this delivery)
| Requirement | What exists now | Status | Evidence (backend) |
|---|---|---|---|
| Panel settings persisted | table `verification_panels` (migration 0010, additive); `NULL` = built-in localized default | COMPLETE (code) | `db/test/panel.test.ts` 7 tests (PGlite **and PG16**), incl. DB CHECK constraints, cascade on guild delete |
| Customize title, description, colour, footer, thumbnail link, button text/emoji/colour, default-text language | validated in `@aon/core` `validatePanelInput` (shared rules for dashboard + DB) | COMPLETE (code) | `core/test/panel.test.ts` 12; `web/test/panel-api.test.ts` 18 (PGlite) |
| Dashboard editor with live preview, save, reset, field errors, AR/EN, RTL | `panelEditor` in `public/app.js`; fails soft if the panel request fails | COMPLETE (sandbox) | `web/test/panel-ui.test.ts` + `dashboard-resilience` (jsdom, real shipped scripts). Real browser (2026-12-30, one-off): Chromium against the app with its CSP, fake Discord and publisher: preview colours and button styles, save and reload, field error, publish, update, post as new, reset, Arabic and English at 1280 / 360 px with no sideways scroll. Found and fixed: preview and boxes ignored the panel text direction; "#" moved behind the channel name in Arabic. Not tried in Safari or Firefox, or against real Discord |
| Publish / update / post-as-new / move from the dashboard, no slash command | `POST /api/guilds/:g/verification/panel/publish`, destination = configured channel only | UNVERIFIED | API tests with a fake publisher; **never against real Discord** |
| Same implementation as `/admin verify-panel` | both call `publishVerificationPanel` (`@aon/sync`); audit `details.source` = dashboard/command | COMPLETE (code) | `sync/test/panel.test.ts` 15 (PGlite + PG16); `bot/test/verification.test.ts` |
| No duplicate panels | edit in place; new-then-delete-old; per-server in-process lock; orphan cleanup if the DB write fails | COMPLETE (code) | `sync/test/panel.test.ts` |
| Status shown: where, link, up to date / changed since publishing | fingerprint of channel + content | COMPLETE (code) | API + jsdom tests |
| Authorization, CSRF, guild isolation, server-side channel validation | same gate as other settings routes; channel must be a text/announcement channel of THIS server; bot permissions checked and named | COMPLETE (code) for the gate; UNVERIFIED for permissions | API tests (other server → 403, bad Origin/CSRF → 403). Permission checks are tested only against **structural fakes of discord.js** (`bot/test/panel-publisher.test.ts` 12) |
| Click on the button still starts the existing ticket flow | button id fixed to `vt:open` in core; not configurable; unknown properties ignored | UNVERIFIED | unit + payload tests. **A real button click in real Discord has not been tested.** |
| Preview of an external thumbnail | placeholder tile only (dashboard CSP forbids external images; Discord shows the real one) | by design | jsdom |

**Known limitations / unverified assumptions:** a panel posted earlier by the old command is not tracked (first dashboard publish posts a new one; delete the old by hand; the old button keeps working). The publish lock is in-process (single bot process assumed). Custom-emoji buttons depend on Discord accepting that emoji for the bot; not tested live. Trusted-admin roles (item 5) are not part of this gate yet.

## Phase 0 — production stability
| Item | Status | Evidence / notes |
|---|---|---|
| Dashboard loading hotfix integrated | COMPLETE (code) | Files byte-identical to the delivered hotfix; resilience tests (13) pass on jsdom. Live `/app` not re-checked by me (no access). |
| Dashboard never stays on the loading skeleton | COMPLETE | timeouts + Retry panels, tested (jsdom) |
| Hosting config (SERVER_PORT/PORT, 0.0.0.0, health) | UNVERIFIED | code reviewed, never run on the host from here |
| Deploy from Git (no hand-unzipping) | n/a | process recommendation |

## Phase 1 — global linking and verification tickets (this delivery)
| Item | Status | Evidence / notes |
|---|---|---|
| Global Discord↔AoN uniqueness enforced by the database | UNVERIFIED | `global_links` partial unique indexes + guard trigger on `account_links`; PGlite + PG16 tests incl. races. Not deployed. |
| Existing links preserved by migration 0009 | UNVERIFIED | tested on PGlite/PG16 with conflicting legacy data; **not run on your production data** |
| All servers use the same identity; no second verification | UNVERIFIED | mock Discord tests; materialised on first explicit use (no member-join intent) |
| Company-name verification (code in own company name) | UNVERIFIED | full flow tested with mocks. **Companies response shape never sampled** (docs/VERIFICATION.md) |
| Codes: random, hashed, 30 min, one-time, bound to attempt/user | COMPLETE (code) | core + DB tests |
| Retry limits, spacing, daily cap, owner-only buttons, no manual proof | COMPLETE (code) | DB + bot tests |
| API down / expired / wrong code / incomplete data / already linked handled | UNVERIFIED | mock tests |
| Ticket UI (open, instructions + code, check, new code, close, panel, modal) AR/EN | UNVERIFIED | mock tests; discord.js adapters (`interactions.ts`, `main.ts`) **never run against real Discord** |
| Dashboard: ticket channel setting + statistics + attempt history | COMPLETE (sandbox) | API tests (PGlite) + jsdom UI tests (`web/test/m3-ui.test.ts`, `verify-page.test.ts`). Real browser (2026-12-30, one-off): Chromium against the app with its CSP, 60 events and 60 attempts, Arabic and English at 1280 / 360 px: channel saved and reloaded, paging, search, date range, member history, no other server's rows, no sideways scroll, no console errors. Found and fixed: the detail card opened off screen; a double press repeated a page of the timeline; log reason codes on screen; the 30-day card did not say it counts locked attempts. The history now returns the role names and nationality recorded with each event (`db/test/m3-history.test.ts`; seen in Chromium); before, both were stored but dropped on the way out. Panel editor/publish: see Delivery A. Not tried in Safari or Firefox, or against real Discord |
| Admin review of exceptional cases | COMPLETE (mock + PGlite; awaiting owner deployment) | M5c: review queue (pending approvals + locked verification attempts) on the Players page; actions reuse approve / reject and the force-link path with all its safeguards; dismiss marker (migration 0019). See `docs/M5C_FINAL.md` |
| Audit trail for attempts and admin actions | COMPLETE (code) | `verification.*`, `link.*` events |
| Staff-visible ticket threads | NOT STARTED | decision: ephemeral tickets (docs/VERIFICATION.md) |
| Linking on member join (privileged intent) | NOT STARTED | needs `GuildMembers` intent — your decision |

## Phase 2 — proxy countries and country-server identification roles
| Item | Status | Notes |
|---|---|---|
| Proxy Countries section | see Delivery B | implemented in Delivery B |
| Proxy removal reconciliation | by design | removing a proxy country un-manages its role; nothing is deleted from members |
| Country server: Party Member / Party President | see Delivery B | implemented in Delivery B |
| Country server: Unit Member / Unit Leader / Unit Owner | see Delivery B | implemented in Delivery B (only units OWNED by the server's country qualify) |
| Discord role selector with real colours | see Delivery B | implemented in Delivery B |
| Party/unit selectors with logos, country-filtered | PARTIAL | filtered + searchable; units show `logoUrl` when it is an https URL; parties have no image field → initials |

## Phase 3 — setup and configuration
| Item | Status | Notes |
|---|---|---|
| Server-type-driven setup | PARTIAL | re-verified against `docs/SETUP_AND_RESERVATION.md`; three defects fixed (see CHANGELOG). Evidence: PGlite + PostgreSQL 16 (`db/test/server-type-setup.test.ts`, `sync/test/server-type-change.test.ts`), web API and jsdom (`web/test/server-type-setup.test.ts`, `ui.test.ts`), and a one-off local headless Chromium 138 run with fake Discord and game. Open: owner decision on what `general` offers; not tried on a deployed server with real Discord |
| Searchable country/party/unit selectors | PARTIAL | exist; country list shape unsampled (manual-id fallback) |
| Country reservation (migration 0008) | COMPLETE | DB-enforced, PG16 tests re-run this session |
| Role-mapping concurrency (every writer under the guild lock) | COMPLETE | known issue A, closed. `db/test/mapping-concurrency.test.ts` (PG16 and PGlite). Outside the lock by design: the web API's checks against Discord and the game API (network calls) |
| Entity-picker stale-response protection | COMPLETE (sandbox) | known issue B. jsdom: `web/test/stale-response.test.ts`. Real Chromium 159 (2026-12-30): `scripts/browser-check/picker_stale.py`, 22/22. The browser pass found that "Show more" was covered by the open list (a click chose a row instead) and could not be reached by keyboard, and that a failed page hid its error and Retry; fixed. Web tests 572 passed (PGlite, run in batches), typecheck clean. Not tried in Safari, Firefox or on a real phone |
| Mapping validation / conflict prevention | PARTIAL | kind/type rules and role exclusivity exist; build roles are now exclusive from both sides (`db/test/mapping-concurrency.test.ts`: "a build role is refused by every other mapping writer"). Office / membership mappings are exclusive too, except the Citizen role with proxy countries (`db/test/role-exclusive.test.ts`, `web/test/role-exclusive-web.test.ts`; `docs/DECISIONS.md`). Swapping or rotating build roles in one save works (`db/test/builds.test.ts`, PGlite and PG16). One Citizen role per server. By owner decision (2026-12-26) embassy roles are outside this rule and removing a shared Citizen link is allowed. Open: not run on real Discord |

## Phase 4 — bot administrators and synchronisation
| Item | Status | Notes |
|---|---|---|
| Trusted bot-administrator roles (bot + dashboard) | see Delivery B | implemented in Delivery B |
| Nickname synchronisation | COMPLETE (mock + PGlite; awaiting owner deployment) | M5c: exact in-game username, opt-in (off by default), never truncated, skips members the bot cannot edit; migration 0018; needs Manage Nicknames when enabled |
| Role reconciliation, manual (`/sync`) and scheduled sync, history | UNVERIFIED | durable scheduler + tests (mock/PGlite/PG16); never run on real Discord |
| War / Economy / Hybrid build roles | COMPLETE (mock + PGlite; awaiting owner deployment) | M5b: skill-point 70 % rule (`core/src/builds.ts`), integer arithmetic, wiki cost schedule, budget `4 × (level − 1)`. **Prestige above 0 is unsupported by owner decision: `insufficient`, roles untouched.** Not verified against live data: run `scripts/preview-builds.mts` first. See `docs/M5B_BUILD_CLASSIFICATION.md` |
| Military rank roles | UNVERIFIED | strong tests, never on real Discord |
| Government office roles | COMPLETE | roster shape and `ministerForeignAffairs` verified live (2026-11-28); Congress separate; tests with the real shape (M5c) |
| Party-specific roles (leader, member, Treasurer, Council) | COMPLETE (mock + PGlite) | M5c: country-wide Party Treasurer and Party Council Member from `party.role` (migration 0017); leader = President only; no Officer role |
| Unit-specific roles (Member, Leader, **Owner**) | COMPLETE | owner decision: ONE general country-specific Unit Owner role (`country_unit_owner`), no per-unit owner roles; behaviour unchanged, tests added in M5c |

## Phase 5 — dashboard and management
| Item | Status | Notes |
|---|---|---|
| Players management | COMPLETE (mock + PGlite) | M5c: search, per-player "what the bot would do and why" (dry run), per-player re-sync |
| Durable retry of role removal when a link ends (unlink, unlink everywhere, move by proof) | PARTIAL | table `role_removals` (migration `0031`, approved by the owner; applied at startup with `AON_MIGRATIONS=auto`), worker every 60 s with backoff 1 min to 6 h, card on the Players page. `sync/test/role-removal.test.ts` (PGlite, fake Discord: 500 then success, same transaction, relink keeps the role), `web/test/role-removals.test.ts`. Queue and migration tests also run on PostgreSQL 16; not run against real Discord |
| Audit log UI | COMPLETE (sandbox) | order, paging, input checks, labels (AR/EN), names as text and server isolation: `web/test/audit-log.test.ts`, `web/test/phase5-ui.test.ts` "audit log page". Action names, including those put together at run time: `web/test/audit-labels.test.ts`. Real browser (2026-12-30, one-off): Chromium against the app with its CSP, PGlite, 120 events, Arabic and English at 1280 / 360 px: paged 50 / 100 / 120, no action codes, no sideways scroll, no console errors, HTML in a target stayed text, no other server's event. 22 action types had no name and several targets showed a number instead of a name; fixed. Not tried in Safari or Firefox |
| Diagnostics | COMPLETE (mock + PGlite) | M5c: last sync, game API stats, missing / unmanageable roles, bot permissions, nickname outcomes |
| Profile card improvements / customisation / per-player messages | COMPLETE (mock) | M5c: hidden sections, accent colour, footer, admin-written player messages (migration 0019), "Profile card" tab |

## Phase 6 — polish, security, deployment
| Item | Status | Notes |
|---|---|---|
| Arabic + English | PARTIAL | key parity tested for bot and dashboard; wording review by a native reader pending |
| Responsive RTL | PARTIAL | headless Chromium, Arabic and English at 1280 / 768 / 360 px, fake Discord and game, PGlite: the 18 dashboard pages of a country server, the player details window, request steps, the phone drawer, four pages of a party and a unit server, the landing and legal pages. No page scrolls sideways; defects fixed (see CHANGELOG). Fixed 2026-12-30: tables in dialogs stack on a phone (the player details table ran 242 px sideways); the Node server serves `/terms` and `/privacy` as `vercel.json` does (`web/test/rtl-open-points.test.ts`, `m5c-ui.test.ts`; seen in Chromium at 360 px, Arabic and English); 33 reasons shown in that window had no words and showed as codes. Open: not tried on a real phone, Safari or Firefox |
| Multi-server isolation, server-side authorisation, CSRF | COMPLETE (sandbox) | API/auth tests incl. new routes; never pen-tested |
| Dockerfile / deployment | superseded by Phase 6.5, see the top of this file | at this phase: never built |

## Test results of M2a (this delivery)
| Suite | Backend | Result |
|---|---|---|
| typecheck, 6 packages | – | clean (no separate build script exists in the repository) |
| core / aon-client | pure | 107 / 68 passed |
| db | **PG16** (new files also PGlite) | 143 passed |
| sync | **PG16** | 147 passed |
| bot | **PG16** | 114 passed |
| web | **PG16** | 282 passed (11 files) |
Real PostgreSQL 16.15 for migrations / locking / concurrency; everything else is mock / jsdom. **Not run:** real Discord, the live game API, a real browser, production.

## Test results of M1.1 (previous)
| Suite | Backend | Result |
|---|---|---|
| typecheck, 6 packages | – | clean |
| core / aon-client | pure | 107 / 68 passed |
| db | **PG16** (changed file also PGlite) | 138 passed |
| sync | **PG16** (new file also PGlite; the real-server overlap test is PG-only) | 137 passed |
| bot | **PG16** | 107 passed |
| web | **PG16** (new API file also PGlite) | 276 passed (11 files) |
Real PostgreSQL 16.15 for migrations / locking / concurrency; everything else is mock / jsdom. **Not run:** real Discord, the live game API, a real browser, production.

## Test results of M1 (previous)
| Suite | Backend | Result |
|---|---|---|
| typecheck, 6 packages | – | clean |
| core / aon-client | pure | 103 / 68 passed |
| db | **PG16** (changed files also on PGlite) | 135 passed |
| sync | **PG16** (changed file also on PGlite) | 125 passed (one earlier run hit the pre-existing timing flake described in limitation 6; the rerun was green) |
| bot | **PG16** | 107 passed |
| web | **PG16** (new API file also on PGlite) | 272 passed (11 files) |
Real PostgreSQL 16.15 was installed in the sandbox for these runs (migrations, locking, concurrency). Everything else is mock / jsdom. **Not run:** real Discord, the live game API, a real browser, the production host.

## Test results of Delivery B (previous)
| Suite | Backend | Result |
|---|---|---|
| typecheck, 6 packages | – | clean |
| core / aon-client | pure | 103 / 68 passed |
| db | **PG16** (+ PGlite for the new files) | 129 passed |
| sync | **PG16** (+ PGlite for the new file) | 117 passed |
| bot | **PG16** | 107 passed |
| web | **PG16** (+ PGlite for the new files) | 254 passed (10 files) |
Not run: real Discord, live game API, a real browser, the production host. Test-file changes to existing tests: 8 UI tests that assumed a native role `<select>` now use the picker's DOM; 2 tests expect 12 nav items instead of 10; 3 sync tests that created alliance mappings through the API now insert them as legacy rows (the database now refuses a kind the server type does not allow, as the dashboard API always did).
