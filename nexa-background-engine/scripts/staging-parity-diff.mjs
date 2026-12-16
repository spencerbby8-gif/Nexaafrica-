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
select (select string_agg(indexname, ',' order by indexname) from pg_indexes
         where schemaname='public' and tablename in ('jobs','ai_processing_queue','ingest_runs')) as idx,
       (select string_agg(relname||'#'||conname, ',' order by 1)
          from pg_constraint c join pg_class r on r.oid=c.conrelid
         where c.contype <> 'n'
           and r.relname in ('jobs','ai_processing_queue','ingest_runs')) as cons,
       (select string_agg(proname, ',' order by proname) from pg_proc p
          join pg_namespace n on n.oid=p.pronamespace
         where n.nspname='public'
           and proname in ('claim_ai_queue_items','reset_stuck_ai_queue','requeue_stale_ai','requeue_orphan_ai','archive_ai_verification')) as funcs,
       (select string_agg(tablename||'#'||policyname, ',' order by 1) from pg_policies
         where schemaname='public' and tablename in ('jobs','ai_processing_queue','ingest_runs')) as policies`;

// Captured 2026-12-15 from project ydjnobnddcevbwytdvyw, read-only. NOT NULL rows
// were absent there because production runs PostgreSQL 17.6.
const PROD_FACTS = {
  idx: "ai_processing_queue_job_id_idx,ai_processing_queue_job_id_key,ai_processing_queue_next_retry_idx,ai_processing_queue_pending_priority_idx,ai_processing_queue_pkey,ai_processing_queue_status_idx,ingest_runs_created_at_idx,ingest_runs_ok_idx,ingest_runs_pkey,ingest_runs_ran_at_idx,ingest_runs_source_idx,jobs_active_created_at_idx,jobs_active_posted_at_idx,jobs_category_idx,jobs_company_trgm_idx,jobs_content_hash_idx,jobs_country_idx,jobs_created_at_idx,jobs_duplicate_of_idx,jobs_eligibility_idx,jobs_employment_type_idx,jobs_evidence_state_idx,jobs_expires_at_idx,jobs_first_seen_at_idx,jobs_intelligence_gin_idx,jobs_is_active_idx,jobs_is_flagged_idx,jobs_is_open_to_africa_idx,jobs_is_remote_idx,jobs_last_refreshed_at_idx,jobs_last_seen_at_idx,jobs_materially_changed_idx,jobs_pkey,jobs_posted_at_active_idx,jobs_posted_at_idx,jobs_refresh_count_idx,jobs_salary_currency_idx,jobs_salary_min_idx,jobs_slug_key,jobs_source_source_id_unique,jobs_source_unique,jobs_title_trgm_idx,jobs_trust_confidence_idx,jobs_trust_score_idx,jobs_trust_version_idx",
  cons: "jobs#jobs_pkey,jobs#jobs_slug_key,jobs#jobs_category_fkey,ingest_runs#ingest_runs_pkey,jobs#jobs_source_source_id_unique,jobs#jobs_salary_currency_check,jobs#jobs_salary_period_check,jobs#jobs_employment_type_check,jobs#jobs_eligibility_check,jobs#jobs_trust_score_check,jobs#jobs_trust_confidence_check,jobs#jobs_duplicate_of_fkey,ai_processing_queue#ai_processing_queue_status_check,ai_processing_queue#ai_processing_queue_pkey,ai_processing_queue#ai_processing_queue_job_id_key,ai_processing_queue#ai_processing_queue_job_id_fkey",
  funcs: APP_FUNCS.slice().sort().join(","),
  policies: "jobs#jobs are public",
};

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
for (const key of ["idx", "cons", "funcs", "policies"]) {
  const p = new Set((PROD_FACTS[key] ?? "").split(",").map((x) => x.trim()).filter(Boolean));
  const l = new Set((local[key] ?? "").split(",").map((x) => x.trim()).filter(Boolean));
  const missing = [...p].filter((x) => !l.has(x));
  const extra = [...l].filter((x) => !p.has(x));
  drift += missing.length;
  lines.push(`${key}: production=${p.size} staging=${l.size} | missing_in_staging=${missing.length} | extra_in_staging=${extra.length}`);
  if (missing.length) lines.push(`   missing: ${missing.join(", ")}`);
  if (extra.length) lines.push(`   extra:   ${extra.join(", ")}`);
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
