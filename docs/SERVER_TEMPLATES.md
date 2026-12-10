# Server templates (Phase 5)

A generic engine that creates a **set of NEW roles, categories and channels** for a Country, Political Party or Military Unit server. **No template definition is shipped**: the owner has not supplied them yet, and nothing was invented. Every kind shows **Not configured** until a definition is added.

## Creation-only guarantee
* Every resource a template describes is a **new** Discord resource created by the bot. An existing category, channel or role is **never** modified, deleted, moved, reorganized or **reused**, even when its name matches.
* A same-named existing resource is a **conflict**: reported in the preview; nothing can be confirmed until the administrator resolves it in Discord (rename / remove it themselves) and previews again. There is no "reuse", "adopt" or "skip" option anywhere (API, engine, UI, database).
* Structurally: the gateway port (`TemplateGateway`) has `snapshot` and `create*` only (plus ordering of roles the run itself created). There is no delete and no edit of an existing resource, and the Discord implementation has none either.
* Resources this template made **earlier** (the database says so) are left exactly as they are on a rerun (`existing`); they are the bot's own work, not a stand-in for somebody else's. If one of them was deleted since, it is created again and flagged in the preview.
* Conflict rules: roles clash by name with any non-@everyone role (integration roles included); categories by name; channels inside a category the run creates cannot clash; a top-level channel clashes by name and type.

## Workflow (Dashboard → Server templates)
1. Pick the kind (only the kind of this server type can be run: Country ↔ country server, etc.).
2. **View** the configuration, then **Preview**: every resource and its action (create / created earlier / conflict / blocked), missing bot permissions (each permission a created role or allowed overwrite needs, ManageRoles / ManageChannels), the expected permission changes, warnings (bot role too low, near limits). Nothing is created by a preview; it is saved as a *planned run*.
3. The page states plainly: it creates new categories, channels and roles; existing resources are not modified, deleted or reused; it may create many resources; review and confirm explicitly.
4. **Confirm** (explicit flag + the exact plan hash). A different plan hash, a run that is not `planned`, a plan that cannot run (conflicts, missing permissions, nothing to create), or another active run of the server is refused. If the server changes in a way that affects the plan before execution (a new clash, something outside the confirmed plan) the run **fails with `plan_drifted` / `name_conflict` before creating anything** and a new preview + confirmation is required.
5. **Monitor** progress (steps, execution log), history of runs; **retry unfinished steps** after a partial run.

## Execution
Dependency order (roles → categories → text / voice channels; explicit `dependsOn`, parent category, roles used in overwrites). Each step is recorded **before** and **after** it touches Discord. Rate limits and transient errors pause the run (`resume_at`) and it continues by itself (gives up as *partial* after repeated pauses); a failed step is recorded, its dependants are skipped, independent steps continue; a retry never repeats a finished step. After the creations, the roles this run created are put in declaration order relative to each other (no other role is moved). **Multi-process safe** via a database lease and fencing token on the run (see `docs/CONCURRENCY.md`); a worker that lost its lease stops and can no longer record anything. A step interrupted by a crash is recognised as the bot's own only on evidence (same name and type, made **after** the step started – Discord ids carry their creation time – not tracked as anything else, exactly one); otherwise the run stops with a conflict.

## Definition format (versioned)
`core/src/templates.ts`: schema version 1, `kind`, `version`, `status` (`draft` previews only, `ready` can run), `roles[]` (name, color, hoist, mentionable, permissions; first = highest), `categories[]` and `channels[]` (name, type text/voice, category, topic, permission overwrites for a role key / `everyone` / `bot`), optional `dependsOn`, limits. Validation reports every problem with its path (unknown permissions, duplicate keys, unknown references, allow+deny conflict, dependency cycles, dangerous permissions such as Administrator unless `allowDangerousPermissions`, limits). A definition is identified by a content hash; a run remembers the version and hash it was confirmed with and refuses to execute a different one.

## Waiting for the owner's specifications (not implemented on purpose)
1. The three definitions themselves (`TEMPLATE_DEFINITIONS` in `core/src/template-definitions.ts`, currently `{}`).
2. Any **absolute role position** rule (e.g. "above these existing roles"): today only the relative order of the roles a run creates is applied, and they are placed by Discord at the bottom.
3. Any per-kind execution rule beyond the generic one (e.g. party / unit variables such as names). Templates are static today.
Adding a definition requires no change to the engine, the dashboard or the database.
