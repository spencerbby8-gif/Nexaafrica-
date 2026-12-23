#!/usr/bin/env bash
set -euo pipefail
export PGOPTIONS='-c search_path=public,extensions'
preamble=""
if [[ -n ${NEXA_SNAPSHOT:-} ]]; then
  [[ $NEXA_SNAPSHOT =~ ^[0-9A-Fa-f-]+$ ]]
  preamble="begin isolation level repeatable read read only; set transaction snapshot '$NEXA_SNAPSHOT'; set local role postgres;"
fi
psql -XAtq -w -v ON_ERROR_STOP=1 -c "$preamble select json_agg(t) from ($(sed 's/;$//' catalog.sql)) t" > "$1/catalog.json"
for table in public.categories public.jobs public.ingest_runs supabase_migrations.schema_migrations; do
  case "$table" in
    public.categories) key=slug;;
    supabase_migrations.schema_migrations) key=version;;
    *) key=id;;
  esac
  psql -XAtq -w -v ON_ERROR_STOP=1 -c "$preamble select '$table',count(*),md5(string_agg(md5(to_jsonb(t)::text),',' order by $key)) from $table t"
done > "$1/counts"
