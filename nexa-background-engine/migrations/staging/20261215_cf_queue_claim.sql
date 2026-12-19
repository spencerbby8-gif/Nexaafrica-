-- ============================================================================
-- NEXA Stage 4 — Cloudflare Worker queue-claim support.
--
-- TARGET: an isolated Supabase STAGING database only. Never applied to
-- production without explicit approval. NOT yet applied anywhere: verified by
-- execution against a scratch Postgres only.
--
-- Adds NO tables and NO columns. The brief is explicit that the Worker must not
-- create a parallel schema or a second processing system, so everything here is
-- functions over the table the app already owns.
--
-- PRE-FLIGHT: apply 20261214_bootstrap_drift_fix.sql FIRST. Two facts verified
-- against the live database on 2026-12-15:
--   (a) `claim_ai_queue_items` is defined in ZERO migration files — it exists only
--       in the live DB (definition read back with pg_get_functiondef and
--       reproduced by the bootstrap file). A staging database built from
--       supabase/migrations alone does not have it, so the Worker's fallback path
--       could not be exercised there and a "missing function" error would be a
--       staging artefact, not a result.
--   (b) production carries TWO unique indexes on jobs(source, source_id): the
--       partial `jobs_source_unique` from migration 20260528115748 AND
--       `jobs_source_source_id_unique ... NULLS NOT DISTINCT`, which no migration
--       creates. The partial index does not treat two NULL source_ids as equal, so
--       dedup tested against a migrations-only database is weaker than production.
--
-- WHY A NEW CLAIM FUNCTION RATHER THAN REUSING claim_ai_queue_items(batch_size):
--
-- The app's existing function, verbatim from production, is:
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
-- It is correct and atomic, and the Worker must not change it: Vercel still uses
-- it, and editing it would alter live app behaviour. But its predicate ignores
-- `next_retry_at`, so a row another writer parked for backoff is claimable
-- immediately — and the brief names honouring next_retry_at as a requirement of
-- the new queue path. So this file adds a *sibling* identical except for that
-- predicate. Whether the app later adopts it is a separate reviewed decision.
--
-- NOT INCLUDED HERE, deliberately: a crash-recovery function. Production already
-- has `reset_stuck_ai_queue()` (live-only; reproduced by the bootstrap file),
-- which returns rows stuck in 'processing' for more than 10 minutes. A second
-- definition of "stuck" beside it would be exactly the parallel system the brief
-- forbids, so the Worker calls the app's function and owns no recovery rule.
--
-- SCHEMA NOTES (read from the live database, not assumed):
--   ai_processing_queue columns: id, job_id, status, attempts, max_attempts,
--     error, priority, created_at, started_at, completed_at, next_retry_at,
--     outcome, last_attempt_at.  There is NO `finished_at` column.
--   status CHECK allows: pending, processing, completed, failed, skipped.
--   UNIQUE (job_id); FK job_id -> jobs(id) ON DELETE CASCADE, so a queue row
--   cannot exist before its jobs row (the Worker upserts jobs first).
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. claim_ai_queue_items_v2 — same claim, but honours next_retry_at
-- ---------------------------------------------------------------------------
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

comment on function public.claim_ai_queue_items_v2(integer) is
  'Queue claim for Cloudflare Worker ingestion. Includes due retryable failures, '
  'excluding exhausted or still parked rows, so Worker-driven '
  'processing respects the backoff the app writes. Batch clamped to [1,50]. '
  'Staging only.';

-- ---------------------------------------------------------------------------
-- 2. finish_ai_queue_item — terminal state + backoff, one statement.
--
-- Contract is fixed by src/persistence/ai-queue.ts#finishQueueItem, which calls:
--   rpc('finish_ai_queue_item', { p_job_id, p_status, p_outcome, p_error,
--                                 p_retry_delay_seconds, p_started_at })
--   -> [ { claimed: boolean, new_status: text } ]
-- `claimed` is false when the row was not in 'processing', i.e. this Worker no
-- longer owns it and must not write it again.
-- ---------------------------------------------------------------------------
-- Remove the old, unguarded overload when replaying on an existing staging database.
drop function if exists public.finish_ai_queue_item(uuid, text, text, text, integer);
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

comment on function public.finish_ai_queue_item(uuid, text, text, text, integer, timestamptz) is
  'Record a Worker terminal state on ai_processing_queue and, on a retryable '
  'failure, park the row with next_retry_at so claim_ai_queue_items_v2 cannot '
  're-issue it before the backoff elapses. Guarded on status = processing so a '
  'stale Worker cannot overwrite a row it no longer owns. Staging only.';

-- ---------------------------------------------------------------------------
-- 3. Self-test. Run after applying, on a throwaway staging database:
--      select public.assert_claim_function_v2();
--
--    It cleans up with explicit DELETEs rather than ROLLBACK: PL/pgSQL forbids
--    transaction control inside a FUNCTION (an atomic context raises 2D000
--    "invalid transaction termination"), so a rollback here would make the
--    helper itself the thing that fails. Fixture rows are tagged
--    source = '__nexa_assert' and ai_processing_queue rows cascade from jobs.
--
--    The jobs INSERT lists every NOT NULL-without-default column of the real
--    table (read from information_schema on 2026-12-15): slug, title, company,
--    description_md, apply_url, category, country, employment_type. Inventing a
--    friendlier column set here would make the test pass on a schema production
--    does not have.
--
--    The VALUES also have to satisfy the real CHECK and FOREIGN KEY constraints, not
--    just the NOT NULL ones: category must be one of the 12 seeded category slugs
--    (FK categories, else 23503) and employment_type must be one of the 8 underscored
--    values production's jobs_employment_type_check allows
--    (full_time, part_time, contract, freelance, consultant, temporary, internship,
--    unknown) — read from pg_constraint on 2026-12-16, else 23514. Both were wrong in
--    the first version of this file and were caught only by replaying the app's own
--    migrations instead of a hand-written schema.
-- ---------------------------------------------------------------------------
create or replace function public.assert_claim_function_v2()
 returns text
 language plpgsql
 security definer
 set search_path = pg_catalog, public
as $fn$
declare
  v_claimed      integer;
  v_claimed_bool boolean;
  v_status       text;
  v_job          uuid;
  v_foreign      integer;
  v_proc_before  bigint;
begin
  -- Baseline for the ownership delta below. Taken BEFORE any fixture exists, so it cannot
  -- include them.
  select count(*) into v_proc_before
  from public.ai_processing_queue q
  where q.status = 'processing'
    and q.job_id not in (select j.id from public.jobs j where j.source = '__nexa_assert');

  delete from public.jobs where source = '__nexa_assert';   -- idempotent start

  insert into public.jobs
    (slug, title, company, description_md, apply_url, category, country,
     employment_type, source, source_id, is_active)
  values
    ('__a-1','x','x','x','https://x.invalid/1','engineering','NG','full_time','__nexa_assert','future', true),
    ('__a-2','x','x','x','https://x.invalid/2','engineering','NG','full_time','__nexa_assert','past',   true),
    ('__a-3','x','x','x','https://x.invalid/3','engineering','NG','full_time','__nexa_assert','unset',  true);

  -- Priority is the maximum representable integer, not 1e6. claim_ai_queue_items_v2 orders
  -- by priority DESC, so this pins the three fixtures to the front of the claim window
  -- regardless of how much real traffic the queue carries (Worker writes 100, the app
  -- default is 0). 1e6 was itself unsafe: the integration suite's own fixtures used exactly
  -- 1000000, so a tie was decided by created_at and the helper could claim rows that were
  -- not its own.
  --
  -- Without top priority the helper was WRONG IN TWO WAYS, both found only by running it
  -- against a queue that already had rows:
  --   * `v_claimed <> 2` counted every row the call returned, so any pre-existing pending
  --     row made a correct function report FAIL;
  --   * worse, the call marks whatever it returns as 'processing' — so on a busy queue a
  --     deploy-time verification would have STOLEN REAL WORK ITEMS from the application
  --     consumer and left them stuck until reset_stuck_ai_queue() recovered them 10
  --     minutes later.
  --
  -- Priority ordering alone is still only a *probability* of being first, so the assertion
  -- below no longer trusts it: it verifies the claimed rows are OURS and reports any foreign
  -- row. scripts/verify-queue-migrations.mjs additionally runs this function inside an
  -- explicit transaction that it ROLLBACKs, so even a pathological collision cannot leave a
  -- real work item marked 'processing'.
  insert into public.ai_processing_queue (job_id, status, priority, next_retry_at)
  select j.id, 'pending', 2147483647,
         case j.source_id
           when 'future' then now() + interval '1 hour'
           when 'past'   then now() - interval '1 hour'
           else null
         end
  from public.jobs j
  where j.source = '__nexa_assert';

  -- (1) v2 must skip the parked row and take the other two.
  select count(*) into v_claimed from public.claim_ai_queue_items_v2(2);
  if v_claimed <> 2 then
    delete from public.jobs where source = '__nexa_assert';
    return 'FAIL: claim_ai_queue_items_v2 claimed ' || v_claimed
        || ' rows, expected 2 (the future row must be skipped) — the '
        || 'next_retry_at predicate is not working';
  end if;

  -- (1b) Ownership: exactly the count is not enough, because a row claimed from another
  -- owner is a row the application consumer lost. Count foreign claims explicitly; a
  -- non-zero value here means the priority pinning above failed to hold, and that is a
  -- result the caller must see as FAIL rather than as a passing count.
  -- Measured as a DELTA against the processing count taken at the top of this function:
  -- 'processing' rows that already existed belong to the application consumer or to an
  -- earlier check, and counting them here reported a false FAIL ("27 non-fixture rows")
  -- on a run that had claimed nothing foreign at all.
  select count(*) - v_proc_before into v_foreign
  from public.ai_processing_queue q
  where q.status = 'processing'
    and q.job_id not in (select j.id from public.jobs j where j.source = '__nexa_assert');
  if v_foreign <> 0 then
    delete from public.jobs where source = '__nexa_assert';
    return 'FAIL: ' || v_foreign || ' non-fixture queue row(s) were marked processing by '
        'this self-test — priority pinning did not isolate the claim window';
  end if;

  select q.status into v_status
  from public.ai_processing_queue q
  join public.jobs j on j.id = q.job_id
  where j.source = '__nexa_assert' and j.source_id = 'future';
  if v_status is distinct from 'pending' then
    delete from public.jobs where source = '__nexa_assert';
    return 'FAIL: parked row was claimed (status ' || coalesce(v_status,'null') || ')';
  end if;

  -- (2) the two due fixtures must now be 'processing' — i.e. the claim was real, not
  -- merely counted.
  select count(*) into v_claimed
  from public.ai_processing_queue q
  join public.jobs j on j.id = q.job_id
  where j.source = '__nexa_assert' and q.status = 'processing';
  if v_claimed <> 2 then
    delete from public.jobs where source = '__nexa_assert';
    return 'FAIL: expected 2 fixture rows in processing, found ' || v_claimed;
  end if;

  -- (3) finish_ai_queue_item must accept a row this caller claimed...
  select f.new_status into v_status
  from (select q.job_id, q.started_at from public.ai_processing_queue q
        join public.jobs j on j.id = q.job_id
        where j.source = '__nexa_assert' and q.status = 'processing' limit 1) fixture
  cross join lateral public.finish_ai_queue_item(
    fixture.job_id, 'completed', 'verified', null, null, fixture.started_at) f;
  if v_status is distinct from 'completed' then
    delete from public.jobs where source = '__nexa_assert';
    return 'FAIL: finish_ai_queue_item returned new_status ' || coalesce(v_status, 'null')
        || ' for a row it should own (expected completed)';
  end if;

  -- (4) ...and must REFUSE the parked row, which it never moved to processing.
  select claimed into v_claimed_bool
  from public.finish_ai_queue_item(
    (select q.job_id from public.ai_processing_queue q
       join public.jobs j on j.id = q.job_id
      where j.source = '__nexa_assert' and j.source_id = 'future'),
    'completed', null, null, null);
  if v_claimed_bool is distinct from false then
    delete from public.jobs where source = '__nexa_assert';
    return 'FAIL: finish_ai_queue_item accepted a row that was never claimed';
  end if;

  delete from public.jobs where source = '__nexa_assert';   -- queue rows cascade

  -- The batch clamp (500 -> 50) is NOT asserted here: exercising it would claim up to 50
  -- rows this helper does not own. It is asserted with its own fixtures, at extreme
  -- priority, in scripts/verify-queue-migrations.mjs.
  return 'PASS: claim_ai_queue_items_v2 skipped the parked row and claimed the 2 due rows; '
      || 'finish_ai_queue_item completed an owned row and refused an unclaimed one';
exception
  when others then
    delete from public.jobs where source = '__nexa_assert';
    return 'FAIL: ' || sqlstate || ' ' || sqlerrm;
end
$fn$;

comment on function public.assert_claim_function_v2() is
  'Owner-only staging verifier. Always invoke in a transaction and roll it back.';

-- ---------------------------------------------------------------------------
-- Grants. Restricted to service_role on purpose: ai_processing_queue is
-- RLS-enabled in the app schema and these functions are SECURITY INVOKER, so the
-- Worker reaches them as service_role (which bypasses RLS). Granting them to
-- anon/authenticated would publish a claim path that bypasses the app's policies.
--
-- PUBLIC must be revoked EXPLICITLY. PostgreSQL grants EXECUTE to PUBLIC on every
-- new function, so `revoke ... from anon, authenticated` leaves anon callable
-- through the PUBLIC grant — verified by execution (has_function_privilege()
-- returned true for anon under the narrower revoke; see
-- scripts/verify-queue-migrations.mjs). Note the app's own
-- claim_ai_queue_items/reset_stuck_ai_queue carry exactly that PUBLIC grant in
-- production, which is why the new functions do not inherit their ACL.
-- ---------------------------------------------------------------------------
grant execute on function public.claim_ai_queue_items_v2(integer) to service_role;
revoke execute on function public.claim_ai_queue_items_v2(integer) from public, anon, authenticated;

grant execute on function public.finish_ai_queue_item(uuid, text, text, text, integer, timestamptz) to service_role;
revoke execute on function public.finish_ai_queue_item(uuid, text, text, text, integer, timestamptz) from public, anon, authenticated;

revoke execute on function public.assert_claim_function_v2() from service_role;
-- SECURITY DEFINER and it deletes rows from jobs: callable by PUBLIC it would be
-- an anonymous delete primitive.
revoke execute on function public.assert_claim_function_v2() from public, anon, authenticated;
