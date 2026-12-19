-- Shared daily guard for normal queue runs; pilot runs retain their explicit budgets.
-- The row lock in ON CONFLICT serializes simultaneous invocations across isolates.
create table public.ai_queue_daily_budget (
  day_utc date primary key,
  reserved integer not null check(reserved >= 0),
  request_limit integer not null default 100 check(request_limit >= reserved)
);
alter table public.ai_queue_daily_budget enable row level security;
revoke all on public.ai_queue_daily_budget from public,anon,authenticated,service_role;
grant select on public.ai_queue_daily_budget to service_role;

create function public.reserve_queue_request(p_run_id uuid,p_request_id uuid,p_job_id uuid,p_provider text,p_model text,p_agent_id text)
returns uuid language plpgsql security definer set search_path=pg_catalog as $$
begin
  insert into public.ai_queue_daily_budget as b(day_utc,reserved)
    values ((clock_timestamp() at time zone 'UTC')::date,1)
    on conflict(day_utc) do update set reserved=b.reserved+1 where b.reserved<b.request_limit;
  if not found then raise exception 'Queue daily request limit reached'; end if;
  -- One closed receipt per transport attempt; the label groups a whole invocation.
  insert into public.ai_pilot_runs(id,label,job_ids,max_requests,requests_reserved,status)
    values (p_request_id,'queue:'||p_run_id,array[p_job_id],1,1,'closed');
  insert into public.ai_model_requests(id,run_id,job_id,provider,model,agent_id)
    values(p_request_id,p_request_id,p_job_id,p_provider,p_model,p_agent_id);
  return p_request_id;
end $$;
revoke all on function public.reserve_queue_request(uuid,uuid,uuid,text,text,text) from public,anon,authenticated;
grant execute on function public.reserve_queue_request(uuid,uuid,uuid,text,text,text) to service_role;

-- Disable any unfenced overload without dropping the function or its dependencies.
do $$ begin
  if to_regprocedure('public.finish_ai_queue_item(uuid,text,text,text,integer)') is not null then
    revoke execute on function public.finish_ai_queue_item(uuid,text,text,text,integer) from public,anon,authenticated,service_role;
  end if;
end $$;
create or replace function public.claim_ai_queue_items_v2(batch_size integer)
 returns setof public.ai_processing_queue
 language plpgsql
 security invoker
 set search_path = pg_catalog, public
as $fn$
begin
  -- Clamp rather than trust: reachable over PostgREST, and an unbounded
  -- batch_size would let one caller lock and mark the whole pending queue
  -- 'processing' in a single statement.
  return query
  with claimed as (
    select q.id
    from public.ai_processing_queue q
    where (q.status = 'pending' or (q.status = 'failed' and q.next_retry_at is not null))
      and q.attempts < coalesce(q.max_attempts, 4)
      and (q.next_retry_at is null or q.next_retry_at <= now())
    order by q.priority desc, q.created_at asc
    limit least(greatest(coalesce(batch_size, 1), 1), 50)
    for update of q skip locked
  )
  update public.ai_processing_queue q
  set status = 'processing',
      started_at = clock_timestamp(),
      attempts = q.attempts + 1,
      last_attempt_at = now(),
      next_retry_at = null
  from claimed c
  where q.id = c.id
  returning q.*;
end
$fn$;
create or replace function public.finish_ai_queue_item(
  p_job_id               uuid,
  p_status               text,
  p_outcome              text    default null,
  p_error                text     default null,
  p_retry_delay_seconds  integer  default null,
  p_started_at           timestamptz default null
)
 returns table (claimed boolean, new_status text)
 language plpgsql
 security invoker
 set search_path = pg_catalog, public
as $fn$
begin
  if p_status is null or p_status not in ('completed', 'failed', 'skipped') then
    raise exception 'finish_ai_queue_item: invalid status %', p_status
      using hint = 'expected completed | failed | skipped';
  end if;

  return query
  update public.ai_processing_queue q
  set status = p_status,
      outcome = coalesce(p_outcome, q.outcome),
      error = case when p_status = 'completed' then null
                   else p_error end,
      completed_at = case when p_status = 'completed' then now() else q.completed_at end,
      last_attempt_at = now(),
      -- Park the row so claim_ai_queue_items_v2 cannot hand it back out before
      -- the backoff elapses. Cleared on success. A job at its attempt ceiling is
      -- never parked: it stays out of circulation instead of cycling forever,
      -- because the app's own requeue_stale_ai() resets status without checking
      -- attempts.
      next_retry_at = case
        when p_status = 'failed'
             and q.attempts < coalesce(q.max_attempts, 4)
             and p_retry_delay_seconds is not null
          then now() + make_interval(secs => greatest(p_retry_delay_seconds, 1))
        else null
      end
  where q.job_id = p_job_id
    and q.status = 'processing'
    and q.started_at = p_started_at -- refuse late results after reset + reclaim
  returning true as claimed, q.status as new_status;

  if not found then
    return query select false as claimed, null::text as new_status;
  end if;
end
$fn$;
grant execute on function public.claim_ai_queue_items_v2(integer) to service_role;
revoke execute on function public.claim_ai_queue_items_v2(integer) from public, anon, authenticated;
grant execute on function public.finish_ai_queue_item(uuid, text, text, text, integer, timestamptz) to service_role;
revoke execute on function public.finish_ai_queue_item(uuid, text, text, text, integer, timestamptz) from public, anon, authenticated;
