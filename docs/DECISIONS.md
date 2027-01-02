# Decisions

Product decisions taken by the owner, newest first. Each record: date, decision, effect, where it is enforced and tested, what is still open.

## 2026-12-31: a server sync reports in the channel, not in the reply

**Decision (builder, under the 2026-12-30 rule).** `/sync all` posts its summary as its own message in the channel the command was used in; the deferred reply only says the result is there.

**Why.** A whole-server sync costs about two game-API calls per linked member at the shared rate limit (42 calls a minute for scheduled work), so a server with roughly 315+ linked members runs past the 15 minutes a Discord interaction token lives. The summary was an `editReply`, so on a large server the administrator got "The application did not respond" and the result was lost.

**Effect.** `packages/bot/src/handlers.ts` (`sync/all`), `packages/bot/src/interactions.ts` (`Invocation.announce`, sent with the bot token through `channel.send`), new text `syncall_result_in_channel` (AR/EN) in `packages/bot/src/messages.ts`. A channel the bot cannot post in, or a failed announcement, still edits the reply as before.

**Tested.** `packages/bot/test/handlers.test.ts`: the summary goes through `announce`, and an interaction token that expires during the run no longer loses it.

## 2026-12-31: migration 0031 (role removal queue) approved

**Decision (owner).** Migration `0031_role_removal_queue.sql` is approved: one new table, nothing existing is changed. It merges once the checks pass, with no further approval.
**Implemented in** `packages/db/src/role-removals-repo.ts`, `packages/sync/src/role-removal.ts`. **Tested in** `packages/sync/test/role-removal.test.ts`.

## 2026-12-30: new interface wording does not wait for approval

**Decision (owner).** New interface wording (simple formal Arabic and matching English) is chosen by whoever builds it and recorded here. It is not put to the owner for
approval, except where a text carries a religious decision or content that needs the owner's opinion.

**Wording recorded under this rule** (audit log action names):

| Key | Arabic | English |
|---|---|---|
| `au_a_embassy_panel_posted` | نشر لوحة السفارة | Embassy panel posted |
| `au_a_embassy_panel_publish_failed` | تعذّر نشر لوحة السفارة | Embassy panel could not be posted |
| `au_a_embassy_unverified_restored` | إعادة رتبة غير الموثّق | Unverified role restored |
| `au_a_embassy_unverified_restore_skipped` | لم تُعَد رتبة غير الموثّق | Unverified role not restored |
| `au_a_embassy_unverified_restore_failed` | تعذّرت إعادة رتبة غير الموثّق | Unverified role could not be restored |
| `au_a_verification_unverified_removed` | إزالة رتبة غير الموثّق | Unverified role removed |
| `au_a_verification_unverified_removal_skipped` | لم تُزَل رتبة غير الموثّق | Unverified role not removed |
| `au_a_verification_unverified_removal_failed` | تعذّرت إزالة رتبة غير الموثّق | Unverified role could not be removed |
| `au_a_review_attempt_approved` | قبول محاولة مراجعة | Review attempt approved |
| `au_a_template_completed` | اكتمل القالب | Template completed |
| `au_a_template_partial` | اكتمل القالب جزئيًا | Template partly completed |
| `au_a_template_failed` | فشل القالب | Template failed |
| `au_a_application_citizenship_created` | طلب الجنسية جديد | Citizenship application opened |
| `au_a_application_citizenship_approved` | قبول طلب الجنسية | Citizenship application approved |
| `au_a_application_citizenship_rejected` | رفض طلب الجنسية | Citizenship application rejected |
| `au_a_application_citizenship_expired` | انتهت مهلة طلب الجنسية | Citizenship application expired |
| `au_a_application_citizenship_cancelled` | إلغاء طلب الجنسية | Citizenship application cancelled |
| `au_a_application_embassy_created` | طلب السفارة جديد | Embassy application opened |
| `au_a_application_embassy_approved` | قبول طلب السفارة | Embassy application approved |
| `au_a_application_embassy_rejected` | رفض طلب السفارة | Embassy application rejected |
| `au_a_application_embassy_expired` | انتهت مهلة طلب السفارة | Embassy application expired |
| `au_a_application_embassy_cancelled` | إلغاء طلب السفارة | Embassy application cancelled |

**Also recorded under this rule** (verification page: why a log message was not sent, and the 30-day card that also counts locked attempts):

| Key | Arabic | English |
|---|---|---|
| `vlog_r_guild_missing` | السيرفر غير موجود | Server not found |
| `vlog_r_log_disabled` | السجل متوقف | The log is off |
| `vlog_r_no_channel` | لم تُحدَّد قناة للسجل | No log channel is set |
| `vlog_r_sink_unavailable` | البوت غير متصل حاليًا | The bot is not connected right now |
| `vlog_r_missing_permissions` | تنقص البوت صلاحيات في القناة | The bot lacks permissions in the channel |
| `vlog_r_channel_unavailable` | القناة غير متاحة | The channel is unavailable |
| `vlog_r_rate_limited` | ديسكورد يحدّ من سرعة الإرسال | Discord is limiting how fast messages are sent |
| `vlog_r_transient` | خطأ مؤقت في ديسكورد | Temporary Discord error |
| `vlog_r_unknown` | خطأ غير معروف | Unknown error |
| `vlog_r_gave_up` | توقفت المحاولات: {e} | Gave up after several attempts: {e} |
| `vf_closed` | منتهية أو ملغاة أو مقفلة | Expired, cancelled or locked |
| `vh_d_skipped` | لم تُرسل | Not sent |

**Also recorded under this rule** (why the bot gives or withholds a role, in the player details window and on the sync page):

Wording chosen and approved here as the rule requires; the reasons are the bot's own codes, now said in words.

| Key | Arabic | English |
|---|---|---|
| `rs_build_evaluated_separately` | تُحسب رتب البيلد معًا | Build roles are worked out together |
| `rs_build_role_not_configured` | لا رتبة مربوطة ببيلد هذا اللاعب | No role is set for this player’s build |
| `rs_citizenship` | بحسب جنسية اللاعب | Based on the player’s nationality |
| `rs_proxy_citizenship` | بحسب الجنسية بالوكالة | Based on the proxy nationality |
| `rs_proxy_country_missing` | لم تُحدَّد دولة الوكالة | No proxy country is set |
| `rs_membership_conflict` | بيانات العضوية متعارضة | The membership data conflicts |
| `rs_government_roster` | بحسب قائمة الحكومة | Based on the government list |
| `rs_government_roster_ministerial` | بحسب المناصب الوزارية في الحكومة | Based on the ministerial offices in the government |
| `rs_unrecognized_office` | منصب حكومي غير معروف | Unrecognised government office |
| `rs_raw_role_not_observed` | لم يظهر هذا المنصب في قائمة الحكومة بعد | This office has not appeared in the government list yet |
| `rs_party_membership` | بحسب عضوية الحزب | Based on party membership |
| `rs_party_leadership` | بحسب قيادة الحزب | Based on party leadership |
| `rs_party_president` | رئيس حزب | Party president |
| `rs_not_party_president` | ليس رئيس حزب | Not a party president |
| `rs_party_role` | بحسب المنصب في الحزب | Based on the office held in the party |
| `rs_party_not_in_country` | الحزب لا يتبع هذه الدولة | The party does not belong to this country |
| `rs_party_leaders_incomplete` | قائمة رؤساء الأحزاب ناقصة | The list of party leaders is incomplete |
| `rs_not_in_this_party` | ليس عضوًا في هذا الحزب | Not a member of this party |
| `rs_unit_membership` | بحسب عضوية الوحدة | Based on unit membership |
| `rs_unit_membership_unknown` | عضوية الوحدة غير معروفة | Unit membership is unknown |
| `rs_unit_leadership` | بحسب قيادة الوحدة | Based on unit leadership |
| `rs_unit_leader_replaces_member` | رتبة القائد تحلّ محلّ رتبة العضو | The leader role replaces the member role |
| `rs_unit_commander` | قائد وحدة | Unit commander |
| `rs_not_unit_commander` | ليس قائد وحدة | Not a unit commander |
| `rs_unit_owner` | مالك وحدة | Unit owner |
| `rs_unit_owners_incomplete` | قائمة مالكي الوحدات ناقصة | The list of unit owners is incomplete |
| `rs_owns_no_country_unit` | لا يملك وحدة في هذه الدولة | Owns no unit in this country |
| `rs_unit_not_in_country` | الوحدة لا تتبع هذه الدولة | The unit does not belong to this country |
| `rs_unit_countries_incomplete` | بيانات دول الوحدات ناقصة | The data on unit countries is incomplete |
| `rs_foreign_unit` | وحدته تتبع دولة أخرى | Their unit belongs to another country |
| `rs_no_unit` | ليس في أي وحدة | Not in any unit |
| `rs_not_in_this_unit` | ليس عضوًا في هذه الوحدة | Not a member of this unit |
| `rs_rank_retired` | رتبة عسكرية أُلغي ربطها | A military rank role that is no longer set up |

**Also recorded under this rule** (players page: roles waiting to be removed):

| Key | Arabic | English |
|---|---|---|
| `rm_title` | رتب في انتظار الإزالة | Roles waiting to be removed |
| `rm_hint` | انتهى ربط هؤلاء الأعضاء ولم تُزَل رتبهم بعد. يعيد البوت المحاولة تلقائيًا. | These members’ links ended and these roles are not off yet. The bot keeps trying on its own. |
| `rm_member` | العضو | Member |
| `rm_role` | الرتبة | Role |
| `rm_tries` | المحاولات الفاشلة | Failed attempts |
| `rm_problem` | الحالة | State |
| `rm_e_waiting` | في الانتظار | Waiting |
| `rm_e_missing_permissions` | لا يملك البوت صلاحية إزالتها | The bot is not allowed to remove it |
| `rm_e_discord_error` | خطأ من ديسكورد، ستُعاد المحاولة | Discord error, will try again |

**Also recorded under this rule** (bot administrators page: nothing chosen yet):

| Key | Arabic | English |
|---|---|---|
| `ad_pick_role` | اختر رتبة أولاً. | Choose a role first. |

## 2026-12-30: server templates are built by the administrator

**Decision (owner).**

* A template is categories, the channels inside each category, and roles.
* For each role: which channels it sees, and whether it can write in them.
* The administrator presses Apply once.
* A template holds no administrative permission. Kick, mute, ban and changing settings are never part of it.
* The security rule stays as it is.

**Implemented in** `55a244c`. The shape is parsed and compiled in `packages/core/src/access-template.ts`; created roles carry no server permission.
Apply follows a preview and has no second confirmation window. Details: `docs/SERVER_TEMPLATES.md`.
**Tested in** `packages/core/test/access-template.test.ts` and `packages/web/test/template-builder.test.ts`.

**Approved wording.** The owner approved these texts as they are.

| Key | Arabic | English |
|---|---|---|
| `e_template_invalid` | القالب غير صالح. | The template is not valid. |
| `e_template_invalid_bad_name` | يوجد اسم فارغ أو غير مسموح به. | A name is empty or not allowed. |
| `e_template_invalid_duplicate_name` | يوجد اسمان متطابقان. | Two names are the same. |
| `e_template_invalid_no_channels` | أضف تصنيفًا، وقناة واحدة على الأقل في كل تصنيف. | Add a category, and at least one channel in every category. |
| `e_template_invalid_too_many` | عدد العناصر أكبر من المسموح: 20 رتبة و10 تصنيفات و50 قناة. | Too many items: the limit is 20 roles, 10 categories and 50 channels. |
| `tpl_build_above` | لا يوجد قالب جاهز لهذا النوع: ابنِ قالبك في الأعلى. | No ready-made template for this kind: build yours above. |
| `tpl_confirm` | تطبيق | Apply |
| `tpl_ed_access_hint` | اختر لكل قناة من يراها ومن يكتب فيها. الرتبة تحصل دائمًا على الأقل على ما يحصل عليه @everyone. ما أنشأه القالب من قبل يبقى كما هو ولا تغيّره تعديلاتك هنا. | For each channel, choose who sees it and who can write in it. A role always gets at least what @everyone gets. What this template already made stays as it is: edits here do not change it. |
| `tpl_ed_add_category` | إضافة تصنيف | Add category |
| `tpl_ed_add_channel` | إضافة قناة | Add channel |
| `tpl_ed_add_role` | إضافة رتبة | Add role |
| `tpl_ed_cat_name` | اسم التصنيف | Category name |
| `tpl_ed_categories` | التصنيفات والقنوات | Categories and channels |
| `tpl_ed_chan_name` | اسم القناة | Channel name |
| `tpl_ed_role_name` | اسم الرتبة | Role name |
| `tpl_ed_roles` | الرتب | Roles |
| `tpl_ed_roles_hint` | الأولى في القائمة هي الأعلى. الرتب تُنشأ دون أي صلاحية على السيرفر. | The first one listed is the highest. Roles are created with no server permission at all. |
| `tpl_ed_title` | ابنِ قالب هذا السيرفر | Build this server’s template |
| `tpl_lv_none` | مخفية | Hidden |
| `tpl_lv_same` | مثل @everyone | Same as @everyone |
| `tpl_lv_view` | يرى فقط | Can see |
| `tpl_lv_write` | يرى ويكتب / يتحدث | Can see and write / speak |
| `tpl_notice_5` | راجع المعاينة أدناه ثم اضغط «تطبيق». التطبيق يغطي هذه المعاينة بعينها فقط. | Review the preview below, then press Apply. It covers exactly this preview. |
| `tpl_state_custom` | تبنيه أنت | You build it |
| `tpl_target_bot` | البوت | The bot |

Removed with the second confirmation window: `tpl_confirm_msg`, `tpl_confirm_t`.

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
