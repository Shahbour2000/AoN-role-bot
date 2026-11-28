# M5b — skill-point War / Economy / Hybrid classification

Scope source: `docs/ROADMAP.md` §5.6 / §5.7 and the owner's answers of 2026-11-28. **No migration, no new dependency, no new endpoint.** The three role kinds `build_war`, `build_eco`, `build_hybrid` already exist (migration 0007) and keep their meaning; only the rule that decides them changed.

## 1. The rule (single implementation: `packages/core/src/builds.ts`)

| Item | Value | Source |
|---|---|---|
| Economic skills (5) | `energy`, `companies`, `entrepreneurship`, `production`, `management` | owner decision (§5.6) |
| War skills (9) | `health`, `hunger`, `attack`, `criticalChance`, `criticalDamages`, `armor`, `precision`, `dodge`, `lootChance` | owner decision (§5.6) |
| Not investable | `stamina` (`maxLevel` 0): counts for neither group | M5a probe |
| Cost of reaching level 1…10 | 1, 1, 2, 3, 4, 5, 6, 8, 9, 10 (same for every skill) | official wiki table, confirmed by the owner |
| Points invested at level L | 0, 1, 2, 4, 7, 11, 16, 22, 30, 39, 49 | sum of the costs |
| Budget | `B = 4 × (level − 1)` | official wiki: "4 skill points for each level above level 1" |
| Specialist | `points × 10 ≥ B × 7` (70 %, inclusive, integers only) | owner specification |
| Result | War if war points qualify; Economic if economic points qualify; otherwise Hybrid | – |

Unspent points stay in the denominator: a player who has spent little is **Hybrid** (owner decision Q7). Both groups cannot qualify at once because `W + E ≤ B` is validated first (70 % + 70 % > 100 %).

Skills are identified by `code`, never by position; array order is irrelevant.

## 2. When the result is `insufficient` (no role is changed)

`classifyBuild` returns `{ kind: 'insufficient', reason }` and the sync leaves **every** build role as it is. The reason is reported in the sync result as `build_insufficient:<reason>`.

| Reason | Meaning |
|---|---|
| `prestige_budget_unverified` | `prestige` is above 0. **The effect of Prestige on the skill-point budget is not known**, so nothing is concluded. Owner decision (2026-11-28): Prestige is not supported yet; revisit when players reach it |
| `prestige_invalid` | `prestige` missing, not a whole number, or negative (never silently treated as 0) |
| `level_invalid` / `budget_zero` | `level` missing, fractional, below 1 / level 1 (no points exist) |
| `skills_missing` | `skills` absent or not an array |
| `skill_missing` / `skill_duplicate` / `skill_unknown` / `skill_malformed` | one of the 15 expected skills is absent, listed twice, an unknown code (e.g. a skill added by a game update) or an unreadable entry. One unknown skill could move the class, so the whole result is withheld |
| `skill_level_invalid` / `skill_max_invalid` | level not a whole number in `0…maxLevel`; `maxLevel` not a whole number in `1…10` (no cost is known above 10) |
| `stamina_invalid` | `stamina` with a level or a `maxLevel` above 0 |
| `invested_exceeds_budget` | war + economic points above `4 × (level − 1)`: the data, the schedule or the budget is wrong, so nothing is trusted |

A failed / incomplete profile request is handled before this and also changes nothing (unchanged behaviour).

## 3. What changed in the code

| Area | File | Change |
|---|---|---|
| Classifier | `core/src/builds.ts` | rewritten: points, budget, integer 70 % rule, validation; old level-progress formula and the `unclassified` class removed |
| Profile model | `aon-client/src/mappers.ts` | `PlayerProfile` now carries `level` and `prestige` (real JSON numbers only, otherwise `null`) |
| Sync | `sync/src/member-sync.ts` | build block calls the new classifier with `skills`, `level`, `prestige`; the rest of the block (one role granted, the other two removed, nothing on doubt, nothing for an unconfigured class) is unchanged |
| `/profile` card | `bot/src/profile-card.ts` | shows the class plus the war / eco share of the budget in whole percent (display only) |
| Dashboard | `web/public/i18n.js` | the "How is the build decided?" texts (AR + EN) describe the new rule |
| Preview | `scripts/preview-builds.mts` | new **read-only** operator script (see §5) |

Not changed: role mappings, the `build_*` mapping tables and endpoints, every other role family, the sync engine outside the build block, the database.

## 4. Behaviour you will see after deploying (production-sensitive)

1. **The old rule is replaced at the next sync** (scheduled, `/sync`, single-user). The old rule judged "average level progress"; the new one judges the share of the points budget. Players can change class. A class change swaps roles exactly as before: one removal and one grant, then no further calls.
2. **Players who used to be "unclassified" (no role change) can now receive Hybrid**, because every player with valid data is War, Economy or Hybrid. Low-investment players become Hybrid by design.
3. **War now includes health, hunger, armor, dodge and lootChance** (the old rule excluded or split them differently), and `energy` is now economic.
4. **Players with Prestige above 0, level 1, or any data problem keep whatever build role they have.**
5. If only some of the three build roles are configured and a player's class has no role, nothing changes for that player (unchanged safety rule: the bot never guesses another build's role). A stale role can therefore remain until the missing role is configured.

Before deploying, run the preview (next section) on a few players of the Egypt server and compare with what you expect.

## 5. Verifying against real player data

Nothing here could be run against the live game from the development sandbox, so the real-data check is yours and takes a minute:

```
npx tsx scripts/preview-builds.mts <username> <username> ...
```

It calls only the public `GET /players/by-name/{username}` and `GET /players/{id}`, prints level, prestige, budget, war / economic points and the resulting class (or the exact `insufficient` reason), and writes nothing. Useful checks:

* a player who has spent **all** points and has Prestige 0 must show `war pts + eco pts = budget`. Any other result (more points than budget, or a total that is always a little short for fully-spent players) means the cost schedule or the budget differs from the wiki, and M5b must not be deployed until that is understood;
* a few players you know well should get the class you expect;
* a player with a skill code not listed above shows `skill_unknown`.

## 6. Tests

| Suite | What it proves |
|---|---|
| `core/test/builds.test.ts` (30) | constants, budgets, exact 70 % boundaries at levels 6 / 11 / 26 (war and eco), 79 vs 78 at level 29, same share vs same absolute points, every group member counts, Prestige handling, every invalid-data case, purity / determinism |
| `sync/test/builds.test.ts` (22) | the right single role per class, swap = one removal + one grant then zero calls, unrelated roles untouched, 8 kinds of bad data × 3 starting role sets change nothing and report the reason, failed profiles remove nothing, partial configuration, no build roles = no decision |
| `aon-client/test/mappers.test.ts` (+3) | real sample level 17 / prestige 0; only JSON numbers accepted |
| `bot/test/profile-card.test.ts` (2 replace 2) | card shows class and shares; nothing for insufficient data |

Replaced tests (they asserted the removed formula): `core/test/builds.test.ts` (whole file) and the `skill-based build on the card` block of `bot/test/profile-card.test.ts`.

## 7. Known limitations

* Prestige above 0 is unsupported (owner decision); the result is `insufficient` until the game's rule is documented.
* The cost schedule and the budget are the wiki values supplied by the owner; they have not been checked here against live data (see §5).
* Not verified: real Discord, the live game API, a real browser, production.
