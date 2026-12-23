-- Management API: kvqldixbjdtrdfsxbdgz only. Never include in production migrations.
-- Clock uses the same UUIDs as recurring.ts. Never re-open or refund a slot.
begin;
create or replace function public.rc_finish(p_slot uuid,p_issue text,p_result jsonb)
returns text language plpgsql security invoker set search_path=public,pg_catalog as $$
declare r public.ai_pilot_runs; q public.ai_processing_queue; j public.jobs; reason text=p_issue; retry boolean; recovering boolean=coalesce((p_result->>'recovered')::boolean,false);
begin
 select * into strict r from ai_pilot_runs where id=p_slot and label like 'recovery-cycle:%' and max_requests=1 for update;
 if r.status='closed' then return 'closed'; end if;
 select * into strict q from ai_processing_queue where job_id=r.job_ids[1] for update;
 select * into strict j from jobs where id=q.job_id for share;
 if q.status<>'processing' or q.started_at is distinct from r.created_at then reason='lease_lost';
 elsif reason is null then
  if (not recovering and now()>=r.created_at+interval '10 minutes') or (recovering and r.label<>'recovery-cycle:2026-12-20:pr78') or not j.is_active or j.content_hash is distinct from p_result->>'hash'
   or (p_result->>'job') is distinct from j.id::text or coalesce(length(p_result->>'quote'),0)<10
   or strpos(j.description_md,p_result->>'quote')=0 or (p_result->>'key') is distinct from 'recovery/clock/'||p_slot||'/evidence.json'
   or (p_result->>'digest') is null or not (p_result->>'digest' ~ '^[a-f0-9]{64}$')
   or (p_result->>'requestId') is distinct from p_slot::text
   or (p_result->'inference'->>'key') is distinct from 'recovery/clock/'||p_slot||'/inference.json'
   or coalesce(p_result->'inference'->>'digest','') !~ '^[a-f0-9]{64}$'
   or not exists(select from ai_model_requests where run_id=p_slot and id=p_slot and (outcome='reserved' or (recovering and outcome='failure' and error_type='receipt'))) then
    raise exception 'invalid receipt or expired lease'; end if;
  insert into job_ai_intelligence(job_id,model_version,evidence_provenance,evidence_refs,job_quality_evidence,africa_eligibility,remote_eligibility,company_legitimacy,overall_confidence,last_verified_at)
  values(j.id,'cloudflare:@cf/meta/llama-3.3-70b-instruct-fp8-fast','stored_description',
   jsonb_build_object('verified_facts',jsonb_build_object('object_sha256',p_result->>'digest','source_id',j.source_id),
    'employer_claims',jsonb_build_array(p_result->>'quote'),'independent_evidence','[]'::jsonb,'disputed_claims','[]'::jsonb,
    'unknown',array['eligibility','pay','legitimacy'],'receipt',p_result,'source_url',j.apply_url),
    'Employer statement only: '||(p_result->>'quote'),'unknown','unknown','unknown',0,now());
 end if;
 if reason is distinct from 'lease_lost' then
  retry=reason is not null and q.attempts<coalesce(q.max_attempts,4);
  update ai_processing_queue set status=case when retry then 'pending' when reason is null then 'completed' else 'failed' end,
   outcome=case when retry then 'retry_scheduled' when reason is null then 'persisted' else 'processing_failed' end,
   started_at=null,completed_at=case when not retry then now() end,next_retry_at=case when retry then now()+interval '30 minutes' end,error=reason where id=q.id;
 end if;
 update ai_model_requests set outcome=case when reason is null then 'success' else 'failure' end,finished_at=now(),error_type=reason where run_id=p_slot and (outcome='reserved' or (recovering and outcome='failure' and error_type='receipt'));
 update ai_pilot_runs set status='closed' where id=p_slot;
 return coalesce(reason,'persisted');
end $$;
create or replace function public.rc_recover()
returns jsonb language plpgsql security invoker set search_path=public,pg_catalog as $$
declare r public.ai_pilot_runs; q public.ai_processing_queue; j public.jobs;
begin
 perform pg_advisory_xact_lock(521813);
 select * into r from ai_pilot_runs where label='recovery-cycle:2026-12-20:pr78' and status in('active','closed') and requests_reserved=1;
 if not found then return '"none"'; end if;
 select * into q from ai_processing_queue where job_id=r.job_ids[1] for update;
 select * into j from jobs where id=q.job_id for share;
 -- A failed finalizer leaves an active recovery lease and an immutable result.
 -- Resume that exact lease; never reserve another model request.
 if r.status='active' and q.status='processing' and q.started_at=r.created_at
  and not exists(select from job_ai_intelligence where job_id=j.id)
  and exists(select from ai_model_requests where run_id=r.id and id=r.id and outcome='failure' and error_type='receipt')
  then return jsonb_build_object('slot',r.id,'job',j.id,'hash',j.content_hash,'recovered',true); end if;
 if r.status<>'closed' or q.status<>'pending' or q.outcome is distinct from 'retry_scheduled' or q.error is distinct from 'receipt'
  or q.attempts>=coalesce(q.max_attempts,4) or not j.is_active
  or not exists(select from ai_model_requests where run_id=r.id and id=r.id and outcome='failure' and error_type='receipt')
  or exists(select from job_ai_intelligence where job_id=j.id) then return '"none"'; end if;
 update ai_pilot_runs set status='active' where id=r.id and status='closed';
 update ai_processing_queue set status='processing',started_at=r.created_at,next_retry_at=null,error=null,outcome=null where id=q.id;
 return jsonb_build_object('slot',r.id,'job',j.id,'hash',j.content_hash,'recovered',true);
end $$;
create or replace function public.rc_tick(p_job uuid default null,p_hash text default null)
returns jsonb language plpgsql security invoker set search_path=public,pg_catalog as $$
declare d text=to_char(now() at time zone 'UTC','YYYY-MM-DD'); h text; slot uuid; lease timestamptz=clock_timestamp(); n integer; extra boolean=false;
begin
 perform pg_advisory_xact_lock(521813);
 for slot in select id from ai_pilot_runs where status='active' and label like 'recovery-cycle:%' and max_requests=1 and created_at<now()-interval '10 minutes' loop
  perform rc_finish(slot,'expired',null);
 end loop;
 if exists(select from ai_pilot_runs where status='active') then return '"busy"'; end if;
 select count(*) into n from ai_pilot_runs where label='recovery-cycle:'||d;
 -- PR #78 authorizes exactly one additional staging verification request.
 -- This does not reopen, refund or reset either previously consumed slot.
 extra=d='2026-12-20' and n=2 and not exists(select from ai_pilot_runs where label='recovery-cycle:'||d||':pr78');
 if n>=2 and not extra then return '"daily cap"'; end if;
 -- Three recovery-cycle slots total; the third is single-use PR78 verification.
 if now()>=timestamptz '2026-12-22 00:00Z' or (select count(*) from ai_pilot_runs where label like 'recovery-cycle:%' and max_requests=1)>=3 then return '"pilot cap"'; end if;
 if p_job is null then return '"ready"'; end if;
 h=encode(sha256(convert_to('recovery-cycle:kvqldixbjdtrdfsxbdgz:'||d||':'||n||case when extra then ':pr78' else '' end,'UTF8')),'hex');
 slot=(substr(h,1,12)||'4'||substr(h,14,3)||'8'||substr(h,18,15))::uuid;
 update ai_processing_queue q set status='processing',attempts=q.attempts+1,started_at=lease,last_attempt_at=lease,next_retry_at=null,completed_at=null,error=null,outcome=null
 from jobs j where q.job_id=p_job and j.id=q.job_id and j.is_active and j.is_remote and j.is_open_to_africa and j.content_hash=p_hash
 and (j.expires_at is null or j.expires_at>now()) and j.moderation_status is distinct from 'rejected'
 and q.status='pending' and (q.next_retry_at is null or q.next_retry_at<=now()) and q.attempts<coalesce(q.max_attempts,4)
 and not exists(select from job_ai_intelligence where job_id=p_job);
 if not found then return '"not due"'; end if;
 insert into ai_pilot_runs(id,created_at,label,job_ids,max_requests) values(slot,lease,'recovery-cycle:'||d||case when extra then ':pr78' else '' end,array[p_job],1);
 return jsonb_build_object('slot',slot);
end $$;
revoke all on function public.rc_tick(uuid,text), public.rc_finish(uuid,text,jsonb), public.rc_recover() from public,anon,authenticated;
grant execute on function public.rc_tick(uuid,text), public.rc_finish(uuid,text,jsonb), public.rc_recover() to service_role;
notify pgrst,'reload schema';
commit;
