#!/usr/bin/env bash
# Connection via libpq environment (direct/session pooler, never transaction pooler).
set -euo pipefail
umask 077
: "${PGHOST:?}" "${PGUSER:?}" "${PGDATABASE:?}" "${AGE_RECIPIENT:?}"
[[ $AGE_RECIPIENT == age1* && $PGDATABASE != *://* && $PGDATABASE != *=* ]]
[[ $PGHOST == /* || ${PGSSLMODE:-} == verify-full ]] || exit 2
out=${1:?private output directory}; mkdir -p "$out"
tmp=$(mktemp -d "$out/.pending.XXXXXXXX"); trap 'rm -rf -- "$tmp"' EXIT
name="nexa-$(date -u +%Y%m%dT%H%M%SZ)-${tmp##*.}"
# Never send a server diagnostic (possibly including row data) to CI logs.
pg_dump --format=custom --lock-wait-timeout=15s --no-password 2>"$tmp/error" | age -r "$AGE_RECIPIENT" > "$tmp/database.age" || { echo 'Backup failed; archive not published' >&2; exit 1; }
rm "$tmp/error"
(cd "$tmp" && sha256sum database.age > SHA256SUMS)
mv -T "$tmp" "$out/$name"
echo "$name"
