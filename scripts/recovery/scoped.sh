#!/usr/bin/env bash
# Staging application-schema recovery drill. Never a substitute for an all-data backup.
set -euo pipefail
umask 077
cd "$(dirname "$0")"
work=$(mktemp -d /tmp/nexa-scope.XXXXXXXX)
trap 'rm -rf -- "$work"' EXIT
case "${1:-}" in
 dump)
  : "${PGUSER:?}" "${PGHOST:?}" "${AGE_RECIPIENT:?}"
  [[ $PGUSER == *.kvqldixbjdtrdfsxbdgz && $PGHOST == *.pooler.supabase.com && ${PGSSLMODE:-} == verify-full && ${PGDATABASE:-} == postgres && ${PGPORT:-5432} == 5432 ]]
  dest=$(realpath -m "$2"); mkdir -m 700 "$dest"
  # One read-only snapshot for the manifest, table allowlist and dump. Refuse
  # schema changes during the export; concurrent writes do not move the snapshot.
  coproc DB { psql -XAtq -w -v ON_ERROR_STOP=1 2>"$work/log"; }
  echo 'begin isolation level repeatable read read only; set local role postgres; select pg_export_snapshot();' >&"${DB[1]}"
  read -r snap <&"${DB[0]}"
  [[ $snap =~ ^[0-9A-Fa-f-]+$ ]]
  echo "select relname from pg_class where relnamespace='public'::regnamespace and relkind in ('r','p','m') and relname not in ('jobs','ingest_runs','categories'); select 'END-EXCLUDES';" >&"${DB[1]}"
  args=()
  while read -r name <&"${DB[0]}"; do
    [[ $name == END-EXCLUDES ]] && break
    [[ $name =~ ^[a-zA-Z0-9_]+$ ]]
    args+=("--exclude-table-data=public.$name")
  done
  [[ $name == END-EXCLUDES && ${#args[@]} -gt 0 ]]
  pg_dump -w --snapshot="$snap" --role=postgres --lock-wait-timeout=10s -Fc -n public -n supabase_migrations "${args[@]}" 2>"$work/log" | age -r "$AGE_RECIPIENT" -o "$work/db.age"
  export NEXA_SNAPSHOT=$snap
  bash manifest.sh "$work" 2>"$work/log"
  echo 'rollback;' >&"${DB[1]}"
  tar -C "$work" -cf - catalog.json counts | age -r "$AGE_RECIPIENT" -o "$work/manifest.age"
  mv "$work/"*.age "$dest/"
  (cd "$dest" && sha256sum db.age manifest.age > SHA256SUMS)
  ;;
 restore)
  archive=$(realpath "$2"); identity=$(realpath "$3")
  for key in ${!PG@}; do unset "$key"; done
  unset NEXA_SNAPSHOT
  export PGHOST=$work PGUSER=postgres PGDATABASE=postgres
  trap 'pg_ctl -D "$work/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf -- "$work"' EXIT
  (cd "$archive" && sha256sum db.age manifest.age | cmp - SHA256SUMS)
  age -d -i "$identity" "$archive/manifest.age" | tar -xf - -C "$work" catalog.json counts
  age -d -i "$identity" "$archive/db.age" > "$work/archive"
  initdb -D "$work/data" -U postgres -A trust --locale=C.UTF-8 >/dev/null
  pg_ctl -D "$work/data" -l "$work/log" -o "-k $work -c listen_addresses=''" start >/dev/null
  psql -Xq -v ON_ERROR_STOP=1 -f managed-fixture.sql >"$work/setup" 2>&1
  pg_restore -l "$work/archive" | grep -v ' SCHEMA - public pg_database_owner' > "$work/toc"
  pg_restore -L "$work/toc" --single-transaction --exit-on-error -d postgres "$work/archive" 2>"$work/error"
  mkdir "$work/check"
  bash manifest.sh "$work/check"
  python3 compare.py "$work/catalog.json" "$work/check/catalog.json"
  cmp "$work/counts" "$work/check/counts"
  cut -d'|' -f1-2 "$work/counts"
  echo 'Catalog and ordered row fingerprints match'
  ;;
 *) exit 2;;
esac
