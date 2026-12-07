#!/usr/bin/env bash
# Starts (and on first run creates) a local Postgres for development and
# tests, without Docker. Data lives in .pg/ next to the repository root
# (git-ignored).
#
#   scripts/dev-postgres.sh            start, creating the cluster if needed
#   scripts/dev-postgres.sh stop
#
# PORT defaults to 54331. Needs Postgres 16 binaries on PATH, or PGBIN set.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DATA="${PGDATA_DIR:-$ROOT/.pg/data}"
PORT="${PORT:-54331}"
BIN="${PGBIN:-$(dirname "$(command -v pg_ctl || echo /opt/homebrew/opt/postgresql@16/bin/pg_ctl)")}"

if [ "${1:-start}" = "stop" ]; then
  "$BIN/pg_ctl" -D "$DATA" stop
  exit 0
fi

if [ ! -f "$DATA/PG_VERSION" ]; then
  mkdir -p "$DATA"
  # Trust auth on localhost only: this is a development database.
  "$BIN/initdb" -D "$DATA" -U rollbook --auth=trust -E UTF8 >/dev/null
fi

if ! "$BIN/pg_isready" -q -h localhost -p "$PORT"; then
  "$BIN/pg_ctl" -D "$DATA" -l "$DATA/../server.log" -o "-p $PORT -k /tmp -c listen_addresses=localhost" -w start >/dev/null
fi

for db in rollbook rollbook_test; do
  "$BIN/psql" -h localhost -p "$PORT" -U rollbook -d postgres -tAc "select 1 from pg_database where datname = '$db'" | grep -q 1 ||
    "$BIN/createdb" -h localhost -p "$PORT" -U rollbook "$db"
done
echo "postgres on localhost:$PORT (databases: rollbook, rollbook_test)"
