/**
 * The embassy TICKET (Phase 5). Members open it with the button of the embassy panel (`em:open`), exactly like the verification panel opens a verification ticket:
 * no slash command. The bot reads everything itself: the member's proven global identity, their game profile (the country they represent is DERIVED, never chosen),
 * their government office. The rules live in `@aon/sync` (`requestEmbassy`); this file only turns results into messages.
 *   always -> a numbered private review channel (`embassy-0001`) with Approve / Reject (the shared application engine). There is NO automatic approval: nothing is granted
 *             or created until an authorized reviewer approves.
 */
import { EMBASSY_PANEL_BUTTON_ID } from '@aon/core';
import { noChannelGateway, requestEmbassy, type EmbassyDeps, type RequestEmbassyResult } from '@aon/sync';
import type { BotDeps, ButtonInvocation, Reply } from './handlers.js';
import { t, type Lang, type MsgKey } from './messages.js';
import { esc } from './shared.js';
import { notice, type Tone } from './cards.js';

export const EMBASSY_OPEN_BUTTON = EMBASSY_PANEL_BUTTON_ID;
/** The Phase 4 "Apply" button of the retired `/embassy` command: messages that still carry it are answered, never acted on. */
export const LEGACY_EMBASSY_BUTTON = 'em:go';

function embassyDeps(deps: BotDeps): EmbassyDeps | null {
  if (!deps.embassyGateway) return null;
  return { db: deps.db, game: deps.game, discord: deps.discord, embassyGateway: deps.embassyGateway, reviewGateway: deps.reviewGateway ?? noChannelGateway, ...(deps.game.countryName ? { countryName: (id: string) => deps.game.countryName!(id) } : {}), ...(deps.now ? { now: deps.now } : {}), ...(deps.log ? { log: deps.log } : {}) };
}
const countryLabel = async (deps: BotDeps, id: string): Promise<string> => esc((await deps.game.countryName?.(id).catch(() => null)) ?? id);

/** Result -> message (private to the member). */
export async function embassyReply(deps: BotDeps, lang: Lang, r: RequestEmbassyResult): Promise<Reply> {
  const say = (tone: Tone, key: MsgKey, p: Record<string, string | number> = {}): Reply => notice(lang, tone, key, p);
  switch (r.status) {
    case 'guild_unknown': case 'not_country_server': return say('info', 'em_not_country_server');
    case 'no_identity': return say('info', 'em_no_identity');
    case 'unavailable': return say('warning', 'em_unavailable');
    case 'not_eligible': return say('failure', 'em_not_eligible');
    case 'own_country': return say('info', 'em_own_country');
    case 'embassy_inactive': return say('warning', 'em_inactive', { country: await countryLabel(deps, r.countryId) });
    case 'embassy_attention': return say('warning', 'em_misconfigured', { country: await countryLabel(deps, r.countryId), problems: r.problems.map((p) => t(lang, `em_problem_${p}` as MsgKey)).join(', ') || '—' });
    case 'embassy_not_configured': return say('warning', 'em_not_configured', { country: await countryLabel(deps, r.countryId) });   // the member is told to contact the administrators; WHAT is missing is shown to administrators in the dashboard
    case 'already_ambassador': return say('info', 'em_already', { country: await countryLabel(deps, r.authorization.countryId) });
    case 'duplicate': return say('info', 'em_duplicate', { n: r.application.seq });
    case 'created': return say('success', 'em_submitted', { n: r.application.seq });
  }
}

/** The panel button: opens (or returns) this member's embassy ticket. The identity comes from the interaction, never from the button. */
export async function handleEmbassyOpen(deps: BotDeps, inv: ButtonInvocation, lang: Lang): Promise<void> {
  const reply = (r: Reply) => (inv.reply ?? inv.update)(r);
  if (!inv.guildId) return reply(notice(lang, 'info', 'em_not_country_server'));
  await inv.deferReply?.();
  const d = embassyDeps(deps); if (!d) return reply(notice(lang, 'warning', 'em_unavailable'));
  const r = await requestEmbassy(d, { guildId: inv.guildId, discordUserId: inv.userId });
  if (r.status === 'created') { try { deps.onApplicationChange?.(); } catch { /* the worker polls anyway */ } }
  return reply(await embassyReply(deps, lang, r));
}
export async function handleLegacyEmbassyButton(inv: ButtonInvocation, lang: Lang): Promise<void> {
  return (inv.reply ?? inv.update)(notice(lang, 'info', 'em_use_panel'));
}
