# Production application & rollback procedure

**Status: PREPARED, NOT EXECUTED.** No migration applied, no production row written,
nothing deployed, nothing merged. This is a procedure for a human to run after separate
approval.

Applies to the pushed tip **`058042b2af17d6c048e2471b3edb1bd842b3844e`**.

**Two runs matter, and they are different things:**

| run | commit | what it validated | result |
|---|---|---|---|
| `49139733133` | `d981733` | **procedure-validation run** — the run in force while the psql/repair reproduction and evidence file were produced | 26 passed / 0 failed / 2 unrelated |
| `49141411223` | `058042b` | **documentation revalidation run** — re-run after this consistency pass touched only docs | 26 passed / 0 failed / 2 unrelated |

The executable migration is byte-identical across both (documentation-only commits), and
the two runs agree exactly. Every commit after these is likewise documentation-only with
zero executable-SQL difference, so these numbers hold at the current tip; the PR
description records the run made at the final commit. The reproduction evidence below was produced against
CLI 3.6.0 during the `49139733133` period; nothing about it changed in the later pass.

## CLI version — a floating `latest`, not a pin

The repository does **not** pin a Supabase CLI version.
`.github/workflows/migration-validation.yml` uses `supabase/setup-cli@v1` with
`version: latest`. **3.6.0** is the version *observed* from run `49141411223`'s own
`Show versions` step, and it is the version every reproduction below used
(`npx supabase@3.6.0`). It is a snapshot of `latest` on 2026-12-13, **not** a
repo-enforced pin — a future run may resolve a different CLI, and any behavioural claim
here is specific to 3.6.0.

---

## 1. `supabase db push` is NOT usable here — tested, and it fails

**Verdict: every tested `db push` path fails.** Plain, `--include-all`, and one-file
workdir alike — each was run against the exact 43-row production ledger and each exits
non-zero without applying anything. There is no `db push` invocation that reaches
`20261212000000`.

The previous revision of this document recommended a one-file workdir plus
`db push --include-all`. **That recommendation is withdrawn: it was tested against the
exact production ledger and it fails.**

Reproduction: a disposable **PostgreSQL 17.12** cluster (`replica43`) holding
production's **exact 43-row** ledger, exported read-only from `ydjnobnddcevbwytdvyw`,
**including the remote-only `20260727050000_ai_provider_diagnostics`** which has no file
in this repo. Supabase CLI **3.6.0**, one-file workdir exactly as the old procedure
described:

```bash
tmp=$(mktemp -d); mkdir -p "$tmp/supabase/migrations"
cp supabase/config.toml "$tmp/supabase/"
cp supabase/migrations/20261212000000_*.sql "$tmp/supabase/migrations/"
cd "$tmp"
supabase db push --include-all --dry-run --remote "$DB_URL"
```

Result — **exit 1**:

```
Target: custom Postgres
DRY RUN: migrations will *not* be pushed to the database.
Remote migration versions not found in local migrations directory.

Make sure your local git repo is up-to-date. If the error persists, try repairing the
migration history table:
supabase migration repair --status reverted 20260526091530 20260526091542 ...
20260727050000 ... 20261014000800 --remote=<db-url>

And update local migrations to match remote database:
supabase db pull --remote=<db-url>
```

**Why it can never pass.** The remote-only check runs *before* pending-selection, and it
does not look at the target migration at all. A one-file directory makes **all 43** remote
versions "not found locally", because the workdir does not contain the files they came
from. `--include-all` does not bypass it — `--include-all` widens *selection*, while this
check is about *history completeness*. Conversely, a full-migrations workdir still hits
the same check for the genuinely missing `20260727050000`, as the earlier `S1` evidence
showed. **There is no `db push` invocation that reaches this migration**, which is why the
CLI path is removed rather than worked around.

Two further reasons not to use it, both measured (see
`docs/audit/cli-repro-evidence-2026-12-13.txt` §2): a duplicate version **collides**
(`23505` on `schema_migrations_pkey`), and the migration's SQL commits **before** its
ledger row, so `db push` is **not transactional as a whole**. A failed push leaves the
database ahead of its own history — which is already production's condition.

---

## 2. The documented candidate procedure: `psql`, one transaction, then `migration repair`

**Candidate, not supported.** This sequence has been reproduced **only against the
partial disposable clone** (§5.1) — never against production (§5.2). It is the only
candidate, because every `db push` path is ruled out in §1, but "the only option tested
on a clone" is not the same claim as "a supported path".

Reproduced end to end against a disposable schema clone carrying **both** the exact
43-row ledger **and** production's real definition of the affected objects: `profiles`
(including `status text NOT NULL` and the `created_at`/`updated_at` NOT NULL columns),
`saved_jobs` (`job_id uuid NOT NULL`), `handle_new_user()` SECURITY DEFINER, the
`on_auth_user_created` trigger, `profiles_share_token_unique` as
`UNIQUE (share_token) WHERE share_token IS NOT NULL`, the four roles, and Supabase
default grants.

### Step 1 — capture rollback state (read-only)

```sql
select pg_get_functiondef('public.handle_new_user()'::regprocedure);
```

Verbatim from production, 2026-12-13, for restore in §3:

```sql
CREATE OR REPLACE FUNCTION public.handle_new_user() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public'
AS $function$
begin
  insert into public.profiles (id, full_name)
  values (new.id, coalesce(new.raw_user_meta_data->>'full_name', new.raw_user_meta_data->>'name'))
  on conflict (id) do nothing;
  return new;
end;
$function$
```

### Step 2 — apply, one transaction, fail-closed

```bash
psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -1 \
  -f supabase/migrations/20261212000000_hardening_anonymous_inserts.sql
```

- `-1` (`--single-transaction`) wraps the whole file in one transaction.
- `-v ON_ERROR_STOP=1` makes the first error abort the run.
- Together they give what `db push` does not: **a failure rolls back every statement.**

Measured on the clone — `EXIT=0`, three NOTICEs, and the state:

```
guards=2   nexa_funcs=6   share_index=1   ledger=43 (unchanged)
NOTICE: relation "profiles_share_token_unique" already exists, skipping
```

That last NOTICE is the proof the index clause is a **no-op** in production: the index is
pre-existing and this migration neither creates nor owns it.

**Atomicity, proven by forced failure.** The migration was copied with `select 1/0;`
appended, so all 444 real lines executed before the error:

```
EXIT=3
ERROR:  division by zero
guards=0   nexa_funcs=0   ledger=43   handle_new_user_marked=false
```

Everything rolled back — including the `CREATE OR REPLACE` of `handle_new_user()` above
the failure point. No partial state is possible.

### Step 3 — verify before recording history

```sql
-- a. guards attached, one per table
select tgname from pg_trigger
where tgrelid = 'public.profiles'::regclass and not tgisinternal order by 1;
select tgname from pg_trigger
where tgrelid = 'public.saved_jobs'::regclass and not tgisinternal order by 1;
-- expect: nexa_profiles_insert_guard (+ profiles_set_updated_at), nexa_saved_jobs_insert_guard

-- b. the exemption is not self-service  (measured: both false)
select has_function_privilege('anon',          'public.nexa_mark_signup(uuid)','EXECUTE') as anon_can_call,
       has_function_privilege('authenticated', 'public.nexa_mark_signup(uuid)','EXECUTE') as auth_can_call;

-- c. only handle_new_user is SECURITY DEFINER and touches profiles
select n.nspname, p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where p.prosecdef and p.prokind <> 'a'
  and n.nspname not in ('pg_catalog','information_schema')
  and pg_get_functiondef(p.oid) ilike '%profiles%' order by 1,2;
-- expect exactly: public.handle_new_user

-- d. the marker is invoked by nothing else, in any schema
select n.nspname, p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where p.prokind <> 'a'
  and n.nspname not in ('pg_catalog','information_schema')
  and exists (select 1 from regexp_split_to_table(pg_get_functiondef(p.oid), E'\n') line
              where line not like '%--%' and line ilike '%nexa_mark_signup%')
order by 1,2;
-- expect: public.handle_new_user, public.nexa_mark_signup

-- e. the share-token rule survived, and was not created here
select indexdef from pg_indexes
where schemaname='public' and indexname='profiles_share_token_unique';
```

Then **one real hosted signup** — the only test that validates §4.

### Step 4 — record history, bookkeeping only

```bash
supabase migration repair --status applied 20261212000000 --yes --remote "$SUPABASE_DB_URL"
```

Measured (`EXIT=0`):

```
Confirmed by --yes: Mark 1 migration as applied
Repaired migration history: [20261212000000] => applied
Finished supabase migration repair.
```

It wrote `20261212000000 | hardening_anonymous_inserts` plus all **14** statement strings,
and touched **no schema object** (`guards_still=0` on the rolled-back database it was run
against). It is bookkeeping.

Confirmed syntax (CLI 3.6.0, from `--help`):

```
USAGE
  supabase migration repair [flags] [<version...>]
FLAGS
  --status choice                Version status to update. (choices: applied, reverted)
  --remote[=<ref|branch|url>]    Target a remote database
  --yes                          answer yes to all prompts
```

Without a TTY it refuses and changes nothing (`--yes` or `SUPABASE_YES` is required) —
a good property: it exits non-zero rather than half-applying.

**Do not hand-write `insert`/`delete` against `supabase_migrations.schema_migrations`.**
`repair` is the CLI's own supported interface for history edits, maintains
`version`/`name`/`statements` correctly,
and is what the CLI's own error message recommends.

### Lock analysis

`auth.users` **28**, `profiles` **28**, `saved_jobs` **3** rows (production, read-only).
Two `BEFORE INSERT` triggers are a catalogue-only change, the index clause is a no-op, and
three functions are replaced: sub-second. Against a large `auth.users`, `CREATE TRIGGER`
takes a brief `ACCESS EXCLUSIVE` lock on `profiles` and `saved_jobs` — schedule off peak.

### The behaviour change to plan for

After applying, `handle_new_user()` sets a transaction-local marker before inserting. If
hosted GoTrue's connection identity differs from the local measurement, **every signup
fails** with `42501 profiles.insert: anonymous insert is not permitted` — on the first
attempt, visibly. Measured on the clone: a bare `INSERT into auth.users` (i.e. a
`session_user = 'postgres'` session, not GoTrue's) is refused and the `auth.users` insert
rolls back. That is the correct fail-closed behaviour, and it is exactly why §4 is
mandatory.

---

## 3. Rollback

Two layers, and the order matters. `repair` is bookkeeping only — measured, it removed the
ledger row and left both guard triggers in place (`ledger_rows=0`, `guard_triggers=2`).
So the schema is reverted **first**, then history is repaired.

### 3.1 Schema revert — one transaction

```bash
psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -1 -f rollback.sql
```

```sql
drop trigger if exists nexa_profiles_insert_guard on public.profiles;
drop trigger if exists nexa_saved_jobs_insert_guard on public.saved_jobs;

-- restore the UNMARKED body from §2 step 1
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path to 'public' as $$
begin
  insert into public.profiles (id, full_name)
  values (new.id, coalesce(new.raw_user_meta_data->>'full_name', new.raw_user_meta_data->>'name'))
  on conflict (id) do nothing;
  return new;
end;
$$;

drop function if exists public.nexa_profiles_insert_guard();
drop function if exists public.nexa_saved_jobs_insert_guard();
drop function if exists public.nexa_is_trusted_signup(uuid);
drop function if exists public.nexa_mark_signup(uuid);
drop function if exists public.nexa_is_service_role();
drop function if exists public.nexa_jwt_subject();

-- NO index statement. profiles_share_token_unique is PRE-EXISTING. See §3.3.
```

**Order is load-bearing**: `handle_new_user()` must be restored *before*
`nexa_mark_signup()` is dropped, because the migrated `handle_new_user()` calls it.
Inside one transaction there is no window where signup is broken.

Measured — `EXIT=0`:

```
guards=0   nexa_funcs=0   share_index=1   profiles_rows_preserved=1
handle_new_user_marked=false   ledger=43 (untouched by the schema step)
```

All six helpers the migration creates are dropped; all six are listed above (verified
1:1 against the file). No user data is lost: the migration writes no rows and alters no
column.

### 3.2 Then repair history

```bash
supabase migration repair --status reverted 20261212000000 --yes --remote "$SUPABASE_DB_URL"
```

**Ordering rule:** schema down **first**, then `--status reverted`. A reverted row while
the triggers still exist is a database that silently refuses legitimate inserts with no
history entry to explain it. Coming back up, the reverse: apply → verify (§2 step 3) →
`--status applied`.

### 3.3 `profiles_share_token_unique` must never be dropped

Created by `20260723080000_profile_versions_and_share.sql` on 2026-07-23, enforcing
share-token uniqueness since. Verified in production read-only:

```
CREATE UNIQUE INDEX profiles_share_token_unique ON public.profiles USING btree (share_token)
  WHERE (share_token IS NOT NULL)
```

This migration's `CREATE UNIQUE INDEX IF NOT EXISTS` targets that name and predicate and
is a **no-op** in production (`NOTICE: relation ... already exists, skipping`). Dropping it
on rollback would remove a constraint that predates this change. Measured after rollback:
`share_index=1`.

### 3.4 Full round trip — measured on a pristine replica

| step | command | result |
|---|---|---|
| 1 | `psql -1 … -f migration` | `EXIT=0` |
| 2 | `repair --status applied` | `ledger=44`, `guards=2`, `nexa_funcs=6`, `applied=1` |
| 3 | `psql -1 … -f rollback` | `EXIT=0` |
| 4 | `repair --status reverted` | `ledger=43`, `guards=0`, `share_index=1` |

---

## 4. Hosted GoTrue compatibility: UNVERIFIED

**Not validated, and must not be described as validated.** Every measurement is from a
**local** Supabase stack on a GitHub-hosted runner:

```
real GoTrue signup   session_user = 'supabase_auth_admin'   <- the identity the guard requires
PostgREST request    session_user = 'authenticator'
```

Hosted production has **not** been observed. The role `supabase_auth_admin` exists there
(verified read-only), which is supporting evidence and **not** proof: a role existing is
not a connection authenticating as it. A hosted project fronted by Supavisor/pgBouncer
could present a different `session_user`, most plausibly in transaction-pooling mode.

The reproduction in §2 sharpens this rather than resolving it: a simulated signup on a
plain `psql` session is refused, so the exemption is confirmed to be narrow — but nothing
in a disposable clone can present GoTrue's credential.

Settling test: one real signup against hosted Auth after applying. If identity differs,
signup fails **closed** (`42501`), immediately and visibly; rollback is §3, one
transaction. Until that signup is performed and recorded, this document, the migration
header and the PR all state **hosted GoTrue compatibility is unverified**.

---

## 5. Limits of this procedure — read before relying on it

Four limits, none of which is closed by anything in this document.

1. **The production schema clone is PARTIAL.** The disposable database reproduced
   production's exact 43-row ledger and the real definitions of the objects this
   migration touches: `profiles` (all 12 columns including `status text NOT NULL`),
   `saved_jobs`, `handle_new_user()` SECURITY DEFINER, the `on_auth_user_created`
   trigger, `profiles_share_token_unique`, the four roles and Supabase default grants.
   It is **not** a full copy of production. Tables and objects outside that set were not
   reproduced, so a successful run there does not prove production's whole schema
   accepts the migration.

2. **Production application is UNTESTED.** Nothing in this document has been run against
   `ydjnobnddcevbwytdvyw`. The procedure is prepared, not exercised. No production
   credential was used and no production write, migration or deployment was performed.

3. **Hosted GoTrue compatibility remains UNVERIFIED** (§4). The local stack measured
   `session_user = 'supabase_auth_admin'`; hosted production has never been observed.
   A simulated signup on a plain `psql` session is refused, which confirms the exemption
   is narrow but cannot stand in for GoTrue's real connection.

4. **The 43-versus-58 migration drift remains UNRESOLVED.** Production's ledger holds 43
   versions; the repository holds 58 migration files. 15 files are unrecorded and
   `20260727050000` is recorded with no file. Not reconciled here, and deliberately not
   fixed by renaming. §1 shows the missing file alone makes `db push` impossible, so this
   is a live blocker rather than background debt.

## 6. Out of scope

- Nothing here has been executed against production.
- The ledger drift is **not** repaired. Reconciling 43 recorded versions against 58 files
  is a separate change needing its own approval; no historical migration is renamed.
- `20260727050000_ai_provider_diagnostics` has no repo file, and §1 shows that this alone
  makes `db push` impossible. Recovering the file (or reverting the row) belongs to that
  separate reconciliation.
