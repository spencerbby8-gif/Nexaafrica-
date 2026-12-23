#!/usr/bin/env bash
# Run offline on a trusted, encrypted disposable host. No target argument by design.
set -euo pipefail
umask 077
archive=$(realpath "$1"); identity=$(realpath "$2")
[[ $(sha256sum "$archive/database.age" | cut -d' ' -f1) == $(cut -d' ' -f1 "$archive/SHA256SUMS") ]]
for key in ${!PG@}; do unset "$key"; done
work=$(mktemp -d /tmp/nexa-restore.XXXXXXXX)
trap 'pg_ctl -D "$work/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf -- "$work"' EXIT
export PGHOST=$work PGUSER=postgres PGDATABASE=postgres
initdb -D "$work/data" -U postgres -A trust --locale=C.UTF-8 >/dev/null
pg_ctl -D "$work/data" -l "$work/log" -o "-k $work -c listen_addresses=''" start >/dev/null
age -d -i "$identity" "$archive/database.age" > "$work/original"
# Optional reviewed local role/extension prerequisites, never sourced from the archive.
if [[ -n ${3:-} ]]; then psql -Xq -v ON_ERROR_STOP=1 -f "$3" >"$work/setup" 2>&1; fi
pg_restore --exit-on-error --single-transaction -d postgres "$work/original" >"$work/restore" 2>&1 || { echo 'Restore rejected: check matching major, roles, extensions and ownership.' >&2; exit 1; }
pg_dump -Fc > "$work/recovered" 2>"$work/dump"
# Compare the entire logical stream including COPY rows, sequence states, owners,
# functions, indexes, ACLs, RLS, triggers and migration contents. Fail closed on drift.
for part in original recovered; do
  pg_restore -f - "$work/$part" | sed -E '/^\\(un)?restrict /d; /^-- Dumped (from|by) /d' | sha256sum > "$work/$part.sha"
done
cmp -s "$work/original.sha" "$work/recovered.sha" || { echo 'Logical stream mismatch; do not release'; exit 1; }
psql -XAtq -v ON_ERROR_STOP=1 -c 'select count(*) as migration_count from supabase_migrations.schema_migrations'
echo 'Isolated restore and logical comparison passed'
if [[ -n ${NEXA_VERIFY_OBJECTS:-} ]]; then
  python3 "$(dirname "$0")/generation.py" inspect
fi
