# Account verification and global linking (Phase 1)

## What changed
* A Discord account is linked to **one** Age of Nations account, and vice versa, **globally** (all servers). The database enforces it:
  `global_links` has partial unique indexes on `discord_user_id` and on `player_id` (active rows). A trigger on `account_links` makes
  it impossible to hold an active per-server link that disagrees with the global link.
* Ownership is proven by **renaming one of your own companies** so the name contains a one-time code. The bot reads the real company
  names from `GET /players/{userId}/companies?limit=50&offset=N` (paginated) and looks for the code. A name typed by the member,
  or a claim of ownership, is never evidence. `/link` is now an alias of `/verify`; the old name-only claim is gone.
* Verify once, then use any server: the first time a globally linked member uses the bot in another server (`/sync me`, `/profile`,
  `/link-status`, `/verify`, the panel button) the per-server link is created from the global one and roles are synced. No second
  ownership check. (The bot has no privileged member-join intent, so this is on first explicit use, not on join.)

## Flow
1. Member presses **Open verification ticket** on the panel (or runs `/verify username:<name>`); the bot resolves the player by name.
2. A ticket (private/ephemeral message) shows the code `AON-XXXXXXXXXX` (10 characters from a 31-symbol alphabet, about 49 bits) and the buttons
   **Check verification / New code / Close ticket**. The code is shown once; only `sha256(attemptId + code)` is stored.
3. The member renames a company in the game. **Check verification** fetches all pages of the player's companies, extracts every
   code-shaped token from each name, hashes it with the attempt id and compares in constant time.
4. On a match one transaction locks the attempt and both global identities, creates the global link (`company_verified`) and this server's
   link, closes the attempt and writes the audit event; roles are synced immediately.

## Protections (all enforced in the database or server code, not in the UI)
| Rule | Where |
|---|---|
| Code is random (`crypto.randomInt`), unique (unique hash), bound to attempt + Discord user + player | core `verification.ts`, `verification_attempts` |
| Expires after 30 minutes; one open ticket per member (new one supersedes) | `verification_attempts` + partial unique index |
| At most 10 checks per ticket, 20 s between checks (API caches 30 s); API outages and unreadable data do not consume a check | `beginCheck`/`endCheck` |
| At most 8 tickets per member per rolling 24 h | `createAttempt` |
| Only the ticket's owner can use its buttons (someone else's id is "not found") | `beginCheck` (`WHERE discord_user_id=`) |
| A code from another ticket never verifies (hash is bound to the attempt) | `hashVerificationCode` |
| Two members racing for one game account: exactly one wins; double-click cannot create two links | row locks + unique indexes (tested on PostgreSQL 16) |
| A **proven** link is never displaced by a server administrator. It moves only when the game account is proven again from another Discord account, after the member confirms "replace it?" | `createAttempt`, `completeVerification`, `forceLink` |
| An **unproven** link (legacy self-claim, staff approval, forced link) **is** replaced when the real owner proves ownership; its roles are removed; audited | `completeVerification` |
| Unlinking: members `/unlink` themselves (all servers). A server admin's unlink is **for that server only**; the link stays removed there until the member runs `/link`. It never releases a proof. Lost accounts move by a new proof (below); `scripts/recover-link.ts` remains for the operator | `unlinkGlobalSelf`, `unlinkWithRoles`, `recoverGlobalLink` |
| Every step is audited: `verification.opened / verified / expired / locked / cancelled / api_incomplete / panel_posted`, `link.global_materialized`, `link.displaced_by_verification`, `link.recovered` | `audit_events` |

## Moving a proven account to a new Discord account
- The new account runs `/link`, confirms "replace it?" (the old account is not named) and passes the company-code check.
- The proof is the reference: every server's link of that player moves to the new account. Synchronization then sets its roles.
- The old account's granted roles are removed by the bot right away (best effort): synchronization never visits a member without a link. Its ambassador authorizations move too: the old row is revoked (the clean-up worker takes roles and channel access off the old account) and a `granting` row is opened for the new account, whose office and country the lifecycle checks from the next run.
- Where the new account already had a row in the same server, that row is ended and audited as `link.merged_by_proof`.
- An administrator's unlink still holds in its server until `/link`, also after a move.

## Migration 0009 (forward-only, runs automatically at start)
Creates `global_links` and `verification_attempts`, adds `guilds.verification_channel_id`, widens `account_links.method` with `global_link`,
adds the guard trigger. **Existing links are preserved**: each distinct (Discord user, player) pair becomes a global link, marked
`legacy_unverified` (or `admin_forced` / `staff_approved`). Where one Discord user or one game account appears in conflicting links, the strongest
and oldest link is kept (greedy, admin > staff > self-claim) and each losing per-server link is set to `unlinked` with a reason and an
`link.migration_conflict_unlinked` audit event; **nothing is deleted**. Roles already granted by such a losing link stay on the member until
they are removed by hand (the sync no longer manages unlinked members).

## UNVERIFIED assumption: the companies response shape
The OpenAPI file declares the body of `/players/{id}/companies` as a free-form object and the repository has no sample. The client reads:
a list of company objects either as the top-level array or under `companies` / `items`; each with a string `name`; `id` and `ownerId` when present
(`ownerId` other than the player = ignored); `total` / `hasMore` when present. Anything else (no list, an entry without a string `name`) is
**incomplete**: nothing is verified, no check is used, the audit log gets `verification.api_incomplete` with the missing field names, and the member
is told to try later. To confirm the real shape run `scripts/probe-api.sh <username> <countryId>` (now also captures `player_companies.json`) and
send `api-samples/player_companies.json`; if the shape differs only `extractCompaniesPage` (about 20 lines) changes.

## Decisions taken (change on request)
* The ticket is an ephemeral Discord message flow with state in the database, not a private thread/channel: it needs no extra Discord permissions.
  The "ticket channel" is where the panel is posted (dashboard **Publish** button or `/admin verify-panel`). Staff-visible ticket threads can be added later.
* Per-server membership appears on first explicit use (no privileged intent). A `GuildMembers` intent would allow doing it on join.
* Legacy name-only links remain valid (marked `legacy_unverified`) until their owner is replaced by a real proof or they re-verify.


## The ticket panel: customise and publish from the dashboard
The public panel message (one embed + one button) is configured and published on the dashboard's **Verification** page. `/admin verify-panel` still works and runs the **same code**
(`publishVerificationPanel` in `@aon/sync`), so both paths produce the same message, the same duplicate protection and the same audit entry (`details.source` = `dashboard` or `command`).

| Setting | Rules |
|---|---|
| Embed title / description / footer | optional; blank = built-in default in the server (or panel) language; 256 / 4000 / 2048 characters; no control characters |
| Embed colour | `#RRGGBB`; default `#6D5DFB` |
| Thumbnail link | optional; `https://` only, no credentials. (The dashboard preview shows a placeholder: its CSP does not load external images; Discord shows the real image.) |
| Button text / emoji / colour | text up to 80 characters; one Unicode emoji or a custom emoji `<:name:id>` / `<a:name:id>`; blue, gray, green or red |
| Language of the default texts | server language, Arabic or English |

**What can never be configured:** the button's custom id (`vt:open`, fixed in `@aon/core`), link buttons, mentions (every panel message is sent with mentions disabled). Whatever the look, a click goes through the same
ticket flow and checks described above.

**Publishing.** The destination is always the server's configured verification channel (the request cannot pick another channel). The channel is validated server-side: it must be a text/announcement channel
of *this* server, and the bot needs View Channel, Send Messages and Embed Links there (a missing permission is reported by name). The bot remembers the message it posted (`verification_panels`):
* **Publish / Update** edits that message in place, so no duplicate appears; if it was deleted in Discord, a new one is posted.
* **Post as a new message** posts a fresh panel, then removes the old one (new first, so there is never a moment without a working panel).
* Changing the channel and publishing moves the panel (new channel first, old message removed afterwards, best effort).
* The page shows *Published in #channel*, an *Open in Discord* link, and whether the live message is *up to date* or *changed since publishing* (fingerprint of channel + content).
* Two simultaneous publishes in one server: one runs, the other gets "busy" (a database claim shared by all instances; see docs/CONCURRENCY.md, Phase 6.2).
* A panel posted **before** this version by `/admin verify-panel` is not tracked: the first dashboard publish posts a new one; delete the old message by hand. The old button keeps working.

Permissions: dashboard = same gate as every other settings route (Discord owner / Administrator / Manage Server, re-read from Discord, CSRF + same-origin on writes, per-session write rate limit). Trusted bot-administrator roles come in a later phase and will plug into this same gate.

## Optional: remove the server's "Unverified" role after a successful verification (M2a)
Many servers give every new member a role such as "Unverified" / "غير موثق". Dashboard -> **Verification** -> *Remove the "Unverified" role after verification*: a toggle plus a searchable role picker. **Off by default** for every server (existing installations change nothing).

When enabled, after a member verifies (a new verification **or** an existing global link activated in this server) the bot first runs the normal role synchronisation (citizen role etc.) and then removes the configured role if the member holds it. Rules:
* Only that one role is ever removed. The role must exist in this server, must not be `@everyone` or an integration role, must be below the bot's highest role, and must not be a role the bot manages for anything else (citizen, proxy, party, unit, president / leader / owner, build, military-rank roles). This is checked when saving, again right before removing, and in the other direction: once enabled, the mapping / rank / build / proxy writers refuse that role.
* If the role synchronisation did not complete (an error, or a planned role could not be written), the Unverified role is **kept** and the skip is written to the audit log, so nobody ends with neither role.
* A member who no longer holds the role costs no Discord call and is not an error. Repeating the step is harmless.
* A failure (missing permission, deleted role, Discord outage) never changes the verification result or the reply. Rate limits and 5xx errors are retried once. Everything is audited: `verification.unverified_removed`, `verification.unverified_removal_skipped` (with a reason), `verification.unverified_removal_failed` (with a reason); changing the setting is audited as `verification.unverified_role.set`.
* The setting belongs to one server; a verification or link activation in another server uses that server's own setting.
* Migration `0013` (two columns on `guilds`).

## Verification log channel and durable outbox (M2b)
Dashboard -> **Verification** -> *Verification log*: a toggle, a channel picker (text / announcement channels of THIS server) and a *Send a test message* button. **Off by default.** The log channel must differ from the ticket panel channel (refused in both directions, HTTP 409). Migration `0014` (two columns on `guilds` + the table `verification_log_events`).

**Events** (one embed each, Arabic or English according to the server language): `verified` (a NEW global link was created by proving company ownership; notes when an unproven legacy claim on that game account was displaced), `activated` (an EXISTING global link was activated in this server for the first time; says whether it was first verified in this server or in another one, never naming the other server), `locked` (an attempt was closed after too many unsuccessful checks, with the number of checks), `test` (the dashboard button). Each embed shows the Discord account, the Age of Nations account, the roles granted and removed by the role synchronisation, the synchronisation outcome and the result of the optional Unverified-role removal (M2a). **A verification code or its hash is never stored or shown**: the table has no such column and the payload only holds role ids and outcomes. Repeating `/verify` by an already activated member records nothing.

**Delivery (outbox):** the event row is written first, from the same code path that finishes the verification, and only then delivered by a worker (every 15 s and right after an event). A row is `pending` -> `sent` / `failed` / `skipped`.
* Reliable: a restart, a crash or a Discord outage loses nothing; claims use a lease (60 s) so two processes never send the same row; the Discord `nonce` (derived from the event id, with `enforce_nonce`) makes a re-send after a crash between "sent" and "marked sent" a no-op on Discord's side. Delivery is therefore at-least-once with duplicate suppression, not exactly-once.
* Retry: transient errors (5xx, network) retry after 30 s, 2 min, 10 min, 30 min, 2 h, 6 h, then the event is `failed` (7 attempts). A Discord rate limit waits for `Retry-After` and delays only that server's queue. Missing permissions / deleted or foreign channel are permanent for that run: the event is `failed`, audited (`verification.log.delivery_failed`, with the missing permission names) and **re-queued automatically when an administrator saves the setting again** (failed events of the last 24 h).
* The channel is read at delivery time (moving the channel redirects pending events; disabling skips them with `log_disabled`).
* Isolation: at most 5 events per server and 25 per pass are claimed, servers are processed independently, and one server's broken channel never delays another.
* Safety: a logging problem can never change a verification. Recording an event never throws, the reply does not wait for delivery and the worker has its own error handling. Retention: finished rows older than 90 days are pruned (pending rows never).
* Audit: `verification.log.set` (setting changed, with the actor), `verification.log.test`, `verification.log.delivery_failed`. The table itself is the history M3 will search.
* Permissions needed in the log channel: View Channel, Send Messages, Embed Links (the test button reports exactly which one is missing). Mentions in the embed never ping.


## Administrator approval (optional, per server)

When a server turns on *Require administrator approval for citizenship verification*, a successful verification (or a global link used in that server)
records the identity but does not create the server link or grant roles until an administrator approves. See `docs/APPLICATIONS.md`. With the setting
OFF (the default) everything above is unchanged.
