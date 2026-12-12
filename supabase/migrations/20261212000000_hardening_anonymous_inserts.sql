-- Recovery sprint 2026-12-12 — defence in depth for anonymous INSERTs.
--
-- Current live state (measured 2026-12-12 against pg_policies):
--
--   profiles   INSERT  with_check (auth.uid() = id)      permissive
--   saved_jobs INSERT  with_check (auth.uid() = user_id) permissive
--
-- Both are permissive policies that compare two values: the caller's JWT
-- subject against a column supplied in the same statement. That is enough to
-- stop a *different* user's row, but it cannot stop an anonymous caller whose
-- JWT has no subject, and it cannot stop a client that supplies a mismatched
-- uuid while relying on a race between the policy check and the row write.
-- The audit's "unqualified INSERT" finding is about this gap, not about a
-- missing policy: the policies exist, they just do not express the invariant
-- "this column must equal the subject" in a way that survives a widened or
-- rewritten policy.
--
-- This migration adds three guarantees a policy cannot express:
--
--   1. A BEFORE INSERT trigger forces profiles.id / saved_jobs.user_id to equal
--      the JWT subject, and refuses the insert outright when there is no
--      subject at all. Anonymous INSERTs are rejected by the trigger itself,
--      not merely by the absence of an anon policy — so adding a permissive
--      anon policy later would not silently open writes.
--   2. Service-role operations keep working: the trigger exempts requests whose
--      Postgres role is service_role (Supabase connects with the role derived
--      from the JWT, so a service-role key arrives as current_user =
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
