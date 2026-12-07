# Embassies (Phase 4)

## Model
- `embassies`: a country server's registry. `country_id` = the REPRESENTED game country; `role_id`, `channel_id`, optional `category_id` reference resources that already exist in the server. Unique per (server, country), (server, role), (server, channel).
- `embassy_authorizations`: who is an ambassador and why: Discord user, game player, represented country, the eligible office that proved it, the deciding reviewer (or `system` when approval is off), the application (when there was one), `status` (`granting` -> `active` -> `revoked`), `last_verified_at`, grant attempts / error, revocation time and reason. One live (not revoked) row per member and embassy.
- Applications reuse the Phase 1 engine (`type = 'embassy'`, `subject` = represented country). Nothing about approval, review channels, counters, expiry or audit was duplicated.
- The database decides who is an ambassador. Discord roles and channel overwrites are only the effect.

## Eligibility (sync/src/embassy.ts)
Proven global link -> `playerProfile` (country) -> `governmentRoster(country)`. Eligible: president, vicePresident, ministerForeignAffairs. `unknown` (never approves, never revokes): API error or incomplete data, profile id mismatch, no country, roster of another country, an office we do not recognize, or the profile claiming an eligible office the roster does not confirm.

## Approval path
`/embassy` (dry run) -> button (submit, re-checks) -> [approval off: authorize + grant] or [approval on: application -> reviewer decision (precondition re-checks the game and the embassy) -> completer re-checks again, authorizes, grants]. Eligibility lost between decision and completion is a permanent completion failure: nothing is granted and the dashboard shows the reason. The applicant's "approved" message is sent when the decision is recorded, so in that narrow window they can be told "approved" and then not receive access; the dashboard shows it.

## Creating an embassy automatically (not implemented)
Safe creation needs configuration this project does not have yet: a role name / colour pattern, where the role sits in the hierarchy (it must stay below the bot), the channel name pattern, the permission overwrites for the new channel (who may see it besides the ambassador role), the category, and an explicit preview + confirm step with the bot permissions Manage Roles and Manage Channels. Until that is defined, create them in Discord and register them.

## Proposal for the lifecycle phase
All of it hangs off `embassy_authorizations`; revocation sets `status='revoked'` with a reason and then removes ONLY the two ambassador roles and that embassy's user overwrite (never other roles or channels). A periodic job re-checks live authorizations with `checkEmbassyEligibility`; only a definite `not_eligible` revokes, `unknown` leaves everything as it is.
- President / Vice President / Foreign Minister leaves office: definite `not_eligible` -> revoke. A second sync pass confirms before acting (two consecutive definite answers), to avoid acting on one bad roster.
- Player changes country: the profile country differs from the authorization country -> revoke.
- Embassy disabled: keep authorizations, stop granting; optional "revoke all" action for the administrator. Embassy role or channel deleted: mark the embassy misconfigured, do not revoke members, surface it in the dashboard.
- New ambassador replacing an old one: configurable per embassy, either coexist (the current behaviour, one live authorization per member) or single-seat (approving a new ambassador revokes the previous one after the new grant succeeded).
- Several eligible officials of one country: allowed today (each has their own authorization); single-seat is the option above.
- Needs: a `revoke` path in the grant engine, the periodic job, an audit event per revocation, and a notice to the member.
