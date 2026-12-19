-- Forward repair. Do not bulk-push historical migrations to a hosted project.
-- Fresh replay uses the original 20260727050000 production diagnostics statements.
-- Only versions absent under those names in the inspected production ledger moved:
-- job_intelligence_system 20260727000000 -> 20260726235959 (before truth cleanup),
-- pipeline_metadata 20260728000000 -> 20260728000001 (after analytics).
-- Compare each target ledger and schema before any operator-authorized reconciliation.

alter table public.ingest_runs add column if not exists ran_at timestamptz;
update public.ingest_runs set ran_at = coalesce(created_at, now()) where ran_at is null;
alter table public.ingest_runs alter column ran_at set default now(),
  alter column ran_at set not null;
create index if not exists ingest_runs_ran_at_idx on public.ingest_runs (ran_at desc);

-- Legacy RPCs predate the tracked schema. Fresh installs may not have them.
-- The new claim/finish pair remains a separate staging-only rollout.
do $$
declare signature text;
begin
  foreach signature in array array['public.claim_ai_queue_items(integer)', 'public.reset_stuck_ai_queue()'] loop
    if to_regprocedure(signature) is not null then
      execute format('revoke execute on function %s from public, anon, authenticated', signature);
      execute format('grant execute on function %s to service_role', signature);
    end if;
  end loop;
end $$;

-- Both definitions are INSERT-only. Rename just the known historical trigger;
-- the existence of an unrelated trigger must never authorize a DROP.
do $$
begin
  if exists (select from pg_trigger where tgrelid='public.jobs'::regclass
             and tgname='jobs_set_posted_at_default' and not tgisinternal)
     and not exists (select from pg_trigger where tgrelid='public.jobs'::regclass
                     and tgname='trg_set_posted_at_default') then
    alter trigger jobs_set_posted_at_default on public.jobs rename to trg_set_posted_at_default;
  end if;
end $$;
