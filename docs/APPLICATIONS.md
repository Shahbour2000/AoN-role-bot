# Application engine (Phase 1)

One shared engine for every request that needs an administrator's decision. **Citizenship** (Phase 2) and **embassy** (Phase 4) are its first two
types; more can be added without a new state machine. Phase 1 delivers the engine only: nothing in the bot or dashboard calls it yet, so no
existing behaviour changes.

## Principles

- **The database is the truth.** A Discord review channel is a *view* of an `applications` row. If the channel disappears, the row survives and the
  reconciler repairs it; if the row is decided, the channel is queued for deletion in the same statement.
- **Decisions are final.** `pending` is the only state with outgoing transitions (`approved`, `rejected`, `expired`, `cancelled`). A trigger refuses
  any later change of outcome, reviewer, time or identity, even from raw SQL. "Reopening" creates a *new* application (`reopened_from`).
- **One winner.** `decideApplication` takes a row lock; of two reviewers clicking at once exactly one wins and the other is told who.
- **Server isolation.** Every lookup includes the server id: a reviewer of server A can neither read nor decide server B's application.
- **Nobody reviews their own application** (enforced in `canReview`, in `decideApplication` and by a table constraint).

## Tables (migration 0020, additive)

| Table | Purpose |
|---|---|
| `guilds` (+4 columns) | `citizenship_approval_required` and `embassy_approval_required` (both default **false**), `application_expiry_days` (default 7, 1-60), `application_review_category_id` |
| `applications` | One row per request: type, per-server sequence, status, applicant, game player id, type specific `subject` / `payload`, expiry, decision (who, when, reason), channel bookkeeping, notice bookkeeping, completion bookkeeping |
| `application_counters` | Per `(server, type)` counter. Allocated in the same transaction as the row: concurrent submissions never share a number and a failed insert leaves no gap |
| `application_events` | Append-only history of everything that happened to an application (also mirrored by key `audit_events`) |

Unique index: one **open** application per `(server, type, applicant, subject)`. A double click or a second submission gets the first one back
(`DUPLICATE_PENDING`). For embassies `subject` will be the represented country, so one member can hold one open request per country.

## Numbering and channel names

`citizenship-0001`, `citizenship-0002`, ... and `embassy-0001`, ... Numbers are per server and per type, zero padded to four digits, and keep growing
beyond 9999.

## Review channel lifecycle (`channel_state`)

`none` (dashboard-only) -> `pending_create` -> `open` -> `pending_delete` -> `deleted`, plus `failed` (gave up after 5 attempts; decisions continue
from the dashboard; an administrator can requeue).

- Channel topic carries a hidden marker `aon-app:<application id>`. If the bot crashes after creating a channel but before saving its id, the next
  pass **adopts** the channel by its marker instead of creating a second one. Before every Discord call the worker records its **intent**
  (`channel_creating_since`); after an ambiguous failure (network error, timeout, 5xx) the next attempt waits 2 minutes from that intent and looks for the marked
  channel first. A rejection Discord reports outright (rate limit, missing permission, unknown target) withdraws the intent of the attempt that recorded it.
- **Several instances (Phase 6.1):** the create / delete / health-check work is *claimed* (lease 5 min + fence); see `docs/CONCURRENCY.md`. A second channel with the
  same marker (the narrow window described there) is logged and left alone, never deleted automatically.
- If the application is decided while the channel is still being created, the channel is deleted right away and its id is never stored.
- An open channel or message deleted by hand is recreated while the application is pending. A health check that cannot reach Discord changes nothing.
- Failures back off (30 s, 2 min, 10 min, 30 min, 2 h) and honour Discord's `Retry-After`. A rate limit pauses only that server for the pass.
- `sweepOrphanChannels` deletes marker channels whose application is finished, adopts one for a pending application, and only **reports** a marker
  with no matching row (a restored backup must never lead to deleting what cannot be accounted for).

## Who may decide

`canReview`: Manage Server / Administrator (as computed by Discord for the interaction) **or** a trusted bot-administrator role, evaluated at click
time on the server side. Seeing the channel is not authorization. Buttons carry only `ap:<approve|reject>:<application id>`; the type, server and
applicant are always re-read from the database.

## Applicant notice (DM)

Queued in the same statement as the decision (`notice_state = pending`). Closed DMs are recorded as `failed` and shown to reviewers; they never block
the decision, the channel cleanup or the completion. Temporary errors that the sending worker itself observed retry 3 times.

**Several instances (Phase 6.1).** The notice is claimed (lease 2 min + fence), so two instances never send the same DM. The intent (`notice_sending_since`)
is written before the request. If a claim is found expired with the intent still set, the previous worker stopped while the request may have been in flight;
whether the DM arrived cannot be known, so it is **never resent automatically**: the notice becomes `failed` with `notice_error = interrupted_unconfirmed`
and an `application_events` row `notice_unconfirmed`. Reviewers see it in the dashboard with a warning and a retry button.

### Manual retry of an unconfirmed notice

Only an `interrupted_unconfirmed` notice can be retried; a closed-DM failure is a definite failure and is not offered. The administrator must acknowledge that **the
original message may already have been delivered and a retry may send the applicant a duplicate** (a confirmation dialog in the dashboard; the API requires it too).

`POST /api/guilds/:guildId/applications/:applicationId/retry-notice` with the body `{ "acknowledgeDuplicate": true }` (nothing else is accepted).

| Response | Meaning |
|---|---|
| `200 { ok, requested: true, notice: "pending" }` | the notice was requeued; the worker delivers it once (claimed like any notice) |
| `200 { ok, requested: false, notice: "pending" }` | it was already requeued (a second click or a simultaneous request): nothing changed, no second audit entry |
| `409 not_retryable` | the notice is not an unconfirmed one |
| `404 not_found` | no such application **in that server** |
| `422 duplicate_warning_required` | the acknowledgement is missing or the body is not exactly as above |
| `401` / `403` | not logged in / no dashboard access to that server |

**Permission:** the same as the other application retries (`write: true`): a dashboard-authorised member of **that** server, i.e. the owner / Administrator /
Manage Server, or a holder of a trusted bot-administrator role of that server. It is not restricted to Manage Server and no separate permission exists for it. It is
scoped to the server in the URL and the session's access to it; an administrator of another server cannot reach it, and the row lookup also requires the
server id, so a wrong-server URL returns 404.

**Audit and history:** the row lock serializes simultaneous requests (exactly one is applied). An `application_events` row `notice_manual_retry` records the
actor, the time, the previous attempts and error, and the warning. `application_events` is append-only (a trigger forbids updates and deletes), so the original
`notice_unconfirmed` event and every later attempt remain. A worker never retries such a notice by itself, however often it runs.

## Completion after approval

Approval and its type specific work (citizenship: create the server link and sync roles; embassy: grant ambassador access) are separate steps. An
approved application stays "awaiting completion" until its registered, **idempotent** completer reports success, so a crash between the decision
and the grant is repaired on the next pass. Phase 1 registers no completers; approved rows simply wait.

**Several instances (Phase 6.1).** Completion is claimed (lease 10 min + fence): two instances do not run the same completion at the same time. A completer that is
still running when its lease expires may run a second time elsewhere (completers are idempotent by contract); only the holder of the current fence can record the
result, so the history shows one `completed`.

## Phase 2: citizenship approval (what is wired now)

**Setting** (dashboard, Citizenship requests page; Manage Server / Administrator only): *Require administrator approval for citizenship verification*,
default **OFF**, plus the expiry (1-60 days, default 7) and an optional category for review channels. With it OFF nothing changes.

**Flow with the setting ON**
1. The member proves their game account exactly as before (company-name check), or already has a global link from another server.
2. The **global identity** is recorded (identity is not citizenship). **No server link and no roles** are created; the Unverified role stays.
3. An application is opened (`citizenship-0001`...) and the member is told. Asking again returns the same open request.
4. If the bot has the channel permissions, a private channel is created for the applicant, the server's administrator roles and the bot, with the review
   message (Discord mention and username, in-game name and id, profile link `https://app.ageofnations.world/player/{id}`, verification status,
   submission and expiry times) and **Approve / Reject** buttons. Without them the request is decided from the dashboard and the reason is stored.
5. A decision comes from the buttons or from the dashboard; both call the same rules (`reviewApplication`): Manage Server / Administrator or a trusted
   bot-administrator role, never the applicant, one winner, this server only. **Approval is refused if the applicant's game-account link changed since
   they applied** (rejection is still possible).
6. The decision is saved first; the **completion** then creates the server link, syncs roles (citizen role and everything the server maps), removes the
   Unverified role and logs the verification event. It is retried (2 min x attempts, 5 attempts) until it succeeds, so a crash cannot leave an approved
   member without roles. The channel is deleted and the applicant gets a DM (closed DMs are recorded, never block anything).

**Not affected:** members who are already linked in the server, administrators' forced links, other servers, the sync, the party / unit / government roles.
Turning the setting OFF again lets waiting members in on their next use of the bot.

**Dashboard** (Community > Citizenship requests): the settings card, the permission status of the bot, the queue (pending by default) with the applicant,
player, profile link, verification, time left, decided-by and reason, Approve / Reject with confirmation (a rejection may carry a reason the applicant
is told), Retry for a failed channel or completion, Reopen for an expired / rejected / withdrawn request (creates a new linked request).

**Runtime:** the bot starts `startApplicationWorker` (reconcile at start, every minute and right after a new request or decision; orphan sweep hourly).
Migration `0021` adds `completion_next_attempt_at`. `0020` is unchanged from Phase 1.

**Invite permissions** now include Manage Channels, View Channels, Send Messages, Embed Links and Read Message History next to Manage Roles
(`INVITE_PERMISSIONS`, 268520464). Servers that installed the bot earlier keep working; until an administrator re-grants Manage Channels, requests are
decided from the dashboard. The adapter refuses to delete any channel that does not carry the application marker.

**Known limitation:** a member whose only link is the global one (waiting for approval) has no server link, so `/unlink` in that server has nothing to
remove; they can still unlink from a server where they are linked, or an administrator rejects the request.

## Wiring notes

`reconcileApplications(deps)` should run at startup and about once a minute, `sweepAllOrphans(deps)` about once an hour. Any number of instances may run them against
one database (Phase 6.1); `deps.instanceId` only names the instance in lease records, ownership is decided by the fence. The Discord side is the
`ReviewGateway` port (`packages/sync/src/application-ports.ts`); the discord.js adapter, the review message, the buttons and the dashboard queue
arrive with Phase 2. The bot's invite permissions will gain Manage Channels then; servers that have not re-granted it fall back to dashboard-only
decisions (`missing_permission` is stored on the application).

## Still to come

Embassy applications (Phase 4) reuse this engine with their own preconditions and completer. The discord.js adapter has been exercised only against
fakes of the discord.js objects it uses, never against real Discord.

## Embassy applications (Phase 5)
Embassy applications are opened from the embassy panel button, are **always** decided by a reviewer (no automatic approval; enforced in the database) and use this engine unchanged: numbering, private review channel, Approve / Reject, expiry, duplicate / race protection. The review message wording is configurable (`embassy_panels.review_*`). See docs/EMBASSIES.md.
