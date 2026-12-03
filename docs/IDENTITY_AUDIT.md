# Global identity audit (Phase 1)

**Finding: the global identity already exists** (migration 0009, `global_links`). Phase 1 therefore adds no identity table; it pins the invariants
the embassy feature will rely on and adds one helper.

## What exists

- `global_links`: one active row per Discord account and per game account (two partial unique indexes on `status = 'active'`).
- `account_links` (per server) is derived from it by `ensureGuildLink`; a trigger (`account_links_global_guard`) refuses any active per-server link that
  disagrees with the global identity.
- Self-service unlink (`unlinkGlobalSelf`) ends the global link and every server link; operator recovery (`recoverGlobalLink`) runs from the host only.
- Methods: `company_verified` is real proof of ownership. `admin_forced`, `staff_approved` and `legacy_unverified` are not and can be displaced by a proof.

## Added in Phase 1

- `getProvenGlobalLinkForUser(db, discordUserId)`: the global link **only when** it is `company_verified`. Anything that grants authority across servers
  (embassy ambassadors) must use this, never `getGlobalLinkForUser`. A forced, staff-approved or legacy link says who an administrator *believes* the
  member is, not that the member owns the account. Members with such a link must complete the company-name proof before an embassy application.
- `test/identity-invariants.test.ts` pins: no second active link per Discord account or game account; per-server links cannot disagree; one global link
  serves several servers independently; only `company_verified` is proof; after an unlink nothing proven remains and the game account is free again.

## Rules for Phase 3 and 4 (embassy)

1. Read the identity with `getProvenGlobalLinkForUser`. Do not create per-server links or citizen roles in the host server for an embassy applicant.
2. Take the country and office from the live game profile and government roster on every check; never from Discord roles or user input.
3. A game API failure or an incomplete roster means "unknown": never approve and never revoke.
4. A server's citizenship decision and an embassy decision are independent applications with their own state.
