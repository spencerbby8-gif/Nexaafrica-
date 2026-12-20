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
create schema auth;
create schema storage;
create table auth.users(id int primary key);
insert into auth.users values(7),(8);
create table public.profiles(id int primary key references auth.users, raw_cv_text text);
insert into public.profiles values(7,'fixture CV'),(8,null);
create table public.applicant_boards(owner_id int references auth.users, revision bigint, board jsonb);
insert into public.applicant_boards values(7,3,'{"roles":[{"stage":"Applied"}]}');
create table auth.identities(user_id int references auth.users, provider text, unique(user_id,provider));
insert into auth.identities values (7,'email'),(8,'email'),(8,'google');
create table storage.buckets(id text primary key, public boolean not null);
insert into storage.buckets values ('cvs',false);
create table storage.objects(owner_id int references auth.users, name text unique,
 bucket_id text references storage.buckets default 'cvs', metadata jsonb default '{"mimetype":"application/json"}');
insert into storage.objects(owner_id,name) values(7,'7/versions/one.json'),(8,'8/versions/two.json');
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
mkdir -p "$work/export/"{7,8}/versions
printf '{"role":"Engineer"}' > "$work/export/7/versions/one.json"
printf '{"role":"Designer"}' > "$work/export/8/versions/two.json"
python3 objects.py pack "$work/export" "$work/storage"
python3 objects.py restore "$work/storage" "$work/readback" "$work/key"
diff -r "$work/export" "$work/readback"
rm "$work/storage/0.age"
if python3 objects.py restore "$work/storage" "$work/missing" "$work/key" 2>/dev/null; then exit 1; fi
cp "$work/storage/1.age" "$work/storage/0.age"
if python3 objects.py restore "$work/storage" "$work/swapped" "$work/key" 2>/dev/null; then exit 1; fi
printf bad >> "$work/storage/1.age"
if python3 objects.py restore "$work/storage" "$work/corrupt" "$work/key" 2>/dev/null; then exit 1; fi
[[ ! -e $work/missing && ! -e $work/swapped && ! -e $work/corrupt ]]
echo 'Missing, substituted and corrupt object archives rejected'

mkdir -p "$work/private/cvs" "$work/config"
cp -r "$work/export/"* "$work/private/cvs/"
printf '%s' 'verification-required' > "$work/config/email-policy"
python3 generation.py pack "$work/generation" "$work/private" "$work/config"
python3 generation.py verify "$work/generation" "$work/key"
printf x >> "$work/generation/config/0.age"
if python3 generation.py verify "$work/generation" "$work/key" 2>/dev/null; then exit 1; fi
echo 'Generation with mismatched configuration rejected'
