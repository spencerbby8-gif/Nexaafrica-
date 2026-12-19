-- Empty disposable PostgreSQL cluster only
\set ON_ERROR_STOP on
begin;
create role anon;
create role authenticated;
create schema auth;
create table auth.users(id uuid primary key);
create function auth.uid() returns uuid language sql stable as $$select current_setting('test.uid')::uuid$$;
insert into auth.users values ('11111111-1111-1111-1111-111111111111'),('22222222-2222-2222-2222-222222222222');
\ir ../../supabase/migrations/20261220020000_applicant_boards.sql
set local role authenticated;
set local test.uid='11111111-1111-1111-1111-111111111111';
insert into public.applicant_boards(owner_id,board) values(current_setting('test.uid')::uuid,'{"roles":[],"searches":[]}');
update public.applicant_boards set revision=2 where revision=1;
do $$begin
 update public.applicant_boards set revision=2 where revision=1;
 if found then raise exception 'stale update'; end if;
 if (select count(*) from public.applicant_boards where revision=2)<>1 then raise exception 'owner'; end if;
end$$;
set local test.uid='22222222-2222-2222-2222-222222222222';
do $$begin
 if exists(select from public.applicant_boards) then raise exception 'cross read'; end if;
 update public.applicant_boards set revision=3;
 if found then raise exception 'cross write'; end if;
end$$;
rollback;
