# CLAUDE_CHANGELOG

Open work for the Claude session that develops the AoN Role Bot. This file holds only what still needs you: an
item is removed once it is done or taken. What shipped, and why, is in `CHANGELOG.md` and `docs/DECISIONS.md`.

- Newest at the top, dated `YYYY-MM-DD`, one entry per item.
- Each entry says what to do, which files it touches, and what "done" means.
- An open decision is one nobody has made yet. Do not close one by guessing: ask the owner, or leave it.

---

## 2026-12-31 — a durable queue for role removal after an identity change

Today `db/src/links-repo.ts:143` and `db/src/global-links-repo.ts:87` clear `managed_role_ids` inside the same transaction that ends the link, and `bot/src/shared.ts:7-16` then removes the roles best-effort: if `assignableRoles` fails, every removal is skipped silently, and a failed role is only logged. Nothing retries and the record of what to remove is gone, so an unlinked member can keep the roles that grant access (also for the displaced and merged cases in `bot/src/verification.ts:146-147` and the dashboard's `onUnlinked` in `bot/src/main.ts:171`).

Copy the pattern that already exists for embassies: `db/src/embassies-repo.ts:409-419` (`listPendingRevocations`), `recordRevocationResult`, and the worker pass in `sync/embassy-lifecycle.ts`. Suggested shape: a table (guild_id, discord_user_id, role_ids, state, attempts, next_attempt_at) written in the same transaction before `managed_role_ids` is cleared, and a worker pass with a lease and backoff. Acceptance: with Discord returning 500 on the first attempt, the roles are removed on the retry and the dashboard can see the pending row. Needs a migration, so it is a plan item, not a review fix.
