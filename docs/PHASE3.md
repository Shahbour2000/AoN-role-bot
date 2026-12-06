# Phase 3: dashboard and role management

## Party roles
Country servers: `country_party_member` (one role per party, `game_ref` = party id) and `country_party_president` (one shared role). The sync evaluates membership from the player's current party, so a switch removes the old role and adds the new one in the same run, and a leader holds the membership role plus Party President. Losing the leader role only affects Party President.
Party Treasurer / Council: party servers only (`party_role` with the game's own values `treasurer`, `council`, `officer`). The kinds `country_party_treasurer` / `country_party_council` (migration 0017) stay valid in the database but are retired: `isRetiredCountryKind`, excluded in `member-sync.ts`, refused by `KINDS_BY_TYPE`. No cleanup migration: a stray row is harmless and can be deleted from the dashboard mappings list.

## Role mapping without Game Value
`role_mappings.game_ref` is unchanged. It is now filled by selection: party role from `PARTY_ROLE_VALUES`, party / unit from the entity pickers, `government_role` from the codes the last sync observed (`seenRoles.governmentUnknown`). All other kinds need no value.

## Rank names
Stored in `name_ar` / `name_en` as before. `rankDisplayName(rank, lang)` (core) compares them with the shipped default of the rank key: untouched = localized default, customised = shown as stored in every language. The dashboard writes a typed name to both fields.

## Layout contract
`.sidebar` does not scroll; `.nav` (flex 1, min-height 0, overflow-y auto) scrolls; `.sidebar-foot` is `flex: none`. Covered by a CSS test.
