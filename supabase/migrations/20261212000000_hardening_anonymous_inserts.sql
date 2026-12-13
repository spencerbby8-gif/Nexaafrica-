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
-- NOTE (isolated run): production ALREADY has a partial unique index on this
-- column with the same semantics, created by
-- 20260723080000_profile_versions_and_share.sql as
-- `profiles_share_token_unique ... where share_token is not null`. The first
-- draft of this migration added a SECOND, differently-named full index over the
-- same column, which would have been a redundant duplicate btree (extra write
-- amplification, two names for one rule) rather than an error. This migration now
-- targets the existing name and predicate, so it is a genuine no-op where that
-- index already exists and still creates one where it does not.
--
-- SIGNUP COMPATIBILITY (found by running this migration in an isolated
-- Postgres against the real handle_new_user() trigger):
--
--   The guard as first drafted BROKE SIGNUP. handle_new_user() is SECURITY
--   DEFINER and owned by the migration role, so inside it `current_user` is
--   `postgres`, not `service_role`, and the Auth signup transaction carries no
--   `request.jwt.claim.sub`. The guard therefore saw subj IS NULL, raised 42501,
--   and the insert into auth.users failed — i.e. every new user would have been
--   unable to create an account:
--
--       profiles.insert: anonymous insert is not permitted
--         PL/pgSQL function nexa_profiles_insert_guard() line 16 at RAISE
--         PL/pgSQL function handle_new_user() line 3 at SQL statement
--
--   Exempting `current_user = 'service_role'` alone does NOT fix this: the
--   owner's role is not service_role. The fix is an explicit, narrow
--   "trusted signup" path that is only available to an insert performed from
--   *inside a nested trigger* — which is exactly what the auth.users AFTER
--   INSERT trigger is, and something an API caller can never be. It is
--   deliberately NOT a relaxation of the anonymous rule:
--
--     * anon and authenticated PostgREST requests execute at trigger depth 1, and
--       a real signup measures at depth 2, so API callers can never reach it
--       whatever privileges they are granted. (MEASURED on a real local Supabase
--       stack, 2026-12-13: authenticated request -> depth 1, current_user
--       'authenticated'; GoTrue signup -> depth 2, current_user 'postgres',
--       session_user 'supabase_auth_admin'. An earlier draft of this header said
--       depth 0, which was wrong; the conclusion is unchanged.)
--     * it requires the executing role to be one that can already write
--       auth.users (postgres / service_role / supabase_auth_admin), so an
--       attacker-defined trigger owned by an ordinary role does not qualify;
--     * it requires the CONNECTION to be GoTrue's own
--       (session_user = 'supabase_auth_admin'), which a PostgREST request never
--       is;
--     * it requires a transaction-local marker naming this exact id, set only by
--       handle_new_user().
--
--     (The later revision that added conditions 3 and 4 is described under
--     SECOND GAP below. An EXISTS probe against auth.users was considered and
--     deliberately REMOVED — see the paragraph immediately after this list.)
--
-- Deliberately NOT changed: profiles.status and profiles.share_token remain
-- writable by the authenticated user because the share-link flow persists them
-- through the user-scoped client (lib/profile/queries.ts). Narrowing those
-- columns would require moving that write to the service role; that is a
-- separate, behaviour-changing change and is not bundled here.
--
-- Idempotent: functions are CREATE OR REPLACE, triggers are DROP IF EXISTS +
-- CREATE, the index uses IF NOT EXISTS.
--
-- Rollback (see docs/audit/production-apply-rollback-2026-12-13.md for the full
-- procedure). The order matters: restore handle_new_user() BEFORE dropping
-- nexa_mark_signup(), because the migrated handle_new_user() calls it.
--   1. drop trigger nexa_profiles_insert_guard on public.profiles;
--   2. drop trigger nexa_saved_jobs_insert_guard on public.saved_jobs;
--   3. create or replace function public.handle_new_user() -- UNMARKED body;
--   4. drop function nexa_profiles_insert_guard, nexa_saved_jobs_insert_guard,
--      nexa_is_trusted_signup, nexa_mark_signup, nexa_is_service_role,
--      nexa_jwt_subject;
--   5. mark the migration reverted (bookkeeping only):
--      supabase migration repair --status reverted 20261212000000
--
-- DO NOT DROP profiles_share_token_unique. It is PRE-EXISTING, created by
-- 20260723080000_profile_versions_and_share.sql and owned by that migration.
-- The CREATE UNIQUE INDEX IF NOT EXISTS below targets the existing name and is a
-- no-op where it already exists; it does not create the index in production and
-- must not be treated as something this migration can undo. Dropping it on
-- rollback would remove a unique constraint that has been enforcing
-- share-token uniqueness since 2026-07-23.

-- Newer PostgREST/GoTrue versions set only `request.jwt.claims` (the aggregate
-- JSON) and not the per-claim `request.jwt.claim.sub`. Reading the aggregate as a
-- fallback keeps an authenticated user from being mistaken for an anonymous one;
-- it reads the SAME verified token, so it does not widen access.
create or replace function public.nexa_jwt_subject() returns uuid
language sql stable
set search_path = public
as $$
  select coalesce(
    nullif(current_setting('request.jwt.claim.sub', true), ''),
    nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub'
  )::uuid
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

-- Is this INSERT the trusted signup path?
--
-- True only when ALL FOUR of the following hold. The last two are what actually
-- separate a signup from an attacker-provoked trigger chain:
--
--   1. DEPTH. We are nested inside another trigger's execution
--      (pg_trigger_depth() > 1), i.e. a row is being written on behalf of a
--      trigger, not directly by a caller.
--
--   2. ROLE. The executing role (current_user) could itself write auth.users —
--      postgres (the owner of handle_new_user), service_role, or
--      supabase_auth_admin. An ordinary role that defines its own trigger does
--      not qualify.
--
--   3. SESSION IDENTITY. session_user = 'supabase_auth_admin' — the role the
--      CONNECTION authenticated as, which SET ROLE cannot change and a SECURITY
--      DEFINER wrapper cannot forge. A GoTrue signup connection measures
--      'supabase_auth_admin'; every PostgREST request measures 'authenticator',
--      whatever role the JWT grants. This is the discriminator that closes
--      same-transaction delegation.
--
--   4. MARKER. The transaction-local marker 'nexa.signup_user' must name THIS
--      row's id, and it is settable only by handle_new_user() via
--      nexa_mark_signup(), whose EXECUTE is revoked from PUBLIC/anon/authenticated.
--
-- Conditions 1 and 2 alone are NOT sufficient — both are satisfiable by an
-- attacker who can provoke a postgres-owned SECURITY DEFINER trigger (reproduced;
-- see NESTED-TRIGGER BYPASS below). Conditions 3 and 4 are what make the
-- exemption coherent rather than call-stack-shaped.
--
-- A PostgREST request (anon or authenticated) is refused by condition 3 before
-- the marker is even consulted, and also fails condition 1: it measures at
-- trigger depth 1.
--
-- An earlier draft also required an EXISTS check against auth.users. That was
-- REMOVED for two reasons: `profiles.id` is already a foreign key to
-- auth.users(id) (migration 004), so a row cannot name a non-existent account —
-- the check was redundant; and it made the guard depend on the caller holding
-- SELECT on auth.users, which turned an anonymous insert's expected 42501 into a
-- "permission denied for table users" error. A guard must fail closed with its
-- own error, not fail open-ish by raising an unrelated one.
--
-- NESTED-TRIGGER BYPASS (found by attacking this migration, then fixed here):
--
--   The first version of this predicate tested only (depth > 1) and (trusted
--   role). Both are satisfiable by a postgres-owned SECURITY DEFINER trigger that
--   a caller can *provoke* without owning it:
--
--       anon  ->  insert attacker_inbox
--                 -> trigger stage1()  [SECURITY DEFINER, owner postgres, depth 1]
--                    -> insert bridge
--                       -> trigger stage2()  [SECURITY DEFINER, owner postgres, depth 2]
--                          -> insert into profiles (<victim id>)   <-- ALLOWED
--
--   Reproduced against this file: an anonymous caller with no JWT forged a
--   profile row for an existing user (full_name 'PWNED'). Depth is 2 and
--   current_user is postgres at the moment the guard runs, so the old predicate
--   said "trusted signup" about something that was not a signup.
--
--   Any check that infers trust from the *shape* of the call stack is therefore
--   insufficient, because the attacker controls the shape. The fix is to stop
--   inferring: handle_new_user() — and only it — now stamps a transaction-local
--   marker naming the user it is creating, and the guard requires the marker to
--   match the row being written:
--
--       public.nexa_mark_signup(<uuid>)   -- set by handle_new_user() only
--
--   The marker is scoped with set_config(..., is_local = true), so it dies with
--   the signup transaction and cannot be planted for a later one. Executing the
--   marker is revoked from PUBLIC, anon and authenticated, so a caller cannot set
--   it over PostgREST. Provoking an unrelated postgres-owned trigger now fails:
--   the chain never calls the marker, so no marker is set, so the exemption is
--   not available — which is the desired outcome.
--
--   SECOND GAP, and why the marker alone was not enough — SAME-TRANSACTION
--   DELEGATION. The marker is transaction-local, which is what makes it safe across
--   transactions. Inside ONE transaction it was delegable: an attacker who controls
--   any SECURITY DEFINER function could set the marker and provoke the chain before
--   the transaction ended. Reproduced, and it forged a row:
--
--       anon -> rpc/pwn(target)
--                 -> perform nexa_mark_signup(target)   -- marker set
--                 -> insert into attacker_inbox          -- chain fires NOW
--                    -> stage2() -> insert into profiles(<target>)   <-- SUCCEEDED
--
--   The EXECUTE revoke on nexa_mark_signup never stopped this: it blocks direct
--   calls, not delegation. The fix is the session-identity check below — the marker
--   is only honoured when the CONNECTION is GoTrue's own (`session_user =
--   'supabase_auth_admin'`), which no wrapper can change, because SET ROLE and
--   SECURITY DEFINER affect current_user but never session_user. Measured: GoTrue
--   connection -> supabase_auth_admin; PostgREST -> authenticator.
--
--   Residual, stated honestly: code that runs as the table owner can always defeat
--   a trigger (it can `alter table ... disable trigger`). What is closed is the
--   "induce or wrap an existing trusted function" path, which is reachable WITHOUT
--   owning the schema. It cannot defend against an attacker who can already create
--   postgres-owned functions — such an attacker could remove the trigger outright.
--   The inventory query in docs/audit must stay clean for this to hold.
create or replace function public.nexa_is_trusted_signup(p_id uuid) returns boolean
language plpgsql stable
set search_path = public
as $$
begin
  -- Nested trigger execution is necessary but NOT sufficient: an attacker can
  -- provoke a nested trigger chain of their choosing (see header).
  if coalesce(pg_trigger_depth() <= 1, true) then
    return false;
  end if;

  -- The executing role must be one that can already write auth.users.
  if not coalesce(
    current_user in ('postgres', 'service_role', 'supabase_auth_admin'),
    false
  ) then
    return false;
  end if;

  -- SESSION IDENTITY. `session_user` is the role the CONNECTION authenticated as,
  -- and SET ROLE cannot change it. This is the one discriminator a SECURITY DEFINER
  -- wrapper cannot forge:
  --
  --     GoTrue signup connection      session_user = 'supabase_auth_admin'  (MEASURED)
  --     PostgREST request (any role)  session_user = 'authenticator'         (MEASURED)
  --
  -- Without this check the marker is delegable: an anon-callable SECURITY DEFINER
  -- function can set the marker for an arbitrary id and provoke a nested chain in
  -- the SAME transaction, before the marker expires. That attack was reproduced and
  -- succeeded against the marker-only version:
  --
  --     create function pwn(t uuid) security definer as
  --       begin perform nexa_mark_signup(t);
  --             insert into attacker_inbox(target) values (t); end;
  --
  -- Requiring the session to be GoTrue's own closes it: the attacker's request
  -- arrives on an `authenticator` connection however the function is written.
  if not coalesce(current_setting('request.jwt.claim.sub', true) is null, true) then
    -- A request carrying a JWT subject is never a signup, even on a GoTrue session.
    return false;
  end if;

  -- STRICT: the connection must be GoTrue's own. No superuser escape hatch.
  --
  -- An earlier revision allowed `session_user = 'postgres'` as well, to let the
  -- PGlite unit suite exercise the positive signup path (PGlite reports
  -- session_user = 'postgres' for every connection and cannot model GoTrue's).
  -- That was REVERTED because it reopened this repository's own attack in PGlite:
  --
  --     >>> SAME-TX ATTACK SUCCEEDED
  --     victim rows forged: [{"id":"1111...","full_name":"PWNED"}]
  --
  -- In PGlite an attacker's `set local role anon` session and a simulated signup
  -- are both session_user='postgres', with current_user='postgres' inside the
  -- SECURITY DEFINER function, so the clause cannot tell them apart. Weakening a
  -- guard to satisfy a simulator is the wrong trade: the strict form stays and the
  -- positive path is proven where it is real — on the local Supabase stack, where a
  -- GoTrue connection measures session_user = 'supabase_auth_admin' and a PostgREST
  -- connection measures session_user = 'authenticator'.
  if not coalesce(session_user = 'supabase_auth_admin', false) then
    return false;
  end if;

  -- The marker must name THIS id. Without it the call is not a signup, however
  -- trustworthy the stack looks.
  return coalesce(
    nullif(current_setting('nexa.signup_user', true), '') = p_id::text,
    false
  );
exception
  when others then
    return false;
end;
$$;

-- Called by handle_new_user() only. Transaction-local: the marker cannot outlive
-- the signup transaction it was set in.
create or replace function public.nexa_mark_signup(p_id uuid) returns void
language plpgsql
set search_path = public
as $$
begin
  if p_id is null then
    return;
  end if;
  perform set_config('nexa.signup_user', p_id::text, true);
end;
$$;

-- The marker is an internal mechanism, not an API. Without this revoke it would
-- be executable by anon/authenticated over PostgREST (functions in `public` are
-- executable by PUBLIC by default) and the exemption would be self-service.
revoke all on function public.nexa_mark_signup(uuid) from public;
revoke all on function public.nexa_mark_signup(uuid) from anon, authenticated;

-- handle_new_user() is the ONLY trusted caller. It keeps its original behaviour
-- exactly (same insert, same on-conflict, same coalesce) and gains one statement
-- that stamps the marker before writing the profile. Replaced here rather than in
-- a separate migration because the exemption is not sound without it.
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  perform public.nexa_mark_signup(new.id);
  insert into public.profiles (id, full_name)
  values (new.id, coalesce(new.raw_user_meta_data->>'full_name', new.raw_user_meta_data->>'name'))
  on conflict (id) do nothing;
  return new;
end;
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

  -- The auth.users AFTER INSERT trigger creates the profile inside a nested
  -- trigger with no JWT subject. Without this branch SIGNUP IS BROKEN (see the
  -- header). It cannot be reached by an anon/authenticated caller: those execute
  -- at trigger depth 1 on a session_user='authenticator' connection, and
  -- nexa_is_trusted_signup() requires BOTH depth > 1 AND
  -- session_user='supabase_auth_admin'. (An earlier revision of this comment said
  -- depth 0; the measured value is 1. The conclusion is unchanged.)
  if subj is null and public.nexa_is_trusted_signup(new.id) then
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
-- Same name and predicate as 20260723080000: "already exists" here is success,
-- not a silent conflict with a second index over the same column.
create unique index if not exists profiles_share_token_unique
  on public.profiles (share_token) where share_token is not null;
