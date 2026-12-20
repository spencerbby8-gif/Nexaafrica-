#!/usr/bin/env bash
# Never accept a target connection. Only an ephemeral socket-only cluster.
set -euo pipefail
umask 077
cd "$(dirname "$0")"
for key in ${!PG@}; do unset "$key"; done
work=$(mktemp -d /tmp/nexa-contracts.XXXXXXXX)
trap 'pg_ctl -D "$work/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf -- "$work"' EXIT
export PGHOST=$work PGUSER=postgres PGDATABASE=postgres
initdb -D "$work/data" -U postgres -A trust --locale=C.UTF-8 >/dev/null
pg_ctl -D "$work/data" -l "$work/log" -o "-k $work -c listen_addresses=''" start >/dev/null
for reversed in 0 1; do
  psql -Xq -v ON_ERROR_STOP=1 -v reversed="$reversed" -f intelligence_contract.sql
  echo "Intelligence order reversed=$reversed passed"
done
for fixture in board-isolation manual-profile; do
  psql -Xq -v ON_ERROR_STOP=1 -f "$fixture.sql"
  echo "$fixture passed"
done
