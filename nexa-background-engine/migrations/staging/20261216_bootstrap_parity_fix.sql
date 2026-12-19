-- Scratch-only index parity after the canonical Supabase chain.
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
