-- Replay-only state observed through the production read-only catalog.
-- Never execute this file against production. It recreates lost security drift.
alter table public.job_evidence no force row level security, disable row level security;
alter table public.job_scores no force row level security, disable row level security;
alter table public.job_moderation no force row level security, disable row level security;
alter table public.job_investigations no force row level security, disable row level security;
alter view public.job_intelligence_summary reset (security_invoker);
grant all on public.job_evidence,public.job_scores,public.job_moderation,public.job_investigations,public.job_intelligence_summary to anon,authenticated,service_role;
alter table public.jobs alter column salary_min type numeric,alter column salary_max type numeric;
-- Hosted Supabase default ACLs; ownership is still enforced by RLS.
grant all on public.profiles,public.profile_skills,public.profile_experience,public.profile_versions to authenticated,service_role;

-- Explicit production EXECUTE grants (PUBLIC also has EXECUTE), and the
-- already-present measurement column; neither comes from the 62-file bootstrap.
grant execute on function public.aggregate_company_intelligence(),public.refresh_company_intelligence() to anon,authenticated;
alter table public.source_intelligence add column if not exists ai_agreement real not null default 0;
