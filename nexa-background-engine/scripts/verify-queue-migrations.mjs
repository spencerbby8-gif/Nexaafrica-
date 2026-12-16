/**
 * Execute the staging queue migrations against a real PostgreSQL engine.
 *
 * Why this exists: this sandbox has the PostgreSQL 17 *client* only (no
 * initdb/postgres) and no root, so a scratch server cannot be started. PGlite is
 * PostgreSQL 19 compiled to WASM and ships plpgsql, so the migrations can be
 * parsed AND RUN here instead of only grammar-checked. That matters because the
 * bugs this script catches — a `finished_at` column that does not exist, a
 * ROLLBACK inside a function, an INSERT missing NOT NULL columns — are invisible
 * to any parser.
 *
 * Engine caveat, stated rather than hidden: PGlite here is PostgreSQL 19, while
 * the Supabase project reports 17.6 (read live). Every construct these two files
 * use — NULLS NOT DISTINCT (15+), FOR UPDATE OF ... SKIP LOCKED, make_interval,
 * RETURNING with constant output columns, plpgsql SECURITY DEFINER with a pinned
 * search_path — exists in 15+, so the version gap cannot change the verdict for
 * these statements. It is NOT a substitute for running the files on the staging
 * database itself, which is where assert_claim_function_v2() must be re-run.
 *
 * The stand-in schema below is transcribed from the LIVE production database
 * (information_schema + pg_constraint, read 2026-12-15), not from the migration
 * files, so passing here means passing against production's real shape. It is
 * still not a substitute for the staging run: RLS policies, grants and app
 * triggers are not reproduced.
 *
 *   node scripts/verify-queue-migrations.mjs
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { PGlite } from "@electric-sql/pglite";

const here = dirname(fileURLToPath(import.meta.url));
const dir = join(here, "..", "migrations", "staging");

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

const db = await PGlite.create();
await db.exec(`select 1`);

// ── Faithful stand-in schema (live production shape) ─────────────────────────
await db.exec(`
create table public.jobs (
  id uuid primary key default gen_random_uuid(),
  slug text not null, title text not null, company text not null,
  company_logo text, description_md text not null, apply_url text not null,
  category text not null, location text, country text not null,
  salary_range text, employment_type text not null, tags text[] default '{}',
  is_remote boolean default false, is_open_to_africa boolean default true,
  source text, source_id text, created_at timestamptz not null default now(),
  expires_at timestamptz, is_active boolean not null default true,
  posted_at timestamptz, eligibility text, salary_min numeric, salary_max numeric,
  salary_currency text, salary_period text, intelligence jsonb not null default '{}'::jsonb,
  trust_score numeric, trust_confidence text, trust_signals jsonb not null default '{}'::jsonb,
  trust_version integer not null default 0, is_flagged boolean not null default false,
  flagged_reason text, duplicate_of uuid, first_seen_at timestamptz, last_seen_at timestamptz,
  refresh_count integer not null default 1, last_refreshed_at timestamptz,
  evidence_state text, content_hash text, materially_changed_at timestamptz
);
create unique index jobs_source_unique on public.jobs (source, source_id)
  where source is not null and source_id is not null;
create unique index jobs_source_source_id_unique on public.jobs (source, source_id)
  nulls not distinct;

create table public.ai_processing_queue (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references public.jobs(id) on delete cascade,
  status text not null default 'pending'
    check (status in ('pending','processing','completed','failed','skipped')),
  attempts integer not null default 0, max_attempts integer not null default 4,
  error text, priority integer not null default 100,
  created_at timestamptz not null default now(), started_at timestamptz,
  completed_at timestamptz, next_retry_at timestamptz, outcome text,
  last_attempt_at timestamptz
);
create table public.ingest_runs (
  id uuid primary key, source text not null, ok boolean not null,
  fetched integer not null default 0, inserted integer not null default 0,
  skipped integer not null default 0, rejected integer not null default 0,
  error text, ran_at timestamptz not null default now(),
  created_at timestamptz default now()
);
create role anon; create role authenticated; create role service_role;
`);
check("stand-in schema created from live production shape", true);

// ── Apply the two migration files ───────────────────────────────────────────
for (const f of ["20261214_bootstrap_drift_fix.sql", "20261215_cf_queue_claim.sql"]) {
  const sql = readFileSync(join(dir, f), "utf8");
  try {
    await db.exec(sql);
    check(`apply ${f}`, true);
  } catch (e) {
    check(`apply ${f}`, false, String(e.message ?? e).slice(0, 300));
    throw e;
  }
}

// ── 1. The self-test shipped inside the migration must report PASS ──────────
const selfTest = await db.query("select public.assert_claim_function_v2() as r");
const st = selfTest.rows[0].r;
check("assert_claim_function_v2() executes and reports PASS", st.startsWith("PASS"), st);

// ── 2. Backoff is actually honoured end-to-end ──────────────────────────────
async function seed(tag, offsetSeconds) {
  // offsetSeconds: null = leave next_retry_at unset, negative = due now, positive = parked.
  const j = await db.query(
    `insert into public.jobs (slug,title,company,description_md,apply_url,category,country,
                              employment_type,source,source_id)
     values ($1,'t','c','d','https://x.invalid','cat','NG','full-time','__t', $2)
     returning id`,
    [tag, tag],
  );
  await db.query(
    `insert into public.ai_processing_queue (job_id,status,priority,next_retry_at)
     values ($1,'pending',100,
             case when $2::int is null then null
                  else now() + make_interval(secs => $2::int) end)`,
    [j.rows[0].id, offsetSeconds],
  );
  return j.rows[0].id;
}
const parked = await seed("parked", 3600);
const due = await seed("due", -3600);
const free = await seed("free", null);

const c1 = await db.query("select job_id from public.claim_ai_queue_items_v2(10)");
const ids1 = c1.rows.map((r) => r.job_id);
check(
  "v2 skips a row parked by next_retry_at",
  !ids1.includes(parked) && ids1.includes(due) && ids1.includes(free),
  `claimed ${ids1.length}/3`,
);

// ── 3. The app's existing function does NOT skip it: the difference is real ──
await db.query("update public.ai_processing_queue set status='pending' where job_id=$1", [parked]);
const c2 = await db.query("select job_id from public.claim_ai_queue_items(10)");
check(
  "app's claim_ai_queue_items ignores next_retry_at (why v2 is needed)",
  c2.rows.map((r) => r.job_id).includes(parked),
);

// ── 4. finish_ai_queue_item contract + ownership guard ──────────────────────
const f1 = await db.query(
  `select * from public.finish_ai_queue_item($1,'completed','processed',null,null)`, [due],
);
check(
  "finish returns {claimed:true,new_status:'completed'} as the TS caller expects",
  f1.rows[0]?.claimed === true && f1.rows[0]?.new_status === "completed",
  JSON.stringify(f1.rows[0]),
);
const f2 = await db.query(
  `select * from public.finish_ai_queue_item($1,'failed',null,'boom',600)`, [due],
);
check(
  "finish refuses to rewrite a row this Worker no longer owns (not processing)",
  f2.rows[0]?.claimed === false && f2.rows[0]?.new_status === null,
  JSON.stringify(f2.rows[0]),
);

// failure with backoff must park the row, and v2 must then skip it
const parkedJob = await db.query(
  `select * from public.finish_ai_queue_item($1,'failed',null,'transient',600)`, [free],
);
const qrow = await db.query(
  "select status, next_retry_at, error, last_attempt_at, completed_at from public.ai_processing_queue where job_id=$1",
  [free],
);
check(
  "failure with retry delay parks the row (next_retry_at set, error kept, no completed_at)",
  parkedJob.rows[0]?.claimed === true &&
    qrow.rows[0].next_retry_at !== null &&
    qrow.rows[0].error === "transient" &&
    qrow.rows[0].completed_at === null &&
    qrow.rows[0].last_attempt_at !== null,
  JSON.stringify(qrow.rows[0]),
);
const c3 = await db.query("select job_id from public.claim_ai_queue_items_v2(10)");
check("a row just parked by a failure cannot be re-claimed by v2", !c3.rows.map(r=>r.job_id).includes(free));

// ── 5. Attempt ceiling stops the retry loop ─────────────────────────────────
await db.query(
  `update public.ai_processing_queue set status='processing', attempts=max_attempts, next_retry_at=null
   where job_id=$1`, [free],
);
await db.query(`select * from public.finish_ai_queue_item($1,'failed',null,'final',600)`, [free]);
const q2 = await db.query("select status, next_retry_at from public.ai_processing_queue where job_id=$1", [free]);
check(
  "at the attempt ceiling a failure is recorded WITHOUT re-parking (job stops cycling)",
  q2.rows[0].status === "failed" && q2.rows[0].next_retry_at === null,
  JSON.stringify(q2.rows[0]),
);

// ── 6. Batch clamp ──────────────────────────────────────────────────────────
for (let i = 0; i < 60; i++) await seed(`bulk${i}`, null);
const big = await db.query("select count(*)::int as n from public.claim_ai_queue_items_v2(500)");
check("batch_size=500 is clamped to 50 server-side", big.rows[0].n === 50, `claimed ${big.rows[0].n}`);

// ── 7. Invalid status must be rejected, not silently accepted ───────────────
let rej = false;
try { await db.query(`select * from public.finish_ai_queue_item($1,'bogus',null,null,null)`, [parked]); }
catch (e) { rej = /invalid status/.test(String(e.message ?? e)); }
check("finish rejects a status outside completed|failed|skipped", rej);

// ── 8. Grants: anon must not be able to call the claim path ─────────────────
await db.exec("revoke all on schema public from anon");
const g = await db.query(
  `select has_function_privilege('anon', 'public.claim_ai_queue_items_v2(integer)', 'execute') as can`,
);
check("claim_ai_queue_items_v2 is not executable by anon (PUBLIC revoked too)", g.rows[0].can === false);
const gfinish = await db.query(
  `select has_function_privilege('anon', 'public.finish_ai_queue_item(uuid,text,text,text,integer)', 'execute') as can`,
);
check("finish_ai_queue_item is not executable by anon", gfinish.rows[0].can === false);
const gas = await db.query(
  `select has_function_privilege('anon', 'public.assert_claim_function_v2()', 'execute') as can`,
);
check("SECURITY DEFINER self-test is not executable by anon", gas.rows[0].can === false);
// Faithfulness: the bootstrap must REPRODUCE production's exposure, not improve it.
const gapp = await db.query(
  `select has_function_privilege('anon', 'public.claim_ai_queue_items(integer)', 'execute') as can,
          has_function_privilege('anon', 'public.reset_stuck_ai_queue()', 'execute') as can2`,
);
check(
  "bootstrap mirrors production ACL: app functions stay anon-callable as they are live",
  gapp.rows[0].can === true && gapp.rows[0].can2 === true,
  JSON.stringify(gapp.rows[0]),
);
const g2 = await db.query(
  `select has_function_privilege('service_role', 'public.claim_ai_queue_items_v2(integer)', 'execute') as can`,
);
check("claim_ai_queue_items_v2 is executable by service_role", g2.rows[0].can === true);

// ── 9. Crash recovery: the app's single definition of 'stuck' still works ───
await db.query(
  `update public.ai_processing_queue set status='processing', started_at = now() - interval '30 minutes'
   where job_id=$1`, [due],
);
const rec = await db.query("select public.reset_stuck_ai_queue() as n");
const recRow = await db.query("select status, error from public.ai_processing_queue where job_id=$1", [due]);
check(
  "reset_stuck_ai_queue (the app's function, reproduced by the bootstrap) recovers the stuck row",
  rec.rows[0].n >= 1 && recRow.rows[0].status === "pending",
  JSON.stringify(recRow.rows[0]),
);

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  console.log("FAILURES:");
  for (const f of failed) console.log("  -", f.name, f.detail);
  process.exit(1);
}
await db.close();
