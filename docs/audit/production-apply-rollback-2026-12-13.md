# Production application & rollback procedure

**Status: PREPARED, NOT EXECUTED.** No migration has been applied, no production row
written, nothing deployed. This is a procedure for a human to run after separate
approval.

Written against **Supabase CLI 3.6.0** — the version run `49134940543` reports (the repo
pins `supabase/setup-cli@v1` with `version: latest`, so the version is read off the run's
`Show versions` step rather than assumed, and it is the same 3.6.0 used for the
reproduction here). Raw command output: `docs/audit/cli-repro-evidence-2026-12-13.txt`.

> **This document replaces an earlier version of itself that was wrong.** The previous
> revision claimed "one remote row skips both local files, so a push cannot collide."
> That claim was tested against the real CLI and **failed**. The correction is §1.

---

## 1. Reproduced with the real CLI (not reasoned about)

### 1.1 Method

A disposable **PostgreSQL 17.12** cluster was created in the sandbox (`postgresql-17
17.12-0+deb13u1`, real server binaries — no Docker, no production access). The 43 rows
of production's `supabase_migrations.schema_migrations` were exported read-only from
`ydjnobnddcevbwytdvyw` and inserted verbatim, then the repo's own 58 migration files
were targeted with `supabase db push` using `--remote=<url>`, which the CLI documents as
a valid target and which requires no Docker.

*(This is a reproduction of the **ledger**, not of the schema. Production's application
tables were not rebuilt; conclusions below are limited accordingly and labelled.)*

### 1.2 Result A — the unmodified push does not "skip", it **aborts**

Against the exact 43-row replica, before any repair:

```
$ supabase db push --dry-run --remote=<url>
Remote migration versions not found in local migrations directory.

Make sure your local git repo is up-to-date. If the error persists, try repairing the
migration history table:
supabase migration repair --status reverted 20260727050000 --remote=<db-url>
EXIT=1
```

`db push` **refuses to run at all**. The cause is not the duplicate prefixes — it is the
one remote row with no local file: `20260727050000_ai_provider_diagnostics`. The CLI
treats a remote version it cannot find locally as a hard error, because it cannot reason
about history it cannot see.

**So my earlier claim was wrong in both parts**: production's ledger does *not* cause
the duplicate pair to be skipped cleanly, and a naive `db push` does not proceed at all.

### 1.3 Result B — after repairing that one version, the duplicate pair is still not skipped

```
$ supabase migration repair --status reverted 20260727050000 --yes --remote=<url>
Repaired migration history: [20260727050000] => reverted

$ supabase db push --dry-run --remote=<url>
Found local migration files to be inserted before the last migration on remote database.
Rerun the command with --include-all flag to apply these migrations:
  supabase/migrations/20260727000000_truth_intelligence_cleanup.sql
  supabase/migrations/20260728000000_orch_health_and_analytics.sql
  supabase/migrations/20260728000000_pipeline_metadata.sql
  ... (12 more)
EXIT=1
```

**`20260727000000_truth_intelligence_cleanup.sql` is listed as pending**, even though
version `20260727000000` *is* recorded remotely. So the "one remote row skips both local
files" claim is **false**: the CLI resolves pending-ness by version, and because the two
files share the recorded version it offers the one whose basename matches the recorded
name and defers the other. Every other duplicate-prefix file and all 13 further
unrecorded files are also pending. **15 files, not 0.**

### 1.4 Result C — `--include-all` does list the new migration, but 16th of 16

```
$ supabase db push --dry-run --include-all --remote=<url>
Would push these migrations:
 • 20260727000000_truth_intelligence_cleanup.sql
 • 20260728000000_orch_health_and_analytics.sql
 • 20260728000000_pipeline_metadata.sql
 • 20260728050000_quality_evaluation.sql
 • 20260801000000_stabilization_admission_queue_learning.sql
 • 20260803000000_secure_internal_views.sql
 • 20260803010000_add_ai_provider_log.sql
 • 20260804000000_intelligence_v2_learning.sql
 • 20260804010000_pipeline_trace.sql
 • 20260804020000_search_trgm_indexes.sql
 • 20260804030000_company_intel_v4.sql
 • 20260805000000_evidence_intelligence_v1.sql
 • 20260812000000_intelligence_honesty.sql
 • 20260819000000_phase2_job_integrity.sql
 • 20260819100000_phase4d_content_change_detection.sql
 • 20261212000000_hardening_anonymous_inserts.sql
EXIT=0
```

Production's highest recorded version is `20261014000800`, yet `20261212000000` is
listed **only** under `--include-all` and **not** under a plain push. Empirically, in
CLI 3.6.0, a migration whose version is above everything remote but which sits behind
unrecorded lower versions is **not** treated as an ordinary push candidate — it is
ordered *after* them. This is the opposite of what I previously asserted.

**Conclusion: the duplicate prefixes and the out-of-order files DO prevent the new
migration from reaching production by the ordinary path.** A plain `db push` aborts
(Result A) and offers nothing; with the blocker repaired it still refuses (Result B);
only `--include-all` reaches the new file, and only after applying 15 unwanted ones.

### 1.5 Does a duplicate prefix physically collide? — Yes

Tested separately on a fresh empty database with three synthetic files, two sharing
version `20260727000000`:

```
Applying migration 20260727000000_alpha.sql...
Applying migration 20260727000000_beta.sql...
ERROR: duplicate key value violates unique constraint "schema_migrations_pkey" (SQLSTATE 23505)
Key (version)=(20260727000000) already exists.
```

Post-failure state:

```
alpha_exists=true  beta_exists=false  gamma_exists=false  ledger_rows=1
```

Two facts follow, and both matter:

- The `schema_migrations` primary key **does** collide on a duplicate version.
- **The migration's SQL is committed before its ledger row is written.** `alpha`'s table
  exists while only one ledger row does, and the run aborted before `gamma`. The CLI does
  **not** wrap a push in one transaction. A partially-applied push therefore leaves the
  database ahead of its own history, which is exactly the state production is already in
  (§2).

Running `--include-all` against the real repo's files on the replica aborted at the very
first file (`relation "public.job_ai_intelligence" does not exist`), because the replica
has production's ledger but not production's tables. That is expected and is **not**
evidence about production — with the real schema the first file would likely succeed and
the run would continue to the duplicate. The collision above is the proof that it would
then fail.

---

## 2. What this means for applying the migration

**Do not run `db push` against production in any form** — not plain, not
`--include-all`. Plain push aborts; `--include-all` would replay 15 unrecorded
migrations against a schema that already contains some of their objects.

Production was partly built out-of-band. Verified read-only: `ai_provider_log` and
`ai_pipeline_trace` and the `ai_provider_analytics` view **exist**, while
`20260803010000_add_ai_provider_log.sql` and `20260804010000_pipeline_trace.sql` are
**absent** from the ledger; `20260727000000` is recorded as `truth_intelligence_cleanup`
while `job_intelligence_system` is not recorded. The ledger is not a description of the
schema. Replaying files would at best be redundant and at worst destructive.

### The supported path: apply one file

Reproduced end to end on a disposable database that has the migration's preconditions
(`profiles`, `saved_jobs`, `handle_new_user()`, `on_auth_user_created`,
`profiles_share_token_unique`, `supabase_auth_admin`):

1. Create a workdir containing **only** the target migration:

```bash
tmp=$(mktemp -d)
mkdir -p "$tmp/supabase/migrations"
cp supabase/config.toml                        "$tmp/supabase/"
cp supabase/migrations/20261212000000_*.sql    "$tmp/supabase/migrations/"
cd "$tmp"
```

2. Apply it:

```bash
supabase db push --include-all --yes --remote "$SUPABASE_DB_URL"
```

Which printed, on the reproduction:

```
Confirmed by --yes: Apply 1 migration on custom Postgres
Applying migration 20261212000000_hardening_anonymous_inserts.sql...
Finished supabase db push.
```

3. Verify — this is the post-state that reproduction produced:

```
ledger=20261212000000|hardening_anonymous_inserts
guard_triggers=2
nexa_funcs=6
share_index_still=1
handle_new_user_calls_mark=true
```

`--include-all` is required here even though the workdir holds one file: without it the
CLI still compares against remote history and refuses (Result A). Because the workdir
contains only the target file, `--include-all` can only ever apply that one.

An explicit `psql` apply inside a single `BEGIN/COMMIT`, as the earlier revision of this
document described, is equally valid and gives a real transaction boundary the CLI does
not provide. Both are recorded; only the CLI path was reproduced here.

---

## 3. Post-apply verification queries

```sql
-- a. guards attached, exactly one per table
select tgname from pg_trigger
where tgrelid = 'public.profiles'::regclass and not tgisinternal order by 1;
select tgname from pg_trigger
where tgrelid = 'public.saved_jobs'::regclass and not tgisinternal order by 1;
-- expect: nexa_profiles_insert_guard (+ profiles_set_updated_at) and
--         nexa_saved_jobs_insert_guard

-- b. the exemption is not self-service
select proname,
       has_function_privilege('anon', p.oid, 'EXECUTE')          as anon_can_call,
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

-- e. the share-token rule survived — and was NOT created by this migration
select indexdef from pg_indexes
where schemaname='public' and indexname='profiles_share_token_unique';
```

Then **perform one real hosted signup**. That is the only way to validate §5.

---

## 4. Rollback

Two layers, and the distinction matters: the CLI's repair command is **bookkeeping
only** — reproduced, it deleted the ledger row and left both guard triggers in place:

```
after 'repair --status reverted 20261212000000':  ledger_rows=0  guard_triggers=2
```

So repair alone does not undo the migration. The schema must be reverted first, then the
history repaired.

### 4.1 Schema revert (one transaction)

```sql
begin;

  -- 1. remove the guard triggers this migration added
  drop trigger if exists nexa_profiles_insert_guard on public.profiles;
  drop trigger if exists nexa_saved_jobs_insert_guard on public.saved_jobs;

  -- 2. restore handle_new_user() to its UNMARKED body — captured verbatim from
  --    production, read-only, on 2026-12-13:
  create or replace function public.handle_new_user() returns trigger
  language plpgsql security definer set search_path to 'public' as $$
  begin
    insert into public.profiles (id, full_name)
    values (new.id, coalesce(new.raw_user_meta_data->>'full_name', new.raw_user_meta_data->>'name'))
    on conflict (id) do nothing;
    return new;
  end;
  $$;

  -- 3. drop the helpers
  drop function if exists public.nexa_profiles_insert_guard();
  drop function if exists public.nexa_saved_jobs_insert_guard();
  drop function if exists public.nexa_is_trusted_signup(uuid);
  drop function if exists public.nexa_mark_signup(uuid);
  drop function if exists public.nexa_is_service_role();
  drop function if exists public.nexa_jwt_subject();

  -- NO index statement here. profiles_share_token_unique is PRE-EXISTING
  -- (20260723080000_profile_versions_and_share.sql) and is not this
  -- migration's to remove. See §4.3.

commit;
```

Order matters: restoring `handle_new_user()` must precede dropping
`nexa_mark_signup()`, because the migrated `handle_new_user()` calls it. Doing both in
one transaction means no window exists where signup is broken.

### 4.2 Then repair history

```bash
supabase migration repair --status reverted 20261212000000 --yes --remote "$SUPABASE_DB_URL"
```

Confirmed syntax (CLI 3.6.0):

```
USAGE
  supabase migration repair [flags] [<version...>]
FLAGS
  --status choice                Version status to update. (choices: applied, reverted)
  --remote[=<ref|branch|url>]    Target a remote database
  --password, -p string          Database password
```

Ordering: **schema down first, then `--status reverted`** — a reverted row while the
triggers still exist is a database that silently refuses legitimate inserts with no
history entry explaining it. On the way in, the reverse: apply, verify (§3), *then*
`--status applied` if the CLI did not record it.

Without a TTY the command refuses and changes nothing — `--yes` (or `SUPABASE_YES`) is
required. Observed:

```
Confirmation required: Mark 1 migration as reverted ... This run can't ask because
stdout is not a terminal. Nothing was changed. Re-run with --yes to confirm.
```

That refusal is itself a good property: it exits non-zero without `--yes`.

**Do not hand-write `insert`/`delete` against `supabase_migrations.schema_migrations`.**
The CLI maintains that table (`version`, `name`, `statements`); `repair` is the supported
interface and is what `db push`'s own error message recommends. Reproduced: `repair`
correctly wrote `Repaired migration history: [20260727050000] => reverted` and the row
disappeared, where a manual `delete` would leave the CLI's expectations unverified.

### 4.3 `profiles_share_token_unique` must never be dropped

It was created by `20260723080000_profile_versions_and_share.sql` on 2026-07-23 and has
been enforcing share-token uniqueness since. Verified in production read-only:

```
CREATE UNIQUE INDEX profiles_share_token_unique ON public.profiles USING btree (share_token)
  WHERE (share_token IS NOT NULL)
```

This migration's `CREATE UNIQUE INDEX IF NOT EXISTS` targets that existing name and
predicate, so in production it is a **no-op** — it does not create the index. Dropping it
on rollback would remove a constraint that predates this change and that other code
relies on. Reproduced post-apply: `share_index_still=1`.

---

## 5. Hosted GoTrue compatibility: UNVERIFIED

**Not validated, and it must not be claimed as validated.** Every measurement in this PR
is from a **local** Supabase stack on a GitHub-hosted runner:

```
real GoTrue signup   session_user = 'supabase_auth_admin'   <- identity the guard requires
PostgREST request    session_user = 'authenticator'
```

Hosted production has **not** been observed. The role `supabase_auth_admin` exists in
production (verified read-only), which is supporting evidence and **not** proof — a role
existing is not a connection authenticating as it. A hosted project fronted by Supavisor
or pgBouncer could present a different `session_user`, most plausibly in
transaction-pooling mode.

The one test that settles it is a real signup against hosted Auth after applying. If
hosted identity differs, signup fails **closed** — immediately, with
`42501 profiles.insert: anonymous insert is not permitted` — rather than silently
widening the exemption. Rollback is §4, one transaction.

Until that signup is performed and recorded, this document and every other artefact in
this PR must state: **hosted GoTrue compatibility is unverified.**

---

## 6. Out of scope

- Nothing here has been executed against production.
- The ledger drift (§2) is **not** repaired. Reconciling 43 recorded versions against 58
  files is a separate change with its own risk and needs its own approval. The 15 files
  stay unapplied; none is renamed.
- `20260727050000_ai_provider_diagnostics` has no repo file. §1.2 shows this is what
  hard-blocks a push. Recovering that file (or reverting the row) is part of the separate
  reconciliation, not this migration.
