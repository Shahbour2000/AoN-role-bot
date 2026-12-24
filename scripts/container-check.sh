#!/usr/bin/env bash
# Builds the image from the repository's Dockerfile and proves its behaviour against a throwaway PostgreSQL. See docs/CONTAINER.md.
#   bash scripts/container-check.sh                      (docker)
#   CONTAINER_ENGINE=podman bash scripts/container-check.sh
# Optional: NODE_IMAGE, POSTGRES_IMAGE. Uses no real credential: Discord is faked inside the container (container-check/fake-discord.cjs).
set -euo pipefail
cd "$(dirname "$0")/.."

E=${CONTAINER_ENGINE:-docker}
NODE_IMAGE=${NODE_IMAGE:-node:22.24.0-bookworm-slim}
POSTGRES_IMAGE=${POSTGRES_IMAGE:-postgres:16-bookworm}
ID=aon-check-$$
IMAGE=aon-role-bot:check
NET=$ID-net DB=$ID-db BOT=$ID-bot
FAKE="$PWD/scripts/container-check/fake-discord.cjs"
# Throwaway values for this run only.
PASS=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
SECRET=$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')

cleanup() {
  code=$?
  if [ $code -ne 0 ]; then echo "--- bot log ---"; $E logs "$BOT" 2>&1 | tail -40 || true; fi
  $E rm -f "$BOT" "$DB" >/dev/null 2>&1 || true
  $E network rm "$NET" >/dev/null 2>&1 || true
}
trap cleanup EXIT
pass() { echo "PASS  $*"; }
fail() { echo "FAIL  $*" >&2; exit 1; }
sql() { $E exec -e PGPASSWORD="$PASS" "$DB" psql -h 127.0.0.1 -U aon -d "${2:-aon}" -tAc "$1"; }
logs() { $E logs "$BOT" 2>&1; }
running() { [ "$($E inspect -f '{{.State.Running}}' "$BOT")" = true ]; }
wait_log() { # pattern
  for _ in $(seq 1 120); do
    if logs | grep -E "$1" >/dev/null; then return 0; fi
    running || fail "container exited while waiting for: $1"
    sleep 0.5
  done
  fail "timed out waiting for: $1"
}
# Runs the image's OWN healthcheck command once, inside the running container.
healthcheck() {
  if [ "${E##*/}" = podman ]; then $E healthcheck run "$BOT" >/dev/null 2>&1; return; fi
  local cmd; cmd=$($E inspect -f '{{index .Config.Healthcheck.Test 1}}' "$BOT")
  $E exec "$BOT" sh -c "$cmd" >/dev/null 2>&1
}
wait_healthy() { for _ in $(seq 1 60); do healthcheck && return 0; running || break; sleep 0.5; done; fail "healthcheck never passed"; }
start_bot() { # database name, then extra `run` arguments
  local database=$1; shift
  $E rm -f "$BOT" >/dev/null 2>&1 || true
  $E run -d --name "$BOT" --network "$NET" --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
    -v "$FAKE:/check/fake-discord.cjs:ro" -e NODE_OPTIONS=--require=/check/fake-discord.cjs \
    -e DATABASE_URL="postgres://aon:$PASS@$DB:5432/$database" \
    -e DISCORD_BOT_TOKEN=container-check-not-a-token -e DISCORD_CLIENT_ID=100000000000000001 \
    -e APP_BASE_URL=http://localhost:8080 -e DISCORD_CLIENT_SECRET="$SECRET" -e SESSION_SECRET="$SECRET" \
    "$@" "$IMAGE" >/dev/null
}
stop_bot() { # asserts: SIGTERM ends the process by itself, with exit code 0, before the engine would kill it
  local t0 t1 code
  t0=$(date +%s%N); $E stop -t 10 "$BOT" >/dev/null; t1=$(date +%s%N)
  code=$($E inspect -f '{{.State.ExitCode}}' "$BOT")
  STOP_MS=$(( (t1 - t0) / 1000000 ))
  [ "$code" = 0 ] || fail "exit code after SIGTERM is $code"
  [ "$STOP_MS" -lt 9500 ] || fail "stop took ${STOP_MS} ms (killed, not stopped)"
}

# 1. image
FORMAT=; [ "${E##*/}" = podman ] && FORMAT='--format docker'   # podman's default OCI format silently drops HEALTHCHECK
$E build $FORMAT --build-arg NODE_IMAGE="$NODE_IMAGE" -t "$IMAGE" . >/dev/null
pass "image builds from the Dockerfile"
[ "$($E image inspect -f '{{.Config.User}}' "$IMAGE")" = node ] || fail "image user is not 'node'"
$E run --rm "$IMAGE" sh -c 'set -e; test -f scripts/migrate.ts; test ! -e node_modules/vitest; test ! -e node_modules/typescript; test ! -e packages/db/test; test ! -e .env; test ! -e .git; test ! -e scripts/container-check' \
  || fail "unexpected image content"
pass "image has the runtime scripts and no dev tools, tests, .env or .git"

# 2. database
$E network create "$NET" >/dev/null
$E run -d --name "$DB" --network "$NET" -e POSTGRES_USER=aon -e POSTGRES_PASSWORD="$PASS" -e POSTGRES_DB=aon "$POSTGRES_IMAGE" >/dev/null
for _ in $(seq 1 120); do sql 'SELECT 1' >/dev/null 2>&1 && break; sleep 0.5; done
sql 'SELECT 1' >/dev/null || fail "database did not start"
[ "$(sql "SELECT count(*) FROM pg_tables WHERE schemaname='public'")" = 0 ] || fail "database is not empty"

# 3. first start: empty database
FILES=$(ls packages/db/migrations/*.sql | wc -l | tr -d ' ')
start_bot aon
wait_log 'dashboard \+ health on'
wait_healthy
pass "healthcheck passes against the running container"
[ "$($E exec "$BOT" id -u)" != 0 ] || fail "container user is root"
PID1=$($E exec "$BOT" sh -c 'grep -E "^(Name|Uid):" /proc/1/status; tr "\0" " " </proc/1/cmdline')
echo "$PID1" | grep -E '^Uid:[[:space:]]+1000[[:space:]]' >/dev/null || fail "PID 1 does not run as uid 1000: $PID1"
echo "$PID1" | grep '^node --import tsx packages/bot/src/main.ts' >/dev/null || fail "PID 1 is not the bot: $PID1"
pass "PID 1 is the bot itself (node), uid 1000, on a read-only filesystem without capabilities"
logs | grep 'registered .* commands' >/dev/null || fail "startup did not reach command registration"
[ "$(sql 'SELECT count(*) FROM schema_migrations')" = "$FILES" ] || fail "expected $FILES migrations in the ledger"
logs | grep 'migrations (auto): applied 0001' >/dev/null || fail "first start did not report applying migrations"
pass "first start applied all $FILES migrations to an empty database"
$E exec "$BOT" node -e "fetch('http://127.0.0.1:8080/').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))" || fail "dashboard page is not served"
pass "dashboard static files are served"

# 4. graceful stop
[ "$(sql 'SELECT count(*) FROM runtime_roles WHERE lease_expires_at > now()')" = 2 ] || fail "expected both runtime leases to be held"
stop_bot
logs | grep 'shutting down (SIGTERM)' >/dev/null || fail "no shutdown log"
logs | grep 'shutdown complete' >/dev/null || fail "shutdown did not complete"
logs | grep -E 'cutting off|shutdown: .* failed|did not finish' >/dev/null && fail "shutdown was not clean"
[ "$(sql 'SELECT count(*) FROM runtime_roles WHERE lease_expires_at > now()')" = 0 ] || fail "leases were not released"
[ "$(sql "SELECT count(*) FROM pg_stat_activity WHERE datname='aon' AND state LIKE 'idle in transaction%'")" = 0 ] || fail "a transaction was left open"
pass "SIGTERM: clean exit 0 in ${STOP_MS} ms, leases released, no open transaction"

# 5. second start: nothing to apply; the healthcheck follows SERVER_PORT
BEFORE=$(sql 'SELECT max(applied_at) FROM schema_migrations')
start_bot aon -e SERVER_PORT=3000
wait_log 'dashboard \+ health on :3000'
wait_healthy
logs | grep 'migrations (auto): none applied' >/dev/null || fail "second start applied migrations"
[ "$(sql 'SELECT max(applied_at) FROM schema_migrations')" = "$BEFORE" ] || fail "the ledger changed on the second start"
pass "second start applied none, and the healthcheck follows SERVER_PORT"

# 6. the healthcheck can fail: take the database away from the bot
sql 'ALTER DATABASE aon ALLOW_CONNECTIONS false' postgres >/dev/null
sql "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='aon'" postgres >/dev/null
healthcheck && fail "healthcheck passed without a database"
pass "healthcheck fails when the database is unavailable"
sql 'ALTER DATABASE aon ALLOW_CONNECTIONS true' postgres >/dev/null
wait_healthy
stop_bot

# 7. SIGTERM in the middle of startup, while waiting to migrate (another session holds the migration lock: 0x414f4e4d = 1095716429)
sql 'CREATE DATABASE aon_stop' >/dev/null
$E exec -d -e PGPASSWORD="$PASS" "$DB" psql -h 127.0.0.1 -U aon -d aon_stop -c 'SELECT pg_advisory_lock(1095716429, 1); SELECT pg_sleep(60)'
for _ in $(seq 1 40); do [ "$(sql "SELECT count(*) FROM pg_locks WHERE locktype='advisory' AND granted" aon_stop)" != 0 ] && break; sleep 0.5; done
start_bot aon_stop
for _ in $(seq 1 60); do [ "$(sql "SELECT count(*) FROM pg_locks WHERE locktype='advisory' AND NOT granted" aon_stop)" != 0 ] && break; sleep 0.5; done
[ "$(sql "SELECT count(*) FROM pg_locks WHERE locktype='advisory' AND NOT granted" aon_stop)" != 0 ] || fail "bot never waited for the migration lock"
stop_bot
[ "$(sql "SELECT count(*) FROM pg_tables WHERE schemaname='public'" aon_stop)" = 0 ] || fail "a stopped startup left tables behind"
pass "SIGTERM during startup: exit 0 in ${STOP_MS} ms, nothing half-applied"

echo "container check: all passed"
