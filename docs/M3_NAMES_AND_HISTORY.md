# M3 — names instead of IDs, verification history search

Scope: roadmap M3 (`docs/ROADMAP.md` section 11). Migration `0016` is the only schema change. Everything below was verified with fakes for Discord and the game API, PGlite, a real PostgreSQL 16 server and jsdom; **nothing was verified against real Discord, the live game API, a real browser or the production host** (see `PROJECT_STATUS.md`, "Production-only checks for M3").

## 1. Rule

An identifier stays in the database, in URLs, in API calls and in tooltips. A person reads a **name**. Names are never guessed: a name is shown only when the data says so (a stored name, or the answer of Discord / the game API). When it cannot be resolved the page shows a localized label and, because it is then the administrator's only handle, the id:

| State | Meaning | Label (EN / AR) |
|---|---|---|
| `ok` | the source answered with a name | the name (the id is only a tooltip) |
| `missing` | the source answered and the thing is gone / unknown | Unknown user / Deleted role / Deleted channel / Unknown player / Unknown country / Unknown party / Unknown unit — مستخدم غير معروف / رتبة محذوفة / قناة محذوفة / لاعب غير معروف / دولة غير معروفة / حزب غير معروف / وحدة غير معروفة |
| `unavailable` | the source could not be read now (Discord / game API down, rate limited) | Name unavailable / الاسم غير متاح (never cached for more than 30 s, so it resolves on the next view) |

"Deleted" is used only when a list was read successfully and the id is not in it; if the list could not be read the state is `unavailable`, never "deleted".

## 2. Where raw IDs were replaced, and where they deliberately stay

| Place | Before | After |
|---|---|---|
| Dashboard → Players | Discord user id; `username (playerId)` | Discord display name (+ `@username`); game username. Player without a stored username: "Unknown player" + id |
| Dashboard → Role mappings | `gameRef` (party / unit / country id); role id when the role was deleted | party / unit / country **name**; "Deleted role" + id. Values that are not ids (`party_role`, `government_role` office codes) are shown as they are |
| Dashboard → Sync (error list) | Discord user ids | Discord names |
| Dashboard → Audit | actor id, raw action code, raw target | actor name; localized action text (raw code in the tooltip; unknown codes fall back to the code); target resolved **by what it is** (role / channel / player / country / member — decided by the action, `@aon/core` `auditTargetKind`); role kinds and free text are shown as they are |
| Dashboard → Overview (recent activity) | raw action codes | localized action text |
| Dashboard → Verification | recent attempts: Discord id, player id; deleted verification / log channel shown as an id | names; "Deleted channel (id)" |
| Dashboard → Proxy countries | country id when the name is unknown | "Unknown country (id)" |
| Discord log embed (staff channel) | `<@id>` + the id on its own line; player name + player id | `<@id>` (Discord renders the name) + the Discord names **recorded with the event** (display name · @username); player name. The id is shown only when no name exists |
| Bot replies (`/link`, `/link-status`, `/verify`, force link) | `**Name** (ID \`…\`)` in 7 messages (AR and EN) | `**Name**` |

Deliberately **not** changed (an id is the point): the *Diagnostics* page and the API data probe (technical output), the id in fallback labels and tooltips, URLs and API payloads, the database. Pickers for roles / channels / countries / parties / units already showed names (Delivery B).

Not touched although it contains ids: `audit_events.details` (never displayed), `sync_jobs.details` (only the member list in the error section is rendered, now by name).

## 3. How names are resolved (`GET /api/guilds/:g/names`)

One read-only endpoint, same access rule as the other dashboard reads (a user who cannot manage the server gets nothing), 90 requests / minute / user, at most 100 ids per category, unknown parameters rejected, ids outside `[A-Za-z0-9_-]{1,80}` dropped.

| Category | Source | Network |
|---|---|---|
| `roles`, `channels` | the Discord lists the dashboard already loads (cached 3 s fresh / 5 min last-known-good) | no extra call |
| `countries`, `parties`, `units` | the game lists already cached for the selectors (5 min) | none if cached |
| `players` | **this server's own records** (verification history, links) | none |
| `users` | Discord: server nickname → display name → username; cached 10 min (found), 5 min (not found), 30 s (unavailable); single flight; max 40 live lookups per request, 4 in parallel; the rest answer `unavailable` and resolve on the next view | only for uncached members |

Isolation: roles / channels come from the asked server's Discord lists; player names only from the asked server's rows; a Discord user who **left** the server is looked up only if this server has a record of them (a link, a ticket or a history event) — arbitrary ids are never resolved ("missing"). The lookup is quiet by design: a member who left (404) is an ordinary answer and does **not** set the dashboard's "Discord unavailable" failure state.

Verification history rows recorded from now on carry the member's Discord names, so listing them needs no Discord call at all.

## 4. Verification history

Dashboard → Verification → **Verification history**. Source: `verification_log_events` (migration 0014); delivery-test events are excluded.

* **Text search** — every word must match (AND), up to 5 words of 64 characters, 100 characters in total. A word matches the normalised *player name*, *Discord username* or *Discord display name* **as substring**, or **exactly** a Discord user id / game player id (case-insensitive for the latter). A mention (`<@123>`) is accepted. A word is compared with the identifiers only for its own position (one word can never be satisfied by another word's id).
* **Arabic / English** — one normaliser (`normalizeSearch` in `@aon/core`) is applied to the stored text and to the query: case, accents, Arabic vowel marks and kashida, hamza forms of alef / waw / ya (`أ إ آ ؤ ئ`), alef maksura = ya, ta marbuta = ha, Persian ya / kaf, Arabic-Indic and Persian digits, zero-width / bidi marks, whitespace. It never merges different letters otherwise. The same normaliser now serves the party / unit / country selectors.
* **Filters** — event type (verified / activated / locked), from / to date (inclusive **UTC** calendar days; impossible or reversed ranges are refused), "only this member" (exact Discord id), exact player id (API).
* **Pagination** — keyset on `(created_at, id)`: stable while new events arrive, one index range scan per page, 25 per page (1–100), "load more". Cursors are opaque, validated, and a forged one is a 422.
* **Detail** — one event: time, type, member, player, link meaning, roles granted / removed (by name, deleted roles labelled), blocked count, sync outcome, Unverified-role result, checks used, delivery status / attempts / error code.
* **Privacy** — the query selects an explicit column list; the payload is a **whitelist** (role ids, outcome codes, counters) so a code, hash, token or any unknown key in the stored JSON is never returned; no ticket id is returned; delivery errors are shown only if they look like a short code. Verification codes are not stored anywhere in this table (M2b) and nothing in M3 changes that.
* **Fields that exist** — the stored fields are searched; nothing is invented. Events recorded before M3 have a player name but **no Discord name** (the interface says "Discord name not recorded (older event)"); for those the member is shown through a live lookup when Discord can answer.
* **Efficiency** — all queries are scoped by `guild_id`. Indexes (migration 0016): `(guild_id, created_at DESC, id DESC)` for pages, `(guild_id, discord_user_id, created_at DESC)` and `(guild_id, player_id, created_at DESC)` for exact lookups. Substring search runs over one server's rows only (retention was 90 days when this was written; the log is now kept for good, so these rows grow without limit) — no extension (e.g. `pg_trgm`) is required. The test suite checks the real planner's plans on real PostgreSQL 16 (index scans, no sequential scan, no sort for the history page).

## 5. Migration 0016 (additive, forward-only)

* `verification_log_events`: `discord_username`, `discord_display_name`, `search_key` (all nullable, length CHECKs).
* `aon_search_norm(text)` — the SQL twin of `normalizeSearch` (used for the one-time backfill and as a safety net); a test compares it with the JavaScript version on an English + Arabic corpus. Limitation: `lower()` follows the database locale, so for non-Latin *cased* scripts (Cyrillic, Greek) in a C-locale database the safety-net path may differ from the application path; Arabic and Latin are unaffected. Rows written by the application always use the JavaScript key.
* trigger `verification_log_search_key_bi`: fills `search_key` when a writer does not supply it (a bot process of the previous version during the deploy window).
* three indexes (section 4).
* Existing rows are not changed except for the `search_key` backfill. Rollback: the old code ignores the new columns, so the previous bot / web version keeps working on the migrated database.

## 6. The two government role kinds (documentation only — unchanged)

`minister_foreign` and `government_role` are untouched in M3: no mapping removed, none repurposed.
* `minister_foreign` — the Minister of Foreign Affairs mapping. Default office code `ministerForeignAffairs` (the code seen in a real player profile; the roster is expected to use the same). An administrator-supplied value still wins. Used by `member-sync.ts` together with `minister_defense` / `minister_economy` and the general `ministers` role.
* `government_role` — a generic escape hatch: the administrator types any raw office code and maps it to a role (a game value is required).
Both appear in the Role mappings page and in the server-type kind lists. The removal decision is still the owner's (`docs/INVESTIGATIONS_M2b.md`).
