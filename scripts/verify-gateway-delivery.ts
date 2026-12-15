/**
 * Opt-in experiment for the OWNER, with a TEST bot and a TEST server (never production data): does one interaction reach BOTH of two gateway connections made with the same
 * token and no sharding? Run:  DISCORD_BOT_TOKEN=... npm run verify:gateway   then click any button or use any slash command of that bot in your test server.
 * It opens two connections inside this one process, prints for every interaction how many connections saw it, and stops after 5 interactions or 3 minutes.
 * It never prints the token. It does not answer interactions (Discord will show "interaction failed" to you: expected).
 */
import { Client, Events, GatewayIntentBits } from 'discord.js';

async function main(): Promise<number> {
  const token = process.env['DISCORD_BOT_TOKEN'];
  if (!token) { console.error('DISCORD_BOT_TOKEN is required (use a TEST bot)'); return 2; }
  const seen = new Map<string, Set<number>>(); const clients = [0, 1].map(() => new Client({ intents: [GatewayIntentBits.Guilds] }));
  clients.forEach((c, i) => c.on(Events.InteractionCreate, (it) => { const s = seen.get(it.id) ?? new Set<number>(); s.add(i); seen.set(it.id, s); console.log(JSON.stringify({ interaction: seen.size, connection: i })); }));
  await Promise.all(clients.map((c) => c.login(token)));
  console.log('two gateway connections are open: now click a button / use a command of the bot in your TEST server');
  const deadline = Date.now() + 3 * 60_000;
  while (Date.now() < deadline && seen.size < 5) await new Promise((r) => setTimeout(r, 500));
  const total = seen.size; const both = [...seen.values()].filter((s) => s.size === 2).length;
  console.log(JSON.stringify({ interactions: total, deliveredToBoth: both, deliveredToOne: total - both, verdict: total === 0 ? 'no interaction observed: nothing proven' : both > 0 ? 'DUPLICATE DELIVERY CONFIRMED' : 'no duplicate delivery observed' }));
  await Promise.all(clients.map((c) => c.destroy()));
  return 0;
}
main().then((c) => process.exit(c), (e) => { console.error(e instanceof Error ? e.message : 'failed'); process.exit(1); });
