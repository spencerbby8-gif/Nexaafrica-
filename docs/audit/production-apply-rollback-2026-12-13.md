# Production application & rollback procedure

**Status: PREPARED, NOT EXECUTED.** No migration has been applied, no production row
written, nothing deployed. This document is a procedure for a human to run after
separate approval.

Verified against the production project `ydjnobnddcevbwytdvyw` by **read-only**
inspection on 2026-12-13. Every claim below is a query result, not an inference.

---

## 1. Can the duplicate prefixes and the orphan view stop this migration reaching production?

**No. Both are hazards for a fresh-database bootstrap; neither applies to this
project.** The evidence:

### 1.1 The duplicate prefixes cannot be hit via the CLI

`supabase_migrations.schema_migrations` holds **43 rows**. The repository contains
**58 migration files**. So production's ledger did not come from a single linear
replay of the repo — and the decisive detail is the pair itself:

| version | recorded in production? | file in repo |
|---|---|---|
| `20260727000000` | **YES — 1 row**, name `truth_intelligence_cleanup` | two: `job_intelligence_system.sql` **and** `truth_intelligence_cleanup.sql` |
| `20260728000000` | **NO rows** | two: `orch_health_and_analytics.sql` **and** `pipeline_metadata.sql` |

A `supabase db push` would see `20260727000000` already recorded and **skip both
files**, then attempt `20260728000000` — which cannot collide with anything, because
no `20260728000000` row exists. The `schema_migrations_pkey` violation that breaks a
fresh bootstrap therefore **cannot occur against this project**.

It also cannot affect the new migration: `20261212000000` is unique, and the ledger's
highest version is `20261014000800`, so ordering is unambiguous.

### 1.2 The orphan view is already built

`20260728000000_orch_health_and_analytics.sql` creates a view over
`public.ai_provider_log`, which that file does not create. In production the object
**exists** (`to_regclass('public.ai_provider_log') IS NOT NULL` → true) and the view
exists. So the file would apply cleanly if run — the ordering defect is a
fresh-database problem only.

### 1.3 Production was partly built out-of-band — the real caveat

`ai_provider_log` exists although `20260803010000_add_ai_provider_log.sql` is **not**
in the ledger, and `20260727000000_job_intelligence_system.sql` is not in the ledger
either. Some objects were created by means other than the recorded migrations.

**Consequence:** the ledger cannot be trusted as a complete description of
production. Do not run `supabase db push` here — it would replay
`20260801000000`, `20260803000000`, `20260803010000`, `20260804000000`,
`20260804010000`, `20260804020000`, `20260804030000`, `20260805000000`,
`20260812000000`, `20260819000000`, `20260819100000` and
`20260728050000` against a schema that may already contain their objects. Apply
**only** the new migration, as its own transaction.

### 1.4 Preconditions for the new migration — all verified present

The migration depends on these existing in production:

| dependency | state in production |
|---|---|
| `public.profiles` | present |
| `public.saved_jobs`, with `user_id` and `created_at` | present (both columns) |
| `public.handle_new_user()`, `SECURITY DEFINER` | present, `prosecdef = true` |
| trigger `on_auth_user_created` on `auth.users` | present |
| index `profiles_share_token_unique` | present, `UNIQUE ... (share_token) WHERE share_token IS NOT NULL` |
| role `supabase_auth_admin` | present (needed by the session check) |
| migration already applied? | **No** — 0 ledger rows for `20261212000000` |
| `nexa_*` helpers / guard triggers already present? | **No** — 0 of each |

Production data volume at inspection time: **28** `auth.users`, **28** `profiles`,
**15** non-null `share_token`s, **3** `saved_jobs`. All 15 tokens are distinct, so the
`profiles_share_token_unique` retarget is a no-op.

---

## 2. Application procedure (single transaction)

The migration is idempotent by construction (`CREATE OR REPLACE`, `DROP TRIGGER IF
EXISTS` + `CREATE`, `CREATE UNIQUE INDEX IF NOT EXISTS`), and it runs as one
transaction — so a failure leaves production byte-identical.

**Step 0 — record rollback state first** (read-only):

```sql
select pg_get_functiondef('public.handle_new_user()'::regprocedure);
-- Live definition captured on 2026-12-13, for verbatim restore if needed:
--   CREATE OR REPLACE FUNCTION public.handle_new_user() RETURNS trigger
--   LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public'
--   AS $function$
--   begin
--     insert into public.profiles (id, full_name)
--     values (new.id, coalesce(new.raw_user_meta_data->>'full_name',
--                              new.raw_user_meta_data->>'name'))
--     on conflict (id) do nothing;
--     return new;
--   end;
--   $function$
```

Nothing else needs capturing: the migration creates no table and drops no column.
`profiles_share_token_unique` already exists with identical semantics, so
`CREATE UNIQUE INDEX IF NOT EXISTS` is a no-op.

**Step 1 — apply, in one transaction:**

```sql
begin;
  \i supabase/migrations/20261212000000_hardening_anonymous_inserts.sql
  -- stop here if any statement raised
commit;
```

**Step 2 — verify immediately (see §4), then record the ledger row deliberately.**

**Do not** let a tool write `schema_migrations` on your behalf. Insert the row
explicitly *after* the schema is verified, so the ledger never claims something the
database has not got:

```sql
insert into supabase_migrations.schema_migrations (version, name)
values ('20261212000000', 'hardening_anonymous_inserts');
```

### Lock analysis

`auth.users` holds **28 rows**, `profiles` **28**, `saved_jobs` **3**. The migration
adds two `BEFORE INSERT` triggers (instant catalogue change, no table rewrite), one
`CREATE UNIQUE INDEX IF NOT EXISTS` that resolves to a no-op, and three
`CREATE OR REPLACE FUNCTION`. On a table this size the transaction is sub-second. If
it ever runs against a large `auth.users`, expect `DROP TRIGGER` / `CREATE TRIGGER`
to take a brief `ACCESS EXCLUSIVE` lock on `profiles` and `saved_jobs` — schedule
outside peak signup traffic.

### The one behaviour change to plan for

After this migration, `handle_new_user()` sets a transaction-local marker before it
inserts. If the session check is wrong for hosted GoTrue (see §5), **every signup
fails** with `profiles.insert: anonymous insert is not permitted` — loudly, on the
first one, not silently. Watch signup immediately after applying (Step 2.5 below).

**Step 2.5 — signup smoke test, the only reliable proof:**

Create one real account through the hosted Auth endpoint and confirm a `profiles` row
appears for it. This is the sole way to validate the hosted result; the local stack
cannot answer it. Use a throwaway address, and delete both rows afterwards with
`set role service_role` (a plain delete of the profile is fine; the guard is on
`INSERT` only).

---

## 3. Rollback procedure

Reverse order, single transaction. Restores production to the captured state exactly.

```sql
begin;

  -- 1. remove the guard triggers
  drop trigger if exists nexa_profiles_insert_guard on public.profiles;
  drop trigger if exists nexa_saved_jobs_insert_guard on public.saved_jobs;

  -- 2. restore handle_new_user() verbatim (captured in Step 0). This is the
  --    important one: without it the function still calls nexa_mark_signup, which
  --    step 3 is about to drop.
  create or replace function public.handle_new_user() returns trigger
  language plpgsql security definer set search_path = public as $$
  begin
    insert into public.profiles (id, full_name)
    values (new.id, coalesce(new.raw_user_meta_data->>'full_name', new.raw_user_meta_data->>'name'))
    on conflict (id) do nothing;
    return new;
  end;
  $$;

  -- 3. drop the helpers (guards first, then the predicate, then the setter)
  drop function if exists public.nexa_profiles_insert_guard();
  drop function if exists public.nexa_saved_jobs_insert_guard();
  drop function if exists public.nexa_is_trusted_signup(uuid);
  drop function if exists public.nexa_mark_signup(uuid);
  drop function if exists public.nexa_is_service_role();
  drop function if exists public.nexa_jwt_subject();

  -- 4. the index is intentionally NOT dropped: it pre-existed this migration

  -- 5. remove the ledger row so a re-apply is not skipped
  delete from supabase_migrations.schema_migrations where version = '20261212000000';

commit;
```

**Ordering matters** and is the one thing to get wrong carefully: dropping
`handle_new_user`'s dependency (`nexa_mark_signup`) before restoring
`handle_new_user` would leave signup broken until step 2 is also done. Doing it in
the sequence above, inside one transaction, means no window exists.

**Rollback is verified safe against data:** the migration writes no rows and alters
no column, so no user data is lost. The only lasting trace is the `nexa_*` functions,
which step 3 removes.

---

## 4. Post-apply verification queries

Run these after Step 1 and before recording the ledger row.

```sql
-- a. helpers exist, guards attached, exactly one guard per table
select tgname from pg_trigger
where tgrelid = 'public.profiles'::regclass and not tgisinternal order by 1;
select tgname from pg_trigger
where tgrelid = 'public.saved_jobs'::regclass and not tgisinternal order by 1;
-- expect: nexa_profiles_insert_guard (+ profiles_set_updated_at) and
--         nexa_saved_jobs_insert_guard

-- b. the exemption is not self-service
select proname,
       has_function_privilege('anon', p.oid, 'EXECUTE') as anon_can_call,
       has_function_privilege('authenticated', p.oid, 'EXECUTE') as auth_can_call
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public' and p.proname = 'nexa_mark_signup';
-- expect: anon_can_call = false, auth_can_call = false

-- c. only handle_new_user is SECURITY DEFINER and touches profiles
select n.nspname, p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where p.prosecdef and p.prokind <> 'a'
  and n.nspname not in ('pg_catalog','information_schema')
  and pg_get_functiondef(p.oid) ilike '%profiles%' order by 1,2;
-- expect exactly: public.handle_new_user

-- d. the signup marker is invoked by nothing else, in any schema
select n.nspname, p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where p.prokind <> 'a'
  and n.nspname not in ('pg_catalog','information_schema')
  and exists (select 1 from regexp_split_to_table(pg_get_functiondef(p.oid), E'\n') line
              where line not like '%--%' and line ilike '%nexa_mark_signup%')
order by 1,2;
-- expect: public.handle_new_user, public.nexa_mark_signup

-- e. the share-token rule survived
select indexdef from pg_indexes
where schemaname='public' and indexname='profiles_share_token_unique';
```

Then the signup smoke test (§2, Step 2.5). **If signup fails, roll back — do not
"fix forward".** The failure would mean the hosted connection's `session_user` is not
`supabase_auth_admin`, which is the single assumption this whole change rests on.

---

## 5. The hosted GoTrue limitation

**Not validated.** Every result in this PR comes from a **local** Supabase stack
(`supabase start`) on a GitHub-hosted runner. That environment measured:

```
real signup      session_user = 'supabase_auth_admin'   (the identity the guard requires)
PostgREST        session_user = 'authenticator'
```

Hosted GoTrue **has not been observed**. The role `supabase_auth_admin` exists in
production (verified), which is strong supporting evidence but is not the same thing
as observing a hosted signup present that `session_user`. A hosted project behind
Supavisor/pgBouncer could differ — most likely in *pooling mode*, where a transaction
pooler can present a different connection identity than a direct connection.

This is why §2 Step 2.5 is mandatory rather than optional. It is also the reason the
change fails closed: if hosted identity differs, signup breaks immediately and
visibly, and rollback is a single transaction.

---

## 6. What this procedure does not cover

- **Not approved, not executed.** Nothing here has been run against production.
- The out-of-band ledger drift (§1.3) is **not** repaired. Repairing it means
  reconciling 43 recorded versions against 58 files, which is a separate change with
  its own risk; it is out of scope and would need its own approval.
- The 13 repo files missing from the ledger are left exactly as they are. They are
  not renamed, and this document does not claim they are absent from production —
  only from its ledger.
