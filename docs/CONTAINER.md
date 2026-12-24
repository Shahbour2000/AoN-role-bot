# Container build, run and rollback (Phase 6.5)

## What was and was not verified
Verified in a development sandbox with **podman** and **stand-in base images** (Ubuntu 24.04 with Node 22.24.0 from npm; PostgreSQL 16 from apt), because no container registry was reachable. Discord was faked inside the container.

**Not verified:** a Docker Engine build; the official `node:22.24.0-bookworm-slim` and `postgres:16-bookworm` images (the Node tag exists in the `nodejs/docker-node` history, it was not pulled); the CI `container` job; real Discord; a real host; production (bot-hosting.net). The first CI run is the first real Docker build.

## The image
* `Dockerfile`: `npm ci --omit=dev` from the lockfile (`tsx` is a production dependency), then `packages/` and `scripts/`. No tests, development tools, `.env` or `.git` (`.dockerignore`).
* Runs as the `node` user (uid 1000). `node` itself is PID 1, so it receives SIGTERM directly.
* Healthcheck: `GET /healthz` on `SERVER_PORT`, else `PORT`, else 8080; healthy only if the database answers and Discord is ready. Plain Docker does not restart an unhealthy container.
* Build: `docker build -t aon-role-bot:$(git rev-parse --short HEAD) .` With podman add `--format docker`, otherwise the healthcheck is silently dropped.

## Local production-like run
`docker-compose.yml` starts the bot and its own PostgreSQL 16. Create `.env` (ignored by git and by the image build):

    POSTGRES_PASSWORD=   # letters and digits only (it is placed inside a URL)
    DISCORD_BOT_TOKEN=   # a TEST application, never production
    DISCORD_CLIENT_ID=

Optional, all three or none, for the dashboard: `APP_BASE_URL=http://localhost:8080`, `DISCORD_CLIENT_SECRET`, `SESSION_SECRET`. Other variables (`docs/DEPLOYMENT.md`, section 5) are not passed through; add them in an override file.

    docker compose up -d --build
    docker compose ps
    docker compose logs -f bot
    docker compose down          # keeps the database volume; `down -v` deletes it

A local bot with the production token would answer the same interactions as production: the leases that prevent that live in each database.

## Migrations
Applied at startup (`AON_MIGRATIONS=auto`). Verified: an empty database got all 28; the next start applied none. Manually: `docker compose run --rm bot node --import tsx scripts/migrate.ts` (not exercised in a container).

## Shutdown
On SIGTERM or SIGINT the process stops its timers and HTTP server, starts no new work, waits up to 6 s for running work, releases its leases, closes Discord and then the database (up to 2.5 s for that). This fits `docker stop`'s default of 10 s.

* Work still running after 6 s (a large synchronization) is cut off. PostgreSQL rolls back an uncommitted transaction; an interrupted job is recovered when its lease expires and runs again at the next scheduled interval. Discord changes already made stay made.
* A stop while waiting to migrate exits after about 2.7 s with nothing applied.
* **Known limit:** stop the bot before the database (Compose does, by `depends_on`). With the database already gone the leases cannot be released (they expire by themselves). In one of seven trials the process also did not exit within 10 s and was killed (exit 137); the cause was not established (name resolution is a guess).

## Checking the container
    bash scripts/container-check.sh
    CONTAINER_ENGINE=podman bash scripts/container-check.sh
Builds the image and checks: content, non-root PID 1, healthcheck (passing and failing), migrations on first and second start, SIGTERM when running and during startup. It does not check SIGTERM in the middle of a synchronization; `packages/bot/test/lifecycle.test.ts` covers the draining itself. CI runs it in the `container` job.

## Rollback
This phase adds **no migration**, so rolling back means running the previous commit or image on the same database.

Keep images tagged by commit (`AON_IMAGE_TAG=$(git rev-parse --short HEAD) docker compose build`). Then:

    AON_IMAGE_TAG=<previous> docker compose up -d --no-build --no-deps bot

`--no-deps` leaves the database container alone. In a trial without it, Compose recreated the database too and the old bot could not release its leases.

To get an image for the commit before this phase (`619c1cb` has no compose file):

    git worktree add ../aon-rollback 619c1cb
    docker build -t aon-role-bot:619c1cb ../aon-rollback
    AON_IMAGE_TAG=619c1cb docker compose up -d --no-build --no-deps bot
    git worktree remove ../aon-rollback

Tried with podman and the stand-in Node base: that image builds, runs healthy under this compose file and applies no migration. It has **no graceful shutdown** (it exits 1 on SIGTERM and keeps its leases), so the start that follows it waits up to 60 s for them to expire and is unhealthy meanwhile. Its Dockerfile uses `node:22-slim` and installs `tsx` outside the lockfile.

A host that runs the code directly rolls back by deploying the previous commit.
