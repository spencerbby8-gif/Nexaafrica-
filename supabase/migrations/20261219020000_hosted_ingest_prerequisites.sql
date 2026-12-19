-- Fresh databases need the same conflict target and fallback category as production.
-- Never delete duplicates or drop an existing constraint. Unexpected drift aborts.
insert into public.categories(slug,title,description) values ('other','Other','Other roles')
  on conflict (slug) do nothing;
do $$ begin
  if not exists (select from pg_catalog.pg_constraint where conrelid='public.jobs'::regclass
                 and conname='jobs_source_source_id_unique') then
    alter table public.jobs add constraint jobs_source_source_id_unique unique nulls not distinct(source,source_id);
  end if;
  if not exists (select from pg_catalog.pg_constraint where conrelid='public.jobs'::regclass
                 and conname='jobs_source_source_id_unique'
                 and pg_catalog.pg_get_constraintdef(oid)='UNIQUE NULLS NOT DISTINCT (source, source_id)') then
    raise exception 'Unexpected job identity constraint';
  end if;
end $$;

-- Same legacy signatures; no second claim implementation or backoff bypass.
create or replace function public.claim_ai_queue_items(batch_size integer)
returns setof public.ai_processing_queue language sql security invoker set search_path=pg_catalog as $$
  select * from public.claim_ai_queue_items_v2(batch_size)
$$;
create or replace function public.reset_stuck_ai_queue()
returns integer language plpgsql security invoker set search_path=pg_catalog as $$
declare n integer;
begin
  with stale as (
    select id from public.ai_processing_queue where status='processing'
    and (started_at is null or started_at < now()-interval '10 minutes')
    for update skip locked
  )
  update public.ai_processing_queue q set status='pending', started_at=null,
    error='Reset after interruption - was stuck in processing >10min'
  from stale where stale.id=q.id;
  get diagnostics n=row_count;
  return n;
end $$;
revoke execute on function public.claim_ai_queue_items(integer),public.reset_stuck_ai_queue() from public,anon,authenticated;
grant execute on function public.claim_ai_queue_items(integer),public.reset_stuck_ai_queue() to service_role;
