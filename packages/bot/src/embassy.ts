/**
 * `/embassy`: the member-facing embassy application. Two steps, each re-reading everything from the game and the database:
 *   1. the command CHECKS (identity -> current game profile -> country -> office -> embassy) and shows what would happen, creating nothing;
 *   2. the button SUBMITS and runs the same checks again (state can change between the two) before authorizing or opening a review.
 * The rules live in `@aon/sync` (`requestEmbassy`); this file only turns results into messages.
 */
import { noChannelGateway, requestEmbassy, type EmbassyDeps, type RequestEmbassyResult } from '@aon/sync';
import type { BotDeps, ButtonInvocation, Reply } from './handlers.js';
import { t, type Lang, type MsgKey } from './messages.js';
import { esc } from './shared.js';

export const EMBASSY_BUTTON = 'em:go';

function embassyDeps(deps: BotDeps): EmbassyDeps | null {
  if (!deps.embassyGateway) return null;
  return { db: deps.db, game: deps.game, discord: deps.discord, embassyGateway: deps.embassyGateway, reviewGateway: deps.reviewGateway ?? noChannelGateway, ...(deps.game.countryName ? { countryName: (id: string) => deps.game.countryName!(id) } : {}), ...(deps.now ? { now: deps.now } : {}) };
}
const countryLabel = async (deps: BotDeps, id: string): Promise<string> => esc((await deps.game.countryName?.(id).catch(() => null)) ?? id);
const officeLabel = (lang: Lang, office: string): string => t(lang, `em_office_${office}` as MsgKey);

/** Result -> message. `submit` selects the wording of the success cases. */
export async function embassyReply(deps: BotDeps, lang: Lang, r: RequestEmbassyResult, submit: boolean): Promise<Reply> {
  const say = (key: MsgKey, p: Record<string, string | number> = {}): Reply => ({ content: t(lang, key, p) });
  switch (r.status) {
    case 'guild_unknown': case 'not_country_server': return say('em_not_country_server');
    case 'no_identity': return say('em_no_identity');
    case 'unavailable': return say('em_unavailable');
    case 'not_eligible': return say('em_not_eligible');
    case 'own_country': return say('em_own_country');
    case 'no_embassy': return say('em_no_embassy', { country: await countryLabel(deps, r.countryId) });
    case 'embassy_inactive': return say('em_inactive', { country: await countryLabel(deps, r.countryId) });
    case 'embassy_misconfigured': return say('em_misconfigured', { country: await countryLabel(deps, r.countryId), problems: r.problems.map((p) => t(lang, `em_problem_${p}` as MsgKey)).join(', ') });
    case 'already_ambassador': return say('em_already', { country: await countryLabel(deps, r.authorization.countryId) });
    case 'duplicate': return say('em_duplicate', { n: r.application.seq });
    case 'authorized': {
      const country = await countryLabel(deps, r.authorization.countryId);
      return r.authorization.status === 'active' ? say('em_authorized', { country }) : say('em_authorized_pending', { country, error: esc(r.authorization.grantError ?? '...') });
    }
    case 'created': {
      if (submit) return say('em_submitted', { n: r.application.seq });
      const settings = await import('@aon/db').then((m) => m.getApprovalSettings(deps.db, r.embassy.guildId));
      const country = await countryLabel(deps, r.eligibility.countryId);
      return {
        content: t(lang, 'em_preview', { office: officeLabel(lang, r.eligibility.office), country, player: esc(r.eligibility.username ?? r.eligibility.playerId), mode: t(lang, settings?.embassyApprovalRequired ? 'em_mode_review' : 'em_mode_auto') }),
        buttons: [{ id: EMBASSY_BUTTON, label: t(lang, 'em_btn_submit'), primary: true }],
      };
    }
  }
}

/** The slash command: a dry run, nothing is created. */
export async function handleEmbassyCommand(deps: BotDeps, a: { guildId: string; userId: string }, lang: Lang): Promise<Reply> {
  const d = embassyDeps(deps); if (!d) return { content: t(lang, 'em_unavailable') };
  return embassyReply(deps, lang, await requestEmbassy(d, { guildId: a.guildId, discordUserId: a.userId, dryRun: true }), false);
}

/** The "Apply" button: only the member who runs `/embassy` can press it for themselves (identity comes from the interaction, never from the button). */
export async function handleEmbassyButton(deps: BotDeps, inv: ButtonInvocation, lang: Lang): Promise<void> {
  if (!inv.guildId) return inv.update({ content: t(lang, 'em_not_country_server') });
  await inv.deferUpdate?.();
  const d = embassyDeps(deps); if (!d) return inv.update({ content: t(lang, 'em_unavailable') });
  const r = await requestEmbassy(d, { guildId: inv.guildId, discordUserId: inv.userId });
  if (r.status === 'created') { try { deps.onApplicationChange?.(); } catch { /* the worker polls anyway */ } }
  return inv.update(await embassyReply(deps, lang, r, true));
}
