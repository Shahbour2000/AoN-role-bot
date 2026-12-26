# Decisions

Product decisions taken by the owner, newest first. Each record: date, decision, effect, where it is enforced and tested, what is still open.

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

**Open (owner decision; current behaviour unchanged):**
1. Whether the rule covers the embassy registry and the general Ambassador role. They are not checked against role mappings.
2. Removing the Citizen mapping while two or more proxy countries share that role leaves them sharing it. Whether removal should be refused.
3. Several roles can be mapped to the own-country `citizen`; each of them counts as a Citizen role. Whether there should be only one.
