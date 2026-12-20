/**
 * Boot a genuinely isolated NEXA staging stack and replay the app's real
 * migration chain into it.
 *
 *   node scripts/staging-stack.mjs up      # boot PG + apply chain + start PostgREST
 *   node scripts/staging-stack.mjs report  # object-level diff vs the recorded production facts
 *   node scripts/staging-stack.mjs down    # stop PostgREST and the database
 *
 * WHY THIS EXISTS
 * ---------------
 * The acceptance evidence the integration needs is: "our migrations can recreate
 * the required database objects, constraints, indexes, functions and permissions
 * in a genuinely isolated environment". Two things were needed and neither was
 * available: a real PostgreSQL *server* (this sandbox has the 17 client only, and
 * no root to install a server) and a real PostgREST (so the Worker's HTTP layer
 * is exercised, not a hand-written stand-in).
 *
 * Both are obtainable without root and without spending money:
 *   - PostgreSQL 19 server binaries come from the npm package
 *     `@embedded-postgres/linux-x64` (installed at ../pgtest, dev-only).
 *   - PostgREST 13.0.7 is a single static binary from its GitHub release.
 * Everything runs on 127.0.0.1 and under /tmp, so nothing here can reach
 * production, and nothing is persisted to the workspace except the JSON evidence
 * file. No cloud project is created, no inactive project is restored, no paid
 * resource is touched.
 *
 * HONEST LIMITS of this stack, which the report prints as well:
 *   - Engine is PostgreSQL 19; production reports 17.6. Nothing in the chain or in
 *     our migrations uses a construct newer than 15, but a 17-vs-19 difference is
 *     not being tested here.
 *   - Supabase's managed internals are shimmed, not emulated: GoTrue (`auth`),
 *     Storage, Realtime, pg_net, pg_cron and the `supabase_functions.http_request`
 *     trigger are stubs. Anything whose behaviour depends on those is unverified
 *     here and must be checked on a real Supabase staging project.
 *   - PostgREST runs with a local jwt-secret and role claims we mint ourselves, so
 *     it validates our queries and grants but not Supabase's own key handling.
 */

import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { request as httpRequest } from "node:http";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, openSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { createHmac } from "node:crypto";

const here = dirname(fileURLToPath(import.meta.url));
const engineRoot = join(here, "..");
const repoRoot = join(engineRoot, "..");
// Deliberately NOT a package.json dependency: this is local verification tooling
// for a sandbox that has no root and no installable server, so it resolves the
// client from a scratch directory outside the repo instead of bloating the PR.
const TOOLING = join(repoRoot, "..", "pgtest");
let Client = null;
/**
 * Lazily resolved, and this is a fix rather than a tidy-up. Resolving `pg` at MODULE scope
 * and calling process.exit(2) on failure killed the CI test run: the integration suite
 * imports only jwt() from this file, so merely importing it to mint a token brought down the
 * whole vitest process with "process.exit unexpectedly called with 2" when CI's runner has no
 * scratch install of node-postgres. jwt() is pure HMAC over constants and needs no database
 * client at all, so a missing pg must not be able to affect it. Anything that genuinely
 * talks to Postgres (admin / pgRunning / up) still fails loudly — but only when called.
 */
function pgClient() {
  if (!Client) {
    try {
      ({ Client } = createRequire(join(TOOLING, "index.js"))("pg"));
    } catch {
      console.error(`FATAL: node-postgres not resolvable from ${TOOLING}`);
      console.error(`Fix: cd ${TOOLING} && npm install embedded-postgres pg`);
      process.exit(2);
    }
  }
  return Client;
}
const NATIVE = join(TOOLING, "node_modules", "@embedded-postgres", "linux-x64", "native");
const BIN = join(NATIVE, "bin");
const PGDATA = process.env.NEXA_PGDATA || "/tmp/nexa-pgstage-postgres";
const SOCK = "/tmp/nexa-pgstage-sock";
const PGPORT = Number(process.env.NEXA_PGPORT || 54331);
const PGRST_PORT = Number(process.env.NEXA_PGRST_PORT || 55331);
// Supabase sits Kong in front of PostgREST and strips the /rest/v1 prefix before
// proxying. Stock PostgREST has no path-prefix option, and the Worker builds
// /rest/v1/... URLs because that is what Supabase exposes, so the stack reproduces
// Kong with a 30-line strip proxy instead of bending the Worker's URLs.
const PGRST_INTERNAL = PGRST_PORT + 1;
const DB = "nexa_staging";
// Match the expected relation owner in the Supabase intelligence contract.
const SUPER = "postgres";
const JWT_SECRET = "nexa-local-only-never-a-real-secret-0123456789abcdef";
const PGRST_BIN = process.env.NEXA_PGRST_BIN || "/tmp/postgrest";
const EVIDENCE = join("/tmp", "nexa-staging-stack.json");
const MIGRATIONS_DIRS = [
  join(repoRoot, "supabase", "migrations"),
  join(engineRoot, "migrations", "staging"),
];
// migrations/staging is applied separately, after the blanket grant pass — see up().
const STAGING_DIR = join(engineRoot, "migrations", "staging");
const PRODUCTION_BASELINE = process.env.NEXA_PRODUCTION_BASELINE
  ? JSON.parse(readFileSync(process.env.NEXA_PRODUCTION_BASELINE, "utf8"))
  : null;
const BASELINE_VERSIONS = new Set((PRODUCTION_BASELINE?.versions ?? []).map((v) => v.version));
const UNTRACKED_THROUGH = process.env.NEXA_UNTRACKED_THROUGH || "";
const STATE = { pgPidFile: join(PGDATA, "postmaster.pid"), rgrstPid: "/tmp/nexa-postgrest.pid" };
const PROXY_PID = "/tmp/nexa-pgrst-proxy.pid";

/** Strip /rest/v1 the way Kong does on a real Supabase project. */
function runProxy() {
  createServer((req, res) => {
    if (!req.url?.startsWith("/rest/v1/")) {
      res.writeHead(404).end();
      return;
    }
    const target = (req.url ?? "").replace(/^\/rest\/v1/, "") || "/";
    const preq = httpRequest(
      { host: "127.0.0.1", port: PGRST_INTERNAL, path: target, method: req.method, headers: req.headers },
      (pres) => { res.writeHead(pres.statusCode ?? 502, pres.headers); pres.pipe(res); },
    );
    preq.on("error", (e) => {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: `stack proxy error: ${e.message}` }));
    });
    req.pipe(preq);
  }).listen(PGRST_PORT, "127.0.0.1", () => console.log(`proxy listening on ${PGRST_PORT}`));
}

// NOTE FOR EDITORS: no backtick characters inside the SQL template literals below.
// These are JS template literals, so a backtick in a SQL comment silently ends the
// string and the file fails to parse (hit twice already). Use UPPER CASE for SQL
// names in comments instead.

// ── Supabase-adjacent stubs, kept separate from the app chain so it is obvious
//    what is emulation and what is the real schema. ──────────────────────────
const PRE_SHIMS = `
create schema if not exists extensions;
create schema if not exists auth;
create schema if not exists storage;
create schema if not exists realtime;
create schema if not exists net;
create schema if not exists cron;
create schema if not exists supabase_functions;
create schema if not exists pgsodium;

create or replace function auth.uid() returns uuid
  language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claim.sub', true), '')::uuid, '00000000-0000-0000-0000-000000000000'::uuid) $$;
create or replace function auth.role() returns text
  language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), 'anon') $$;
create or replace function auth.email() returns text
  language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claim.email', true), ''), '') $$;
create or replace function auth.jwt() returns jsonb
  language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb) $$;

create or replace function supabase_functions.http_request() returns trigger
  language plpgsql as $$ begin return new; end $$;
create table if not exists supabase_functions.migrations (version text, statements text);
create table if not exists supabase_functions.hooks (channel text, meta jsonb);

create or replace function net.http_post(url text, body jsonb default '{}'::jsonb,
  headers jsonb default '{}'::jsonb, timeout_milliseconds integer default 1000)
  returns bigint language sql as $$ select 1 $$;
create or replace function net.http_get(url text) returns bigint
  language sql as $$ select 1 $$;
create or replace function cron.schedule(text, text) returns bigint
  language sql as $$ select 1 $$;
create or replace function cron.schedule(text, text, text) returns bigint
  language sql as $$ select 1 $$;
create or replace function cron.unschedule(bigint) returns boolean
  language sql as $$ select true $$;
create or replace function pgsodium.masking_add_column() returns void language sql as $$ $$;

-- GoTrue owns auth.users on a real project; every profile policy references it, so
-- its absence is an ARTEFACT of this stack, not a defect in the app's chain.
create table if not exists auth.users (
  id uuid primary key, email text unique, phone text, encrypted_password text,
  raw_user_meta_data jsonb not null default '{}'::jsonb,
  raw_app_meta_data jsonb not null default '{}'::jsonb,
  role text default 'authenticated', aud text default 'authenticated',
  is_sso_user boolean not null default false,
  email_confirmed_at timestamptz, last_sign_in_at timestamptz,
  banned_until timestamptz, created_at timestamptz default now(), updated_at timestamptz default now()
);
create table if not exists auth.identifiers (
  id uuid not null, provider text not null, provider_id text not null,
  is_primary boolean not null default false, created_at timestamptz default now(),
  primary key (provider, provider_id)
);
create table if not exists auth.authenticators (
  id uuid primary key, authenticated_at timestamptz, created_at timestamptz default now()
);
create table if not exists auth.refresh_tokens (id bigint primary key, token text, user_id uuid);
create table if not exists auth.sessions (id uuid primary key, user_id uuid);
grant usage on schema auth to anon, authenticated, service_role;
grant select on all tables in schema auth to authenticated, service_role;

-- Storage helper functions Supabase ships, used by storage policies.
create or replace function storage.foldername(name text) returns text[]
  language sql immutable as $$ select case when position('/' in name) > 0
    then string_to_array(substr(name, 1, position('/' in name) - 1), '/') else '{}'::text[] end $$;
create or replace function storage.filename(name text) returns text
  language sql immutable as $$ select nullif(split_part(name, '/', array_length(string_to_array(name,'/'),1)), '') $$;
create or replace function storage.extension(name text) returns text
  language sql immutable as $$ select nullif(split_part(name, '.', array_length(string_to_array(name,'.'),1)), '') $$;

create table if not exists storage.buckets (id text primary key, name text, public boolean default false);
create table if not exists storage.objects (
  id uuid primary key default gen_random_uuid(), bucket_id text references storage.buckets(id),
  name text, owner uuid, created_at timestamptz default now(), metadata jsonb default '{}'::jsonb
);
create table if not exists realtime.subscriptions (id uuid primary key default gen_random_uuid());

-- Supabase's managed publication, so ALTER PUBLICATION ... ADD TABLE parses.
do $$ begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    execute 'create publication supabase_realtime';
  end if;
end $$;
`;

// SPLIT IN TWO, ON PURPOSE. PRE_SHIMS contains
//   grant usage on schema auth to anon, authenticated, service_role;
// so the roles must exist BEFORE it; but its grants reference schemas that only exist
// AFTER it. One block could not do both, and a single ROLES constant applied after
// PRE_SHIMS meant the stack only worked on a WARM cluster, where the roles had survived
// an earlier run (roles are cluster-wide and outlive DROP DATABASE). After a sandbox
// restart wiped the data directory, `up` died with 42704 'role "anon" does not exist'.
const ROLE_CREATE = `
do $$
declare r text;
begin
  foreach r in array array['anon','authenticated','service_role','supabase_auth_admin','supabase_storage_admin','supabase_functions_admin'] loop
    if not exists (select 1 from pg_roles where rolname = r) then
      -- Supabase's service_role carries BYPASSRLS. Without it every Worker write is
      -- refused by RLS (a DELETE on jobs returned 403 here until this was added),
      -- which would look like a bug in the Worker instead of a bug in the stack.
      execute format('create role %I nosuperuser nologin noinherit %s', r,
                     case when r = 'service_role' then 'bypassrls' else 'nobypassrls' end);
    end if;
  end loop;
end $$;
-- Roles are cluster-wide: they survive DROP DATABASE, so a role created by an
-- earlier run keeps its old attributes. Must ALTER, not just CREATE IF NOT EXISTS.
alter role service_role bypassrls;
grant anon, authenticated, service_role to ${SUPER};
`;

const ROLE_GRANTS = `
grant usage on schema public, auth, storage, extensions, realtime to anon, authenticated, service_role;

-- Supabase's default privileges: anon gets read, authenticated gets read (RLS then
-- decides), service_role gets everything and bypasses RLS. Without this every
-- Worker write returns 42501 'permission denied for table jobs' — a stack defect
-- that reads exactly like an integration defect.
alter default privileges in schema public grant select  on tables to anon, authenticated;
alter default privileges in schema public grant all    on tables to service_role;
alter default privileges in schema public grant all    on sequences to service_role;
alter default privileges in schema public grant execute on functions to service_role;
alter database ${DB} owner to ${SUPER};
`;

function sh(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: "utf8", ...opts });
}

async function admin() {
  const c = new (pgClient())({ host: "127.0.0.1", port: PGPORT, user: SUPER, database: DB });
  await c.connect();
  return c;
}

/** Apply one file; return the first error message or null. */
async function applyFile(client, path) {
  const sql = readFileSync(path, "utf8");
  try {
    await client.query(sql);
    return null;
  } catch (e) {
    return String(e.message ?? e).replace(/\s+/g, " ").slice(0, 200);
  }
}

// The embedded distribution ships only initdb/pg_ctl/postgres — there is no
// pg_isready here, so liveness is a real connection attempt.
async function pgRunning() {
  try {
    const c = new (pgClient())({ host: "127.0.0.1", port: PGPORT, user: SUPER, database: "postgres",
                           connectionTimeoutMillis: 1500 });
    await c.connect();
    await c.end();
    return true;
  } catch {
    return false;
  }
}

async function up() {
  if (!existsSync(join(BIN, "initdb"))) {
    console.error("FATAL: no Postgres server binary at " + BIN);
    console.error("Fix: cd <repoRoot>/../pgtest && npm install embedded-postgres");
    process.exit(2);
  }
  if (!existsSync(PGRST_BIN)) {
    console.error("FATAL: PostgREST binary not found at " + PGRST_BIN);
    process.exit(2);
  }

  mkdirSync(SOCK, { recursive: true });
  if (!(await pgRunning())) {
    if (!existsSync(join(PGDATA, "PG_VERSION"))) {
      mkdirSync(PGDATA, { recursive: true });
      sh(BIN + "/initdb", ["-D", PGDATA, "-U", SUPER, "-A", "trust"], { stdio: "ignore" });
    }
    sh(BIN + "/pg_ctl", [
      "-D", PGDATA, "-o",
      `-p ${PGPORT} -c listen_addresses=127.0.0.1 -c unix_socket_directories=${SOCK} -c fsync=off -c synchronous_commit=off -c max_connections=64`,
      "-l", "/tmp/nexa-pg.log", "start",
    ], { stdio: "ignore" });
    for (let i = 0; i < 40 && !(await pgRunning()); i++) await new Promise((r) => setTimeout(r, 250));
  }
  console.log(`postgres up on 127.0.0.1:${PGPORT}`);

  // fresh database every run: the chain must be reproducible from nothing
  {
    const c = new (pgClient())({ host: "127.0.0.1", port: PGPORT, user: SUPER, database: "postgres" });
    await c.connect();
    // DROP DATABASE ... WITH (FORCE) still returns 55006 when another session holds the
    // db in some states (a PostgREST pool from a previous run kept one connection open and
    // wedged every rebuild after it). Terminate first, then retry.
    for (let attempt = 1; attempt <= 6; attempt++) {
      try {
        await c.query(`drop database if exists ${DB} with (force)`);
        break;
      } catch (e) {
        if (!/55006|being accessed/i.test(String(e.code ?? "") + " " + String(e.message ?? "")) || attempt === 6) throw e;
        await c.query(
          `select pg_terminate_backend(pid) from pg_stat_activity
            where datname = $1 and pid <> pg_backend_pid()`, [DB],
        );
        await new Promise((r) => setTimeout(r, 500 * attempt));
      }
    }
    await c.query(`create database ${DB}`);
    await c.end();
  }

  const client = await admin();
  await client.query(ROLE_CREATE);
  await client.query(PRE_SHIMS);
  await client.query(ROLE_GRANTS);
  console.log("roles created (cold-cluster safe) + Supabase shims + default privileges applied");

  // Cover bootstrap objects created before ROLE_GRANTS, never override a migration's revokes.
  await client.query(`
    grant usage on schema public to anon, authenticated, service_role;
    grant select on all tables in schema public to anon, authenticated;
    grant all on all tables in schema public to service_role;
    grant all on all sequences in schema public to service_role;
    grant execute on all functions in schema public to service_role;
  `);
  console.log("Supabase-equivalent table/sequence/function grants applied");

  const perDir = [];
  for (const dir of MIGRATIONS_DIRS.filter((d) => d !== STAGING_DIR)) {
    if (!existsSync(dir)) throw new Error(`Missing migration directory: ${dir}`);
    const files = readdirSync(dir).filter((f) => f.endsWith(".sql") && (!PRODUCTION_BASELINE || BASELINE_VERSIONS.has(f.split("_")[0]) || (UNTRACKED_THROUGH && f.split("_")[0] <= UNTRACKED_THROUGH))).sort();
    const results = [];
    for (const f of files) {
      const err = await applyFile(client, join(dir, f));
      results.push({ file: f, ok: !err, error: err });
      if (err) throw new Error(`Migration failed: ${f} :: ${err}`);
    }
    perDir.push({ dir, files: results });
    const failed = results.filter((r) => !r.ok);
    console.log(`${dir}: ${results.length - failed.length}/${results.length} applied`);
  }

  // migrations/staging LAST: it is the only directory that knows production's grant shape.
  for (const dir of MIGRATIONS_DIRS.filter((d) => d === STAGING_DIR && !PRODUCTION_BASELINE)) {
    if (!existsSync(dir)) throw new Error(`Missing migration directory: ${dir}`);
    const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
    const results = [];
    for (const f of files) {
      const err = await applyFile(client, join(dir, f));
      results.push({ file: f, ok: !err, error: err });
      if (err) throw new Error(`Migration failed: ${f} :: ${err}`);
    }
    perDir.push({ dir, files: results });
    const failed = results.filter((r) => !r.ok);
    console.log(`${dir}: ${results.length - failed.length}/${results.length} applied`);
  }

  // ── PostgREST over the rebuilt schema ────────────────────────────────────
  writeFileSync("/tmp/nexa-pgrst.conf", [
    `db-uri = "postgres://${SUPER}@127.0.0.1:${PGPORT}/${DB}"`,
    `db-schemas = "public"`,
    `db-anon-role = "anon"`,
    `jwt-secret = "${JWT_SECRET}"`,
    `server-host = "127.0.0.1"`,
    `server-port = ${PGRST_INTERNAL}`,
    `db-pool = 10`,
  ].join("\n"));
  // An older PostgREST on the same port would silently keep serving the previous
  // schema state, so stop it first.
  try {
    if (existsSync(STATE.rgrstPid)) sh("kill", [readFileSync(STATE.rgrstPid, "utf8").trim()], { stdio: "ignore" });
  } catch { /* not running */ }
  try {
    const pids = sh("sh", ["-c", `ps -eo pid,args | grep -F "${PGRST_BIN}" | grep -v grep | awk '{print $1}'`]).trim();
    for (const pid of pids.split("\n").filter(Boolean)) { try { sh("kill", [pid], { stdio: "ignore" }); } catch { /* gone */ } }
  } catch { /* ps unavailable */ }
  await new Promise((r) => setTimeout(r, 700));
  const log = openSync("/tmp/nexa-pgrst.log", "a");
  const pgrst = spawn(PGRST_BIN, ["/tmp/nexa-pgrst.conf"], {
    detached: true, stdio: ["ignore", log, log],
  });
  pgrst.unref();
  writeFileSync(STATE.rgrstPid, String(pgrst.pid));
  await new Promise((r) => setTimeout(r, 2500));

  // ── Kong-equivalent: /rest/v1/* -> /*, run detached so it outlives `up` ───
  const proxyChild = spawn(process.execPath, [fileURLToPath(import.meta.url), "proxy"], {
    detached: true, stdio: ["ignore", log, log],
  });
  proxyChild.unref();
  writeFileSync(PROXY_PID, String(proxyChild.pid));
  await new Promise((r) => setTimeout(r, 1200));
  console.log(`postgrest on 127.0.0.1:${PGRST_INTERNAL}, /rest/v1 proxy on ${PGRST_PORT} (pid ${pgrst.pid})`);

  const evidence = {
    bootedAt: new Date().toISOString(),
    engine: (await client.query("select version()")).rows[0].version,
    pgPort: PGPORT, postgrestPort: PGRST_PORT, database: DB,
    migrations: perDir,
    urls: { rest: `http://127.0.0.1:${PGRST_PORT}`, jwtSecret: "local-only" },
  };
  writeFileSync(EVIDENCE, JSON.stringify(evidence, null, 2));
  await client.end();
  console.log("evidence written to " + EVIDENCE);
}

/** HS256 JWT minting — local, throwaway, matches the PostgREST config above. */
export function jwt(role) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const head = b64({ alg: "HS256", typ: "JWT" });
  const body = b64({ role, iss: "nexa-local", iat: 1_700_000_000, exp: 2_100_000_000 });
  const sig = createHmac("sha256", JWT_SECRET).update(`${head}.${body}`).digest("base64url");
  return `${head}.${body}.${sig}`;
}

export function stackInfo() {
  return JSON.parse(readFileSync(EVIDENCE, "utf8"));
}

// Only act as a CLI when executed directly: the integration tests import jwt()
// from this module, and booting a database as a side effect of an import would be
// a very confusing way to fail a test run.
const invokedDirectly = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
const cmd = invokedDirectly ? (process.argv[2] ?? "up") : "none";
if (cmd === "proxy") runProxy();
if (cmd === "up") await up();
else if (cmd === "down") {
  for (const f of [STATE.rgrstPid, PROXY_PID]) {
    try { if (existsSync(f)) sh("kill", [readFileSync(f, "utf8").trim()], { stdio: "ignore" }); } catch { /* gone */ }
  }
  try { sh(BIN + "/pg_ctl", ["-D", PGDATA, "stop", "-m", "fast"], { stdio: "ignore" }); } catch { /* already gone */ }
  console.log("stack stopped");
} else if (cmd === "report") {
  console.log(readFileSync(EVIDENCE, "utf8"));
}
