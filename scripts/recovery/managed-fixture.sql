create role anon;
create role authenticated;
create role service_role bypassrls;
create role supabase_admin;
create role dashboard_user;
create role authenticator;
create schema auth;
create table auth.users(id uuid primary key);
create function auth.uid() returns uuid language sql as $$select null::uuid$$;
create function auth.role() returns text language sql as $$select current_user::text$$;
create function auth.jwt() returns jsonb language sql as $$select '{}'::jsonb$$;
create schema extensions;
create extension "uuid-ossp" schema extensions;
create extension pgcrypto schema extensions;
create extension pg_trgm schema public;
DO $$declare fn regprocedure;begin
for fn in select objid::regprocedure from pg_depend where refobjid=(select oid from pg_extension where extname='pg_trgm') and classid='pg_proc'::regclass and deptype='e' loop
execute format('alter function %s owner to supabase_admin',fn);
execute format('grant execute on function %s to postgres,anon,authenticated,service_role',fn);
end loop;end$$;
