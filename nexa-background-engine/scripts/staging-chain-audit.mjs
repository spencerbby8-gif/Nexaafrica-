/**
 * Catalog facts for the three tables the ingestion pipeline touches, plus the
 * functions and their grants.
 *
 *   node scripts/staging-chain-audit.mjs local   # read the isolated staging stack
 *   node scripts/staging-chain-audit.mjs prod    # emit the SAME SQL, to be run
 *                                                # read-only through the connector
 *
 * Identical SQL text for both sides, so the comparison is like-for-like and the
 * production side is read-only by construction: pg catalogs and information_schema only.
 */
import { createRequire } from "node:module";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const req = createRequire(join(here, "..", "..", "..", "pgtest", "index.js"));
const { Client } = req("pg");

const TABLES = ["jobs", "ai_processing_queue", "ingest_runs"];
const FUNCS = ["claim_ai_queue_items", "reset_stuck_ai_queue", "claim_ai_queue_items_v2",
  "finish_ai_queue_item", "assert_claim_function_v2", "requeue_stale_ai"];

const STATEMENTS = [
  {
    kind: "column",
    sql: `select table_name as obj, column_name as name,
            data_type as spec,
            (case when is_nullable='NO' then 'NOT NULL' else '' end)
              || coalesce(' default ' || replace(column_default, ',', ' '), '') as extra
          from information_schema.columns
          where table_schema='public' and table_name = any($1)
          order by table_name, ordinal_position`,
    params: [TABLES],
  },
  {
    kind: "constraint",
    sql: `select c.relname as obj, con.conname as name,
            pg_get_constraintdef(con.oid) as spec, '' as extra
          from pg_constraint con join pg_class c on c.oid = con.conrelid
          join pg_namespace n on n.oid = c.relnamespace
          where n.nspname='public' and c.relname = any($1)
          order by 1,2`,
    params: [TABLES],
  },
  {
    kind: "index",
    sql: `select tablename as obj, indexname as name, indexdef as spec, '' as extra
          from pg_indexes where schemaname='public' and tablename = any($1)
          order by 1,2`,
    params: [TABLES],
  },
  {
    kind: "rls",
    sql: `select relname as obj, '' as name,
            case when relrowsecurity then 'rls:on' else 'rls:off' end as spec,
            coalesce(array_to_string(reloptions, ' '), '') as extra
          from pg_class where relname = any($1) order by 1`,
    params: [TABLES],
  },
  {
    kind: "policy",
    sql: `select tablename as obj, policyname as name,
            cmd as spec,
            coalesce(qual, '') as extra   -- pg_policies.qual is deparsed text; present on 17 and 19 alike
          from pg_policies where schemaname='public' and tablename = any($1)
          order by 1,2`,
    params: [TABLES],
  },
  {
    kind: "function",
    sql: `select p.proname as obj, pg_get_function_identity_arguments(p.oid) as name,
            'secdef=' || p.prosecdef::text as spec,
            coalesce(array_to_string(proconfig, ' '), 'search_path=unset') as extra
          from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname='public' and p.proname = any($1) order by 1,2`,
    params: [FUNCS],
  },
  {
    kind: "grant",
    sql: `select p.proname as obj, '' as name,
            coalesce(p.proacl::text, 'DEFAULT(PUBLIC may execute)') as spec, '' as extra
          from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname='public' and p.proname = any($1) order by 1`,
    params: [FUNCS],
  },
];

/** Single-line SQL, same for both sides, so nobody has to retype it. */
function asOneQuery() {
  return STATEMENTS.map(
    (s, i) => `/* ${s.kind} */ select '${s.kind}' as kind, ` +
      s.sql.replace(/^select /, "").replace(/\s+/g, " ").replace(/\bfrom\b/, "from"),
  ).join("\nunion all\n");
}

const mode = process.argv[2] ?? "local";

if (mode === "prod") {
  // One statement the connector can run read-only. Params are inlined here because
  // the remote tool takes a single query string.
  const t = `'${TABLES.join("','")}'`, f = `'${FUNCS.join("','")}'`;
  const one = `
select 'column' as kind, table_name as obj, column_name as name, data_type as spec,
       (case when is_nullable='NO' then 'NOT NULL' else '' end) || coalesce(' default ' || column_default, '') as extra
  from information_schema.columns where table_schema='public' and table_name in (${t})
union all
select 'constraint', c.relname, con.conname, pg_get_constraintdef(con.oid), ''
  from pg_constraint con join pg_class c on c.oid=con.conrelid join pg_namespace n on n.oid=c.relnamespace
 where n.nspname='public' and c.relname in (${t})
union all
select 'index', tablename, indexname, indexdef, '' from pg_indexes
 where schemaname='public' and tablename in (${t})
union all
select 'rls', relname, '', case when relrowsecurity then 'rls:on' else 'rls:off' end, coalesce(array_to_string(reloptions,' '),'')
  from pg_class where relname in (${t})
union all
select 'policy', tablename, policyname, cmd, coalesce(qual,'')
  from pg_policies where schemaname='public' and tablename in (${t})
union all
select 'function', p.proname, pg_get_function_identity_arguments(p.oid), 'secdef=' || p.prosecdef::text,
       coalesce(array_to_string(proconfig,' '), 'search_path=unset')
  from pg_proc p join pg_namespace n on n.oid=p.pronamespace
 where n.nspname='public' and p.proname in (${f})
union all
select 'grant', p.proname, '', coalesce(p.proacl::text,'DEFAULT(PUBLIC may execute)'), ''
  from pg_proc p join pg_namespace n on n.oid=p.pronamespace
 where n.nspname='public' and p.proname in (${f})
order by 1,2,3`;
  console.log(one.replace(/\s+/g, " ").trim());
  process.exit(0);
}

const c = new Client({
  host: "127.0.0.1",
  port: Number(process.env.NEXA_PGPORT || 54331),
  user: "nexa",
  database: "nexa_staging",
});
await c.connect();
const rows = [];
for (const s of STATEMENTS) {
  const r = await c.query(s.sql, s.params);
  for (const row of r.rows) rows.push([s.kind, row.obj, row.name, row.spec, row.extra].join(" | "));
}
console.log(rows.join("\n"));
console.log(`\n${rows.length} catalog facts from the isolated staging stack ` +
  `(jobs=${rows.filter((r) => r.startsWith("column | jobs")).length} cols, ` +
  `queue=${rows.filter((r) => r.startsWith("column | ai_processing_queue")).length} cols, ` +
  `ingest_runs=${rows.filter((r) => r.startsWith("column | ingest_runs")).length} cols)`);
await c.end();
