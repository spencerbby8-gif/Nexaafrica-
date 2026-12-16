-- ============================================================================
-- NEXA staging bootstrap — reconstruct the production objects that are NOT in
-- supabase/migrations.
--
-- WHY THIS FILE EXISTS
-- --------------------
-- Rebuilding an isolated staging database by replaying `supabase/migrations`
-- does NOT reproduce production. Three objects the ingestion pipeline depends on
-- exist only in the live database (verified 2026-12-15 by querying
-- pg_proc/pg_indexes on the production project):
--
--   1. public.claim_ai_queue_items(integer)   -- 0 migration files define it
--   2. public.reset_stuck_ai_queue()          -- 0 migration files define it
--   3. jobs_source_source_id_unique          -- the migration creates only the
--      UNIQUE NULLS NOT DISTINCT index.        partial index jobs_source_unique
--      Migration 20260528115748 creates instead:
--        CREATE UNIQUE INDEX jobs_source_unique ON public.jobs (source, source_id)
--          WHERE source IS NOT NULL AND source_id IS NOT NULL;
--      Both exist in production side by side. The difference is not cosmetic:
--      the partial index does not deduplicate rows whose source_id is NULL,
--      while UNIQUE NULLS NOT DISTINCT treats two NULLs as equal and rejects them.
--      A staging DB built from migrations alone therefore ENFORCES LOOSER dedup
--      than production, and would let through duplicate rows that production
--      rejects — tests passing there would prove nothing.
--
-- Definitions 1 and 2 were read verbatim from production with
-- pg_get_functiondef() and are reproduced here unchanged, so an isolated staging
-- database has the same behaviour as the database the Worker must eventually
-- serve. This file must be applied AFTER supabase/migrations and BEFORE
-- 20261215_cf_queue_claim.sql.
--
-- TARGET: isolated staging only. Never applied to production without approval.
-- ============================================================================

-- 1) The app's existing claim function. Reproduced verbatim from production.
--    Note for the record: its predicate is `status = 'pending'` only, and does
--    NOT consider next_retry_at. That is a real production behaviour, preserved
--    here unchanged; the Worker-facing variant that honours backoff is added
--    separately in 20261215_cf_queue_claim.sql as claim_ai_queue_items_v2.
create or replace function public.claim_ai_queue_items(batch_size integer)
 returns setof ai_processing_queue
 language plpgsql
as $function$
begin
  return query
  with claimed as (
    select id
    from public.ai_processing_queue
    where status = 'pending'
    order by priority desc, created_at asc
    limit batch_size
    for update skip locked
  )
  update public.ai_processing_queue q
  set status = 'processing',
      started_at = now(),
      attempts = q.attempts + 1
  from claimed c
  where q.id = c.id
  returning q.*;
end;
$function$;

-- 2) The app's existing crash-recovery function. Reproduced verbatim from
--    production. The Worker calls THIS function for crash recovery rather than
--    defining its own equivalent, so there is exactly one definition of "stuck"
--    in the system (10 minutes in processing).
create or replace function public.reset_stuck_ai_queue()
 returns integer
 language plpgsql
as $function$
declare
  reset_count int;
begin
  with stuck as (
    select id
    from public.ai_processing_queue
    where status = 'processing'
      and started_at < now() - interval '10 minutes'
    for update skip locked
  )
  update public.ai_processing_queue q
  set status = 'pending',
      error = 'Reset after interruption - was stuck in processing >10min'
  from stuck s
  where q.id = s.id;

  get diagnostics reset_count = row_count;
  return reset_count;
end;
$function$;

-- 3) The dedup constraint production actually relies on.
--    Kept as a separate unique index (matching how it exists in production) and
--    additive: it does not drop jobs_source_unique.
create unique index if not exists jobs_source_source_id_unique
  on public.jobs (source, source_id) nulls not distinct;

-- Grants: reproduced from production's pg_proc.proacl, read 2026-12-15:
--   claim_ai_queue_items : {=X/postgres, postgres=X, anon=X, authenticated=X, service_role=X}
--   reset_stuck_ai_queue : {=X/postgres, postgres=X, anon=X, authenticated=X, service_role=X}
-- i.e. BOTH are executable by PUBLIC and by anon/authenticated, not just by
-- service_role. That is a pre-existing exposure (an anonymous PostgREST caller
-- can claim queue rows and reset stuck ones), but this file's only job is to make
-- a rebuilt staging database FAITHFUL to production. Silently tightening it here
-- would make staging stricter than the database it is supposed to model, and
-- tests would pass that production would not. Raise the exposure separately as a
-- hardening item; do not fix it inside a bootstrap.
grant execute on function public.claim_ai_queue_items(integer)
  to public, anon, authenticated, service_role;
grant execute on function public.reset_stuck_ai_queue()
  to public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 4. Seed/column drift, both verified against the live database on 2026-12-15
--    read-only queries. These were found by RUNNING the Worker's persistence
--    path against a rebuilt database, not by reading the migrations.
-- ---------------------------------------------------------------------------

-- (a) categories 'other'. jobs.category has FOREIGN KEY ... REFERENCES
--     categories(slug), and lib/ingest/normalize.ts#classifyCategory returns
--     'other' when no CATEGORY_RULES pattern matches — which is the common case
--     for a board like remoteok. 20260526091542_002_seed_categories.sql seeds 11
--     slugs and 'other' is NOT among them, while production carries 12 including
--     it. Consequence of not reproducing this: every insert of an unclassified job
--     fails 23503 on a rebuilt database, and the failure looks like a Worker bug.
--     Values below are production's own (title 'Other', description 'Other roles').
insert into public.categories (slug, title, description)
values ('other', 'Other', 'Other roles')
on conflict (slug) do nothing;

-- (b) ingest_runs.ran_at. Production: timestamptz NOT NULL default now().
--     The chain (20260723030000_fix_schema_drift.sql) creates ingest_runs WITHOUT
--     it, and the audit row the Worker writes sets ran_at — so the write fails
--     with PGRST204 "Could not find the 'ran_at' column of 'ingest_runs' in the
--     schema cache" on a rebuilt database. Added here with production's exact
--     definition; backfilled for any rows that predate it.
alter table public.ingest_runs
  add column if not exists ran_at timestamp with time zone not null default now();
