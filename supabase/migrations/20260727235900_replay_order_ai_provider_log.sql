-- Replay-ordering repair: create public.ai_provider_log BEFORE its first dependent.
--
-- WHY THIS FILE'S NAME IS DATED 2026-07-27 ALTHOUGH IT WAS WRITTEN 2026-12-16
-- ---------------------------------------------------------------------------
-- Supabase applies migrations in FILENAME order. The timestamp prefix is therefore
-- a position in the dependency graph, not a creation date, and this file must sort
-- before 20260728000000_orch_health_and_analytics.sql to do its job. Every other
-- migration in this directory keeps its real date; this one is deliberately
-- back-dated and this comment is the disclosure. (An earlier draft of this repair
-- instead edited the four failing historical files; that was worse — rewriting
-- applied migrations makes local history diverge from what production actually ran.)
--
-- THE DEFECT
-- ----------
-- 20260728000000_orch_health_and_analytics.sql creates the VIEW
-- public.ai_provider_analytics FROM public.ai_provider_log (line 34), but
-- ai_provider_log is not created until 20260803010000_add_ai_provider_log.sql -- six
-- days later. Each migration file executes as ONE implicit transaction, so the missing
-- relation aborts the whole file and nothing in it survives:
--
--   FAIL 20260728000000_orch_health_and_analytics.sql :: relation "public.ai_provider_log" does not exist
--   FAIL 20260729000000_benchmark_and_learning.sql    :: relation "public.ai_orch_health" does not exist
--   FAIL 20260730120000_smart_router_health.sql       :: relation "public.ai_orch_health" does not exist
--   FAIL 20260803000000_secure_internal_views.sql     :: relation "public.ai_provider_analytics" does not exist
--
-- One root cause, three cascades: ai_orch_health (created by the aborted file) is
-- ALTERed by 20260729 and 20260730120000, and the aborted view is revoked/ALTERed by
-- 20260803000000. This was never visible in production because ai_provider_log already
-- existed there -- 20260803010000's own header records that the table "existed in
-- production ... but had NO migration in this repository", i.e. production drifted and
-- the later migration back-filled it. So the chain replays in production's *order of
-- events* but not in its *order of files*.
--
-- SAFETY
-- ------
-- The statement below is byte-identical to the CREATE TABLE in 20260803010000, which is
-- itself `create table if not exists` + conditional DO blocks. Therefore:
--   * On production (table present since before 2026-07-28): this is a no-op, and
--     20260803010000 still no-ops as it always did. No production behaviour changes.
--   * On a fresh replay: the table exists before its first dependent, so all four
--     migrations above now run, and 20260803010000 afterwards still adds the CHECK
--     constraint and indexes it adds conditionally -- which is exactly the production
--     state. Only the table is created here, on purpose: nothing else is hoisted, so
--     20260803010000 keeps ownership of the constraint and indexes.

create table if not exists public.ai_provider_log (
  id uuid primary key default gen_random_uuid(),
  job_id uuid references public.jobs(id) on delete cascade,
  agent_id text not null,
  provider text not null,
  model text not null,
  event text not null,
  http_status int,
  error_code text,
  error_message text,
  error_body text,
  retry_count int not null default 0,
  duration_ms int,
  prompt_len int,
  response_len int,
  fallback_used boolean not null default false,
  created_at timestamptz not null default now()
);
