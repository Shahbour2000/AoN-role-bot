> **Superseded in part (Phase 1):** links are now global and ownership is proven by a company-name ticket. See [VERIFICATION.md](VERIFICATION.md). The text below describes the earlier per-server, name-only model that existing links migrated from.

# Linking a Discord account to a game account

## What travels between servers (Phase 6.4)
This section overrides anything older below or in other documents about links being usable in every server.

- Only a **proven** (company-name verified) identity is used in other servers.
- A forced, staff-approved or legacy link counts in the server where it was made or is already in use, and nowhere else. A member verifies once by company name to use it everywhere.
- `/force link` with `replace` ends only links that live entirely in this server. It cannot end one that was made or is in use elsewhere.
- A member's own company-name proof still ends unproven links to that game account (or of that member) everywhere, and `/unlink` still ends the member's global link everywhere.
- A verification ticket can be checked, renewed or closed only in the server that opened it. One open ticket per member and the daily limit remain global.
- A server's audit log never lists other servers.

**Known limitation:** an unproven global row still occupies the "one active global link" slot, so it can block another server's force-link or approval of a clashing pair. The member's proof overrides it. Removing the block needs a schema migration (change to the `account_links_global_guard` trigger) and has not been done.

## How it works
`/link username:<game name>` — the Discord **user ID** of the person running the command is the identity (never a typed Discord name).
The bot looks the player up (`GET /players/by-name/{username}`), shows the resolved name and **stable player ID**, and links on **Confirm**.
No password or token of the game is ever requested.

## Important limitation
**This does not prove that the person owns the game account.** The game API is read-only and offers no editable profile field or other challenge.
Anyone who knows a player's name can claim it. Two policies mitigate this (per server, in *Server setup*):
- **Direct** (default for new servers): the link is active immediately (method `self_direct`).
- **Staff approval**: the link is *pending* until a moderator approves it (`/admin approve`) — roles are granted only afterwards.
Moderators can always `/force link` (explicit confirm; `replace` to displace an existing link) and `/admin unlink`.

## Rules
- One game account per Discord user and one Discord user per game account **within a server**; another server is independent.
  A second claim for an already-linked account is refused with guidance (ask a moderator); in staff mode competing claims are flagged for review.
- Re-linking requires `/unlink` first. `/unlink` (or a moderator's unlink) removes the roles the bot granted, only those, and only if the bot may manage them.
- Links use the **stable player ID**. A game-side rename is picked up at the next sync (stored name refreshed); nothing breaks.
- Unknown player, API failure, rate limit and incomplete responses are reported **differently**; none of them ever deletes or alters a stored link.
  Links are removed only by an explicit unlink / replace action (audited).
- Every link, approval, rejection, unlink and force action is written to the append-only audit log.

## Designed for stronger verification later
`OwnershipVerifier` (packages/bot/src/handlers.ts) runs before a link is created; the default accepts any existing player. A future verifier
(profile challenge, staff ticket, …) plugs in there and records a new `account_links.method` value — no change to the schema's shape, the
sync engine or the dashboard flow. **Not built (deferred):** verification tickets that grant a role after a country-membership check, and any
ownership proof.
