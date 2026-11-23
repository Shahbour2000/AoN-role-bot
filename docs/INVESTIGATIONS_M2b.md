# M2b investigations: Dashboard "Discord unavailable", multi-server scalability, Ministers role

Everything below is based on reading the code in this repository (the uploaded baseline) and on the automated tests listed in `PROJECT_STATUS.md`.
**No production logs, no live Discord, no live game API and no browser were available**, so wherever a conclusion would need them it says so.

## A. Dashboard: "ديسكورد غير متاح الآن." and "تعذّر جلب قنوات ديسكورد الآن. حاول لاحقاً."

### A.1 Exact request paths (before the fix)
| Message | Where it is produced | Condition |
|---|---|---|
| `ديسكورد غير متاح الآن.` (`e_discord_unavailable`) | web API answers HTTP **503** `{error:'discord_unavailable'}`; the browser maps it with `errText()` | (1) `liveGuilds()`: the OAuth call `GET /users/@me/guilds` with the *user's* token failed with anything except 401/403 (429, 5xx, timeout, network). (2) any bot-token read returned `null`: `listRoles`, `listChannels`, `memberRoles`, `botTopRolePosition`. |
| `تعذّر جلب قنوات ديسكورد الآن. حاول لاحقاً.` (`vf_channels_unavailable`) | `public/app.js`, Verification page, when `GET /api/guilds/:g/channels` is not `ok` | the same two conditions, for the channel list. |

* **Who performs the requests:** the web application (Fastify, `packages/web`) running **inside the same Node process as the bot** (`packages/bot/src/main.ts`). Bot-token reads are plain `fetch` calls from `packages/web/src/discord.ts` to `https://discord.com/api/v10`; they do **not** go through discord.js and do **not** need the gateway connection to be ready. The user-token call is also made by the web app.
* **Does the dashboard need the bot process online for Discord data?** Not for these reads (a valid bot token and the bot being in the server are enough). In production both live in one process, so if the process is down the whole dashboard is down; that failure looks different (the page does not load / network error), not like these two messages.
* **Database:** not involved in producing either message (sessions are read first; a database failure gives other errors).

### A.2 What the code did wrong (defects in OUR code)
1. **Every failure was reduced to `null` with no log.** `get()` returned `null` for HTTP 429, 5xx, 403, 404, timeouts and network errors alike. Nothing was logged, so "Discord rate-limited us", "the bot is not in this server any more" and "the token was rejected" were indistinguishable, in the logs and in the UI.
2. **No retry.** A single 429 or a single 5xx became a red error.
3. **A burst of identical requests.** The Verification page fires four API calls at once. Each one calls `liveGuilds()` (cache miss for all four, no in-flight sharing) and the `/roles` call read the roles list **twice** (`listRoles` and again inside `botTopRolePosition`) plus the bot member: roughly 8 Discord requests within a few milliseconds from one IP and one token, for one page view.
4. **No fallback to the last good answer.** A hiccup of a few seconds produced an error even though the same data had been read seconds earlier.

### A.3 What could NOT be determined
Which external condition triggered the failures. Candidates, none provable here: Discord returned 429 for the burst; Discord/Cloudflare returned a 5xx or blocked the shared egress IP of the host; a network timeout between the host and Discord; the bot lacking access to the server. The tools needed are the new log lines below plus the browser Network tab.

### A.4 Hosting limits (the numbers you gave)
CPU 0.1 % of 15 %, memory 153.2 MB of 256 MB, storage 79.5 MB of 512 MB, uptime 12 minutes. At that moment none of them was near its limit, and CPU or memory exhaustion does not produce these two JSON messages (an out-of-memory kill ends the process, which shows up as a dead page and a restart). **There is no evidence that the hosting limits cause these errors, and I do not attribute them to the host.** Two observations that are facts, not conclusions: the uptime of 12 minutes means the process started recently (deploy, restart or crash; the logs would say which), and 153 MB is already about 60 % of the memory limit (see section B).

### A.5 Conclusion (distinguishing the causes)
* **Bug / architectural weakness in our code: YES.** It turned any transient Discord condition into a user-visible error, hid the reason, multiplied requests during a page load and never reused a good answer.
* **Discord API / permissions problem: possible, unproven.** A permissions/membership problem (403/404) would now be reported as such.
* **Hosting resource limit: no evidence.** Not supported by the numbers provided.
* **Temporary external failure: possible, unproven** (the most likely reading of "intermittent", but it needs the logs).
* **Overall: a combination in which our code is the part that is certain and fixable; the external trigger is unconfirmed.**

### A.6 The smallest reliable fix (implemented, `packages/web`)
* One shared in-flight request per route (bot REST) and per session (OAuth guild list): the Verification page now costs one `/users/@me/guilds` call (test: 5 parallel dashboard requests => 1 call) and the Roles page 2 bot requests instead of 3.
* One bounded retry for 429 (honours `Retry-After`, capped at 2 s) and for 5xx / timeout / network errors; never for 401 / 403 / 404.
* Last-known-good copy: bot reads (< 5 min) and the user's guild list (< 2 min) are served **only** when a refresh fails transiently; never for "bot not in the server" or a rejected bot token; a revoked user token still ends the session. Fresh results are cached for 3 s only.
* Every failure is classified (`rate_limited`, `bot_unauthorized`, `bot_no_access`, `bot_not_in_server`, `discord_error`, `timeout`, `network`, `discord_oauth`), logged once with route + status + reason (never the token, member ids masked) and returned as `reason` in the 503 body. The dashboard shows a reason-specific message (AR/EN) and falls back to the generic text when the reason is unknown.
* **After deploying, to diagnose the real cause:** look in the host console for `discord bot REST failed: GET ... reason=...` and `dashboard: Discord guild list failed (...)`, and in the browser Network tab for the `reason` field of the 503.
* Not done on purpose: no redesign, no hosting change, no background cache warmer.

## B. Multi-server scalability

All numbers below are **derived from constants in the code or stated as assumptions; none is a benchmark.**

### B.1 Findings from the code
* **Process model:** one Node process (bot + web + scheduler + new log worker), discord.js client with only the `Guilds` intent, one PostgreSQL pool (`max 5`, `statement_timeout 30 s`).
* **Game API budget (the real bottleneck):** `aon-client` limits itself to **45 requests/minute for the whole process** (`maxPerMinute` default 45; the API allows 60 per IP) with a 30 s cache and in-flight de-duplication. The limiter is shared by every server, every scheduled sync, every `/sync` command and every dashboard picker.
* **Cost per member:** a profile request when profile-based roles are configured (+1 all-time-damage request when rank roles exist); country-wide data (roster, citizen pages) is fetched once per run and shared.
* **Members are processed one after another** (the batch of 10 only controls progress writes), so a sync keeps almost no per-run memory and cannot fan out.
* **Scheduler:** schedule lives in the database (`next_sync_at`, claimed atomically); due servers run **one at a time**; a server that throws is retried soon and does not stop the others; ticks never overlap.
* **Intervals:** 3 / 6 / 12 / 24 hours (migration 0005).

### B.2 Estimates (upper bounds from the 45 req/min constant)
* Requests available: 45/min = 2,700/h = 64,800/day for ALL servers together.
* One request per member: at most ~45 members/min; two requests per member (ranks): ~22/min. A 500-member server needs at least ~11-23 minutes for a full sync; a 5,000-member server 1.9-3.7 hours.
* With every server on the 3-hour interval and one request per member, the whole bot can keep at most **~8,100 linked members** in sync (2,700 req/h x 3 h). With 24 h intervals the same budget covers up to ~64,800 member-syncs per day. These are ceilings: dashboard use, retries and rate-limit pauses reduce them.
* **Memory:** discord.js keeps each fetched member (`members.fetch`) in its cache and no sweeper is configured, so memory grows with the number of distinct members ever synced since the last restart. The size per member was **not measured**. 153 MB of 256 MB is already observed at 12 minutes, so the headroom is about 100 MB; a heap snapshot after a few hours is the only way to attribute it.
* **CPU:** syncing is I/O-bound and sequential; 0.1 % idle is observed, sync load was not measured. CPU is unlikely to be the first limit.
* **Discord rate limits:** discord.js queues requests per route and the sync classifies Discord errors (rate limit / transient / permissions) per member; role writes are one per change. Not load-tested against real Discord.
* **Sharding:** Discord requires it at 2,500 servers; this bot is nowhere near that and would hit the game-API budget long before. **Not needed now; revisit at ~1,000+ servers.**

### B.3 Safe with the current architecture
Failure isolation between servers (errors are per member and per server; a failing server is retried without blocking others); bounded concurrency (sequential members, non-overlapping ticks, one lease per outbox event, per-server caps); per-server settings and events (every query is keyed by guild); the new verification-log outbox (claims capped at 5 per server and 25 per pass, a rate limit delays only that server); idempotent role writes.

### B.4 May become a problem as usage grows
1. **Game API budget shared by everything** (above). When the sum of linked members of all servers x requests/member approaches the hourly budget, syncs fall behind their interval.
2. **Head-of-line blocking:** one very large server delays every other server's scheduled sync (sequential scheduler, no time slice).
3. **Unbounded discord.js member cache** (memory, above).
4. **Per-member database round-trips:** each member sync reads configuration and mappings again; fine on a local database, latency-sensitive on a remote one (not measured).
5. **Single process:** a deploy or crash pauses everything (the schedule and the outbox are in the database, so nothing is lost).

### B.5 Improve now (cheap, no new infrastructure) / can wait
**Now (not implemented here because they need live measurement or a decision):** (a) enable a discord.js member/user sweeper after verifying the exact options against the installed discord.js version; (b) record `requestsSent / rateLimited / blockedUntil` (already collected by the client) on the Diagnostics page over time; (c) take a heap snapshot after a day of production use to replace the assumptions above.
**Can wait until a measured trigger:** a fair scheduler (time slice or round-robin per server) when one server's sync regularly exceeds its interval; a second game-API egress or higher limit only with the game's permission; sharding at ~1,000+ servers; moving from 256 MB to 512 MB when sustained memory exceeds ~80 % after a day. No hosting change or paid infrastructure is proposed without your approval.

## C. General "Ministers" role

### C.1 Data actually used
* The government role sync reads the **government roster** (`GET /countries/{id}/government/members`), not the player profile. Roster `role` values seen in project fixtures: `president`, `vicePresident`, `ministerDefense`, `ministerEconomy`, `congress`. The profile endpoint exposes `offices` (verified, top level) and, in your sample, `roles.offices`; the profile mapper now also reads `roles.offices` when the top-level field is absent (top level wins).
* **Ministerial office codes (explicit allow-list, `@aon/core` `MINISTERIAL_OFFICES`):** `ministerDefense`, `ministerEconomy`, `ministerForeignAffairs`. The first two are observed in roster data; **`ministerForeignAffairs` comes from your profile sample and has not been seen in a roster response.** A ministry-like code that is not on the list (e.g. `ministerHealth`) does not grant `Ministers`, is reported as an unknown government role, and never causes `Ministers` to be removed from someone who holds it.
* President, vice president and Congress are not ministries and never receive `Ministers`.

### C.2 Behaviour
`Ministers` is a new role kind (`ministers`, one per server, country/general servers only, migration 0015). A player gets it when the complete roster shows them holding at least one ministerial office, in addition to each specific ministry role. Leaving one ministry removes only that role; `Ministers` is removed only when no ministerial office remains. An unreadable, failed, rate-limited or empty roster changes nothing. The Foreign Affairs role now works without an administrator-typed game value (default code `ministerForeignAffairs`; a value typed by the administrator still wins and also counts as ministerial for that server), **but its absence is only used for removal after the roster has shown that code for someone**, because the roster spelling is unverified. The same Discord role cannot be both `Ministers` and a ministry role (409).

### C.3 DECISION NEEDED: "two unnecessary government roles"
You wrote that two existing government role mappings are unnecessary, including the Minister of Foreign Affairs role, but you also asked that a Foreign Affairs minister receives the Foreign Affairs role. These two statements conflict, so **nothing was removed or repurposed.** The existing government-office kinds and how they are used:

| Kind | API code | Use today |
|---|---|---|
| `president` | `president` | fixed code |
| `vice_president` | `vicePresident` | fixed code |
| `minister_defense` | `ministerDefense` | fixed code |
| `minister_economy` | `ministerEconomy` | fixed code |
| `minister_foreign` | `ministerForeignAffairs` (default, new) | previously required an administrator-typed value (the code was unverified) |
| `congress` | `congress` | fixed code |
| `government_role` | any value the administrator types | generic escape hatch for office codes not listed above |

My best guess is `minister_foreign` and `government_role`, but I cannot tell what you meant by "unnecessary" (hide them from the dashboard? delete existing mappings? stop granting them?), and removing either would affect servers that already use them. **Please tell me which two roles and what should happen to existing mappings.**

## D. M5b specification and Prestige (preserved, not implemented)
The complete specification (skill groups, thresholds, integer rule `spent * 10 >= budget * 7`, budget `4 x (level - 1)` with the examples 36 / 76 / 112 / 116 / 156 / 196, `stamina` excluded, validation, acceptance criteria A3.x) is kept in `docs/ROADMAP.md` sections 5.6 and 5.7; M5b is **not** started.
* **Cost schedule:** cost of reaching level 1..10 = 1, 1, 2, 3, 4, 5, 6, 8, 9, 10 (cumulative 0, 1, 2, 4, 7, 11, 16, 22, 30, 39, 49), as supplied by you from the wiki file `01-basics.md`. **I could not verify it again:** the repository and project contain no wiki file (the only project file is the OpenAPI reference, which has no skill or Prestige data) and a public web search returned nothing about this game. It is used exactly as supplied and still needs checking against the wiki text before M5b is finalised. No linear estimate is used anywhere.
* **Prestige:** unresolved. Whether Prestige changes the budget (`4 x (level - 1) + 4 x prestige`?) cannot be decided from any available evidence. Per your instruction, players with `prestige > 0` are classified "insufficient / untrusted" and their classification roles are never changed until you decide; **please send the wiki passage or confirm the rule before M5b.**
