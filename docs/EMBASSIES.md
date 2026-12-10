# Embassies (Phase 4, completed in Phase 5)

An **ambassador** is the President, Vice President or Minister of Foreign Affairs of another country who represents that country in this country server.
Everything below is decided from **game data and the database**, never from a Discord role.

## Applying: the embassy ticket (always manual)
1. An administrator publishes the **embassy panel** (dashboard → Embassies → "Embassy ticket panel": channel, optional title / description / button label). Its button is the constant id `em:open`. There is **no `/embassy` command** (it was removed from the command list; the old Phase 4 `em:go` button is answered with a pointer to the panel and acts on nothing).
2. The member presses the button. The bot reads, by itself: the member's **proven global identity** (company-verified only; forced / self-claimed links never qualify), their **game profile** (the represented country is DERIVED from it, never chosen), the **government roster** of that country (office). Any unreadable / incomplete answer = nothing is decided (`unavailable`).
3. Refused: no proven identity · not President / VP / Foreign Minister · represented country = the server's own country · embassy deactivated · embassy flagged "needs attention" · server's embassy setup incomplete · an open ticket already exists · already an ambassador of that country.
4. Otherwise a numbered **embassy application** (`embassy-0001`, shared application engine, same numbering / expiry / duplicate protection as citizenship) is created with a **private review channel** (applicant + reviewer roles only). The review message shows the applicant, in-game username, profile link, represented country, current office, eligibility, number and time. Its **wording is configurable** in the dashboard (title, description, footer, placeholders `{applicant} {player} {playerId} {country} {office} {number} {submitted} {expires} {profile}`); the verified facts are always shown regardless.
5. It stays **pending** until an authorized reviewer presses Approve or Reject. **There is no automatic approval, whatever the server's other approval settings are.** The legacy setting `embassy_approval_required` is ignored (the dashboard shows it as always on; the API refuses to turn it off) and the database refuses any new `decided_by = 'system'` embassy approval or authorization (migration 0023 triggers; Phase 4 rows approved automatically before this rule stay as they were).
6. Approval re-checks identity, office, country and the embassy's state **at that moment**, then the application engine's completion step runs (`completeEmbassyApplication`): it re-verifies against the game again, makes sure the embassy resources exist (below), authorizes (database first) and grants. Rejection grants nothing and creates nothing. The review channel follows the existing ticket lifecycle (closed / cleaned up after the decision).

## Roles and channels
Granted to an approved ambassador: the **general Ambassador role** (configured; never created, never duplicated) and the **country's embassy role**, plus one user overwrite on the embassy channel (View, Send, Read history) which is remembered so a revocation may take it back.

| Situation | What happens |
|---|---|
| The country has a **registered** embassy (manual or earlier bot-made) | Used exactly as registered. Nothing created, nothing modified. If the role or channel is gone from Discord, or the registry is inconsistent (role without channel), the embassy is flagged **needs attention** and the approval does not report success. Nothing is recreated. |
| The country has **no embassy** | A new role `Ambassador \| <Country>` and a new channel `🇵🇱│poland-embassy` are created in the configured **Embassies category**. |
| An unregistered role / channel with the expected name already exists | **Conflict**, reported. It is never adopted, reused or modified, and nothing is created next to it (register it in the registry by hand if it is the right one). |
| The country name has no known flag | Conflict `flag_unknown`: no channel is invented (register the embassy by hand). |
| General role, Embassies category, or the server country's President / Vice President / Foreign Minister role is not configured | Configuration error shown in the dashboard; **nothing is created**. |
| Several ambassadors of one country | They share the same country role, the same channel and the general role. |

**Channel name:** `<flag>│<country-slug>-embassy` where the flag comes from the country name the game reports (`core/countries.ts`, ISO table; exact name / alias, accent- and case-insensitive) and the slug from the same name. The example `🇸🇦│saudi-embassy` is produced when the game calls the country "Saudi"; "Saudi Arabia" gives `🇸🇦│saudi-arabia-embassy`.

**Channel permissions (explicit, nothing inherited):** `@everyone` cannot view; allowed to view / send / read history: the country's embassy role, the **Foreign Minister**, **President** and **Vice President** roles of the server's country (the roles mapped in the role mappings); the bot keeps the access it needs to manage the channel. Nobody else.

**Provisioning is multi-process safe** (see `docs/CONCURRENCY.md`): a database lease with a fencing token per embassy; an intent is recorded before each Discord call; recovery after a crash uses evidence only (the channel marker `aon-embassy:<embassy id>` in the topic; for the role, exactly one unregistered role of the expected name created after the recorded intent). Anything less certain is a conflict.

## Lifecycle: eligibility follows the synchronization schedule
* Every **successful scheduled synchronization run** of the server is one check of each active ambassador (`afterScheduledSync` → `checkGuildAuthorizations`). The interval is the schedule administrators configured (Dashboard → Sync); there is no embassy timer. A run is identified by the sync job id and counts at most once per authorization (`last_check_run`).
* Result per ambassador: **eligible** (still an eligible office in the same country, and the proven identity still points at the same player) · **ineligible** (definite: office lost, country changed, identity changed) · **unknown** (anything unreadable or incomplete).
* **Two consecutive runs that both find the player ineligible revoke.** Unknown never counts as ineligible, never revokes, and **breaks** a negative streak (negative → unknown → negative is not consecutive). Eligible resets.
* Revocation is **database first** (`revoked`, reason, who, time, the game facts that justified it, application history kept); Discord clean-up follows with retries: the general role and the country role are removed unless another live authorization of that member still needs them, the member's channel overwrite is removed (only if the bot added it), and the server's **Unverified role is restored** when the member has no verified account in this server (same rules as the rest of the bot; never forced when the role is managed by the bot, not assignable, or the server does not use it). The member gets a DM when possible. Shared roles and the shared channel stay while other ambassadors need them.
* **Deactivating** an embassy stops new applications and new grants and removes nothing; ending the current ambassadors' access is a separate explicit action ("revoke existing"). Reactivating restores. Nothing is ever deleted.
* **Deleted / missing resources:** definite "not found" answers (never a timeout) flag the embassy **needs attention**; grants stop reporting success. Recovery is an explicit administrator action ("Recover"): it forgets only what Discord definitely lacks, creates only that, and re-queues the ambassadors' access. Alternatively the registry can point to another existing role / channel while the embassy needs attention.

## Dashboard
Embassies page: registry (origin of each resource: registered manually / created by the bot, health, problems, Recover / deactivate), Embassies category, ticket panel, **review-message editor**, ambassador **authorization history** (applicant, country, office at approval, approval method and reviewer, status, revocation date / reason / clean-up state; live, ended, all; revoke and retry actions). Pending embassy applications are on the Applications page (shared).

## Database
Tables `embassies`, `embassy_authorizations`, `embassy_panels` (+ columns on `guilds`, `applications` triggers). See `docs/MIGRATION_0023.md`.
