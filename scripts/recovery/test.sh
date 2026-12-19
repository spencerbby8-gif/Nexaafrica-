#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")"
for key in ${!PG@}; do unset "$key"; done
work=$(mktemp -d /tmp/nexa-fixture.XXXXXXXX)
trap 'pg_ctl -D "$work/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf -- "$work"' EXIT
export PGHOST=$work PGUSER=postgres PGDATABASE=postgres
initdb -D "$work/data" -U postgres -A trust --locale=C.UTF-8 >/dev/null
pg_ctl -D "$work/data" -l "$work/log" -o "-k $work -c listen_addresses=''" start >/dev/null
psql -Xq -v ON_ERROR_STOP=1 <<'SQL'
create schema supabase_migrations;
create table supabase_migrations.schema_migrations(version text primary key);
insert into supabase_migrations.schema_migrations values ('fixture');
create table public.jobs(id int primary key, title text not null check(length(title)>0));
create index jobs_title on jobs(title);
create function public.trim_title() returns trigger language plpgsql as $$begin new.title=trim(new.title);return new;end$$;
create trigger trim_title before insert on public.jobs for each row execute function public.trim_title();
alter table public.jobs enable row level security;
alter table public.jobs force row level security;
create policy published on public.jobs for select using(id>0);
grant select on public.jobs to public;
insert into public.jobs values (1,' Engineer '),(2,'Designer');
SQL
age-keygen -o "$work/key" 2>/dev/null
export AGE_RECIPIENT=$(age-keygen -y "$work/key")
name=$(bash backup.sh "$work/out")
bash restore-test.sh "$work/out/$name" "$work/key"
printf x >> "$work/out/$name/database.age"
if bash restore-test.sh "$work/out/$name" "$work/key"; then exit 1; fi
echo 'Corruption rejected'
