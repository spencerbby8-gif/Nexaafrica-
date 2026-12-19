-- Earlier environments may not have the legacy, pre-v1 intelligence subsystem.
-- Do not resurrect unused tables just to align migration counts. In builds that
-- have them, the evidence and moderation trail belongs to service_role alone.
do $$
declare t text;
begin
  foreach t in array array['job_evidence','job_scores','job_moderation','job_investigations'] loop
    if to_regclass('public.'||t) is not null then
      execute format('alter table public.%I enable row level security', t);
      execute format('revoke all on public.%I from public, anon, authenticated', t);
      execute format('grant select,insert,update,delete on public.%I to service_role', t);
    end if;
  end loop;
  if to_regclass('public.job_intelligence_summary') is not null then
    alter view public.job_intelligence_summary set (security_invoker=true);
    revoke all on public.job_intelligence_summary from public,anon,authenticated;
    grant select on public.job_intelligence_summary to service_role;
  end if;
end $$;
