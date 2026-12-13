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

`nexa_is_trusted_signup` requires **nested trigger execution**
(`pg_trigger_depth() > 1`) **and** an executing role that can already write
`auth.users` (`postgres` / `service_role` / `supabase_auth_admin`). An API caller
runs at depth 0 and can satisfy neither. This is a *new call path for the signup
trigger*, not a relaxation of the anonymous rule.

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

## 8. Real-Supabase validation: attempted, and NOT possible here

The PGlite audit (sections 1–7 above) is a reproduction. The remaining risk is
whether real Supabase Auth differs. Two routes to a real environment were
investigated:

### 8.1 Supabase branching — unavailable

Branching *is* enabled on the production project (`ydjnobnddcevbwytdvyw`), so the
API call would succeed. But data-plane branches are billed compute on most plans,
and the org is not on a plan that permits it (confirmed by the project owner).
**No branch was created.** No paid resource was provisioned.

### 8.2 Local Supabase stack (`supabase start`) — impossible in this sandbox

The recommended free path (CLI + Docker, Git branches as schema branches) is
correct, but it cannot run in the agent sandbox used for this audit:

```
$ which docker            → not found
$ cat /proc/self/status   → CapEff: 0000000000000000   (zero capabilities)
$ apt-get install docker  → permission denied (no root)
```

Zero Linux capabilities means no container runtime, so `supabase start` (Postgres
+ GoTrue + PostgREST + Storage in Docker) cannot be launched. This is an
environment limitation, not a Supabase one — **the user can run it locally**.

### 8.3 What is ready for that run

`docs/audit/validate-migration-on-branch.sh <ref> <anon_key> <service_key>` drives
**real GoTrue signup over HTTP** (`POST /auth/v1/signup`) and then inspects
`auth.users` + `profiles` through PostgREST. It refuses the production ref as an
argument. It performs only: one signup, one service-role update, and read queries.

It has **not been executed** against any real environment — there is nothing to
run it against yet.

### 8.4 Requirement 7 (unreachable exemption) — addressed, with a caveat

PGlite *can* prove the discriminator, because it depends on `pg_trigger_depth()`
and `current_user`, both of which it models correctly for direct calls:

- an RPC runs at **trigger depth 0** for `anon`, `authenticated` and
  `service_role` (measured);
- a SECURITY DEFINER RPC that inserts into `profiles` is refused for a caller with
  no subject, with the guard's own `42501`;
- the same RPC **cannot forge another user's profile** while authenticated as
  someone else;
- a *nested* trigger owned by an ordinary role cannot forge a profile either;
- an automated enumeration asserts that `handle_new_user` is the **only**
  SECURITY DEFINER function in `public` whose body inserts into `profiles`, so a
  future migration that adds another one fails this test.

One honest boundary: the same RPC **is** allowed for the caller's **own** id while
authenticated. That is correct and is asserted deliberately — the JWT subject
permits it, not the signup exemption. A test that expected that to fail would have
been asserting a false requirement.

**Still unproven without a real environment:** that GoTrue's actual signup
transaction presents `pg_trigger_depth() > 1` and `current_user = 'postgres'`
exactly as modelled. Everything downstream of that predicate is proven; the
predicate's real-world inputs are inferred.

## 9. Recommendation

`20261212000000_hardening_anonymous_inserts.sql` is well-understood but **has never
run against real Supabase**. Two options:

1. **Preferred:** validate locally first — `supabase init && supabase start`, apply
   this migration, run a real signup through the local Auth endpoint, confirm the
   `profiles` row appears. That is ~15 minutes and closes section 8.4's gap without
   any cloud resource.
2. If that cannot happen before the release, **split the migration into its own PR**
   and merge the application-code fixes (targeting, evidence gate, method contract,
   gateway freshness) independently. The migration is additive defence-in-depth:
   deferring it costs nothing in protection today, because the live policies and
   privileges already reject anonymous writes.

It is **not** recommended to ship it unvalidated merely because PGlite is green.

---

## 10. SUPERSEDED: real Supabase validation now exists

Sections 8–9 above were written when no real Supabase environment could be reached.
That changed. See **`docs/audit/local-supabase-validation-2026-12-13.md`**.

**Corrected claims.** Section 8.4 and the migration header asserted two things that
measurement contradicted:

| Claim | Measured |
|---|---|
| "an API caller runs at trigger depth 0" | **depth 1** for an authenticated PostgREST request (`current_user='authenticated'`, `session_user='authenticator'`) |
| (implied) an authenticated caller's JWT subject is exposed to the guard | `request.jwt.claim.sub` is **NULL**; the subject travels in the JWT, not in that GUC |

The security conclusion is unaffected and is now demonstrated rather than argued: a
PostgREST caller is at depth 1 and the predicate requires depth > 1, so the exemption
is out of reach before the role or marker checks run. A real signup measures at
**depth 2** with `current_user='postgres'` and `session_user='supabase_auth_admin'`.
The `> 1` test is load-bearing, and the trusted-signup branch is genuinely necessary —
without it signup raises 42501.

Section 9's recommendation ("validate locally first, or split the migration out")
is now satisfied: it was validated locally, on a free GitHub runner, and passed
22/22. The migration is still **UNAPPLIED** and this PR is still unmerged.
