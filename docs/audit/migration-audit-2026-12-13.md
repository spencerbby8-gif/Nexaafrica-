# Migration safety audit — `20261212000000_hardening_anonymous_inserts.sql`

**Status: FOUND A RELEASE-BLOCKING DEFECT, FIXED, WITH REGRESSION TESTS.**
Not merged. No migration was applied to production. No production data was read or
modified by this audit — the entire exercise runs against a local, disposable
Postgres (PGlite/WASM).

## Headline

The migration **as written would have broken signup for every new user.** The
concern raised was correct, and the mechanism is confirmed below with the real
migration file, the real `handle_new_user()` trigger, and a faithful
reproduction of the Supabase execution context.

## 1. The proven execution context

`handle_new_user()` (migration 004) is:

```sql
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, full_name) values (new.id, ...)
```

It is **SECURITY DEFINER**, so inside it `current_user` is the **function owner**
(`postgres`), not the caller — and *never* `service_role`. The Auth signup
transaction carries no `request.jwt.claim.sub`, because there is no end-user JWT
in a signup request; GoTrue is the one writing `auth.users`.

Measured, with the drafted guard in place:

```
signup as supabase_auth_admin + sub GUC : PASS   profile rows=1
signup as supabase_auth_admin, NO sub   : FAIL   profiles.insert: anonymous insert is not permitted
signup as postgres owner,      NO sub   : FAIL   profiles.insert: anonymous insert is not permitted
signup as service_role,        NO sub   : FAIL   profiles.insert: anonymous insert is not permitted
```

The raise stack shows the path exactly:

```
PL/pgSQL function nexa_profiles_insert_guard() line 16 at RAISE
SQL statement "insert into public.profiles (id, full_name) ..."
PL/pgSQL function handle_new_user() line 3 at SQL statement
```

So: the new BEFORE INSERT guard fired on the signup insert, saw `subj IS NULL`,
raised `42501`, and the `insert into auth.users` failed. **Every new account
would have been refused.**

Note the asymmetry that makes this easy to miss: the signup path *is* permitted by
RLS (the profiles INSERT policy is `auth.uid() = id`) only when a subject is
present. With no subject, RLS would also have refused — but the trigger refuses
*first*, and with a confusing message that names `profiles` while the failing
statement is `insert into auth.users`.

## 2. Why exempting `current_user = 'service_role'` is not enough

The migration's own comment claims the triggers "exempt requests whose Postgres
role is service_role". That exemption cannot cover signup, because the role inside
a SECURITY DEFINER function is the owner. `pg_trigger_depth()` is the discriminator
that actually distinguishes the two callers:

| Caller | trigger depth | current_user |
|---|---|---|
| PostgREST request (anon / authenticated) | 0 | `anon` / `authenticated` |
| `handle_new_user()` writing profiles | ≥ 2 | `postgres` (owner) |

## 3. The fix

An explicit, narrow trusted-signup path (`public.nexa_is_trusted_signup`), used
only when there is no JWT subject:

```sql
if subj is null and public.nexa_is_trusted_signup(new.id) then
  ... stamp defaults, return new
end if;
```

`nexa_is_trusted_signup` now requires **all four** of:

1. nested trigger execution — `pg_trigger_depth() > 1`;
2. an executing role that can already write `auth.users` (`postgres` /
   `service_role` / `supabase_auth_admin`);
3. the **connection** to be GoTrue's own — `session_user = 'supabase_auth_admin'`;
4. a transaction-local marker naming this exact id — `nexa.signup_user = p_id`.

An API caller sits at depth **1** (measured — an earlier revision of this document
said 0) on a `session_user = 'authenticator'` connection, so it fails at (1) and (3)
regardless of what any wrapper does to `current_user`. This is a *new call path for
the signup trigger*, not a relaxation of the anonymous rule.

Conditions (3) and (4) were added after two bypasses were reproduced — nested-trigger
induction, then same-transaction marker delegation. See
`docs/audit/local-supabase-validation-2026-12-13.md` §3 for the reproductions.

An earlier draft of the fix also required `exists (select 1 from auth.users …)`.
That was removed: `profiles.id` is already a foreign key to `auth.users(id)`
(migration 004), so it was redundant — and it made the guard depend on the caller
holding SELECT on `auth.users`, which turned an anonymous insert's expected 42501
into an unrelated `permission denied for table users`. A guard must fail closed
with its own error.

Also fixed while in here: `nexa_jwt_subject()` now falls back to the aggregate
`request.jwt.claims` GUC, because newer PostgREST/GoTrue set only that. Reading
just the per-claim GUC would misclassify a real authenticated user as anonymous.
It reads the same verified token, so it does not widen access.

## 4. Second defect: duplicate `share_token` index

Migration `20260723080000_profile_versions_and_share.sql` already creates:

```sql
create unique index if not exists profiles_share_token_unique
  on public.profiles (share_token) where share_token is not null;
```

The hardening migration added a **second**, differently-named index over the same
column (`profiles_share_token_key`, no predicate). Not an error — both would be
created — but it is two names for one rule and a second btree maintained on every
write. The migration now targets the **existing name and predicate**, so it is a
genuine no-op where the index already exists and still creates one where it does
not. Verified: after applying, `profiles` has exactly **one** `share_token` index.

## 5. Verification matrix (all against the real migration file)

20 tests in `lib/db/__tests__/migration-anonymous-inserts.test.ts`.

| # | Requirement | Result |
|---|---|---|
| 1 | New user signup creates a profile | **PASS** under all four role/GUC combinations |
| 2 | Anonymous profile inserts rejected | **PASS** — by privilege, and by trigger even after an explicit `GRANT` + permissive policy |
| 3 | Authenticated user inserts only their own profile | **PASS** |
| 4 | Cannot insert another account's profile | **PASS** (`id must equal the authenticated subject`) |
| 5 | Legitimate service-role operations work | **PASS** — explicit `status` preserved, otherwise defaulted |
| 6 | `saved_jobs` ownership + DB-generated `created_at` | **PASS** — a backdated `1999-01-01` is overwritten |
| 7 | `share_token` unique index safe against existing data | **PASS** — 28 rows / 15 tokens / 13 NULLs applies cleanly, collapses to one index, duplicates rejected, NULLs still allowed |
| — | Falsifiability | **PASS** — removing the signup exemption reproduces the original failure |

## 6. Unresolved risks

> Items 1 and 4 below are partly superseded: a real local Supabase stack now runs in
> CI and settled the trigger-dispatch question empirically (see §8). Items 2, 3, 5
> and 6 stand. Item 5 is worth re-reading carefully — the migration has still never
> run against a project holding real production data.

1. **The harness is PGlite, not a real Supabase instance.** It runs real
   PostgreSQL 19 with real roles, RLS, `SECURITY DEFINER` and plpgsql, but PGlite
   dispatches triggers as the table owner and therefore cannot faithfully observe a
   role switch *caused by* a trigger. The tests therefore assert the signup path
   behaviourally (it succeeds, with the right profile), and assert the predicate's
   role gating by direct invocation under `set local role`. No test claims to have
   observed `current_user = 'service_role'` from inside a trigger, because this
   harness cannot show that.
2. **`auth.users` here is a minimal reproduction** (id, email,
   `raw_user_meta_data`, created_at), not Supabase's real schema. A real column
   constraint on that table would not be exercised.
3. **`service_role` is modelled with `BYPASSRLS`**, as in Supabase. Without it the
   harness reported a false failure where RLS — not the guard — blocked a
   legitimate service-role write.
4. **`pg_trigger_depth()` semantics under Supabase's connection pooler** (Supavisor)
   have not been tested against a live project. The predicate is depth-based, so
   any deployment that wraps writes in additional trigger layers would change the
   depth. It is asserted as `> 1`, not `== 2`, deliberately.
5. **The migration has never been applied to a real Postgres instance holding real
   Supabase data.** The 28/15/13 profile shape is a reproduction of the measured
   production figures, not the data itself.
6. **`profiles.status` and `profiles.share_token` remain user-writable** by design
   (the share flow writes them through the user-scoped client). Column
   qualification for those two is still an open item, flagged in the migration
   header and not bundled here.

## 7. Reproducing

```bash
npx vitest run lib/db/__tests__/migration-anonymous-inserts.test.ts
```

The test reads `supabase/migrations/20261212000000_hardening_anonymous_inserts.sql`
from disk at run time, so it always tests the file that would ship.

---

## 8. Real Supabase validation — see the dedicated report

Sections 8–9 above were written when no real Supabase environment could be reached.
That is no longer true, and two of the claims made here were contradicted by
measurement. The authoritative account is
**`docs/audit/local-supabase-validation-2026-12-13.md`**; run **49126059165** is the
current green run (26 passed, 0 failed).

Corrected here, once, so this document is not read as current:

| This document said | Measured |
|---|---|
| "an API caller runs at trigger depth 0" | **depth 1** (`current_user='authenticated'`, `session_user='authenticator'`) |
| (implied) an authenticated caller's JWT subject reaches the guard | `request.jwt.claim.sub` is **NULL**; the subject travels in the JWT |

And one thing this document never knew about, because it was found later: the
trusted-signup exemption had **two** bypasses, not none. A nested SECURITY DEFINER
chain reachable without owning the schema, and then — after the marker fix —
same-transaction delegation of that marker. Both were reproduced before being fixed;
both now have regression gates. The fix in its current form requires the *connection*
to be GoTrue's own (`session_user = 'supabase_auth_admin'`), which no wrapper can
change.

The migration remains **UNAPPLIED** and PR #67 remains **unmerged**.
