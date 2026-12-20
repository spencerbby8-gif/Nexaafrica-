-- Run only on the disposable staging-stack.mjs cluster after staging.sql.
-- Failure/retry test, NOT evidence of AI processing.
\set ON_ERROR_STOP on
begin;
do $$
declare j uuid; s uuid; started timestamptz=now()-interval '11 minutes';
begin
 if current_database()<>'nexa_staging' or inet_server_addr()<>'127.0.0.1'::inet then raise exception 'local stack required'; end if;
 if rc_tick()<>'"ready"'::jsonb then raise exception 'isolated pilot window unavailable'; end if;
 insert into jobs(slug,title,company,description_md,apply_url,category,country,employment_type,source,source_id,content_hash,is_remote,is_open_to_africa,is_active)
 values('rc-lease','Clock test','Example','Disposable clock lease test','https://example.org',(select slug from categories limit 1),'Kenya','full_time','clock','lease','lease',true,true,true) returning id into j;
 insert into ai_processing_queue(job_id,status,attempts,max_attempts) values(j,'pending',0,2) on conflict(job_id) do nothing;
 s=(rc_tick(j,'lease')->>'slot')::uuid;
 if s is null or rc_tick(j,'lease')<>'"busy"'::jsonb then raise exception 'overlapping claim'; end if;
 perform reserve_pilot_request(s,s,j,'cloudflare','lease-test','test');
 begin
  perform reserve_pilot_request(s,s,j,'cloudflare','lease-test','test');
  raise exception 'duplicate accepted';
 exception when raise_exception then if sqlerrm not like 'Pilot budget exhausted%' then raise; end if; end;
 update ai_pilot_runs set created_at=started where id=s;
 update ai_processing_queue set started_at=started where job_id=j;
 perform rc_tick();
 if not exists(select from ai_processing_queue where job_id=j and status='pending' and next_retry_at>now() and attempts=1)
 or not exists(select from ai_model_requests where id=s and outcome='failure' and error_type='expired')
 or rc_finish(s,'late',null)<>'closed' or rc_tick(j,'lease')<>'"not due"'::jsonb then raise exception 'lease recovery'; end if;
 update ai_processing_queue set next_retry_at=now() where job_id=j;
 s=(rc_tick(j,'lease')->>'slot')::uuid;
 perform rc_finish(s,'archive',null);
 if not exists(select from ai_processing_queue where job_id=j and status='failed' and attempts=2 and next_retry_at is null)
 or rc_tick()<>'"daily cap"'::jsonb then raise exception 'terminal accounting'; end if;
end $$;
rollback;
