# NEXA Stage 3/4 — Shadow ingest → Supabase staging: deployment and verification

Scope of this document: how to reproduce every verification locally with **zero cloud
resources and zero cost**, how to apply the migrations to an isolated staging
database when one exists, how to deploy the Worker to **staging only**, how to run
the shadow batches, and how to roll back. Production is never in any of these steps.

Branch: `feat/phase2b-b1-record-cap` · All changes are inside `nexa-background-engine/`
plus this file and `NEXA_CF_STAGE6_FREE_TIER_EVIDENCE.md`. **No file under
`supabase/migrations/` and no file under `app/` or `lib/` is modified** — checked with
`git diff --name-only 2ad87f3..HEAD`.

---

## 0. Non-negotiables carried from the brief

| Constraint | How it is honoured here |
| --- | --- |
| No duplicate tables / parallel systems | Worker writes the app's own `jobs`, `ai_processing_queue`, `ingest_runs`. No new table. Queue claim added as a **sibling** function (`claim_ai_queue_items_v2`), the app's function untouched. Trust scoring **not** reimplemented: trust columns are omitted (`trustSkipped: true`) unless a provider is injected. |
| Respect `next_retry_at` / existing queue semantics | `claim_ai_queue_items_v2` adds `next_retry_at <= now()`; `finish_ai_queue_item` parks failures with a backoff and refuses to park past `max_attempts`. Verified by execution. |
| Worker enqueues, existing app consumer processes | Verified: the integration test claims Worker-enqueued rows with the app's untouched `claim_ai_queue_items`. `src/persistence/ai-queue.ts` (claim/finish) is **not wired into the workflow** and is gated behind `INGEST_QUEUE_RECOVER`/Stage 4. |
| No production writes | `PERSIST_TO_SUPABASE=off` in config; production env binds no R2, no Workflow, no Supabase var (`scripts/audit-cloudflare-envs.mjs --offline`, asserted in `test/unit/env-audit-parser.test.ts`). |
| Free resources only | Every verification below runs on localhost with binaries installed via npm. Nothing is created in the cloud in this PR. |

---

## 1. Prerequisites

- Node **22+** for wrangler (Node 20 makes `wrangler deploy --dry-run` fail in a way
  that looks like "no config file").
- `npm install` inside `nexa-background-engine`.
- No root, no Docker, no cloud account needed for §2.
- Scratch tooling for the local Postgres stack lives **outside** the repo so it never
  becomes a package.json dependency:

  ```bash
  mkdir -p ../pgtest && cd ../pgtest
  npm install embedded-postgres pg          # real PG server binaries + client
  curl -sL -o /tmp/pgrst.tar.xz \
    https://github.com/PostgREST/postgrest/releases/download/v13.0.7/postgrest-v13.0.7-linux-static-x86-64.tar.xz
  tar -xf /tmp/pgrst.tar.xz -C /tmp         # /tmp/postgrest
  ```

  Engine note: these binaries are PostgreSQL 19; the Supabase project reports **17.6**.
  Nothing used here requires more than PG 15 (`NULLS NOT DISTINCT`, `FOR UPDATE OF …
  SKIP LOCKED`, `make_interval`, `SECURITY DEFINER` with pinned `search_path`). The one
  observable engine difference is that PG 18+ lists NOT NULL columns in `pg_constraint`,
  which `staging-parity-diff.mjs` filters out deliberately.

---

## 2. Reproduce the verification locally (free, isolated, no cloud)

```bash
cd nexa-background-engine

# 2.1 Boot isolated PostgreSQL + real PostgREST, replay the app's migration chain
node scripts/staging-stack.mjs up
#   → "postgres up on 127.0.0.1:54331"
#   → "roles created (cold-cluster safe) + Supabase shims + default privileges applied"
#   → "/home/user/nexa/supabase/migrations: 59/59 applied"
#   → "migrations/staging: 3/3 applied"
#   → "postgrest on 127.0.0.1:55332, /rest/v1 proxy on 55331"

# 2.2 Schema parity vs production (production facts are recorded in the script)
node scripts/staging-parity-diff.mjs local        # exit 0 == full parity

# 2.3 Execute the staging migrations + assert the queue semantics (needs 2.1 running)
node scripts/verify-queue-migrations.mjs          # 17/17 checks, exit 2 if stack is down

# 2.4 The real pipeline: live feed → Worker code → PostgREST → Postgres
NEXA_STACK=1 npx vitest run test/integration      # 11 tests

# 2.5 Everything
npx tsc --noEmit -p tsconfig.json && npx tsc --noEmit -p tsconfig.test.json
npx vitest run                                     # 20 files / 196 tests
npx eslint .                                       # 0 errors
node scripts/audit-cloudflare-envs.mjs --offline   # exit 0

# 2.6 Tear down
node scripts/staging-stack.mjs down
```

### What each command proves

- **2.1** The app's chain replays from nothing, **59/59, no failures**. It used to stop at
  54/58. Root cause of all four: a single file,
  `20260728000000_orch_health_and_analytics.sql`, creates the view
  `ai_provider_analytics` `FROM public.ai_provider_log` — a table not created until
  `20260803010000_add_ai_provider_log.sql`, six days later. Each migration runs as ONE
  implicit transaction, so the missing relation aborted the entire file, and the three
  other failures were pure cascade (`ai_orch_health`, created by that aborted file, is
  ALTERed by `20260729000000` and `20260730120000`; the aborted view is revoked by
  `20260803000000`). Never visible in production, where `ai_provider_log` pre-existed the
  chain — `20260803010000`'s own header says the table "existed in production ... but had
  NO migration in this repository", i.e. production drifted and a later file back-filled
  it. That is very likely why the Supabase branch has shown `MIGRATIONS_FAILED` since
  2026-07-10: a fresh branch applies the files in FILE order, not in the order the objects
  actually came to exist.
  Fixed by one new file, `20260727235900_replay_order_ai_provider_log.sql`, which hoists
  the byte-identical `create table if not exists` ahead of its first dependent. Two
  consequences worth stating plainly: (a) **no already-applied migration was edited**, so
  local history still matches what production ran; (b) the repair file's prefix is dated
  2026-07-27 although written 2026-12-16, because the prefix is a position in the
  dependency graph and the file must sort before 20260728000000 — disclosed in its header.
  On production the statement is a no-op. Verified by `node scripts/check-orch-objects.mjs
  local` against the read-only production capture: all 7 objects present, identical column
  counts (11/21/17/6/9/6/10), the same 9 indexes, RLS on for all 3 tables.
- **2.2** Every production index, constraint, app function and RLS policy on the three
  pipeline tables is reproduced (0 missing). Comparison is at **definition** level, not
  name level: `pg_get_constraintdef` text is compared, with `ARRAY[...]` element order
  normalised (production's `jobs_salary_period_check` lists the same five values in a
  different order, which is not drift) and the normalisation reported when it is what
  made something match. The 5 extra indexes / 4 extra check constraints are ones the
  chain creates that production has since dropped — reported, not "fixed", because a
  bootstrap must not rewrite app schema decisions.
- **Why definitions matter:** production's `jobs_employment_type_check` allows exactly
  `full_time, part_time, contract, freelance, consultant, temporary, internship,
  unknown` — `'full-time'` is **rejected** (23514). A name-only diff could never have
  shown that, and my own migration's self-test was broken by exactly this.
- **2.3/2.4** Real execution, not mocks. Found and fixed defects that no type-checker
  or mock could surface: a nonexistent `finished_at` column; `jobs_source_source_id_unique`
  needing to be a **constraint** not a bare index; `ingest_runs.ran_at` missing from the
  chain; `categories('other')` missing from the seed while
  `lib/ingest/normalize.ts#classifyCategory` returns `'other'` (every unclassified job
  would have failed FK 23503); and, inside this PR's own migration, a self-test that
  inserted `employment_type='full-time'` and `category='x'` — both valid against the
  hand-written PGlite schema that used to run it, both **impossible** against the real
  table. `verify-queue-migrations.mjs` now runs against the stack instead of PGlite,
  which is also why it works in this 2 GB sandbox (the WASM build gets SIGKILLed at
  startup, exit 137) and why there is only one harness to maintain. The Worker's own
  `detectEmploymentType` emits the underscored vocabulary, so the pipeline was always
  correct; the bug was in the test fixture, not the pipeline.

  Other defects found only by execution: `PGRST102 "All object keys must match"`, because
  `buildJobWritePlan` emitted conditional keys (`created_at`, `posted_at`) and a mixed
  batch would have 400'd the **whole** upsert; `revoke … from anon, authenticated`
  leaving the functions callable by anon through the implicit PUBLIC grant; and
  `service_role` needing BYPASSRLS or every Worker write is 403.

---

## 3. Applying the migrations to an isolated staging database

Order is mandatory — 20261216 drops the index 20261214 created and replaces it with the
constraint production actually has.

```sql
-- against the STAGING database only
\i nexa-background-engine/migrations/staging/20261214_bootstrap_drift_fix.sql
\i nexa-background-engine/migrations/staging/20261215_cf_queue_claim.sql
\i nexa-background-engine/migrations/staging/20261216_bootstrap_parity_fix.sql
select public.assert_claim_function_v2();   -- must return PASS: ...
```

Then verify with the same script used locally:

```bash
NEXA_PGHOST=<staging host> NEXA_PGPORT=5432 NEXA_PGUSER=postgres \
NEXA_PGDATABASE=postgres node scripts/staging-parity-diff.mjs local
```

Nothing here touches `supabase/migrations/`; these files are staging bootstrap, and the
app's existing functions, grants and callers are unchanged by design.

---

## 4. Deploy the Worker to STAGING

```bash
cd nexa-background-engine
npx wrangler deploy --env staging --var BUILD_ID:staging-$(date +%Y%m%d-%H%M)
```

- **Never omit the BUILD_ID override.** Cloudflare Workflows do not pin a running
  instance to a code version: an instance that resumes after a deploy runs the new code.
  A reused BUILD_ID makes the `codeChangedMidRun` detector silently report `false`, which
  is how the earlier `totalItems 445` vs `recordsCap 400` confusion happened.
- Deploy `dev` the same way if a separate dev check is wanted.
- **`--env production` is not part of this stage.** Production binds no R2 bucket and no
  Workflow at all (see §6), so the shadow pipeline cannot run there even if asked.

### Required staging bindings before persistence can be switched on

```bash
npx wrangler secret put SUPABASE_SERVICE_ROLE_KEY --env staging   # masked prompt, never chat
npx wrangler secret put SUPABASE_URL --env staging                # or a plain var
npx wrangler deploy --env staging --var PERSIST_TO_SUPABASE:on --var BUILD_ID:staging-...
```

Without both secrets the sink self-disables (`reason: "SUPABASE_URL/SUPABASE_SERVICE_ROLE_KEY not bound"`)
and the run is R2-only — i.e. identical to today's behaviour. That is the rollout switch.

---

## 5. Run the shadow batches and compare

```bash
CLOUDFLARE_API_TOKEN=... node scripts/staging-shadow-runs.mjs --deploy
# prints one row per source: status, steps, totalItems, slices, recordsCap,
# dbRequests, persisted, codeChangedMidRun, verdict
```

Sources: `remotive`, `remoteok`, `himalayas`, `wwr-sales`, `greenhouse-cloudflare`
(the two Greenhouse/WWR boards are the CPU-heavy ones). Restrict with
`--sources wwr-sales,greenhouse-cloudflare`.

A run counts as evidence **only** if the verdict column says `VALID`:

- `totalItems <= recordsCap` (the B1 cap),
- `codeChangedMidRun` false and `buildId` equal to the deployed one,
- `dbRequests` inside `INGEST_DB_MAX_REQUESTS`,
- `persisted > 0` while `PERSIST_TO_SUPABASE=on`.

Compare against the existing pipeline with these two read-only queries on staging:

```sql
select source, count(*), max(ran_at) from ingest_runs group by source order by 3 desc;
select status, count(*) from ai_processing_queue group by status;   -- pending = our handoff
```

Expected parity with `lib/ingest/run.ts`: `ingest_runs.inserted` counts inserts **and**
refreshes (that is what the app's counter means), `skipped` counts validation rejects,
and a materially changed job resets its queue row to `pending` with `attempts = 0`.

---

## 6. Environment audit / production isolation

```bash
node scripts/audit-cloudflare-envs.mjs --offline          # what a deploy WOULD apply
CLOUDFLARE_API_TOKEN=... node scripts/audit-cloudflare-envs.mjs --live
```

Invariants asserted (non-zero exit if violated, and it aborts rather than passing when
the parser sees zero bindings anywhere):

- `[env.production]` has **no** `r2_buckets`, **no** `workflows`, no `SUPABASE_*`,
  no `PERSIST_TO_SUPABASE`, no crons — only `ENVIRONMENT, SERVICE_NAME, LOG_LEVEL,
  MAX_CONCURRENCY, MAX_STEP_RETRIES, EXECUTION_BUDGET_MS`.
- no top-level `r2_buckets`/`workflows` that production could inherit.
- `npx wrangler deploy --dry-run --env production` exits 0 (config is loadable) without
  adding bindings.

Vercel/Supabase automation state as checked on 2026-12-16 (read-only): production
deployments all carry `gitSource.ref = arena/019f4801-freeborn`; the Supabase branch
attached to that same git branch is `main`, i.e. the production project. Therefore:
opening a PR from this branch is safe (preview only), **merging into
`arena/019f4801-freeborn` promotes the app on Vercel**, and anything placed under
`supabase/migrations/` on that branch could be applied to the production database. This
PR does neither, but the next one must be checked the same way.

---

## 7. Rollback

Staged, each step independent and reversible:

1. **Stop DB writes** — redeploy staging with `PERSIST_TO_SUPABASE=off` (or `wrangler
   secret delete SUPABASE_SERVICE_ROLE_KEY --env staging`). R2-only behaviour resumes
   immediately; no code change.
2. **Remove the queue functions** — `drop function public.finish_ai_queue_item(uuid,
   text, text, text, integer); drop function public.claim_ai_queue_items_v2(integer);
   drop function public.assert_claim_function_v2();` The app's own
   `claim_ai_queue_items` was never edited, so the app keeps working.
3. **Undo staging rows written by a shadow run** — jobs are identifiable by
   `jobs.source` family + `first_seen_at` window of the run; `ingest_runs` by the run's
   `source` label; queue rows cascade from `jobs`.
4. **Worker code** — `npx wrangler rollback --env staging` to the previous version id
   (`wrangler deployment list --env staging`), or redeploy the previous commit.
5. **Never** roll back by editing production: production has no bindings to remove.

---

## 8. Status of the acceptance list

| # | Item | State |
| --- | --- | --- |
| 1 | Supabase isolation determined | Options ranked in `NEXA_CF_STAGE6_FREE_TIER_EVIDENCE.md`; **needs your approval** — a paused project cannot be inspected without restoring it, and creating a project cannot be proven free from here |
| 2 | Migration chain validated in isolation | **Done** — 54/58 replayed, 0 objects missing vs production, executed on real PG |
| 3 | Ingestion → Supabase connected | **Done locally** — persistence, dedup, material change, `ingest_runs`, queue insert all verified by execution; needs a real staging DB for the final run |
| 4 | Existing AI architecture preserved | **Done** — enqueue-only; the app's own claim function consumes our rows in the integration test |
| 5 | WWR CPU remediation + Greenhouse on real runs | **Blocked on a valid Cloudflare token**; harness ready (`staging-shadow-runs.mjs`), remediation measured locally in `test/unit/slice-budget-recalc.test.ts` |
| 6 | Retry scheduling + stale recovery vs app functions | **Done** — against the app's real `reset_stuck_ai_queue`, no second "stuck" rule |
| 7 | Full pipeline connected | **Done except the platform hop** (Workflows/R2 durability), which needs the staging deploy |
| 8 | App displays new jobs | **Partially verified** — every data condition of `lib/jobs/public-policy.ts#isPublicJob` asserted on persisted rows; rendering needs the app pointed at staging |
| 9 | Three-environment audit | Config level **done + unit-tested**; live audit script ready, needs the token |
| 10 | Consolidated PR | Prepared; **not pushed** — needs a GitHub credential and the §6 automation check above |
