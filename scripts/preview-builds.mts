/**
 * READ-ONLY preview of the M5b build classification on REAL players. It changes nothing: no database, no Discord, no roles.
 * Use it BEFORE deploying M5b to see what the new rule would decide for the players of your server.
 *
 *   npx tsx scripts/preview-builds.mts <username> [<username> ...]
 *   AON_API_BASE=https://app.ageofnations.world/api/v1   (default)
 *
 * Per player it prints: level, prestige, budget (4 x (level - 1)), war / economic points, their share of the budget, and the class
 * (or `insufficient` with the exact reason, which means the bot would change NO role for that player). 2 requests per player, 1.2 s apart
 * (the API allows 60 requests per minute per IP).
 */
import { budgetShare, classifyBuild } from '@aon/core';

const base = process.env['AON_API_BASE'] ?? 'https://app.ageofnations.world/api/v1';
const names = process.argv.slice(2);
if (!names.length) { console.error('usage: npx tsx scripts/preview-builds.mts <username> [<username> ...]'); process.exit(2); }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const get = async (path: string): Promise<unknown> => {
  const res = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${path}`);
  return res.json();
};
const rows: string[][] = [['player', 'level', 'prestige', 'budget', 'war pts', 'eco pts', 'war %', 'eco %', 'class']];
for (const name of names) {
  try {
    const found = (await get(`/players/by-name/${encodeURIComponent(name)}`)) as Record<string, unknown>;
    const id = typeof found['id'] === 'string' ? found['id'] : null;
    if (!id) { rows.push([name, '-', '-', '-', '-', '-', '-', '-', 'not found']); continue; }
    await sleep(1200);
    const p = (await get(`/players/${encodeURIComponent(id)}`)) as Record<string, unknown>;
    const r = classifyBuild({ skills: p['skills'], level: p['level'], prestige: p['prestige'] });
    const known = r.budget !== null && r.warPoints !== null && r.ecoPoints !== null;
    rows.push([name, String(p['level'] ?? '?'), String(p['prestige'] ?? '?'), String(r.budget ?? '-'), String(r.warPoints ?? '-'), String(r.ecoPoints ?? '-'),
      known ? `${budgetShare(r.warPoints!, r.budget!)}` : '-', known ? `${budgetShare(r.ecoPoints!, r.budget!)}` : '-', r.kind === 'insufficient' ? `insufficient (${r.reason}) - no role change` : r.kind]);
  } catch (e) { rows.push([name, '-', '-', '-', '-', '-', '-', '-', `error: ${(e as Error).message}`]); }
  await sleep(1200);
}
const w = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
for (const r of rows) console.log(r.map((c, i) => c.padEnd(w[i]!)).join('  '));
