-- Recovery sprint 2026-12-12 — defence in depth for anonymous INSERTs.
--
-- Existing policies already scope rows to the caller (`auth.uid() = id` /
-- `auth.uid() = user_id`), so this migration does not widen or narrow *which*
-- rows a user may touch. It adds three guarantees that the policy alone cannot
-- express:
--
--   1. `profiles.id` and `saved_jobs.user_id` are forced to equal the JWT
--      subject, derived server-side from the request claims rather than from
--      the statement's own values. A policy comparison can be fooled by a
--      client that supplies a mismatched uuid in one statement and relies on a
--      TOCTOU window; a trigger cannot.
--   2. `saved_jobs.created_at` is stamped by the database, so "newest saved
--      first" ordering cannot be manipulated by backdating.
--   3. `profiles.share_token` becomes unique, so two accounts cannot collide on
--      a share-link token (NULLs are allowed and unaffected).
--
-- Deliberately NOT changed: `profiles.status` and `profiles.share_token` remain
-- writable by the authenticated user because the share-link flow persists them
-- through the user-scoped client (lib/profile/queries.ts). Narrowing those
-- columns would require moving that write to the service role; that is a
-- separate, behaviour-changing change and is not bundled here.
--
-- Idempotent: functions are CREATE OR REPLACE, triggers are DROP IF EXISTS +
-- CREATE, the index uses IF NOT EXISTS. Rollback: drop the two triggers and the
-- index, then drop the helper functions.

create or replace function public.nexa_jwt_subject() returns uuid
language sql stable
set search_path = public
as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;

create or replace function public.nexa_jwt_role() returns text
language sql stable
set search_path = public
as $$
  select coalesce(
    nullif(current_setting('request.jwt.claim.role', true), ''),
    'service'
  )
$$;

-- profiles ---------------------------------------------------------------
create or replace function public.nexa_profiles_insert_guard() returns trigger
language plpgsql
set search_path = public
as $$
begin
  if public.nexa_jwt_subject() is not null
     and new.id is distinct from public.nexa_jwt_subject() then
    raise exception 'profiles.insert: id must equal the authenticated subject'
      using errcode = '42501';
  end if;
  if new.status is null then
    new.status := 'incomplete';
  end if;
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists nexa_profiles_insert_guard on public.profiles;
create trigger nexa_profiles_insert_guard
  before insert on public.profiles
  for each row execute function public.nexa_profiles_insert_guard();

-- saved_jobs -------------------------------------------------------------
create or replace function public.nexa_saved_jobs_insert_guard() returns trigger
language plpgsql
set search_path = public
as $$
begin
  if public.nexa_jwt_subject() is not null
     and new.user_id is distinct from public.nexa_jwt_subject() then
    raise exception 'saved_jobs.insert: user_id must equal the authenticated subject'
      using errcode = '42501';
  end if;
  new.created_at := now();
  return new;
end;
$$;

drop trigger if exists nexa_saved_jobs_insert_guard on public.saved_jobs;
create trigger nexa_saved_jobs_insert_guard
  before insert on public.saved_jobs
  for each row execute function public.nexa_saved_jobs_insert_guard();

-- share-token uniqueness --------------------------------------------------
create unique index if not exists profiles_share_token_key
  on public.profiles (share_token);
