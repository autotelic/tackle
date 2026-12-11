#!/bin/sh
# Seed a bench. Safe to run again: the database is created only if absent, the dump is
# restored once per dump identity, migrations are idempotent, and the seed runs only when
# BENCH_SEED=1 (creation), never on an ordinary wake.
#
# Run as root in the image. The script starts the cluster itself when supervisord is not
# already running it, which lets the host seed before the bench's one boot command.

set -eu

PG_VERSION=17
PG_CLUSTER=main
PG_PORT=${PG_PORT:-5433}
PG_SOCKET_DIR=${PG_SOCKET_DIR:-/var/run/postgresql}
REPO=${BENCH_REPO:-/repo}
SEED_MARKER_DIR=${BENCH_STATE_DIR:-/var/lib/bench}
DUMP_MARKER="$SEED_MARKER_DIR/dump.restored"

say() {
  printf '%s bench-seed: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"
}

warn() {
  printf '%s bench-seed: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2
}

# The host owns the environment. If the caller has not exported it yet, read the contract
# file it wrote at bench creation. `set -a` is not optional: a bare `.` would make DATABASE_URL
# a shell variable, invisible to `pnpm db:migrate` and every child the seed starts.
if [ -z "${DATABASE_URL:-}" ] && [ -f /etc/bench/env.sh ]; then
  set -a
  # shellcheck disable=SC1091
  . /etc/bench/env.sh
  set +a
fi
: "${DATABASE_URL:?DATABASE_URL is required; source /etc/bench/env.sh first}"

database_name=$(printf '%s' "$DATABASE_URL" | sed -e 's/[?#].*$//' -e 's|.*/||')
case "$database_name" in
  "" | *[!A-Za-z0-9_]*)
    warn "cannot derive a safe database name from DATABASE_URL (got '$database_name')"
    exit 1
    ;;
esac

as_postgres() {
  if [ "$(id -u)" = "0" ]; then
    runuser -u postgres -- "$@"
  else
    "$@"
  fi
}

super_psql() {
  as_postgres psql -h "$PG_SOCKET_DIR" -p "$PG_PORT" -U postgres -d postgres "$@"
}

postgres_ready() {
  pg_isready -q -h "$PG_SOCKET_DIR" -p "$PG_PORT"
}

started_cluster=0
if ! postgres_ready; then
  if ! command -v pg_ctlcluster >/dev/null 2>&1; then
    warn "postgres is not ready and pg_ctlcluster is not installed"
    exit 1
  fi
  say "starting postgresql/$PG_VERSION $PG_CLUSTER on port $PG_PORT"
  pg_ctlcluster "$PG_VERSION" "$PG_CLUSTER" start || true
  started_cluster=1
fi

attempts=0
while ! postgres_ready; do
  attempts=$((attempts + 1))
  if [ "$attempts" -ge 60 ]; then
    warn "postgres did not become ready on $PG_SOCKET_DIR:$PG_PORT after 60s"
    exit 1
  fi
  sleep 1
done

if [ "$(super_psql -tAc "SELECT 1 FROM pg_database WHERE datname = '$database_name'")" != "1" ]; then
  say "creating database $database_name"
  as_postgres createdb -h "$PG_SOCKET_DIR" -p "$PG_PORT" -U postgres --owner postgres "$database_name"
else
  say "database $database_name already exists"
fi

say "running migrations in $REPO"
(cd "$REPO" && pnpm db:migrate)

if [ -n "${BENCH_DUMP:-}" ]; then
  case "$BENCH_DUMP" in
    /*) ;;
    *) [ -f "$BENCH_DUMP" ] || BENCH_DUMP="$REPO/$BENCH_DUMP" ;;
  esac
  if [ ! -f "$BENCH_DUMP" ]; then
    warn "BENCH_DUMP is set but $BENCH_DUMP does not exist"
    exit 1
  fi

  mkdir -p "$SEED_MARKER_DIR"
  # A dump is an initial state, not an operation to replay over a live schema. The marker
  # makes a second seed a no-op for the same file; changing the file means changing the
  # identity, and the host should create a fresh bench rather than overlay two dumps.
  dump_id=$(stat -c '%n:%s:%Y' "$BENCH_DUMP")
  if [ -f "$DUMP_MARKER" ] && [ "$(cat "$DUMP_MARKER")" = "$dump_id" ]; then
    say "dump already restored: $BENCH_DUMP"
  else
    say "restoring $BENCH_DUMP"
    # The dump is a whole initial state, and migrations have already created its schema. A
    # plain restore therefore fails on "relation already exists", leaves the marker unwritten
    # and the redirect rewrite unrun; `--clean --if-exists` replaces objects in place instead.
    /usr/lib/postgresql/17/bin/pg_restore --no-owner --no-privileges --clean --if-exists \
      --dbname "$DATABASE_URL" "$BENCH_DUMP"
    printf '%s' "$dump_id" > "$DUMP_MARKER"
  fi
fi

if [ "${BENCH_SEED:-0}" = "1" ]; then
  say "running the application seed in $REPO"
  (cd "$REPO" && pnpm db:seed)
else
  say "BENCH_SEED is not 1; leaving application rows alone"
fi

# Captured OAuth clients point at :3000, the app's in-sandbox port. The outside world sees
# the bench on CONSTRAINT_PORT, so a redirect URI that still says :3000 would send the
# browser back to a port the bench does not publish.
if [ -z "${CONSTRAINT_PORT:-}" ]; then
  warn "CONSTRAINT_PORT is not set; leaving redirect URIs on their captured port"
else
  case "$CONSTRAINT_PORT" in
    *[!0-9]*)
      warn "CONSTRAINT_PORT must be numeric, got '$CONSTRAINT_PORT'"
      exit 1
      ;;
  esac
  if [ "$(psql "$DATABASE_URL" -tAc "SELECT to_regclass('authorize_client_redirect_uri') IS NOT NULL")" = "t" ]; then
    say "rewriting redirect URIs from :3000 to :$CONSTRAINT_PORT"
    psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -c \
      "UPDATE authorize_client_redirect_uri SET redirect_uri = replace(redirect_uri, ':3000', ':${CONSTRAINT_PORT}') WHERE redirect_uri LIKE '%:3000%';"
  else
    say "authorize_client_redirect_uri is absent; no redirect URIs to rewrite"
  fi
fi

# A snapshot taken after seeding must not carry a running postmaster: the frozen
# postmaster.pid would make supervisord's `postgres` program fail with "lock file already
# exists" on every boot. Stop only the cluster this script started; a live bench running
# under supervisor keeps its own.
if [ "$started_cluster" = "1" ]; then
  say "stopping the cluster started for seeding"
  pg_ctlcluster "$PG_VERSION" "$PG_CLUSTER" stop || warn "could not stop the cluster after seeding"
fi

say "done"
