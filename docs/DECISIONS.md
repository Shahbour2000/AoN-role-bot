# Decisions

Product decisions taken by the owner, newest first. Each record: date, decision, effect, where it is enforced and tested, what is still open.

## 2026-12-26: one Citizen role; embassy roles and shared-link removal unchanged

The owner answered the three questions left open on 2026-12-25.

**1. One Citizen role only.** Adding a Citizen role (`citizen` with no game reference) while another Discord role already is the Citizen role is
refused with `citizen_already_set` (HTTP 409), under the guild lock. The message names the role that holds it. Saving that same link again is
still allowed.

**Moving the Citizen role** is a remove, then an add: remove the Citizen link, then link Citizen to the other role. There is no one-step
replace (`setIdentityRole` handles the party and unit roles only). Proxy countries that shared the old role **stay on the old role** until each
is saved again with the new one. While two or more stay there, they share a role that is no longer the Citizen role; that share is kept, and no
new link like it can be added.

**Existing data:** no migration. A server that already has two Citizen roles keeps both and both keep synchronising; no further one can be added.

**2. Embassy roles stay outside the one-role rule.** The general Ambassador role is one role for ambassadors of any country, and a given
embassy's role is taken only by that country's ambassadors. Behaviour unchanged.

**3. Removing a shared Citizen link is allowed.** Nothing is refused and the proxy countries keep the role. The owner notes that the bot gives
the citizen role back on the next sync. Behaviour unchanged.

**Enforced in** `addRoleMapping` in `packages/db/src/guild-repo.ts` (point 1).
**Tested in** `packages/db/test/role-exclusive.test.ts`, `packages/web/test/role-exclusive-web.test.ts` and
`packages/sync/test/proxy-identity.test.ts`.

**Open:** none from these three questions.

## 2026-12-25: one Discord role serves one office or membership

**Decision (owner).** "In my server every office has its own role, and a party member's role is not removed from anyone unless he leaves the
party. So code that allows sharing is doing something he does not do and does not want." One exception (owner, second message): "The only role
that may be linked to more than one office is the Citizen role, because we link it to the Egyptian nationality office and to the office of any
other country's proxy nationality. Other than that, no repeated link at all."

**Effect.** Creating or changing a role mapping is refused when the Discord role already holds another one in the same server. The refusal names
the role, the existing link and what to do.

**The Citizen role** is the role stored as mapping kind `citizen` with no game reference. It is recognised by that row, not by a role name. It may
also hold `proxy_citizen` mappings, any number of them. A `citizen` mapping for a specific country is not the Citizen role. Two proxy countries
cannot share a role unless it is the Citizen role.

**Already exclusive before this decision** (checks unchanged): build roles, military-rank roles and the Unverified role.

**Enforced in** `linkForbidding` in `packages/db/src/guild-repo.ts`, under the guild lock. No database constraint and no migration.
**Tested in** `packages/db/test/role-exclusive.test.ts` and `packages/web/test/role-exclusive-web.test.ts`.

**Existing data** is not changed. A share stored earlier keeps synchronising; re-saving it unchanged is allowed; no new one can be added.

**Open:** nothing. The three questions first listed here were answered on 2026-12-26 (above).
