-- Disposable loopback CI only. No external calls, no committed rows.
begin;
do $$
begin
 if inet_server_addr() is distinct from '127.0.0.1'::inet or current_database()<>'nexa_staging' then raise exception 'local replay only'; end if;
 if has_function_privilege('anon','public.finish_truth_pilot(uuid,jsonb,text)','execute') or has_function_privilege('authenticated','public.finish_truth_pilot(uuid,jsonb,text)','execute') then raise exception 'unexpected pilot access'; end if;
end $$;
insert into public.jobs(slug,title,company,description_md,apply_url,category,country,employment_type,is_remote,is_open_to_africa,source,source_id,is_active,content_hash)
 values('pilot-runtime-test','Pilot','Fixture','Synthetic','https://example.org/pilot',(select slug from public.categories limit 1),'Kenya','full_time',true,true,'replay','pilot-runtime',true,'fixture-hash');
set local role service_role;
do $$
declare j public.jobs%rowtype; run uuid; investigation uuid; result jsonb:='{"skipped":"no_evidence"}';
begin
 select * into strict j from public.jobs where slug='pilot-runtime-test';
 insert into public.ai_pilot_runs(label,job_ids) values ('truth-v1:runtime',array[gen_random_uuid()]) returning id into run;
 insert into public.company_investigations(job_id,run_id,company,scope) values(j.id,run,j.company,jsonb_build_object('method','truth-v1','version','runtime','hash',j.content_hash,'report',jsonb_build_object('origin',jsonb_build_object('apply_url',j.apply_url),'evidence','[]'::jsonb,'assessments','{}'::jsonb))) returning id into investigation;
 begin
  perform public.finish_truth_pilot(investigation,result,null);
  raise exception 'nonmember accepted';
 exception when raise_exception then if sqlerrm <> 'inactive pilot' then raise; end if; end;
 update public.ai_pilot_runs set job_ids=array[j.id] where id=run;
 if public.finish_truth_pilot(investigation,result,null) is distinct from 'reviewed' then raise exception 'member failed'; end if;
 if public.finish_truth_pilot(investigation,result,null) is distinct from 'reviewed' then raise exception 'retry failed'; end if;
 if (select count(*) from public.job_investigations where id=investigation)<>1 then raise exception 'missing review'; end if;
end $$;
rollback;
