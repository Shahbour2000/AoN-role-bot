# Phase 6.4: per-server isolation audit

Baseline `054f184`. Line numbers below are baseline line numbers.

## Behaviour holes

| Severity | Where | What was wrong | Fix |
|---|---|---|---|
| Critical | `db/src/global-links-repo.ts:45-63` | `ensureGuildLinkTx` copied any global link into another server, including one a server admin had only asserted | Only proven identities travel |
| High | `db/src/links-repo.ts:88-100`, `web/src/app.ts:757-761`, `bot/src/handlers.ts` (`/force link` confirm) | `replace` ended unproven links in other servers and stripped their roles | Refused when the link was made or is used elsewhere |
| High | `db/src/verification-repo.ts:40-97`, `bot/src/verification.ts:65-180` | A ticket from server A could be read, checked, renewed or closed from server B | Every ticket read and write takes the guild |
| Medium | `db/src/global-links-repo.ts:75` | A server's audit log listed other server IDs | List kept only for the operator (`*`) |
| Low | `bot/src/review-gateway.ts:104,116` | No channel ownership check. No known way to store a foreign channel id | Channel must belong to the guild |
| Low | `bot/src/handlers.ts:83-200,274` | Confirmation tokens not bound to a server | Bound, and checked on click |
| Low | `db/src/embassies-repo.ts:183` | An ambassador could be written against another server's embassy (internal callers only) | Refused |
| Low | `db/src/guild-repo.ts:566` | Another server's job id could clear retired roles (internal callers only) | Subquery scoped |

A company-name proof now also upgrades an unproven link to proven, and replaces the member's own unproven link made elsewhere.

## Statements that addressed a row without its server (fixed)

Hardening: no caller let a user choose these ids, except through the behaviour holes above.

| File | Baseline lines | Function |
|---|---|---|
| `packages/db/src/applications-repo.ts` | 139 | `getApplication` |
| `packages/db/src/applications-repo.ts` | 190 | `decideApplication` |
| `packages/db/src/applications-repo.ts` | 201 | `expireRowTx` |
| `packages/db/src/applications-repo.ts` | 246 | `recordChannelCreated` |
| `packages/db/src/applications-repo.ts` | 249 | `recordMessagePosted` |
| `packages/db/src/applications-repo.ts` | 252 | `scheduleChannelCheck` |
| `packages/db/src/applications-repo.ts` | 256 | `recordChannelDeleted` |
| `packages/db/src/applications-repo.ts` | 262 | `recordChannelNotNeeded` |
| `packages/db/src/applications-repo.ts` | 268, 274 | `recordChannelFailure` |
| `packages/db/src/applications-repo.ts` | 294 | `markChannelMissing` |
| `packages/db/src/applications-repo.ts` | 306, 311 | `recordNotice` |
| `packages/db/src/applications-repo.ts` | 340, 343, 344 | `recordCompletion` |
| `packages/db/src/applications-repo.ts` | 397 | `claimChannelWorkById` |
| `packages/db/src/applications-repo.ts` | 404 | `releaseChannelClaim` |
| `packages/db/src/applications-repo.ts` | 408 | `markChannelCreating` |
| `packages/db/src/applications-repo.ts` | 412, 414 | `recordChannelCreatedFenced` |
| `packages/db/src/applications-repo.ts` | 424 | `markNoticeSending` |
| `packages/db/src/applications-repo.ts` | 429 | `recordNoticeUnconfirmed` |
| `packages/db/src/applications-repo.ts` | 436 | `releaseNoticeClaim` |
| `packages/db/src/applications-repo.ts` | 451 | `requeueUnconfirmedNotice` |
| `packages/db/src/applications-repo.ts` | 463 | `releaseCompletionClaim` |
| `packages/db/src/applications-repo.ts` | 468 | `deferChannelWork` |
| `packages/db/src/applications-repo.ts` | 472 | `clearChannelIntent` |
| `packages/db/src/embassies-repo.ts` | 109, 123 | `updateEmbassy` |
| `packages/db/src/embassies-repo.ts` | 135, 136, 138, 142 | `deleteEmbassy` |
| `packages/db/src/embassies-repo.ts` | 164 | `getLiveAuthorization` |
| `packages/db/src/embassies-repo.ts` | 167 | `getAuthorization` |
| `packages/db/src/embassies-repo.ts` | 187, 188 | `authorizeAmbassador` |
| `packages/db/src/embassies-repo.ts` | 200, 205 | `recordGrant` |
| `packages/db/src/embassies-repo.ts` | 252, 258 | `recordEmbassyRole` |
| `packages/db/src/embassies-repo.ts` | 268, 272 | `recordEmbassyChannel` |
| `packages/db/src/embassies-repo.ts` | 286, 289 | `setEmbassyHealth` |
| `packages/db/src/embassies-repo.ts` | 297 | `recordProvisionFailure` |
| `packages/db/src/embassies-repo.ts` | 309 | `getEmbassyById` |
| `packages/db/src/embassies-repo.ts` | 338 | `claimAuthorizationsForRun` |
| `packages/db/src/embassies-repo.ts` | 348 | `recordLifecycleCheck` |
| `packages/db/src/embassies-repo.ts` | 364, 369 | `revokeAuthorization` |
| `packages/db/src/embassies-repo.ts` | 393, 394, 396 | `recordRevocationResult` |
| `packages/db/src/embassies-repo.ts` | 410 | `recordRevocationNotice` |
| `packages/db/src/embassies-repo.ts` | 444, 447 | `claimEmbassyProvisioning` |
| `packages/db/src/embassies-repo.ts` | 451 | `renewEmbassyProvisioning` |
| `packages/db/src/embassies-repo.ts` | 454 | `releaseEmbassyProvisioning` |
| `packages/db/src/embassies-repo.ts` | 463 | `markEmbassyIntent` |
| `packages/db/src/embassies-repo.ts` | 468 | `clearEmbassyIntent` |
| `packages/db/src/global-links-repo.ts` | 54 | `ensureGuildLinkTx` |
| `packages/db/src/guild-repo.ts` | 417 | `renewSyncJobLease` |
| `packages/db/src/guild-repo.ts` | 422 | `ownsSyncJob` |
| `packages/db/src/guild-repo.ts` | 426 | `updateJobProgress` |
| `packages/db/src/guild-repo.ts` | 432, 435 | `finishSyncJob` |
| `packages/db/src/guild-repo.ts` | 446 | `getSyncJobStartedAt` |
| `packages/db/src/guild-repo.ts` | 567 | `clearRetiredRankRoles` |
| `packages/db/src/links-repo.ts` | 75 | `reviewLink` |
| `packages/db/src/links-repo.ts` | 103 | `forceLink` |
| `packages/db/src/links-repo.ts` | 132 | `unlinkWithRoles` |
| `packages/db/src/templates-repo.ts` | 61 | `confirmTemplateRun` |
| `packages/db/src/templates-repo.ts` | 92 | `renewTemplateLease` |
| `packages/db/src/templates-repo.ts` | 102, 103 | `requeueTemplateRun` |
| `packages/db/src/templates-repo.ts` | 110 | `pauseTemplateRun` |
| `packages/db/src/templates-repo.ts` | 115 | `finishTemplateRun` |
| `packages/db/src/templates-repo.ts` | 132 | `listRunSteps` |
| `packages/db/src/templates-repo.ts` | 136 | `updateRunStep` |
| `packages/db/src/templates-repo.ts` | 157 | `recordTemplateResource` |
| `packages/db/src/verification-log-repo.ts` | 81 | `claimVerificationEventById` |
| `packages/db/src/verification-log-repo.ts` | 94 | `renewEventLease` |
| `packages/db/src/verification-log-repo.ts` | 100 | `markEventSent` |
| `packages/db/src/verification-log-repo.ts` | 105 | `markEventRetry` |
| `packages/db/src/verification-log-repo.ts` | 109 | `markEventFailed` |
| `packages/db/src/verification-log-repo.ts` | 113 | `markEventSkipped` |
| `packages/db/src/verification-log-repo.ts` | 120 | `releaseEvents` |
| `packages/db/src/verification-log-repo.ts` | 133 | `getVerificationEvent` |
| `packages/db/src/verification-repo.ts` | 42 | `getAttempt` |
| `packages/db/src/verification-repo.ts` | 46 | `getPendingAttemptForUser` |
| `packages/db/src/verification-repo.ts` | 56, 60, 65, 70 | `beginCheck` |
| `packages/db/src/verification-repo.ts` | 76 | `endCheck` |
| `packages/db/src/verification-repo.ts` | 82 | `cancelAttempt` |
| `packages/db/src/verification-repo.ts` | 101, 120 | `completeVerification` |
| `packages/sync/src/embassy.ts` | 230, 232 | `clearMissing` |

## Left cross-server on purpose

| File | Baseline lines | Function | Reason |
|---|---|---|---|
| `packages/db/src/applications-repo.ts` | 210 | `expireDueApplications` | background queue: the worker takes due rows from every server, and each row carries its own guild_id into every later statement |
| `packages/db/src/applications-repo.ts` | 235 | `listChannelWork` | listing used by tests only; no route or handler calls it |
| `packages/db/src/applications-repo.ts` | 239 | `listChannelHealthChecks` | listing used by tests only; no route or handler calls it |
| `packages/db/src/applications-repo.ts` | 302 | `listNoticesDue` | listing used by tests only; no route or handler calls it |
| `packages/db/src/applications-repo.ts` | 323 | `listAwaitingCompletion` | listing used by tests only; no route or handler calls it |
| `packages/db/src/applications-repo.ts` | 352 | `guildsWithApplicationActivity` | startup sweep: returns only which servers need work |
| `packages/db/src/applications-repo.ts` | 379 | `claimBatch` | background queue: the worker takes due rows from every server, and each row carries its own guild_id into every later statement |
| `packages/db/src/embassies-repo.ts` | 214 | `listPendingGrants` | background queue: the worker takes due rows from every server, and each row carries its own guild_id into every later statement |
| `packages/db/src/embassies-repo.ts` | 301 | `listEmbassiesDueForHealth` | background queue: the worker takes due rows from every server, and each row carries its own guild_id into every later statement |
| `packages/db/src/embassies-repo.ts` | 386 | `listPendingRevocations` | background queue: the worker takes due rows from every server, and each row carries its own guild_id into every later statement |
| `packages/db/src/embassies-repo.ts` | 407 | `listPendingRevocationNotices` | background queue: the worker takes due rows from every server, and each row carries its own guild_id into every later statement |
| `packages/db/src/global-links-repo.ts` | 72 | `unlinkGlobalTx` | ends an identity everywhere: the member (/unlink, or their own company-name proof), the operator script, or forceLink after it checked nothing lives elsewhere |
| `packages/db/src/guild-repo.ts` | 462 | `expireStaleSyncJobs` | recovery of jobs whose worker died, in any server |
| `packages/db/src/guild-repo.ts` | 480 | `claimDueGuilds` | the scheduler: picks which servers are due |
| `packages/db/src/templates-repo.ts` | 84 | `claimTemplateRun` | background queue: the worker takes due rows from every server, and each row carries its own guild_id into every later statement |
| `packages/db/src/verification-log-repo.ts` | 68 | `claimDueVerificationEvents` | background queue: the worker takes due rows from every server, and each row carries its own guild_id into every later statement |
| `packages/db/src/verification-log-repo.ts` | 147 | `pruneVerificationEvents` | retention: deletes old finished rows of every server |
| `packages/db/src/verification-repo.ts` | 28, 30 | `createAttempt` | per MEMBER, not per server: one open ticket and one daily limit across Discord |

Also left: the global identity tables (`global_links`, no `guild_id`), country reservations (apply across servers), `/unlink` (the member ends their own identity everywhere), API budget and runtime-role tables (not per-server data), process-wide request counters in diagnostics, and host-run operator scripts.

## Checked

- All 91 `/api/guilds/:guildId` routes in `web/src/app.ts` call the access guard. The id comes from the URL and is used only after the guard authorises it for the signed-in user. No route takes a guild id from the body or query.
- Bot handlers take the guild id from the Discord interaction.

## Open

- An unproven global row can still block another server's force-link or approval of a clashing pair (needs a migration).
- With an unproven claim made in server A, `/unlink` in server B does not see it. The member ends it in A, or overrides it with a proof.
- Production rows already copied across servers were not inspected. Read-only check:

```sql
SELECT a.guild_id, a.discord_user_id, a.player_id, g.method, g.verified_in_guild
FROM account_links a JOIN global_links g USING (discord_user_id, player_id)
WHERE a.method = 'global_link' AND a.status = 'verified' AND g.status = 'active'
  AND g.method <> 'company_verified' AND g.verified_in_guild IS DISTINCT FROM a.guild_id;
```

## Evidence (PostgreSQL 16)

- New tests on `054f184`: 15 failed (10 bot behaviour, 1 gateway, 3 database behaviour, 1 SQL scan); 3 controls passed.
- After: core 198, aon-client 95, db 350, sync 464 (2 skipped), bot 260, web 493. Typecheck clean.
- `sync-job-processes.test.ts` is timing-sensitive: it failed once in 3 isolated runs and once in a full run during this work, and passed 10 of 10 repeats and the final full run.
- Not performed: real Discord, live game API, Supabase, a real browser.
