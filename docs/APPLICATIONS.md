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
  pass **adopts** the channel by its marker instead of creating a second one.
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
the decision, the channel cleanup or the completion. Temporary errors retry 3 times.

## Completion after approval

Approval and its type specific work (citizenship: create the server link and sync roles; embassy: grant ambassador access) are separate steps. An
approved application stays "awaiting completion" until its registered, **idempotent** completer reports success, so a crash between the decision
and the grant is repaired on the next pass. Phase 1 registers no completers; approved rows simply wait.

## Wiring (next phases)

`reconcileApplications(deps)` should run at startup and about once a minute, `sweepAllOrphans(deps)` about once an hour. The Discord side is the
`ReviewGateway` port (`packages/sync/src/application-ports.ts`); the discord.js adapter, the review message, the buttons and the dashboard queue
arrive with Phase 2. The bot's invite permissions will gain Manage Channels then; servers that have not re-granted it fall back to dashboard-only
decisions (`missing_permission` is stored on the application).

## What Phase 1 does not do

No bot command, button, dashboard page or setting uses the engine yet. The discord.js adapter is not written, so nothing here has run against real
Discord.
