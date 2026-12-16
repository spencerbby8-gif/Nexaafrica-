/**
 * Schema-parity diff: rebuilt staging vs production catalog facts, for the three
 * tables the ingestion pipeline touches.
 *
 *   node scripts/staging-parity-diff.mjs local     # read the stack, compare to the
 *                                                 # production facts recorded below
 *   node scripts/staging-parity-diff.mjs prod     # print the SQL to run on production
 *
 * The production side is recorded as a constant because it was captured through
 * the Supabase connector with a READ-ONLY query on 2026-12-15; this script never
 * connects to production. Re-capture it by running the printed SQL in the
 * dashboard and pasting it back into PROD_FACTS.
 *
 * Engine note: PostgreSQL 18+ records NOT NULL columns as named pg_constraint
 * rows; production's 17.6 does not. contype='n' is therefore excluded, otherwise
 * a rebuild on a newer engine reports ~39 phantom differences.
 */
import { createRequire } from "node:module";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const { Client } = createRequire(join(here, "..", "..", "..", "pgtest", "index.js"))("pg");

const APP_FUNCS = ["claim_ai_queue_items", "reset_stuck_ai_queue", "requeue_stale_ai",
  "requeue_orphan_ai", "archive_ai_verification"];

const SQL = `
select (select string_agg(indexname, chr(9) order by indexname) from pg_indexes
         where schemaname='public' and tablename in ('jobs','ai_processing_queue','ingest_runs')) as idx,
       -- the FULL definition, not just the name: jobs_employment_type_check exists in
       -- both databases, and only the definition shows production allows 8 underscored
       -- values ('full-time' is rejected). Name-only comparison would have called a
       -- differently-valued check "parity".
       (select string_agg(relname||'#'||conname||'#'||pg_get_constraintdef(c.oid), chr(9) order by 1)
          from pg_constraint c join pg_class r on r.oid=c.conrelid
         where c.contype <> 'n'
           and r.relname in ('jobs','ai_processing_queue','ingest_runs')) as cons,
       (select string_agg(proname, chr(9) order by proname) from pg_proc p
          join pg_namespace n on n.oid=p.pronamespace
         where n.nspname='public'
           and proname in ('claim_ai_queue_items','reset_stuck_ai_queue','requeue_stale_ai','requeue_orphan_ai','archive_ai_verification')) as funcs,
       (select string_agg(tablename||'#'||policyname||'#'||coalesce(cmd,'')||'#'||coalesce(qual,''), chr(9) order by 1) from pg_policies
         where schemaname='public' and tablename in ('jobs','ai_processing_queue','ingest_runs')) as policies`;

// Captured 2026-12-15 from project ydjnobnddcevbwytdvyw, read-only. NOT NULL rows
// were absent there because production runs PostgreSQL 17.6.
const PROD_FACTS = {
  // Captured READ-ONLY from ydjnobnddcevbwytdvyw on 2026-12-16 via the Supabase
  // connector. 45 indexes on jobs / ai_processing_queue / ingest_runs.
  idx: ['ai_processing_queue_job_id_idx', 'ai_processing_queue_job_id_key', 'ai_processing_queue_next_retry_idx', 'ai_processing_queue_pending_priority_idx', 'ai_processing_queue_pkey', 'ai_processing_queue_status_idx', 'ingest_runs_created_at_idx', 'ingest_runs_ok_idx', 'ingest_runs_pkey', 'ingest_runs_ran_at_idx', 'ingest_runs_source_idx', 'jobs_active_created_at_idx', 'jobs_active_posted_at_idx', 'jobs_category_idx', 'jobs_company_trgm_idx', 'jobs_content_hash_idx', 'jobs_country_idx', 'jobs_created_at_idx', 'jobs_duplicate_of_idx', 'jobs_eligibility_idx', 'jobs_employment_type_idx', 'jobs_evidence_state_idx', 'jobs_expires_at_idx', 'jobs_first_seen_at_idx', 'jobs_intelligence_gin_idx', 'jobs_is_active_idx', 'jobs_is_flagged_idx', 'jobs_is_open_to_africa_idx', 'jobs_is_remote_idx', 'jobs_last_refreshed_at_idx', 'jobs_last_seen_at_idx', 'jobs_materially_changed_idx', 'jobs_pkey', 'jobs_posted_at_active_idx', 'jobs_posted_at_idx', 'jobs_refresh_count_idx', 'jobs_salary_currency_idx', 'jobs_salary_min_idx', 'jobs_slug_key', 'jobs_source_source_id_unique', 'jobs_source_unique', 'jobs_title_trgm_idx', 'jobs_trust_confidence_idx', 'jobs_trust_score_idx', 'jobs_trust_version_idx'],
  // 16 non-NOT-NULL constraints WITH their definitions. Definition text matters:
  // jobs_employment_type_check exists in both, and only the definition reveals that
  // production allows the 8 underscored values (full_time, part_time, contract,
  // freelance, consultant, temporary, internship, unknown) and rejects 'full-time'.
  cons: [
    "ai_processing_queue#ai_processing_queue_job_id_fkey#FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE",
    "ai_processing_queue#ai_processing_queue_job_id_key#UNIQUE (job_id)",
    "ai_processing_queue#ai_processing_queue_pkey#PRIMARY KEY (id)",
    "ai_processing_queue#ai_processing_queue_status_check#CHECK ((status = ANY (ARRAY['pending'::text, 'processing'::text, 'completed'::text, 'failed'::text, 'skipped'::text])))",
    "ingest_runs#ingest_runs_pkey#PRIMARY KEY (id)",
    "jobs#jobs_category_fkey#FOREIGN KEY (category) REFERENCES categories(slug) ON UPDATE CASCADE",
    "jobs#jobs_duplicate_of_fkey#FOREIGN KEY (duplicate_of) REFERENCES jobs(id) ON DELETE SET NULL",
    "jobs#jobs_eligibility_check#CHECK ((eligibility = ANY (ARRAY['explicit'::text, 'likely'::text, 'restricted'::text, 'unknown'::text])))",
    "jobs#jobs_employment_type_check#CHECK ((employment_type = ANY (ARRAY['full_time'::text, 'part_time'::text, 'contract'::text, 'freelance'::text, 'consultant'::text, 'temporary'::text, 'internship'::text, 'unknown'::text])))",
    "jobs#jobs_pkey#PRIMARY KEY (id)",
    "jobs#jobs_salary_currency_check#CHECK (((salary_currency IS NULL) OR (salary_currency = ANY (ARRAY['USD'::text, 'EUR'::text, 'GBP'::text, 'CAD'::text, 'AUD'::text]))))",
    "jobs#jobs_salary_period_check#CHECK (((salary_period IS NULL) OR (salary_period = ANY (ARRAY['year'::text, 'month'::text, 'week'::text, 'day'::text, 'hour'::text]))))",
    "jobs#jobs_slug_key#UNIQUE (slug)",
    "jobs#jobs_source_source_id_unique#UNIQUE NULLS NOT DISTINCT (source, source_id)",
    "jobs#jobs_trust_confidence_check#CHECK ((trust_confidence = ANY (ARRAY['high'::text, 'medium'::text, 'low'::text, 'unknown'::text])))",
    "jobs#jobs_trust_score_check#CHECK (((trust_score >= 0) AND (trust_score <= 100)))",
  ],
  // The 5 application functions on these tables (read-only capture 2026-12-16).
  funcs: ['claim_ai_queue_items', 'requeue_orphan_ai', 'requeue_stale_ai', 'reset_stuck_ai_queue', 'archive_ai_verification'],
  // One policy, and its predicate: qual is literally `true` on the jobs table, so RLS
  // does not restrict SELECT for the anon role. Any rebuild that "improves" this would
  // make staging stricter than production and hide app-side visibility bugs.
  policies: ["jobs#jobs are public#SELECT#true"],
};

import { norm, canon } from "./parity-normalise.mjs";

const mode = process.argv[2] ?? "local";
if (mode === "prod") {
  console.log(SQL.replace(/\s+/g, " ").trim());
  process.exit(0);
}

const c = new Client({
  host: "127.0.0.1", port: Number(process.env.NEXA_PGPORT || 54331),
  user: "nexa", database: "nexa_staging",
});
await c.connect();
const local = (await c.query(SQL)).rows[0];
let drift = 0;
const lines = [];
let orderNormalised = 0;
for (const key of ["idx", "cons", "funcs", "policies"]) {
  const toList = (v) => (Array.isArray(v) ? v : String(v ?? "").split("\t"));
  const rawP = toList(PROD_FACTS[key]).map(norm).filter(Boolean);
  const rawL = toList(local[key]).map(norm).filter(Boolean);
  const p = new Set(rawP.map(canon));
  const l = new Set(rawL.map(canon));
  const missing = [...p].filter((x) => !l.has(x));
  const extra = [...l].filter((x) => !p.has(x));
  // an object that only matched because ARRAY order was sorted is still reported
  orderNormalised += [...rawP].filter((x) => !rawL.includes(x) && p.has(canon(x))).length;
  drift += missing.length;
  lines.push(`${key}: production=${p.size} staging=${l.size} | missing_in_staging=${missing.length} | extra_in_staging=${extra.length}`);
  if (missing.length) lines.push(`   missing: ${missing.join(", ")}`);
  if (extra.length) lines.push(`   extra:   ${extra.join(", ")}`);
}
if (orderNormalised > 0) {
  console.log(`\nnote: ${orderNormalised} constraint definition(s) differ from production ONLY in`);
  console.log("      ARRAY element order (semantically irrelevant for '= ANY (ARRAY[...])').");
  console.log("      Normalised by canon(); the differing text is printed when it causes drift.");
}
console.log(lines.join("\n"));
console.log(drift === 0
  ? "\nPARITY: the rebuilt stack reproduces every production index, constraint, app function and policy for jobs / ai_processing_queue / ingest_runs"
  : `\nDRIFT: ${drift} production object(s) still missing from the rebuilt stack`);
console.log("\nScope: 3 tables the Worker touches. extra_in_staging entries are expected for");
console.log("columns the app's chain adds and production has since dropped; they are reported,");
console.log("not fixed, because a bootstrap must not rewrite the app's schema decisions.");
await c.end();
process.exit(drift === 0 ? 0 : 1);
