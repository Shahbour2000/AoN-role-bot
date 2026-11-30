# M5c — party roles, nickname sync, players / diagnostics / review queue, profile card, Arabic review

One integrated delivery (owner decision 2026-11-28). Migrations **0017, 0018, 0019** (additive, forward-only, applied automatically at startup by `migrate()`). No new dependency.

Not in this delivery (owner: not approved yet, **nothing changed**): staff-visible ticket threads (tickets stay ephemeral) and linking on member join (no automatic linking, no new Discord intent).

## 1. Verified API facts (live responses, 2026-11-28)

| Endpoint | Verified |
|---|---|
| `GET /parties/{id}` | `members[]` = `{ userId, role, joinedAt, username, level }`. `role` is exactly ONE of `leader`, `treasurer`, `council`, `officer`, `member`. The party's election data lists council winners including the leader, but the member `role` of the leader is `leader` only |
| `GET /countries/{id}/government/members` | role codes `president`, `vicePresident`, `ministerDefense`, `ministerEconomy`, `ministerForeignAffairs`, `congress`. One player can appear on several rows (a ministry and a congress seat). This confirms the previously "unverified" foreign-affairs code |
| `GET /players/by-name/{name}` (owner's live profile, supplied by the owner) | `party: { id, name, role }` with `role: "treasurer"`; also `roles: { offices: [...], mu: "commander", party: "treasurer" }` |
| NOT verified live | the `/countries/{id}/units` structure (relied on as before: `countryId`, `ownerId`); the profile's `party.role` for `council` (the vocabulary is confirmed by the party endpoint, but no live council profile was seen); real Discord behaviour of nicknames |

## 2. Scope and acceptance criteria (as implemented)

| # | Item | Acceptance criteria | Result |
|---|---|---|---|
| 1 | **Nickname sync** | Nickname = the exact in-game username (no prefix, suffix, tag, formatting). Opt-in per server, **OFF by default and for every existing server**. Unlink leaves the nickname unchanged. A username above 32 characters (counted in characters) is skipped and reported, never truncated. Usernames with leading / trailing spaces are skipped (Discord would trim them). Members the bot cannot edit (no Manage Nicknames, hierarchy, server owner) are skipped with the reason. Idempotent (no call when already equal). A failure never blocks role sync | `core/src/nickname.ts`, `sync/member-sync.ts`, gateway, migration 0018 |
| 2 | **Unit Owner** | ONE general role per country server, for players owning at least one unit **of the server's country** (owner decision A). No per-unit roles | already existed as `country_unit_owner`; **behaviour unchanged**; new tests pin the country rule and removal |
| 3 | **Party roles** | Party Treasurer and Party Council Member as country-wide roles from the player's `party.role` (fallback: the profile's own `roles.party` when `party.role` is absent). The leader gets ONLY the Party President role; Council only when the game role is `council`; **no Officer role**. Position changes, leaving the party and moving to another country's party remove the role; unreadable role keeps what the member has | kinds `country_party_treasurer`, `country_party_council`, migration 0017, dashboard identity roles |
| 4 | **Government roles** | Offices and Congress stay separate categories; dynamic per country; roles removed when the office is lost | already complete; **verified against the real roster shape** (dual rows, `ministerForeignAffairs`); new tests |
| 5 | **Players management** | search (name / game id / Discord id; wildcards literal), per-player "what the bot would do and why" (read-only dry run of the real sync code), per-player re-sync | `previewOneUser`, `GET /players/:id/explain`, `POST /players/:id/resync`, players page |
| 6 | **Diagnostics** | last sync, game API stats, missing / unmanageable Discord roles (all roles the configuration uses), bot permissions (Manage Roles / Manage Nicknames), nickname outcomes of the last sync | extended `GET /diagnostics` + page |
| 7 | **Admin review queue** | pending approvals + locked verification attempts of THIS server (30 days, unresolved, not dismissed). Actions: approve / reject (existing), approve a locked attempt through the SAME force-link path with all its conflict safeguards, dismiss. Nothing links anyone by itself; another server's case can never be touched | `community-repo.ts`, routes, players page; migration 0019 (`review_dismissed_at`) |
| 8 | **Profile card** | per-server: hide sections (10), accent colour, footer; admin-written player messages (≤ 200 chars, plain text, escaped, cannot ping, ≤ 200 per server). Default = the built-in card | `core/profile-card-settings.ts`, `profile_card_messages`, card builder, "Profile card" tab; migration 0019 |
| 9 | **Arabic review** | see section 5 | done |

## 3. Production behaviour on deployment (read before deploying)

* The three migrations are **additive**; existing rows, constraints and mappings are untouched (an upgrade test fills a 0016 database and proves it).
* Nothing changes for existing servers until you act: nickname sync is OFF; the card has no settings and no messages; Treasurer / Council roles are not mapped; the review queue only lists cases.
* **To use nickname sync** the bot needs the **Manage Nicknames** permission in the server, its top role must be above the members it renames, and the server owner can never be renamed. The invite link is intentionally unchanged (still Manage Roles only); grant Manage Nicknames in Discord when you enable the feature. *Diagnostics* shows the permission state and the outcomes (`set`, `unchanged`, `skipped:<reason>`).
* **To use Treasurer / Council roles**: dashboard → Country roles (parties) → choose a Discord role for each. One Discord role per kind; a role already used by another identity kind is refused.
* The first sync after enabling nickname sync renames every linked member whose nickname differs from the username (one Discord call each, rate limited by the existing sync pacing).

## 4. Tests

| Suite | New / changed |
|---|---|
| core | `nickname` (7), `profile-card-settings` (4) |
| db | `m5c` (9): migration upgrade with data, new kinds and uniqueness, search, review queue, card settings, messages, DB-level limits; `migrate` list updated |
| sync | `m5c-roles` (18, real API shapes), `nickname` (14), `preview` (4), `m5c-integration` (4: all features at once through `syncGuild`, second run = zero calls, position changes, API outage = no change, other server untouched) |
| bot | `profile-card` (+6: hidden sections, accent, footer, message escaping, party-role labels, foreign-affairs label; 1 assertion updated: treasurer is now labelled) |
| web | `m5c-web` (18 API), `m5c-ui` (9 dashboard, AR + EN), `arabic-review` (5); `ui.test` navigation count 12 → 13; harness gained `deps` override and `botPermissions` |

## 5. Arabic review (dashboard and bot)

Method: every Arabic string of `web/public/i18n.js` (867) and `bot/src/messages.ts` (156) was scanned for digits, punctuation, spacing, untranslated words, placeholder parity with English and terminology; the CSS was checked for physical (left / right) properties.

Findings and fixes
1. **Mixed digit styles**: the verification ticket instructions used `١.` `٢.` next to Latin `30`. Latin digits are the project convention (`profile-card` test); fixed.
2. **Terminology**: a Discord role is a "رتبة" (≈ 180 uses; the 5 new strings that said "الأدوار" were corrected), the game's role value is a "دور". `cf_rank / cf_damage / cf_offices` now use exactly the words of the bot's own card ("الرتبة العسكرية", "إجمالي الضرر", "الحكومة").
3. **Raw English job status** ("succeeded") was shown in the Arabic sync page; now translated through the existing `js_*` keys (the same helper the overview already used).
4. **Missing label**: the card showed the raw code for the Foreign Affairs minister; now "وزير الخارجية" / "Minister of Foreign Affairs". Party roles Treasurer / Council / Officer have Arabic labels.
5. Unchanged on purpose: "خادم" (3 uses) refers to the bot's web server, not a Discord server ("سيرفر", 75 uses); Latin technical words (API, JSON, link, Intents) and the game name stay Latin.
6. RTL: the stylesheet has no physical left / right properties outside logical ones; every new piece of user text (names, messages, nicknames) is wrapped in `<bdi>`; new tests run each new page in Arabic and assert `dir="rtl"` and no raw dictionary keys.
7. A regression test (`arabic-review`) now enforces: Latin digits only, no double spaces, no space before punctuation, no Latin comma / question mark in Arabic sentences, the Discord-role terminology, and that every job status has a translation.

Limits: Discord's own rendering of right-to-left embeds could not be tested here; I am not a native reviewer, so stylistic alternatives (not errors) were left as they were.

## 6. Known limitations (not verifiable here)

* Real Discord (nicknames, permission bits, hierarchy), the live game API during a sync, a real browser and production were not exercised. PostgreSQL 16 was not run (PGlite only).
* Council profile value: the code compares `party.role === 'council'` exactly; if the profile ever words it differently, council holders would not be recognised: they would not receive the role, and (as for every managed role) a Council role granted by hand would be removed at the next sync. A member whose party role cannot be read at all is left unchanged. The party endpoint fallback the owner mentioned was **not implemented**: the profile carries the role twice (`party.role`, `roles.party`), both are read, and an extra request per party per sync was not justified.
* Prestige > 0 players: build roles untouched (M5b); party and nickname features are unaffected by Prestige.
* The review queue lists only what the bot already records: pending links and locked verification attempts (30 days). It adds no new kind of case.

## 7. Final test run (PGlite, mock Discord and game)

core 147 · aon-client 74 · bot 156 · db 193 · sync 237 passed + 1 skipped (needs real PostgreSQL; pre-existing) · web: every file passes (`ui.test.ts` 72 when run alone; in one full parallel run its worker was killed by the sandbox, not by an assertion). Typecheck: 6 packages clean. Real PostgreSQL 16, real Discord, the live game API during a sync and a real browser were **not** run.

Existing tests changed because behaviour intentionally changed: navigation count 12 → 13 (`ui`, `dashboard-resilience`), shared party kinds now five (`phase2-api`, `entity-roles-api`), migration lists (`migrate`, `m3-history`), one profile-card assertion (treasurer is now labelled).

## 8. Deployment

1. Extract the ZIP over the project (it is cumulative from the M4 baseline: it contains the M5b files too, so it is safe whether or not the earlier M5b ZIP was applied).
2. Deploy as usual; the bot applies migrations 0017–0019 at startup (additive; existing data unchanged).
3. Run `npx tsx scripts/preview-builds.mts <usernames>` on a few Egypt players before the first sync (M5b check).
4. Optional features are off until you act: nickname sync (Sync page; grant Manage Nicknames first), Treasurer / Council roles (Country roles page), card customisation (Profile card tab).
5. Rollback: migrations are forward-only and additive; redeploying the previous version keeps working because it ignores the new columns, table and role kinds.
