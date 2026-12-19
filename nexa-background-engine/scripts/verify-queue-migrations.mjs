/**
 * Execute the staging queue migrations and assert their semantics.
 *
 *   node scripts/staging-stack.mjs up && node scripts/verify-queue-migrations.mjs
 *
 * This runs against the REAL PostgreSQL server that staging-stack.mjs boots, against
 * the schema produced by replaying the app's own migrations — not a hand-written
 * stand-in. That makes it strictly stronger than the earlier PGlite-based version
 * (which also had to fabricate the tables, so a mismatch between the fabricated
 * schema and production's could hide a defect).
 *
 * It also removes a second engine to maintain. PGlite was dropped for a concrete
 * reason, not a stylistic one: this sandbox has 2 GB and ~560 MB free, and the WASM
 * build is SIGKILLed (exit 137) on startup, while the server stack runs in tens of MB.
 *
 * Exit codes: 0 all checks passed · 1 a check failed · 2 the stack is not running.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const here = dirname(fileURLToPath(import.meta.url));
const { Client } = createRequire(join(here, "..", "..", "..", "pgtest", "index.js"))("pg");

const EVIDENCE = "/tmp/nexa-staging-stack.json";
if (!existsSync(EVIDENCE)) {
  console.error("staging stack is not up. Run: node scripts/staging-stack.mjs up");
  process.exit(2);
}
const info = JSON.parse(readFileSync(EVIDENCE, "utf8"));
const db = new Client({
  host: "127.0.0.1",
  port: info.pgPort,
  user: "nexa",
  database: info.database,
});
await db.connect();

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}
const q = async (sql, params) => (await db.query(sql, params)).rows;

check(`connected to ${info.engine.split(",")[0]}`, true, `${info.database}@127.0.0.1:${info.pgPort}`);

// Every claim (including legacy claims and crash recovery) runs inside this
// disposable transaction. A lost connection also rolls it back.
await q("begin");
// Idempotent: a previous aborted run must not leave fixture rows behind, because the
// integration tests claim pending queue rows by batch and leftovers would skew them.
await q("delete from public.jobs where source = '__vq'"); // queue rows cascade

// ── 0. The functions the migrations must have created ───────────────────────
const present = await q(
  `select proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace
   where n.nspname='public' and proname = any($1) order by 1`,
  [["claim_ai_queue_items", "reset_stuck_ai_queue", "claim_ai_queue_items_v2",
    "finish_ai_queue_item", "assert_claim_function_v2"]],
);
check(
  "both migrations applied: app functions + v2 + finish + self-test all exist",
  present.length === 5,
  present.map((r) => r.proname).join(", "),
);

// ── 1. The self-test shipped inside the migration must PASS ─────────────────
// It runs as a function (atomic context), so it cleans up with DELETEs rather than
// ROLLBACK — that choice was itself a bug found by execution.
// Busy-queue guard. assert_claim_function_v2() inserts its OWN fixture rows and then calls
// claim_ai_queue_items_v2(...), which clamps to batch_size and sorts by
// `priority desc, created_at asc`. If the queue already holds hundreds of pending rows at
// priority >= the fixtures', the self-test's own rows never appear in the returned window and
// the function reports FAIL on a completely healthy schema. That is exactly what happened when
// this script was run straight after the integration suite. Nothing here changes production
// behaviour — it only explains the failure instead of leaving it mysterious, and the same
// reasoning is why the parity tests sort their fixtures to priority 1000000.
const busy = (await q(`select count(*)::int as n from public.ai_processing_queue
                       where status = 'pending' and priority >= 100`))[0].n;
if (busy >= 40) {
  console.log(`NOTE  ${busy} pending rows at priority >= 100: the migration self-test's fixtures`);
  console.log("      can be crowded out of the 50-row claim window. A FAIL below may reflect queue");
  console.log("      traffic, not a broken claim function. Re-run on a quiet queue to confirm.");
}
// ── 1. The self-test shipped inside the migration must PASS ─────────────────
// It runs as a function (atomic context), so it cleans up with DELETEs rather than
// ROLLBACK — that choice was itself a bug found by execution.
//
// The CALLER now adds the guarantee the function cannot give itself: it runs inside an
// explicit transaction that is ROLLBACKed. assert_claim_function_v2() calls
// claim_ai_queue_items_v2(), which UPDATEs real rows to status='processing'. Priority
// pinning makes it overwhelmingly likely that only the function's own fixtures are taken,
// and (1b) inside the function now detects any foreign claim — but "detects after the
// damage" is not the same as "cannot do damage". Rolling the whole call back is the part
// that makes the invariant true: this verification can never consume, park or reset an
// application work item, however busy the queue is.
const snapBefore = (await q(`select
    (select count(*) from public.ai_processing_queue) as qrows,
    (select count(*) from public.ai_processing_queue where status='processing') as proc,
    (select count(*) from public.jobs) as jobs`))[0];
let st;
try {
  await db.query("savepoint self_test");
  st = (await db.query("select public.assert_claim_function_v2() as r")).rows[0].r;
} finally {
  // Always roll back, including when the function raised: its writes (and its fixture rows)
  // must not survive the verification either way.
  await db.query("rollback to self_test");
}
check("assert_claim_function_v2() executes and reports PASS", String(st).startsWith("PASS"), st);
const snapAfter = (await q(`select
    (select count(*) from public.ai_processing_queue) as qrows,
    (select count(*) from public.ai_processing_queue where status='processing') as proc,
    (select count(*) from public.jobs) as jobs`))[0];
check(
  "the self-test left no trace: queue rows, processing count and jobs are unchanged",
  snapBefore.qrows === snapAfter.qrows &&
    snapBefore.proc === snapAfter.proc &&
    snapBefore.jobs === snapAfter.jobs,
  `queue ${snapBefore.qrows}->${snapAfter.qrows}, processing ${snapBefore.proc}->${snapAfter.proc}, jobs ${snapBefore.jobs}->${snapAfter.jobs}`,
);
check(
  "no __nexa_assert fixture rows survive the verification",
  (await q("select count(*)::int as n from public.jobs where source = '__nexa_assert'"))[0].n === 0,
);

// ── 2. Backoff honoured end-to-end ─────────────────────────────────────────
const jobs = await q(
  `insert into public.jobs (slug,title,company,description_md,apply_url,category,country,
                            employment_type,source,source_id)
   values ('vq-1','t','c','d','https://x.invalid','engineering','NG','full_time','__vq','parked'),
          ('vq-2','t','c','d','https://x.invalid','engineering','NG','full_time','__vq','due'),
          ('vq-3','t','c','d','https://x.invalid','engineering','NG','full_time','__vq','unset')
   returning id, source_id`,
);
for (const [i, off] of [[0, 3600], [1, -3600], [2, null]]) {
  await q(
    `insert into public.ai_processing_queue (job_id,status,priority,next_retry_at)
     -- priority 1e6: the claim functions order by priority DESC, so fixtures are always
     -- inside the claim window and no foreign pending row can be pulled into it. This
     -- mirrors the fix in assert_claim_function_v2(), where counting foreign rows made a
     -- correct function report FAIL on a busy queue.
     values ($1,'pending',1000000, case when $2::int is null then null
                                        else now() + make_interval(secs => $2::int) end)`,
    [jobs[i].id, off],
  );
}
const parkedId = jobs[0].id;
const dueId = jobs[1].id;
const freeId = jobs[2].id;

const c1 = await q("select job_id, started_at::text as lease from public.claim_ai_queue_items_v2(10)");
const lease = (id) => c1.find((r) => r.job_id === id)?.lease;
const ids1 = c1.map((r) => r.job_id);
check(
  "v2 skips the row parked by next_retry_at, claims the due and unset rows",
  !ids1.includes(parkedId) && ids1.includes(dueId) && ids1.includes(freeId),
  `claimed ${ids1.length}/3`,
);

await q("update public.ai_processing_queue set status='pending' where job_id=$1", [parkedId]);
const c2 = await q("select job_id from public.claim_ai_queue_items(10)");
check(
  "the legacy compatibility RPC also skips parked rows",
  !c2.map((r) => r.job_id).includes(parkedId),
);

// ── 3. finish_ai_queue_item contract + ownership ───────────────────────────
const f1 = (await q("select * from public.finish_ai_queue_item($1,'completed','processed',null,null,$2)", [dueId, lease(dueId)]))[0];
check(
  "finish returns {claimed:true,new_status:'completed'} exactly as ai-queue.ts reads it",
  f1?.claimed === true && f1?.new_status === "completed",
  JSON.stringify(f1),
);
const f2 = (await q("select * from public.finish_ai_queue_item($1,'failed',null,'x',60,$2)", [dueId, lease(dueId)]))[0];
check("finish refuses to rewrite a row it no longer owns", f2?.claimed === false && f2?.new_status === null);

const f3 = (await q("select * from public.finish_ai_queue_item($1,'failed',null,'transient',600,$2)", [freeId, lease(freeId)]))[0];
const qrow = (await q(
  "select status, next_retry_at, error, completed_at, last_attempt_at from public.ai_processing_queue where job_id=$1",
  [freeId],
))[0];
check(
  "a retryable failure parks the row: next_retry_at set, error kept, completed_at untouched, last_attempt_at stamped",
  f3?.claimed === true && qrow.next_retry_at !== null && qrow.error === "transient" &&
    qrow.completed_at === null && qrow.last_attempt_at !== null,
  JSON.stringify(qrow),
);
const c3 = await q("select job_id, started_at::text as lease from public.claim_ai_queue_items_v2(10)");
check("a row just parked by a failure cannot be re-claimed", !c3.map((r) => r.job_id).includes(freeId));

await q("update public.ai_processing_queue set next_retry_at=now()-interval '1 minute' where job_id=$1", [freeId]);
const retry = (await q("select job_id,started_at::text as lease from public.claim_ai_queue_items_v2(10)")).find((r) => r.job_id === freeId);
check("a failed job becomes claimable after backoff", !!retry && retry.lease !== lease(freeId));
const stale = (await q("select * from public.finish_ai_queue_item($1,'completed',null,null,null,$2)", [freeId, lease(freeId)]))[0];
check("old claimant cannot complete a newer processing attempt", stale?.claimed === false);

// ── 4. Attempt ceiling stops the cycle ────────────────────────────────────
await q(
  `update public.ai_processing_queue set status='processing', attempts=max_attempts, next_retry_at=null
   where job_id=$1`, [freeId],
);
await q("select * from public.finish_ai_queue_item($1,'failed',null,'final',600,$2)", [freeId, retry?.lease]);
const q2 = (await q("select status, next_retry_at from public.ai_processing_queue where job_id=$1", [freeId]))[0];
check(
  "at max_attempts a failure is recorded WITHOUT re-parking, so the job stops cycling",
  q2.status === "failed" && q2.next_retry_at === null,
  JSON.stringify(q2),
);

// ── 5. Batch clamp ────────────────────────────────────────────────────────
const bulk = await q(
  `insert into public.jobs (slug,title,company,description_md,apply_url,category,country,
                            employment_type,source,source_id)
   select 'vq-b'||g,'t','c','d','https://x.invalid','engineering','NG','full_time','__vq','b'||g
   from generate_series(1,55) g returning id`,
);
// `x(id)` alias is required: unqualified `id` inside the SELECT is ambiguous against
// the insert target's own ai_processing_queue.id (42703) — caught by running this.
await q(
  `insert into public.ai_processing_queue (job_id,status,priority)
   select x.id,'pending',1000000 from unnest($1::uuid[]) as x(id)`, [bulk.map((b) => b.id)],
);
const clm = (await q("select array_agg(job_id) as ids from public.claim_ai_queue_items_v2(500)"))[0].ids ?? [];
const mine = new Set(bulk.map((b) => b.id).concat(jobs.map((j) => j.id)));
const foreign = clm.filter((id) => !mine.has(id));
check("batch_size=500 is clamped to 50 server-side", clm.length === 50, `claimed ${clm.length} of ${bulk.length}`);
check("the clamp test claimed ONLY its own fixtures (no foreign queue row was touched)",
  foreign.length === 0, foreign.length ? `${foreign.length} foreign rows claimed` : "0 foreign");

// ── 6. Invalid status rejected ────────────────────────────────────────────
await q("savepoint invalid_status");
let rejected = false;
try { await q("select * from public.finish_ai_queue_item($1,'bogus',null,null,null)", [parkedId]); }
catch (e) { rejected = /invalid status/.test(String(e.message)); }
await q("rollback to invalid_status");
check("finish rejects a status outside completed|failed|skipped", rejected);

// ── 7. Grants, including the PUBLIC trap ─────────────────────────────────
const priv = (await q(
  `select has_function_privilege('anon','public.claim_ai_queue_items_v2(integer)','execute') as v2,
          has_function_privilege('anon','public.finish_ai_queue_item(uuid,text,text,text,integer,timestamptz)','execute') as fin,
          has_function_privilege('anon','public.assert_claim_function_v2()','execute') as asrt,
          has_function_privilege('service_role','public.claim_ai_queue_items_v2(integer)','execute') as svc,
          has_function_privilege('service_role','public.assert_claim_function_v2()','execute') as helper,
          has_function_privilege('service_role','public.finish_ai_queue_item(uuid,text,text,text,integer,timestamptz)','execute') as finish,
          has_function_privilege('anon','public.claim_ai_queue_items(integer)','execute') as appv2,
          has_function_privilege('anon','public.reset_stuck_ai_queue()','execute') as apprs`,
))[0];
check("new functions are not callable by anon (PUBLIC revoked explicitly, not just the two roles)",
  !priv.v2 && !priv.fin && !priv.asrt, JSON.stringify(priv));
check("Worker can claim and finish but not run destructive fixtures", priv.svc && priv.finish && !priv.helper);
check("legacy queue functions reject anonymous callers", !priv.appv2 && !priv.apprs);
const grants = await q(`
  select signature from unnest(array[
    'public.claim_ai_queue_items(integer)', 'public.reset_stuck_ai_queue()',
    'public.claim_ai_queue_items_v2(integer)',
    'public.finish_ai_queue_item(uuid,text,text,text,integer,timestamptz)'
  ]) as signatures(signature)
  where has_function_privilege('authenticated', signature, 'execute')
     or not has_function_privilege('service_role', signature, 'execute')`);
check("queue RPCs require service access", grants.length === 0, JSON.stringify(grants));

// ── 8. Crash recovery via the app's own function ─────────────────────────
await q(
  `update public.ai_processing_queue set status='processing', started_at = now() - interval '30 minutes'
   where job_id=$1`, [dueId],
);
const recN = (await q("select public.reset_stuck_ai_queue() as n"))[0].n;
const rec = (await q("select status, error from public.ai_processing_queue where job_id=$1", [dueId]))[0];
check(
  "reset_stuck_ai_queue (the app's single definition of 'stuck') recovers the row",
  recN >= 1 && rec.status === "pending",
  JSON.stringify(rec),
);

// ── 9. The dedup constraint our upsert relies on is a real constraint ────
const con = (await q(
  `select contype from pg_constraint where conname='jobs_source_source_id_unique'`,
))[0];
const nulls = (await q(
  `select indexdef from pg_indexes where indexname='jobs_source_source_id_unique'`,
))[0];
check(
  "jobs_source_source_id_unique exists as a TABLE CONSTRAINT with NULLS NOT DISTINCT",
  con?.contype === "u" && /nulls not distinct/i.test(nulls?.indexdef ?? ""),
  `contype=${con?.contype ?? "absent"}`,
);

// Fresh staging only: consume a small daily limit inside the rolled-back transaction.
await q("insert into public.ai_queue_daily_budget(day_utc,reserved,request_limit) values ((now() at time zone 'UTC')::date,0,2) on conflict(day_utc) do update set reserved=0,request_limit=2");
const reserve = "select public.reserve_queue_request(gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),'fixture','fixture','fixture')";
await q(reserve);
await q(reserve);
await q("savepoint exhausted");
let refused = false;
try { await q(reserve); } catch (error) { refused = String(error).includes("Queue daily request limit reached"); }
await q("rollback to exhausted");
check("daily budget refuses an independent third run", refused);
check("anonymous callers cannot reserve spend", !(await q("select has_function_privilege('anon','public.reserve_queue_request(uuid,uuid,uuid,text,text,text)','execute') as allowed"))[0].allowed);

await q("rollback");
await db.end();

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  console.log("FAILURES: " + failed.map((f) => f.name).join(" | "));
  process.exit(1);
}
