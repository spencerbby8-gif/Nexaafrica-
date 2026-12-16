/**
 * Does the repaired chain reproduce the objects that the four cascading failures used to
 * destroy? Prints a catalog snapshot of the AI-orchestration objects (columns, indexes,
 * constraints, views, RLS) from the rebuilt stack. Run with:
 *
 *   node scripts/check-orch-objects.mjs local
 *   node scripts/check-orch-objects.mjs prod     # prints SQL for the read-only connector
 */
import { createRequire } from "node:module";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const { Client } = createRequire(join(here, "..", "..", "..", "pgtest", "index.js"))("pg");

const OBJS = ["ai_provider_log", "ai_orch_health", "ai_benchmark_results",
  "ai_provider_analytics", "ai_quality_daily", "ai_provider_task_quality", "ai_benchmark_trends"];

const SQL = `
select chr(9)||string_agg(kind||' '||obj, chr(9) order by kind, obj) as listing
from (
  select case relkind when 'r' then 'table' when 'v' then 'view' when 'm' then 'matview'
                      else relkind::text end as kind, relname as obj
    from pg_class c join pg_namespace n on n.oid=c.relnamespace
   where n.nspname='public' and relname = any(array[${OBJS.map((o) => `'${o}'`).join(",")}])
) x`;

const DETAIL = `
select chr(9)||string_agg(rec, chr(9) order by rec) as listing from (
  select 'cols '||table_name||'='||count(*)::text as rec
    from information_schema.columns
   where table_schema='public' and table_name = any(array[${OBJS.map((o) => `'${o}'`).join(",")}])
   group by table_name
  union all
  select 'idx '||tablename||'.'||indexname from pg_indexes
   where schemaname='public' and tablename = any(array[${OBJS.map((o) => `'${o}'`).join(",")}])
  union all
  select 'rls '||relname||'='||(case when relrowsecurity then 'on' else 'off' end)
    from pg_class c join pg_namespace n on n.oid=c.relnamespace
   where n.nspname='public' and relkind='r'
     and relname = any(array[${OBJS.map((o) => `'${o}'`).join(",")}])
) y`;

const mode = process.argv[2] ?? "local";
if (mode === "prod") {
  console.log(SQL.replace(/\s+/g, " ").trim());
  console.log("\n----\n");
  console.log(DETAIL.replace(/\s+/g, " ").trim());
  process.exit(0);
}

const c = new Client({
  host: "127.0.0.1", port: Number(process.env.NEXA_PGPORT || 54331),
  user: "nexa", database: "nexa_staging",
});
await c.connect();
const list = (await c.query(SQL)).rows[0].listing?.split("\t").filter(Boolean) ?? [];
const detail = (await c.query(DETAIL)).rows[0].listing?.split("\t").filter(Boolean) ?? [];
await c.end();

console.log("objects present in the rebuilt stack:");
for (const l of list) console.log("  " + l);
const missing = OBJS.filter((o) => !list.some((l) => l.endsWith(" " + o)));
console.log(missing.length ? "MISSING: " + missing.join(", ") : "all 7 present");
console.log("\ndetail:");
for (const d of detail.sort()) console.log("  " + d);
process.exit(missing.length ? 1 : 0);
