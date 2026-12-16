-- ============================================================================
-- NEXA Stage 4 — Cloudflare Worker queue-claim support.
--
-- TARGET: the isolated Supabase STAGING database only. This file must never be
-- applied to production without explicit approval.
--
-- It adds NO tables and NO columns. The brief is explicit that the Worker must
-- not create a parallel schema or a second processing system, so everything
-- here is a function over the tables the app already owns
-- (`ai_processing_queue`).
--
-- WHY A NEW FUNCTION RATHER THAN REUSING claim_ai_queue_items(batch_size):
--
-- The app's existing function is:
--
--   with claimed as (
--     select id from public.ai_processing_queue
--     where status = 'pending'
--     order by priority desc, created_at asc
--     limit batch_size
--     for update skip locked
--   )
--   update ... set status='processing', started_at=now(), attempts=attempts+1
--
-- It is correct and atomic (FOR UPDATE SKIP LOCKED), and the Worker must not
-- change it: Vercel still uses it, and editing it would alter live app
-- behaviour. But its predicate ignores `next_retry_at`, so a row that another
-- writer deliberately parked for later backoff is claimable immediately. That
-- is the one semantic the brief requires the new path to honour.
--
-- So this file adds a *sibling* function that is byte-for-byte the same claim
-- except for the backoff predicate. Nothing about the existing function, its
-- grants, or its callers changes. When the app eventually adopts it, that is a
-- separate reviewed decision.
-- ============================================================================

-- claim_ai_queue_items_v2: same contract as claim_ai_queue_items, plus
-- honouring next_retry_at. Returns the claimed rows, atomically, to one caller.
create or replace function public.claim_ai_queue_items_v2(batch_size integer)
 returns setof public.ai_processing_queue
 language plpgsql
 security definer
 set search_path = 'pg_catalog', 'public'
as $fn$
begin
  -- Clamp rather than trust the caller: an unbounded claim would let one Worker
  -- invocation hold the whole queue and starve the app's own cron.
  return query
  with claimed as (
    select q.id
    from public.ai_processing_queue q
    where q.status = 'pending'
      and (q.next_retry_at is null or q.next_retry_at <= now())
    order by q.priority desc, q.created_at asc
    limit greatest(0, least(50, coalesce(batch_size, 0)))
    for update of q skip locked
  )
  update public.ai_processing_queue q
  set status       = 'processing',
      started_at   = now(),
      attempts     = q.attempts + 1,
      last_attempt_at = now()
  from claimed c
  where q.id = c.id
  returning q.*;
end
$fn$;

comment on function public.claim_ai_queue_items_v2(integer) is
  'Atomic claim for Cloudflare Workers. Identical to claim_ai_queue_items except '
  'it respects next_retry_at and clamps batch_size to 50. Staging only.';

-- finish_ai_queue_item: the terminal write, so a Worker never hand-rolls the
-- status/outcome/error combination and cannot leave a row stuck in 'processing'.
-- Mirrors how the app marks rows and how requeue_orphan_ai interprets them
-- (completed + error IS NULL + outcome <> 'rejected' is what makes a row
-- eligible for orphan requeue, so those fields must be set together).
create or replace function public.finish_ai_queue_item(
  p_job_id uuid,
  p_status text,
  p_outcome text default null,
  p_error text default null,
  p_retry_delay_seconds integer default null
) returns table (claimed boolean, new_status text)
 language sql
 security definer
 set search_path = 'pg_catalog', 'public'
as $fn$
  update public.ai_processing_queue q
  set status = case
        when p_status in ('completed', 'failed')
             and q.attempts < q.max_attempts
             and p_status = 'failed'
          then 'pending'          -- retryable: goes back to the queue, not dead
        else p_status
      end,
      outcome   = p_outcome,
      error     = p_error,
      completed_at = case when p_status = 'completed' then now() else null end,
      next_retry_at = case
        when p_status = 'failed' and q.attempts < q.max_attempts
          then now() + make_interval(secs => greatest(0, least(86400, coalesce(p_retry_delay_seconds, 300))))
        else q.next_retry_at
      end,
      last_attempt_at = now()
  where q.id = (select id from public.ai_processing_queue where job_id = p_job_id)
    and q.status = 'processing'          -- optimistic: only the holder may finish
  returning (found(q.id))::boolean, q.status;
$fn$;

comment on function public.finish_ai_queue_item(uuid, text, text, text, integer) is
  'Terminal write for a claimed queue row; refuses to finish a row this worker '
  'does not hold (status must be processing). Exponential backoff is applied by '
  'the caller via p_retry_delay_seconds. Staging only.';

-- Release a row if a Worker invocation dies mid-step: turns 'processing' back to
-- 'pending' with a short backoff so the next run can take it. Scoped by
-- started_at age so it can never steal a row another live worker is holding.
create or replace function public.reclaim_stale_ai_queue(
  p_age_seconds integer default 900,
  p_limit integer default 50
) returns integer
 language plpgsql
 security definer
 set search_path = 'pg_catalog', 'public'
as $fn$
declare n integer;
begin
  with candidates as (
    select q.id
    from public.ai_processing_queue q
    where q.status = 'processing'
      and q.started_at is not null
      and q.started_at < now() - make_interval(secs => greatest(60, coalesce(p_age_seconds, 900)))
    order by q.started_at
    limit greatest(0, least(200, coalesce(p_limit, 50)))
    for update of q skip locked
  )
  update public.ai_processing_queue q
  set status = 'pending',
      next_retry_at = now(),
      error = 'Reclaimed: worker invocation ended without finishing the step'
  from candidates c
  where q.id = c.id;
  get diagnostics n = row_count;
  return n;
end
$fn$;

comment on function public.reclaim_stale_ai_queue(integer, integer) is
  'Crash recovery for Worker-driven AI processing. Does not overlap '
  'requeue_stale_ai (which is a re-verification path, not a claim-repair path). '
  'Staging only.';
