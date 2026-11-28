/**
 * Player build classification (War / Economy / Hybrid) from SKILL POINTS (milestone M5b).
 * ONE shared, pure implementation used by the bot (sync + /profile), the dashboard API and the tests.
 *
 * INPUT  : `skills` of `GET /players/{id}` (items `{ code, level, maxLevel }`), the profile `level` and the profile `prestige`.
 *
 * SKILL GROUPS (owner decision, M5a evidence):
 *   economic : energy, companies, entrepreneurship, production, management
 *   war      : health, hunger, attack, criticalChance, criticalDamages, armor, precision, dodge, lootChance
 *   neither  : stamina (maxLevel 0, not upgradeable)
 *   any other code => the data is not understood => `insufficient` (never counted silently).
 *
 * COST SCHEDULE (owner, from the official wiki; same for every skill): the cost of reaching level 1..10 is 1,1,2,3,4,5,6,8,9,10.
 *   Points invested in a skill at level L = the sum of the first L costs (0,1,2,4,7,11,16,22,30,39,49).
 *
 * BUDGET : the wiki gives 4 skill points for each level above level 1  =>  B = 4 × (level − 1). Unspent points stay in the denominator.
 *
 * RULE (integer arithmetic only, no floating point):  W = war points, E = economic points
 *   war    : W × 10 ≥ B × 7        eco : E × 10 ≥ B × 7        hybrid : neither
 *   (70 % is inclusive. Both cannot hold at once because W + E ≤ B is validated first.)
 *
 * PRESTIGE: the effect of Prestige on the budget is UNKNOWN (no authoritative source yet). Only `prestige === 0` is supported;
 *   any other value (or a missing / malformed one) is `insufficient`, so roles are never changed on a guess. Revisit when Prestige exists.
 *
 * SAFETY: any doubt (missing / malformed / duplicated / unknown skill, level or maxLevel out of range, invested > budget, level 1)
 *   returns `insufficient` with a machine-readable `reason`; callers must then change NO role. Pure, deterministic, never throws.
 */
export const ECO_SKILLS = ['energy', 'companies', 'entrepreneurship', 'production', 'management'] as const;
export const WAR_SKILLS = ['health', 'hunger', 'attack', 'criticalChance', 'criticalDamages', 'armor', 'precision', 'dodge', 'lootChance'] as const;
export const NON_INVESTABLE_SKILLS = ['stamina'] as const;

/** Cost of reaching level 1..10 (index 0 = level 1). Verified against the official wiki by the owner. */
export const SKILL_COSTS: readonly number[] = [1, 1, 2, 3, 4, 5, 6, 8, 9, 10];
/** CUMULATIVE_POINTS[L] = points invested in a skill that is at level L (0..10). */
export const CUMULATIVE_POINTS: readonly number[] = SKILL_COSTS.reduce<number[]>((acc, c) => [...acc, acc[acc.length - 1]! + c], [0]);
export const MAX_SKILL_LEVEL = SKILL_COSTS.length;
export const POINTS_PER_LEVEL = 4;
/** Share needed for a specialist build: spent × 10 ≥ budget × 7 (70 %). */
export const SPECIALIST_NUMERATOR = 7;
export const SPECIALIST_DENOMINATOR = 10;

export type BuildKind = 'war' | 'eco' | 'hybrid';
export type BuildClass = BuildKind | 'insufficient';
export const BUILD_KINDS: readonly BuildKind[] = ['war', 'eco', 'hybrid'];

export type BuildReason =
  | 'skills_missing' | 'skill_missing' | 'skill_duplicate' | 'skill_unknown' | 'skill_malformed' | 'skill_level_invalid' | 'skill_max_invalid' | 'stamina_invalid'
  | 'level_invalid' | 'budget_zero' | 'prestige_invalid' | 'prestige_budget_unverified' | 'invested_exceeds_budget';

export interface BuildInput { skills: unknown; level: unknown; prestige: unknown }

export interface BuildResult {
  kind: BuildClass;
  /** Why the result is `insufficient` (null for a definite build). */
  reason: BuildReason | null;
  /** B = 4 × (level − 1); null when it could not be determined. */
  budget: number | null;
  /** Points invested in war / economic skills; null unless the data was valid. */
  warPoints: number | null;
  ecoPoints: number | null;
}

const WAR = new Set<string>(WAR_SKILLS);
const ECO = new Set<string>(ECO_SKILLS);
const NON = new Set<string>(NON_INVESTABLE_SKILLS);
const bad = (reason: BuildReason, budget: number | null = null): BuildResult => ({ kind: 'insufficient', reason, budget, warPoints: null, ecoPoints: null });
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);

/** Points budget of a player at `level` (integer ≥ 1), prestige 0. */
export const skillBudget = (level: number): number => POINTS_PER_LEVEL * (level - 1);

export function classifyBuild(input: BuildInput): BuildResult {
  const { skills, level, prestige } = input ?? ({} as BuildInput);

  // Prestige first: its effect on the budget is unknown, so nothing may be concluded for such a player.
  if (!isInt(prestige) || prestige < 0) return bad('prestige_invalid');
  if (prestige > 0) return bad('prestige_budget_unverified');
  if (!isInt(level) || level < 1) return bad('level_invalid');
  const budget = skillBudget(level);
  if (budget <= 0) return bad('budget_zero', budget);                   // level 1: no points exist, nothing to divide
  if (!Array.isArray(skills)) return bad('skills_missing', budget);

  const seen = new Map<string, { level: unknown; maxLevel: unknown }>();
  for (const s of skills) {
    if (!s || typeof s !== 'object' || typeof (s as { code?: unknown }).code !== 'string') return bad('skill_malformed', budget);
    const { code, level: lv, maxLevel } = s as { code: string; level: unknown; maxLevel: unknown };
    if (!WAR.has(code) && !ECO.has(code) && !NON.has(code)) return bad('skill_unknown', budget);
    if (seen.has(code)) return bad('skill_duplicate', budget);
    seen.set(code, { level: lv, maxLevel });
  }

  let war = 0; let eco = 0;
  for (const code of [...WAR_SKILLS, ...ECO_SKILLS, ...NON_INVESTABLE_SKILLS]) {
    const s = seen.get(code);
    if (!s) return bad('skill_missing', budget);
    if (NON.has(code)) { if (s.maxLevel !== 0 || s.level !== 0) return bad('stamina_invalid', budget); continue; }   // never counted
    if (!isInt(s.maxLevel) || s.maxLevel < 1 || s.maxLevel > MAX_SKILL_LEVEL) return bad('skill_max_invalid', budget);
    if (!isInt(s.level) || s.level < 0 || s.level > s.maxLevel) return bad('skill_level_invalid', budget);
    if (WAR.has(code)) war += CUMULATIVE_POINTS[s.level]!; else eco += CUMULATIVE_POINTS[s.level]!;
  }

  if (war + eco > budget) return bad('invested_exceeds_budget', budget);   // inconsistent data: the budget or the schedule is wrong, so trust nothing
  const qualifies = (points: number) => points * SPECIALIST_DENOMINATOR >= budget * SPECIALIST_NUMERATOR;
  const kind: BuildKind = qualifies(war) ? 'war' : qualifies(eco) ? 'eco' : 'hybrid';
  return { kind, reason: null, budget, warPoints: war, ecoPoints: eco };
}

/** Whole-number percentage of the budget (display only; the classification never uses it). */
export const budgetShare = (points: number, budget: number): number => (budget > 0 ? Math.floor((points * 100) / budget) : 0);
