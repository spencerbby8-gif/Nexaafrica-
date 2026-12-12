-- Recovery sprint 2026-12-12 — defence in depth for INSERTs into profiles
-- and saved_jobs.
--
-- Current live state (measured 2026-12-12 against pg_policies and
-- has_table_privilege):
--
--   profiles   INSERT  with_check (auth.uid() = id)      roles = {public}
--   saved_jobs INSERT  with_check (auth.uid() = user_id) roles = {public}
--
-- Subject-less requests are ALREADY rejected, by two independent layers:
--   * the anon role has no INSERT privilege on either table at all
--     (has_table_privilege('anon', ...) = false), so an anonymous request is
--     refused before any policy is evaluated;
--   * an authenticated request without a JWT subject holds the privilege but
--     fails the RLS WITH CHECK, because auth.uid() is NULL and NULL = id is
--     not true (verified: 42501 in a rolled-back transaction).
-- The audit's F-08 ("anonymous callers write rows attributed to any existing
-- auth.users id") therefore does not hold against live state. The genuine
-- residual issue is column qualification — there is no allowlist on which
-- columns an authenticated user may set on their own row — not anonymous
-- access.
--
-- This migration adds defence in depth that does not depend on the current
-- privilege/policy configuration:
--
--   1. BEFORE INSERT triggers enforce profiles.id / saved_jobs.user_id = the
--      JWT subject at the row level, and refuse subject-less inserts. The
--      invariant therefore survives future changes that would otherwise
--      reopen writes: granting the anon role INSERT privilege, adding a
--      permissive policy, or disabling RLS on the table.
--   2. Service-role operations keep working: the triggers exempt requests
--      whose Postgres role is service_role (Supabase derives the role from
--      the JWT, so a service-role key arrives as current_user =
--      'service_role'). No NULL subject is ever treated as authorisation.
--   3. saved_jobs.created_at is stamped by the database, so "newest saved
--      first" ordering cannot be manipulated by backdating.
--
-- share_token uniqueness: 28 profiles exist, 15 carry a token, all 15 distinct
-- (the 13 "duplicate" rows are the NULL ones, which a unique index allows).
-- The index is therefore safe to add.
--
-- Deliberately NOT changed: profiles.status and profiles.share_token remain
-- writable by the authenticated user because the share-link flow persists them
-- through the user-scoped client (lib/profile/queries.ts). Narrowing those
-- columns would require moving that write to the service role; that is a
-- separate, behaviour-changing change and is not bundled here.
--
-- Idempotent: functions are CREATE OR REPLACE, triggers are DROP IF EXISTS +
-- CREATE, the index uses IF NOT EXISTS.
-- Rollback: drop the two triggers and the index, then drop the helper functions.

create or replace function public.nexa_jwt_subject() returns uuid
language sql stable
set search_path = public
as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;

-- Supabase derives the Postgres role from the JWT, so a service-role key
-- connects as current_user = 'service_role'. A bare session (psql, a future
-- migration runner) is not that role and is therefore not exempt.
create or replace function public.nexa_is_service_role() returns boolean
language sql stable
set search_path = public
as $$
  select coalesce(current_user = 'service_role', false)
$$;

-- profiles ---------------------------------------------------------------
create or replace function public.nexa_profiles_insert_guard() returns trigger
language plpgsql
set search_path = public
as $$
declare
  subj uuid := public.nexa_jwt_subject();
begin
  if public.nexa_is_service_role() then
    if new.status is null then
      new.status := 'incomplete';
    end if;
    new.updated_at := now();
    return new;
  end if;

  -- No subject means anonymous (or a JWT without a sub claim): refuse the row
  -- rather than letting a permissive policy decide.
  if subj is null then
    raise exception 'profiles.insert: anonymous insert is not permitted'
      using errcode = '42501';
  end if;

  if new.id is distinct from subj then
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
declare
  subj uuid := public.nexa_jwt_subject();
begin
  if public.nexa_is_service_role() then
    new.created_at := now();
    return new;
  end if;

  if subj is null then
    raise exception 'saved_jobs.insert: anonymous insert is not permitted'
      using errcode = '42501';
  end if;

  if new.user_id is distinct from subj then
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
