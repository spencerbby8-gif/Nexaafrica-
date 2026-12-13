# Real Supabase validation of the anonymous-insert migration

**Status: EXECUTED and GREEN — 26 passed, 0 failed, 2 unrelated findings.**

Production application and rollback are specified separately, from read-only
inspection of the live project: `docs/audit/production-apply-rollback-2026-12-13.md`.

**Two runs, deliberately distinguished:**

| run | commit | role | result |
|---|---|---|---|
| `49139733133` | `d981733` | **procedure-validation run** — in force while the psql/repair reproduction and `cli-repro-evidence-2026-12-13.txt` were produced | 26 passed / 0 failed / 2 unrelated |
| `49141411223` | `058042b` | **documentation revalidation run** — after the final consistency pass, which touched documentation only | 26 passed / 0 failed / 2 unrelated |

Both agree exactly; the executable migration is byte-identical across the two commits
(verified: zero executable SQL lines differ). Documentation-only commits after these are
equally byte-identical, so the measured numbers here hold at the current tip and were not
re-derived by later runs. The PR description records the run at the final commit.

Supabase CLI **3.6.0**, *observed* from each run's own `Show versions` step — this repo
does **not** pin a CLI version (`supabase/setup-cli@v1` with `version: latest`), so 3.6.0
is a snapshot of `latest` on 2026-12-13 and not an enforced pin. Superseded:
`49137146798`, `49135278316`, `49134940543`, `49130950590`, `49126494782`, `49126059165`
and `49120296070`, each of which validated an earlier revision of the migration.
On a free
GitHub-hosted `ubuntu-latest` runner, against a **real local Supabase stack**
(`supabase start`: real Postgres 15, real GoTrue, real PostgREST, real Kong).

No Supabase Branching. No paid resource. No hosted project. No production
credential anywhere in the workflow — the anon/service keys are read from the
running local container via `supabase status -o env`.

## Why this environment, after two refusals

| route | outcome |
|---|---|
| Supabase Branching | Enabled on the project, but data-plane branches are billed compute and the org's plan does not include them. **No branch created.** |
| `supabase start` in the agent sandbox | Impossible: `CapEff: 0000000000000000`, no Docker daemon. |
| **`supabase start` on a GitHub-hosted runner** | **Works.** The runner is a clean VM with Docker preinstalled; this repository is public, so the standard (free) runner suffices. |

So the answer to the question this task asked is **yes, a free GitHub runner can run
the full local stack** — with the caveats in §5.

## 1. The measurements this task asked for

Captured by a temporary BEFORE INSERT trigger (`aaa_nexa_guard_probe`) installed
*ahead* of the hardening guard, recording the context the guard was about to
evaluate. **Signup was a real `POST /auth/v1/signup` to GoTrue** — never a manual
`insert into auth.users`.

### During a real GoTrue signup

```
pg_trigger_depth()             = 2
current_user                   = 'postgres'
session_user                   = 'supabase_auth_admin'
request.jwt.claim.sub          = NULL
profiles row created           = 1  (status 'incomplete', full_name from metadata)
```

This is the empirical confirmation of the premise the migration asserts: inside the
signup trigger `current_user` is `postgres` (never `service_role`) and there is no
JWT subject. Without the trusted-signup branch, signup raises 42501 and no user can
register.

### During an authenticated PostgREST request

```
pg_trigger_depth()             = 1        (NOT 0 — an earlier doc claimed 0)
current_user                   = 'authenticated'
session_user                   = 'authenticator'
request.jwt.claim.sub          = NULL     (NOT the user id — an earlier doc claimed it would be)
```

**This corrects two claims in the previous audit.** It does not weaken the security
result; it sharpens it. A PostgREST caller sits at **depth 1**, and the predicate
requires **depth > 1**, so the exemption is out of reach one level before the role or
marker checks are consulted. Depth 2 is reached only by a nested trigger — as
measured during signup. The `> 1` test is therefore doing real work, not decoration.

### Limits that this validation does not close

- **Hosted GoTrue is UNVERIFIED** (below). Local stack only.
- **Production application is untested.** No production credential, write or migration.
- **The production schema clone used for the procedure reproduction is PARTIAL** — it
  reproduces the exact 43-row ledger and the objects the migration touches, not all of
  production.
- **The 43-versus-58 migration drift is UNRESOLVED** — 15 repo files unrecorded,
  `20260727050000` recorded with no repo file.

### Hosted production has NOT been validated

Every number in this document comes from the **local** stack. Hosted GoTrue has not
been observed. The supporting evidence is that the role `supabase_auth_admin` exists
in the production project `ydjnobnddcevbwytdvyw` (verified read-only), but a role
existing is not the same as a hosted signup presenting it as `session_user`. A hosted
project fronted by Supavisor/pgBouncer could plausibly differ — most likely in
transaction-pooling mode, where the connection identity seen by a trigger may not be
the one the client authenticated with.

Consequence for release: after applying, a **real hosted signup must be performed**
before the change is considered proven. If hosted identity differs, signup fails
immediately and visibly (`42501 anonymous insert is not permitted`) rather than
silently widening the exemption — the failure mode is fail-closed, and rollback is one
transaction. See `docs/audit/production-apply-rollback-2026-12-13.md` §2 Step 2.5.

## 2. Criteria results (run 49134940543)

| # | Criterion | Result | Evidence |
|---|---|---|---|
| 1 | Real GoTrue signup creates `auth.users` + `profiles` | **PASS** | 1a HTTP 200, id parsed from nested `user`; 1b `count=1`; 1d profile row created with `status='incomplete'` |
| 2 | Exemption reachable only from a real signup | **PASS** | 2a depth 2; 2b `current_user='postgres'`; 2c `jwt.sub IS NULL` |
| 3 | Anonymous insert rejected even with permissive grants | **PASS** | HTTP 401, `42501 profiles.insert: anonymous insert is not permitted` |
| 4 | Authenticated users create only their own profile | **PASS** | 4b own → 201; 4c depth 1, one level too shallow; 4d foreign id → 403 `id must equal the authenticated subject` |
| 5 | `saved_jobs` ownership + timestamp | **PASS** | 5a own row accepted; 5b backdated `1999-01-01` overwritten by `now()`; 5c foreign row → 403 |
| 6 | `share_token` uniqueness across two profiles | **PASS** | first accepted, second **different** profile rejected by `profiles_share_token_unique` |
| 7 | Service-role writes still work | **PASS** | service-role UPDATE succeeds |
| 8 | `share_token` index intact | **PASS** | `CREATE UNIQUE INDEX ... ON public.profiles USING btree (share_token) WHERE (share_token IS NOT NULL)` |
| 9 | Exemption not self-service | **PASS** | `nexa_mark_signup` `anon_exec=false auth_exec=false` |
| 10 | Only one SECURITY DEFINER function touches `profiles` | **PASS** | inventory (all schemas) = `[public.handle_new_user]` |
| 11 | **Same-transaction marker attack fails over real PostgREST** | **PASS** | RPC HTTP 401, 0 forged rows; forced-open control HTTP 204, 1 row |
| 11b | Same attack as an authenticated caller | **PASS** | RPC HTTP 401, 0 forged rows |
| 12 | An API caller's connection is `authenticator`, not GoTrue's | **PASS** | `session_user=authenticator current_user=postgres depth=0` |
| 13 | Only `handle_new_user` invokes the marker, in any schema | **PASS** | body-matched inventory across all schemas |

## 3. The bypass that was real, and the fix

Before this run, attacking the migration found a genuine hole. `nexa_is_trusted_signup`
originally tested only `pg_trigger_depth() > 1` and `current_user ∈ {postgres,
service_role, supabase_auth_admin}`. An attacker cannot create a postgres-owned
function — but does not need to; they can *provoke* one:

```
anon → insert attacker_inbox
         → stage1()  [SECURITY DEFINER, owner postgres, depth 1]
            → insert bridge
               → stage2()  [owner postgres, depth 2]
                  → insert into profiles (<victim>)   ← was ALLOWED
```

Reproduced: an anonymous caller with no JWT forged a profile row for an existing
user. Depth was 2 and `current_user` was `postgres`, so the old predicate called a
non-signup a trusted signup. Any inference from the *shape* of the call stack fails
here, because the attacker controls the shape.

**Fix attempt 1 — the marker:** `handle_new_user()` stamps a transaction-local marker
(`set_config('nexa.signup_user', id, true)`) and the guard requires the marker to
equal the row's id. Provoking an unrelated chain sets no marker, so it grants
nothing. `EXECUTE` on `nexa_mark_signup` was revoked from PUBLIC/anon/authenticated.

**That was not sufficient — SAME-TRANSACTION DELEGATION.** The marker is
transaction-local, which protects it *across* transactions and left it exposed
*within* one. The wrapper test written for fix 1 was too weak to see it: it set the
marker and attempted the insert as separate statements, never exercising the window
the marker is actually live for. A single anon-callable RPC does both:

```
anon → rpc/pwn(target)
         → perform nexa_mark_signup(target)      -- marker set
         → insert into attacker_inbox            -- chain fires in the SAME transaction
              → stage2() → insert into profiles(<target>)   ← FORGED
```

Reproduced against the marker-only version: an anonymous caller forged a profile for
an existing user. The `EXECUTE` revoke blocked direct calls, never delegation.

**Fix 2 — session identity.** The predicate now also requires the *connection* to be
GoTrue's own:

```
session_user = 'supabase_auth_admin'
```

`session_user` is the role the connection authenticated as. `SET ROLE` cannot change
it and `SECURITY DEFINER` never changes it — measured through PostgREST:

```
anon RPC (SECURITY DEFINER):  session_user=authenticator  current_user=postgres  depth=0
```

A wrapper can make `current_user` anything; it cannot make the connection GoTrue's.
Gate 11 proves the attack fails over real PostgREST, with a **forced-open control**
run first so "blocked" cannot mean "the chain never got there":

| run | HTTP | forged rows |
|---|---|---|
| forced-open control (predicate stubbed true) | 204 | **1** |
| real predicate, anon | 401 | **0** |
| real predicate, authenticated | 401 | **0** |

**A relaxation was tried and reverted.** Allowing `session_user = 'postgres'` as well
would have let PGlite exercise the positive signup path — and it made the
same-transaction attack succeed in PGlite, because an attacker's
`set local role anon` session and a simulated signup are both
`session_user='postgres'` there. Weakening a production guard to satisfy a simulator
is the wrong trade, so the strict form stands.

## 4. Repository defects found (not caused by this migration)

Reported as findings, excluded from the exit code because they say nothing about the
security fix.

1. **Two pairs of migrations share a version prefix.**
   `20260727000000_job_intelligence_system.sql` / `..._truth_intelligence_cleanup.sql`
   and `20260728000000_orch_health_and_analytics.sql` / `..._pipeline_metadata.sql`.
   The prefix is the ledger identity in `supabase_migrations.schema_migrations`, so
   `supabase db push` against a fresh database dies:
   `duplicate key value violates unique constraint "schema_migrations_pkey"`.
2. **A view is created before its table.**
   `20260728000000` defines a view selecting `public.ai_provider_log`, created five
   migrations later by `20260803010000_add_ai_provider_log.sql`.
3. **Consequence, stated plainly: this repository cannot bootstrap a fresh Supabase
   from its own migrations.** `supabase start` applies the set during initialisation
   and tears the containers down on any error, so the stack never comes up with
   migrations present. The workflow works around it by giving `supabase start` an
   empty migrations directory (held aside, then restored) and applying the files
   itself.

These are pre-existing and outside this PR's scope. They are not fixed here because
renaming would change the ledger identity of migrations that already ran in
production.

**Production impact — tested with CLI 3.6.0, not assumed. An earlier version of this
paragraph claimed production would "skip the duplicate pair entirely and cannot
collide". That was wrong.** Reproducing production's 43-row ledger in a disposable
PostgreSQL 17.12 cluster and running the real `supabase db push`:

- a plain push **aborts** (`Remote migration versions not found in local migrations
  directory`, exit 1) — because of `20260727050000`, the row with no repo file;
- a **one-file workdir** push (the previously recommended production command) also
  **aborts, exit 1**, listing all 43 remote versions as missing locally — so no
  `db push` invocation reaches this migration at all;
- after repairing that row, the duplicate pair is **still not skipped**:
  `20260727000000_truth_intelligence_cleanup.sql` is listed as pending despite its
  version being recorded;
- `20261212000000` appears **only** under `--include-all`, and only as the **16th of
  16** entries — behind all 15 unrecorded migrations. Appearing in that list is *not*
  reachability: the one-file workdir run above shows the invocation still exits 1.

**Conclusion, corrected: every tested `db push` path fails.** There is no `db push`
invocation — plain, `--include-all`, or from a one-file workdir — that reaches
`20261212000000` against production's ledger. An earlier revision of this section
claimed the migration was reachable "via `--include-all` and a single-file workdir";
that recommendation is withdrawn. It was tested and it exits 1.

A duplicate prefix **does** collide (`23505` on `schema_migrations_pkey`), and the
migration's SQL is committed **before** its ledger row, so a failed push leaves the
database ahead of its own history. These defects therefore do block the CLI entirely.

The documented candidate is therefore **not** `db push`: it is `psql` in a single
transaction with `ON_ERROR_STOP`, followed by `supabase migration repair --status
applied`. Full procedure and the evidence for each claim:
`docs/audit/production-apply-rollback-2026-12-13.md` §2, raw output in
`docs/audit/cli-repro-evidence-2026-12-13.txt`.

## 5. Operational consequence of the migration itself

After this migration, a plain `insert into public.profiles` **from psql is refused**,
even as the database owner:

```
profiles.insert: anonymous insert is not permitted
CONTEXT: PL/pgSQL function nexa_profiles_insert_guard() line 28 at RAISE
```

That is by design — a bare session is not a signup — but it means any future seed,
repair or data fix must `set role service_role` first. This was discovered by the
harness tripping over it, which is the right way to discover it.

## 6. What PGlite can and cannot prove now

The strict `session_user` check has a real consequence for the unit suite: PGlite
reports `session_user = 'postgres'` for **every** connection (measured), so it cannot
execute a successful signup at all. The claims are therefore split by environment,
deliberately:

| claim | proven where |
|---|---|
| every condition is required (removing one refuses signup) | PGlite |
| the deployed definition contains each check and none is relaxed | PGlite |
| the trigger sets the marker for the right id at depth 2 | PGlite |
| a real GoTrue signup succeeds end-to-end | **real local Supabase** (gates 1–2) |
| the same-transaction attack fails | **real local Supabase** (gates 11, 11b) |
| a wrapper cannot become GoTrue's connection | **real local Supabase** (gate 12) |

That split is stated in the test file itself, so nobody later reads a green PGlite
run as evidence that signup works against real GoTrue.

## 7. Remaining risks

- **`anon` reaching `auth.users` is still assumed, not measured.** Check 3 sees an
  anonymous insert refused with the guard's own 42501, which is consistent with an
  `anon` insert privilege existing, but the privilege itself was not asserted. If
  anon has no INSERT grant the refusal happens earlier than the guard, and the
  guard's own layer is then proven only by the PGlite suite.
- **Only the local stack was tested.** GoTrue version, PostgREST settings and
  `supabase_auth_admin` behaviour in a hosted project are close but not identical.
- **The bypass class is narrowed, not abolished.** Code running as the table owner
  can always defeat a trigger (it can `alter table ... disable trigger`). What is
  closed is the "induce or wrap an existing trusted function" path, reachable
  *without* owning the schema. It cannot defend against an attacker who can already
  create postgres-owned functions — such an attacker would remove the trigger
  outright. Gates 10 and 13 monitor that inventory.
- **HOSTED GoTrue is unvalidated** (see the section above §2). The local stack is not
  production: it is the same software, not the same deployment. Full analysis and the
  mandatory post-apply smoke test are in
  `docs/audit/production-apply-rollback-2026-12-13.md` §5.
- **GoTrue must keep using `supabase_auth_admin` as its connection role.** The whole
  fix rests on `session_user` being that role during signup. A Supabase upgrade that
  changed GoTrue's connection identity would break signup loudly (42501 on every
  insert into `auth.users`) rather than silently widen the exemption — a fail-closed
  failure mode, but an availability risk worth knowing. Gate 1/2 detect it on the
  next run.
- **`session_user` is a connection-level property.** It resists `SET ROLE` and
  `SECURITY DEFINER`, which is why the fix works. It would not resist an attacker who
  can open a connection *as* `supabase_auth_admin` — i.e. one who already holds that
  credential.
- **The migration remains UNAPPLIED** to production, and this PR remains unmerged.

## 8. How to reproduce

```
gh workflow run "Migration validation (local Supabase)"
```

or on any PR touching `supabase/migrations/**`. The artefact
`migration-validation` (JSON, 30-day retention) contains every check with its
observed values, the two findings, and the measured trigger context.
