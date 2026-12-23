-- Private pilot extension. One existing investigation and one model reservation
-- per job/version. No queue mutation, no changes to the public research gate.
-- Only the new truth namespace is affected. One operator, one job slot.
create unique index if not exists truth_active_pilot on public.ai_pilot_runs ((1))
 where label like 'truth-v1:%' and status='active';
create unique index if not exists truth_pilot_job on public.company_investigations(run_id,job_id)
 where scope->>'method'='truth-v1';
alter table public.ai_pilot_runs add column if not exists truth_lease_until timestamptz;
create unique index if not exists truth_one_version on public.company_investigations(job_id,(scope->>'version')) where scope->>'method'='truth-v1';
create or replace function public.finish_truth_pilot(p_id uuid,p_result jsonb,p_error text)
returns text language plpgsql security invoker set search_path=pg_catalog,public as $$
declare i public.company_investigations%rowtype; r jsonb; failed boolean:=p_error is not null;
begin
 select * into strict i from public.company_investigations where id=p_id and scope->>'method'='truth-v1' for update;
 if i.status<>'researching' then return i.status; end if;
 if not exists(select 1 from public.ai_pilot_runs where id=i.run_id and i.job_id=any(job_ids) and status='active' and label like 'truth-v1:%') then raise exception 'inactive pilot'; end if;
 if not exists(select 1 from public.jobs where id=i.job_id and content_hash=i.scope->>'hash' and is_active and apply_url=i.scope->'report'->'origin'->>'apply_url') then failed:=true; p_error:='stale_source'; end if;
 update public.ai_model_requests set outcome=case when failed then 'failure' else 'success' end,finished_at=now(),error_type=p_error where id=p_id and run_id=i.run_id and job_id=i.job_id and outcome='reserved' and agent_id='truth-v1';
 if not found and not failed and not coalesce(jsonb_array_length(i.scope->'report'->'evidence')=0 and p_result->>'skipped'='no_evidence',false) then raise exception 'missing reservation'; end if;
 r:=(i.scope->'report') || jsonb_build_object('analysis',p_result,'version',i.scope->>'version','investigation',i.id);
 if not failed then
  insert into public.job_investigations(id,job_id,investigation_type,triggered_by,findings,conclusions,actions_taken) values(i.id,i.job_id,'manual_review','truth-v1',r,r->'assessments',jsonb_build_object('published',false,'run',i.run_id));
 end if;
 update public.company_investigations set status=case when failed then 'failed' else 'reviewed' end,completed_at=now(),error_type=p_error,report=case when not failed then r end,provider_model=p_result->>'model',model_request_ids=array(select id from public.ai_model_requests where id=i.id) where id=i.id returning status into i.status;
 return i.status;
end $$;
revoke all on function public.finish_truth_pilot(uuid,jsonb,text) from public,anon,authenticated;
grant execute on function public.finish_truth_pilot(uuid,jsonb,text) to service_role;
