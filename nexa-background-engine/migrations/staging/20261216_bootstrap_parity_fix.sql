-- ============================================================================
-- NEXA staging bootstrap, part 2 — objects production has that the migration
-- chain does not create.
--
-- TARGET: isolated staging only. Apply AFTER 20261214_bootstrap_drift_fix.sql.
--
-- HOW THIS WAS DERIVED (2026-12-15, all read-only):
--   The app's 58 migrations were replayed from scratch against a real PostgreSQL
--   (scripts/staging-stack.mjs): 54 applied, 4 failed on ordering drift. The
--   resulting catalog was then diffed against production's, using the identical
--   query on both sides (scripts/staging-parity-diff.mjs).
--
--   Production facts used, verbatim:
--     idx  = 45 indexes on jobs / ai_processing_queue / ingest_runs
--     cons = 16 constraints, including jobs#jobs_source_source_id_unique as a
--            real UNIQUE CONSTRAINT (it is in pg_constraint, not only pg_indexes)
--     funcs= claim_ai_queue_items, reset_stuck_ai_queue, requeue_stale_ai,
--            requeue_orphan_ai, archive_ai_verification
--     policies = jobs#jobs are public  (only one)
--
--   4 production objects were NOT reproducible from the chain. This file adds
--   them. Everything here is additive and idempotent: it never drops an app
--   object and never rewrites an app migration.
--
--   NOT reproduced, on purpose: 4 CHECK constraints the CHAIN creates that
--   production does not have (jobs_africa_eligibility_check,
--   jobs_africa_confidence_check, jobs_intelligence_score_check,
--   jobs_moderation_status_check). Production is looser than its own chain. That
--   asymmetry is reported to the app owner rather than papered over here, because
--   silently dropping constraints in a bootstrap is how a staging database stops
--   resembling anything.
--
--   Catalog note for whoever re-runs the diff: on PostgreSQL 18+ NOT NULL columns
--   appear in pg_constraint as named constraints; on production's 17.6 they do
--   not. A rebuild on a newer engine therefore shows ~39 "extra" constraints that
--   are an engine artefact, not drift. scripts/staging-parity-diff.mjs filters
--   contype='n' out for exactly that reason.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. jobs dedup: production enforces it as a CONSTRAINT, not a bare index.
--    Same name, same columns, same NULLS NOT DISTINCT semantics — but the object
--    type matters for `on_conflict` resolution visibility in pg_constraint and for
--    anything that reads constraints (Supabase's introspection, ORMs, the app's
--    own validate.sh). The bootstrap file created an index; replaced here.
-- ---------------------------------------------------------------------------
do $$
begin
  if exists (
    select 1 from pg_class where relname = 'jobs_source_source_id_unique' and relkind = 'i'
  ) and not exists (
    select 1 from pg_constraint where conname = 'jobs_source_source_id_unique'
  ) then
    -- created by 20261214_bootstrap_drift_fix.sql as an index-only equivalent
    drop index public.jobs_source_source_id_unique;
  end if;
end
$$;

alter table public.jobs
  drop constraint if exists jobs_source_source_id_unique;

-- Guarded because adding a constraint re-validates existing rows: on a database
-- carrying duplicates this would abort the whole bootstrap, and the operator
-- should see the data problem rather than a cryptic DDL failure.
do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'jobs_source_source_id_unique'
  ) then
    if exists (
      select 1 from public.jobs
      group by source, source_id
      having count(*) > 1
    ) then
      raise notice 'jobs has duplicate (source, source_id) rows; skipping the dedup constraint — clean the data, then re-apply this file';
    else
      alter table public.jobs
        add constraint jobs_source_source_id_unique unique nulls not distinct (source, source_id);
    end if;
  end if;
end
$$;

-- ---------------------------------------------------------------------------
-- 2. Live-only indexes. None changes semantics; all three are read/claim
--    performance paths the app depends on, so a staging database without them
--    would benchmark very differently from production.
-- ---------------------------------------------------------------------------

-- Claim ordering for the pending queue (priority desc, then oldest first). The app's
-- claim_ai_queue_items scans exactly this; without the index the staging claim is a
-- seq scan and any latency comparison against production is meaningless.
create index if not exists ai_processing_queue_pending_priority_idx
  on public.ai_processing_queue (status, priority desc, created_at)
  where status = 'pending';

-- The audit list page orders by ran_at; production also has ingest_runs_ran_at_idx.
-- Note this index only becomes valid after ran_at exists, which part 1 adds.
create index if not exists ingest_runs_ran_at_idx
  on public.ingest_runs (ran_at desc);

create index if not exists jobs_salary_min_idx
  on public.jobs (salary_min);

-- ---------------------------------------------------------------------------
-- 3. Record what a rebuilt staging database is, so nobody mistakes it for a
--    production clone. No data is copied: the pipeline writes its own rows.
-- ---------------------------------------------------------------------------
comment on schema public is
  'NEXA isolated staging. Rebuilt from supabase/migrations + '
  '20261214_bootstrap_drift_fix.sql + 20261216_bootstrap_parity_fix.sql. '
  'Schema-faithful, data-empty. Not production.';
