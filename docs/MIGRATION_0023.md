# Migration 0023 (Phase 5) — notes

File: `packages/db/migrations/0023_embassy_lifecycle_templates.sql`. Additive and forward-only. **Apply it fresh**: an earlier draft of this migration was never delivered or applied.

## What it does
* `guilds.embassy_category_id` – the category for bot-created embassy channels.
* `embassies`: `role_id` / `channel_id` **lose NOT NULL** (a bot-created embassy exists while its resources are being made) with `CHECK (health <> 'ok' OR both set)`; new `health`, `health_problems`, `health_checked_at`, `role_origin`, `channel_origin` (default `manual`), provisioning attempt / error, deactivation record, **lease** (`provision_owner`, `provision_lease_expires_at`, `provision_fence`) and **intent** (`role_creating_since`, `channel_creating_since`) columns.
* `embassy_authorizations`: `current_office`, lifecycle lease (`lifecycle_claim_token/_expires_at`), `last_check_run`, streaks, last result / reason, `channel_access_granted`, revocation record (`revoked_by`, `revoked_state`, `revocation_state`, attempts, error, next attempt, notice state).
* Triggers `applications_embassy_manual`, `embassy_auth_manual`: refuse any **new** automatic (`system`) embassy approval / authorization. Triggers (not `CHECK … NOT VALID`) on purpose: a NOT VALID check is still evaluated whenever an old row is updated, which would break Phase 4 rows.
* `embassy_panels` (panel channel, texts, published-message record, **review-message wording**).
* `template_runs` (+ lease / fence, one active run per server), `template_run_steps`, `template_run_events` (append-only, trigger-enforced), `template_resources` (only resources the bot **created**; unique per server and per Discord id).

## Existing data
Rows are never rewritten. Two `UPDATE`s touch Phase 4 authorizations only: `channel_access_granted = true` for active ones (Phase 4 always added the user overwrite, so a revocation may now take it back) and `current_office = office`. Every existing embassy gets `health='ok'`, origins `manual`. Existing authorizations approved automatically in Phase 4 stay `system`-decided and keep working (updates, revocation); they appear as "automatic" in the history. Existing ambassadors are checked by the next scheduled synchronization runs.

## Verified
`migrate.test.ts` builds the schema exactly as Phase 4 shipped it, inserts embassies / authorizations, applies 0023 and checks: data unchanged, defaults, backfills, new constraints, triggers (old `system` rows updatable, new ones refused), one active template run, append-only log. Run on PGlite **and** PostgreSQL 16.

## Rollback
Forward-only like the previous migrations. To go back, restore the database backup taken before deploying. (The new tables and columns are unused by Phase 4 code, but Phase 4 code would not know the embassy health / lease rules; do not run Phase 4 code against a migrated database that already holds bot-created embassies, whose `role_id` / `channel_id` may be NULL.)
