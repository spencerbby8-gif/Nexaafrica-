begin;
do $$
declare r uuid; j uuid; n int;
begin
 select id into strict j from public.jobs where is_active limit 1;
 insert into public.ai_pilot_runs(label,job_ids,max_requests) values ('truth-v1:rollback',array[j],1) returning id into r;
 begin
 insert into public.ai_pilot_runs(label,job_ids,max_requests) values ('truth-v1:second',array[j],1);
 raise exception 'second run admitted';
 exception when unique_violation then null;end;
 update public.ai_pilot_runs set truth_lease_until=now()+interval '30 minutes' where id=r and (truth_lease_until is null or truth_lease_until<now());
 if not found then raise exception 'first lease failed';end if;
 update public.ai_pilot_runs set truth_lease_until=now()+interval '30 minutes' where id=r and (truth_lease_until is null or truth_lease_until<now());
 if found then raise exception 'duplicate lease';end if;
 begin
 perform public.reserve_pilot_request(r,gen_random_uuid(),gen_random_uuid(),'test','test','test');
 raise exception 'unauthorized request';
 exception when raise_exception then if SQLERRM not like 'Pilot budget exhausted%' then raise;end if;end;
 perform public.reserve_pilot_request(r,gen_random_uuid(),j,'test','test','test');
 begin
 perform public.reserve_pilot_request(r,gen_random_uuid(),j,'test','test','test');
 raise exception 'overage';
 exception when raise_exception then if SQLERRM not like 'Pilot budget exhausted%' then raise;end if;end;
 select requests_reserved into n from public.ai_pilot_runs where id=r;
 if n<>1 then raise exception 'bad ledger';end if;
end $$;
rollback;
