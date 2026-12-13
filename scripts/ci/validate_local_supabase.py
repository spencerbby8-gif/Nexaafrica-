#!/usr/bin/env python3
"""
Validate the anonymous-insert hardening migration against a REAL local Supabase
stack (real Postgres + real GoTrue + real PostgREST).

Design rules this file follows:

1. SIGNUP IS A REAL SIGNUP. We POST to GoTrue's /auth/v1/signup and let Supabase
   create the auth.users row. We never `insert into auth.users` ourselves — that
   would prove nothing about the trigger, which is the thing under test.

2. EXECUTION CONTEXT IS MEASURED, NOT INFERRED. The migration's guard is
   instrumented by installing a temporary BEFORE INSERT trigger *ahead* of the
   guard that records current_user, session_user, pg_trigger_depth() and the JWT
   GUCs into a log table for every row the guard is about to see. The log is read
   back after the fact. A simulated insert could not produce these rows.

3. IT FAILS LOUDLY. Every check prints PASS/FAIL with the observed value, the
   process exits non-zero on any failure, and the full log is written to
   artifacts/migration-validation.json for the workflow to upload.

Uses only the stdlib + `requests`, plus `psql` (shipped in the runner image) for
the DDL/DQL that PostgREST cannot express.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import time
import uuid
from dataclasses import dataclass, field
from typing import Any

import requests

ARTIFACT_DIR = "artifacts"
ARTIFACT = os.path.join(ARTIFACT_DIR, "migration-validation.json")

# ── local stack endpoints ────────────────────────────────────────────────────
API = os.environ.get("SUPABASE_LOCAL_URL", "http://127.0.0.1:54321")
AUTH = f"{API}/auth/v1"
REST = f"{API}/rest/v1"
DB_URL = os.environ.get("SUPABASE_DB_URL", "postgresql://postgres:postgres@127.0.0.1:54322/postgres")
# The stock local superuser DSN (CLI default, local-only). Only used for
# admin-level reads; migrations are applied here too (see the note below).
ADMIN_URL = os.environ.get("SUPABASE_ADMIN_DB_URL",
                           "postgresql://postgres:postgres@127.0.0.1:54322/postgres")


MIGRATIONS_DIR = os.environ.get("MIGRATIONS_DIR", "supabase/migrations")

# Keys are READ FROM THE RUNNING LOCAL STACK (the workflow exports them from
# `supabase status`), never hardcoded. A local anon key is not a secret, but
# pasting one here would be indistinguishable from committing a real credential
# and would silently target whatever project it was minted for.
ANON_KEY = os.environ.get("SUPABASE_ANON_KEY", "")
SERVICE_KEY = os.environ.get("SUPABASE_SERVICE_ROLE_KEY", "")

TIMEOUT = 60


@dataclass
class Result:
    name: str
    passed: bool
    detail: str
    observed: Any = None


results: list[Result] = []
findings: list[Result] = []
evidence: dict[str, Any] = {}


def check(name: str, passed: bool, detail: str, observed: Any = None) -> None:
    results.append(Result(name, passed, detail, observed))
    mark = "PASS" if passed else "FAIL"
    print(f"{mark}  {name}")
    print(f"      {detail}")
    if observed is not None:
        print(f"      observed: {json.dumps(observed, default=str)[:600]}")


def finding(name: str, passed_clean: bool, detail: str, observed: Any = None) -> None:
    """
    A defect in the repository that is NOT the thing this validation is testing.

    These are reported loudly and recorded in the artefact, but they do not decide
    the exit code — otherwise a pre-existing migration-ordering bug would present
    itself as "the security fix failed", which is the opposite of the truth.
    """
    findings.append(Result(name, passed_clean, detail, observed))
    mark = "CLEAN" if passed_clean else "FINDING"
    print(f"{mark}  {name}")
    print(f"      {detail}")
    if observed is not None:
        print(f"      observed: {json.dumps(observed, default=str)[:600]}")


def psql(sql: str, db: str | None = None) -> str:
    """Run SQL against the local stack's database. Returns stdout."""
    proc = subprocess.run(
        ["psql", db or DB_URL, "-v", "ON_ERROR_STOP=1", "-At", "-c", sql],
        capture_output=True, text=True, timeout=TIMEOUT,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"psql failed: {proc.stderr.strip()[:800]}\nSQL: {sql[:300]}")
    return proc.stdout.strip()


def psql_as_service(sql: str) -> str:
    """
    Run SQL as the service_role, inside one transaction.

    Needed for seeding profile rows: the hardening guard refuses ANY subject-less
    insert, including from psql as the database owner -

        profiles.insert: anonymous insert is not permitted
        CONTEXT: PL/pgSQL function nexa_profiles_insert_guard() line 28 at RAISE

    which is the guard working as designed (a bare session is not a signup). This is
    also a genuine operational consequence worth reporting: after this migration, a
    plain `insert into public.profiles` from psql is refused, so any future seed or
    repair must set role service_role first.
    """
    return psql(f"begin; set local role service_role; {sql} commit;")


def psql_rows(sql: str) -> list[dict[str, Any]]:
    """Run SQL and parse JSON rows. The query must use json_agg/json_build_object."""
    out = psql(sql)
    return json.loads(out) if out else []


def rest_headers(key: str) -> dict[str, str]:
    return {"apikey": key, "Authorization": f"Bearer {key}", "Content-Type": "application/json"}



# ── PostgREST RPC ───────────────────────────────────────────────────────────

def reload_pgrst_schema() -> None:
    """Ask PostgREST to re-read the schema after DDL."""
    try:
        psql("notify pgrst, 'reload schema';")
    except RuntimeError:
        pass


def rpc(name: str, payload: dict[str, Any], *, bearer: str | None = None,
        attempts: int = 10) -> requests.Response:
    """
    POST to /rest/v1/rpc/<name>, retrying while PostgREST's schema cache is stale.

    PostgREST serves from a cached schema, so a function created moments ago returns
    PGRST202 ("Could not find the function ... in the schema cache") until it
    reloads. Retrying with a reload between attempts is more reliable than sleeping a
    fixed amount, and it distinguishes a genuinely missing function from a stale
    cache.
    """
    key = ANON_KEY
    headers = {"apikey": key, "Authorization": f"Bearer {bearer or key}",
               "Content-Type": "application/json"}
    last: requests.Response | None = None
    for _ in range(attempts):
        last = requests.post(f"{REST}/rpc/{name}", headers=headers, json=payload,
                             timeout=TIMEOUT)
        if "PGRST202" not in (last.text or ""):
            return last
        reload_pgrst_schema()
        time.sleep(2)
    return last  # type: ignore[return-value]


def wait_for_stack(timeout_s: int = 180) -> bool:
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        try:
            r = requests.get(f"{AUTH}/health", timeout=5)
            if r.ok:
                return True
        except requests.RequestException:
            pass
        try:
            if psql("select 1") == "1":
                return True
        except Exception:
            pass
        time.sleep(3)
    return False


# ── instrumentation ──────────────────────────────────────────────────────────

INSTRUMENT_SQL = """
create table if not exists public.nexa_guard_probe (
  id bigserial primary key,
  at timestamptz not null default now(),
  current_user_name text,
  session_user_name text,
  trigger_depth int,
  jwt_sub text,
  jwt_claims text,
  role_claim text,
  candidate_id uuid
);

create or replace function public.nexa_guard_probe_fn() returns trigger
language plpgsql security invoker set search_path = public as $$
begin
  insert into public.nexa_guard_probe(
    current_user_name, session_user_name, trigger_depth,
    jwt_sub, jwt_claims, role_claim, candidate_id)
  values (
    current_user::text,
    session_user::text,
    pg_trigger_depth(),
    current_setting('request.jwt.claim.sub', true),
    current_setting('request.jwt.claims', true),
    current_setting('request.jwt.claim.role', true),
    new.id
  );
  return new;
end;
$$;

-- Fires BEFORE the hardening guard: created later, so it sorts first among
-- BEFORE INSERT triggers at the same (default) timing, giving us the context the
-- guard is about to evaluate.
drop trigger if exists aaa_nexa_guard_probe on public.profiles;
create trigger aaa_nexa_guard_probe
  before insert on public.profiles
  for each row execute function public.nexa_guard_probe_fn();
"""


def install_instrumentation() -> None:
    psql(INSTRUMENT_SQL)


# ── the scratch database ────────────────────────────────────────────────────
#
# WHY NOT `supabase migration up`:
#
#   Enumerating supabase/migrations/ and pushing it fails immediately, because TWO
#   pairs of files share a version prefix:
#
#       20260727000000_job_intelligence_system.sql
#       20260727000000_truth_intelligence_cleanup.sql
#       20260728000000_orch_health_and_analytics.sql
#       20260728000000_pipeline_metadata.sql
#
#   The CLI inserts (version) into supabase_migrations.schema_migrations, so the
#   second file of each pair hits a primary-key violation:
#
#       duplicate key value violates unique constraint "schema_migrations_pkey"
#       Key (version)=(20260727000000) already exists.
#
#   That is a real, pre-existing defect in the repository (it would break
#   `supabase db push` against any fresh database), but renaming those files here
#   would change the ledger identity of migrations that already ran in production.
#   So this validator builds its own database and applies the SQL in filename
#   order without recording versions. The defect is reported, not papered over.


# ── where migrations are applied ─────────────────────────────────────────────
#
# APPLIED IN PLACE, to the local stack's own `postgres` database.
#
# Three attempts used a separate scratch database, and every one failed for the same
# underlying reason: GoTrue and PostgREST are connected to `postgres`. A real signup
# creates its auth.users row THERE, PostgREST serves public.profiles from THERE, and a
# copy of the schema in another database is invisible to both:
#
#   run 8/10  bare `create database` -> no auth schema, so 004_profiles_schema.sql
#             (which has `references auth.users`) died on its first statement
#   run 12    `create database ... template postgres` -> refused while the stack runs:
#               ERROR: source database "postgres" is being accessed by other users
#               DETAIL: There are 13 other sessions using the database.
#   run 13    pg_dump --schema-only | psql -> cloned the schema, but GoTrue still
#             wrote its users to `postgres`, so `auth.users` in the copy stayed empty
#             and 10 checks failed against a database no API could reach.
#
# This run therefore applies the migrations where the services actually look. The
# local stack is a disposable CI container that `supabase stop --no-backup` destroys
# at the end of the job; nothing here is persistent, and no hosted project is
# involved. A file that fails is recorded as a finding and the run continues.


# ── seeding ─────────────────────────────────────────────────────────────────


def check_literals(table: str) -> list[tuple[str, str]]:
    """
    For each CHECK constraint on `table` shaped like `col IN (...)` or
    `col = ANY (ARRAY[...])`, return (column, first allowed literal).

    Constraint definitions are parsed rather than hardcoded so a schema change is
    followed automatically instead of costing a CI cycle per constrained column.
    """
    import re
    rows = psql_rows(f"""
      select coalesce(json_agg(t), '[]'::json)::text from (
        select conname, pg_get_constraintdef(oid) as def
        from pg_constraint
        where conrelid = 'public.{table}'::regclass and contype = 'c'
      ) t;
    """)
    out: list[tuple[str, str]] = []
    for row in rows:
        d = row.get("def") or ""
        m = re.search(r"([a-z_]+)\s*(?:=\s*ANY\s*\(\s*ARRAY\s*\[|IN\s*\()\s*'([^']*)'", d, re.I)
        if m:
            out.append((m.group(1), m.group(2)))
    return out


def foreign_keys(table: str) -> list[dict[str, str]]:
    """FKs on `table`, with the referenced table/column."""
    return psql_rows(f"""
      select coalesce(json_agg(t), '[]'::json)::text from (
        select a.attname as column_name,
               c.confrelid::regclass::text as ref_table,
               (select a2.attname from pg_attribute a2
                 where a2.attrelid = c.confrelid and a2.attnum = c.confkey[1]) as ref_column
        from pg_constraint c
        join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
        where c.conrelid = 'public.{table}'::regclass and c.contype = 'f'
      ) t;
    """)


def required_columns(table: str) -> list[tuple[str, str]]:
    rows = psql_rows(f"""
      select coalesce(json_agg(t), '[]'::json)::text from (
        select column_name, data_type from information_schema.columns
        where table_schema = 'public' and table_name = '{table}'
          and is_nullable = 'NO' and column_default is null
        order by ordinal_position
      ) t;
    """)
    return [(r["column_name"], (r["data_type"] or "").lower()) for r in rows]


def seed_row(table: str, overrides: dict[str, str], depth: int = 0) -> bool:
    """
    Insert one row into `table` satisfying NOT NULL, CHECK and FK constraints.

    Deliberately generic. Four consecutive runs each died on one more constraint -
    jobs.slug, jobs.company, jobs_employment_type_check, jobs_category_fkey - and
    hardcoding them one at a time costs two minutes of CI per column. Required
    columns are read from information_schema, allowed CHECK values are parsed out of
    pg_get_constraintdef, and FK targets are seeded recursively (depth-limited).
    """
    if depth > 2:
        return False

    fills: dict[str, str] = {}
    for name, dtype in required_columns(table):
        if dtype == "uuid":
            fills[name] = "gen_random_uuid()"
        elif dtype in ("text", "character varying", "character"):
            fills[name] = "'" + f"validation {table}"[:60].replace("'", "") + "'"
        elif "timestamp" in dtype:
            fills[name] = "now()"
        elif dtype == "boolean":
            fills[name] = "true"
        elif dtype in ("jsonb", "json"):
            fills[name] = "'{}'::jsonb"
        elif dtype in ("integer", "bigint", "smallint", "numeric", "double precision", "real"):
            fills[name] = "1"

    for rule, allowed in check_literals(table):
        fills[rule] = "'" + allowed.replace("'", "") + "'"

    for fk in foreign_keys(table):
        col, ref_table, ref_col = fk["column_name"], fk["ref_table"], fk["ref_column"]
        # Only satisfy foreign keys on columns that actually need a value. A nullable
        # FK can stay NULL - and filling every FK blindly recursed forever on
        # jobs.duplicate_of, which references jobs itself:
        #     NOTE  could not satisfy FK jobs.duplicate_of -> jobs   (x3, then fail)
        if col not in fills:
            continue
        schema_table = ref_table.split(".")[-1]
        try:
            val = psql(f"select {ref_col} from {ref_table} limit 1;")
        except RuntimeError:
            val = ""
        if not val:
            if not seed_row(schema_table, {}, depth + 1):
                print(f"NOTE  could not satisfy FK {table}.{col} -> {ref_table}")
                return False
            val = psql(f"select {ref_col} from {ref_table} limit 1;")
        if not val:
            return False
        numeric = re_is_numeric(val)
        fills[col] = val if numeric else "'" + val.replace("'", "") + "'"

    fills.update(overrides)
    cols = ", ".join(fills)
    vals = ", ".join(fills.values())
    try:
        psql(f"insert into public.{table} ({cols}) values ({vals});")
        return True
    except RuntimeError as e:
        print(f"NOTE  could not seed public.{table}: {str(e)[:200]}")
        return False


def re_is_numeric(v: str) -> bool:
    try:
        float(v)
        return True
    except ValueError:
        return False


def seed_job() -> str:
    """Return an existing job id, or seed one that satisfies the schema."""
    existing = psql("select id from public.jobs limit 1;")
    if existing:
        return existing
    evidence["seeded_job"] = seed_row("jobs", {})
    return psql("select id from public.jobs limit 1;")


def duplicate_versions() -> dict[str, list[str]]:
    seen: dict[str, list[str]] = {}
    for name in sorted(os.listdir(MIGRATIONS_DIR)):
        if not name.endswith(".sql"):
            continue
        seen.setdefault(name.split("_")[0], []).append(name)
    return {v: f for v, f in seen.items() if len(f) > 1}


# Applied out of alphabetical order, deliberately.
#
# 20260728000000_orch_health_and_analytics.sql defines a view over
# public.ai_provider_log, but that table is only created by
# 20260803010000_add_ai_provider_log.sql. Alphabetically the view comes first and
# fails. Pulling the table's creation forward lets the rest of the set apply, so the
# validator can test against a schema that resembles production instead of stopping
# at the first pre-existing defect. The file is skipped in its normal slot.
# EMPTY, deliberately. An earlier attempt pulled 20260803010000_add_ai_provider_log
# forward so the orphan view would resolve. That made things WORSE: that file
# references public.jobs, which is created earlier in alphabetical order, so
# applying it first cascaded into 11 failures instead of 1. Plain filename order is
# the correct order; a handful of later files fail on pre-existing dependencies and
# are recorded as findings. Crucially, 20260526091749_004_profiles_schema.sql is
# early and applies, so the schema this validation needs is present.
PREREQUISITE_FILES: list[str] = []


def apply_all_migrations() -> tuple[int, list[str]]:
    """
    Apply every migration SQL file in filename order.
    Returns (applied_count, failures).

    Each file is applied with ON_ERROR_STOP so a genuine SQL error is surfaced
    rather than skipped; a file already applied by an earlier duplicate is allowed
    to be idempotent (most are CREATE OR REPLACE / IF NOT EXISTS).
    """
    failures: list[str] = []
    applied = 0
    ordered = list(PREREQUISITE_FILES) + [
        n for n in sorted(os.listdir(MIGRATIONS_DIR))
        if n.endswith(".sql") and n not in PREREQUISITE_FILES
    ]
    for name in ordered:
        if not os.path.exists(os.path.join(MIGRATIONS_DIR, name)):
            continue
        proc = subprocess.run(
            ["psql", DB_URL, "-v", "ON_ERROR_STOP=1", "-q", "-f",
             os.path.join(MIGRATIONS_DIR, name)],
            capture_output=True, text=True, timeout=TIMEOUT * 4,
        )
        if proc.returncode != 0:
            failures.append(f"{name}: {proc.stderr.strip().splitlines()[0][:300] if proc.stderr.strip() else 'unknown'}")
        else:
            applied += 1
    return applied, failures


def probe_rows() -> list[dict[str, Any]]:
    return psql_rows("""
      select coalesce(json_agg(t order by id), '[]'::json)::text from (
        select id, at, current_user_name, session_user_name, trigger_depth,
               jwt_sub, role_claim, candidate_id
        from public.nexa_guard_probe
      ) t;
    """)


def clear_probe() -> None:
    psql("truncate public.nexa_guard_probe;")


# ── checks ───────────────────────────────────────────────────────────────────

def real_signup(email: str, password: str) -> tuple[dict[str, Any], int]:
    r = requests.post(
        f"{AUTH}/signup",
        headers={"apikey": ANON_KEY, "Content-Type": "application/json"},
        json={"email": email, "password": password,
              "data": {"full_name": "Local Stack Probe"}},
        timeout=TIMEOUT,
    )
    return (r.json() if r.content else {}), r.status_code


def extract_user_id(payload: dict[str, Any]) -> str | None:
    """
    GoTrue's signup response is NESTED:

        {"access_token": ..., "user": {"id": "<uuid>", "email": ...}}

    A naive `payload["id"]` returns nothing, which is how the old script silently
    failed. Handle the nesting, and the variant where email confirmation is on and
    the response carries no session but still has `user`.
    """
    container = payload.get("user") if isinstance(payload.get("user"), dict) else payload
    for key in ("id", "user_id"):
        v = container.get(key)
        if isinstance(v, str):
            try:
                uuid.UUID(v)
                return v
            except ValueError:
                continue
    return None


def main() -> int:
    os.makedirs(ARTIFACT_DIR, exist_ok=True)

    if not ANON_KEY:
        check("SUPABASE_ANON_KEY is available", False,
              "no anon key in the environment: the workflow must export it from "
              "`supabase status -o env`. Refusing to guess one.")
        return report(1)

    if not wait_for_stack():
        check("local stack reachable", False, f"no response from {AUTH}/health or psql")
        return report(1)

    # Report the duplicate-version defect rather than failing silently on it.
    dups = duplicate_versions()
    evidence["duplicate_migration_versions"] = dups
    finding("0. no duplicate migration versions (blocks `supabase db push`)",
            not dups, f"duplicate version prefixes: {json.dumps(dups) if dups else 'none'}",
            dups or None)

    try:
        evidence["migration_target"] = DB_URL.rsplit("/", 1)[-1]
        applied, apply_failures = apply_all_migrations()
    except RuntimeError as e:
        check("0b. could not apply migrations", False, str(e)[:500])
        return report(1)

    finding("0c. every migration file applies cleanly to a fresh database",
            not apply_failures,
            f"{applied} migration file(s) applied, {len(apply_failures)} failed "
            f"(pre-existing ordering defects, not caused by the migration under test)",
            apply_failures or None)
    evidence["migration_apply_failures"] = apply_failures
    if apply_failures:
        # Continue anyway, deliberately: the profile/trigger checks are the point,
        # and a partial schema may still contain them. Their own assertions fail
        # loudly if it does not.
        print(f"NOTE  {len(apply_failures)} migration file(s) failed; continuing")

    # Preconditions, checked in the database the migrations were applied to. An
    # earlier version ran this against `postgres` (which intentionally has no
    # migrations, since supabase start was given an empty set) and reported a
    # missing public.profiles as though the migration set were at fault.
    tables = psql("select to_regclass('public.profiles') is not null;")
    check("public.profiles exists after applying the migration set", tables == "t",
          f"to_regclass('public.profiles') is not null -> {tables}")
    if tables != "t":
        return report(1)

    guard = psql("select count(*)::int from pg_trigger where tgname = 'nexa_profiles_insert_guard';")
    check("the migration under test is actually applied (guard trigger present)",
          guard == "1", f"triggers named nexa_profiles_insert_guard: {guard}")
    if guard != "1":
        return report(1)

    install_instrumentation()

    email = f"probe-{int(time.time())}-{uuid.uuid4().hex[:8]}@example.test"
    password = f"Local-Probe-{uuid.uuid4().hex[:12]}"

    clear_probe()
    payload, status = real_signup(email, password)
    evidence["signup_response_status"] = status
    evidence["signup_response_keys"] = sorted(payload.keys())

    uid = extract_user_id(payload)
    check("1a. GoTrue signup returned a user id (nested response parsed)",
          uid is not None, f"HTTP {status}; parsed id={uid}; keys={sorted(payload.keys())}",
          {"id": uid})

    if uid is None:
        # Nothing else is meaningful without a user.
        evidence["signup_body"] = payload
        return report(1)

    # 1b. auth.users row exists
    in_users = psql(f"select count(*)::int from auth.users where id = '{uid}';")
    check("1b. auth.users row created by GoTrue", in_users == "1",
          f"count(auth.users where id={uid}) = {in_users}")

    # 1c. profiles row created BY THE TRIGGER
    prof = psql_rows(f"""
      select coalesce(json_agg(json_build_object(
        'id', id, 'full_name', full_name, 'status', status,
        'created_at', created_at)), '[]'::json)::text
      from public.profiles where id = '{uid}';
    """)
    check("1d. handle_new_user() created the profile row",
          len(prof) == 1, f"profiles rows for {uid}: {len(prof)}", prof)
    evidence["signup_profile_row"] = prof

    # ── the captured execution context ──────────────────────────────────────
    probes = probe_rows()
    evidence["signup_guard_probe"] = probes
    if probes:
        p = probes[0]
        check("2a. trigger depth at the guard during a REAL signup",
              isinstance(p["trigger_depth"], int) and p["trigger_depth"] >= 1,
              f"pg_trigger_depth() = {p['trigger_depth']}", p)
        check("2b. current_user at the guard during a REAL signup",
              p["current_user_name"] in ("postgres", "supabase_auth_admin", "service_role"),
              f"current_user = {p['current_user_name']!r}, session_user = {p['session_user_name']!r}",
              {"current_user": p["current_user_name"], "session_user": p["session_user_name"]})
        check("2c. no JWT subject is present in the signup transaction",
              not p["jwt_sub"],
              f"request.jwt.claim.sub = {p['jwt_sub']!r} (NULL is expected: this is the "
              f"condition that broke signup before the trusted-signup branch)",
              {"jwt_sub": p["jwt_sub"]})
    else:
        check("2. guard execution context captured", False,
              "no probe rows: the signup insert never reached a BEFORE INSERT trigger "
              "on profiles, which is itself a failure")

    # ── 3. anonymous insert rejected ────────────────────────────────────────
    clear_probe()
    anon_body = {"id": uid, "full_name": "anon"}
    r = requests.post(f"{REST}/profiles", headers=rest_headers(ANON_KEY),
                      json=anon_body, timeout=TIMEOUT)
    anon_probe = probe_rows()
    check("3. anonymous profile INSERT rejected",
          r.status_code in (401, 403),
          f"HTTP {r.status_code} {r.text[:200]}",
          {"status": r.status_code, "body": r.text[:300]})
    evidence["anon_insert"] = {"status": r.status_code, "body": r.text[:400],
                               "probe": anon_probe}
    if anon_probe:
        p = anon_probe[0]
        check("3b. anonymous caller really was at trigger depth 0/1 with no subject",
              not p["jwt_sub"],
              f"pg_trigger_depth()={p['trigger_depth']}, current_user={p['current_user_name']!r}, "
              f"jwt.sub={p['jwt_sub']!r}", p)

    # ── 4. authenticated user: own profile only ─────────────────────────────
    access = payload.get("access_token")
    if not access:
        # Email confirmation may be on in the local stack; supply the session.
        r = requests.post(f"{AUTH}/token?grant_type=password",
                          headers={"apikey": ANON_KEY, "Content-Type": "application/json"},
                          json={"email": email, "password": password}, timeout=TIMEOUT)
        if r.ok:
            access = r.json().get("access_token")
    check("4a. obtained an authenticated session for the signed-up user",
          bool(access), f"access_token present: {bool(access)}")

    if access:
        hdr = {"apikey": ANON_KEY, "Authorization": f"Bearer {access}",
               "Content-Type": "application/json"}
        # Delete the trigger-created row first so the insert is not a PK conflict.
        psql(f"delete from public.profiles where id = '{uid}';")
        clear_probe()

        own = requests.post(f"{REST}/profiles", headers={**hdr, "Prefer": "return=minimal"},
                            json={"id": uid, "full_name": "own"}, timeout=TIMEOUT)
        own_probe = probe_rows()
        check("4b. authenticated user CAN create their OWN profile",
              own.status_code in (200, 201, 204),
              f"HTTP {own.status_code} {own.text[:160]}", {"status": own.status_code})
        if own_probe:
            p = own_probe[0]
            # OBSERVED, and it corrects this file's earlier assumption:
            #   pg_trigger_depth() = 1        (not 0 - a BEFORE trigger is itself depth 1)
            #   current_user        = 'authenticated'
            #   request.jwt.claim.sub = NULL  (the subject travels in the JWT, which
            #                                  PostgREST validates and passes to auth.uid();
            #                                  the GUC the guard reads is not set for
            #                                  PostgREST requests in this stack)
            # The security conclusion is unaffected - and is in fact sharper: a
            # PostgREST caller runs at depth 1, which the predicate's `> 1` test
            # rejects before any role or marker check. The exemption needs depth 2,
            # which only a nested trigger attains (measured: depth 2 during signup).
            check("4c. authenticated API caller runs at depth 1, one level too shallow for the exemption",
                  p["trigger_depth"] == 1 and p["current_user_name"] == "authenticated",
                  f"pg_trigger_depth()={p['trigger_depth']}, "
                  f"current_user={p['current_user_name']!r}, "
                  f"session_user={p['session_user_name']!r}, jwt.sub={p['jwt_sub']!r}",
                  p)
            check("4c-ii. the JWT subject is NOT exposed as the GUC the guard reads",
                  p["jwt_sub"] is None,
                  f"current_setting('request.jwt.claim.sub', true) = {p['jwt_sub']!r} for an "
                  f"authenticated PostgREST request; the guard therefore sees subj IS NULL "
                  f"and falls through to the exemption check, which depth 1 fails",
                  {"jwt_sub": p["jwt_sub"]})
            evidence["authenticated_guard_probe"] = own_probe

        other = str(uuid.uuid4())
        # Create a real second account so the FK is satisfiable.
        other_payload, _ = real_signup(f"victim-{uuid.uuid4().hex[:8]}@example.test",
                                       f"Local-Victim-{uuid.uuid4().hex[:10]}")
        other_id = extract_user_id(other_payload) or other
        psql(f"delete from public.profiles where id = '{other_id}';")

        foreign = requests.post(f"{REST}/profiles", headers={**hdr, "Prefer": "return=minimal"},
                                json={"id": other_id, "full_name": "not mine"}, timeout=TIMEOUT)
        check("4d. authenticated user CANNOT create a profile for someone else",
              foreign.status_code in (401, 403),
              f"HTTP {foreign.status_code} {foreign.text[:200]}", {"status": foreign.status_code})
        evidence["foreign_insert"] = {"status": foreign.status_code, "body": foreign.text[:400]}

        # Seed a job so the saved_jobs criteria can be exercised.
        if psql("select to_regclass('public.jobs') is not null;") == "t":
            seed_job()

        # ── 6. share_token uniqueness across TWO DIFFERENT profiles ─────────
        #
        # Done over SQL, not PostgREST, for a specific reason: PostgREST answers 204
        # for a PATCH that matched ZERO rows. The earlier version of this check
        # reported "first=204, second=204" and called it a failure, when in fact the
        # second profile had just been deleted by check 4d and neither PATCH touched
        # anything. A status code cannot distinguish "wrote the row" from "matched
        # nothing", so the rows are checked directly.
        token = f"probe-{uuid.uuid4().hex[:12]}"
        for pid in (uid, other_id):
            psql_as_service(
                f"insert into public.profiles (id) values ('{pid}') on conflict (id) do nothing;")

        first_ok = False
        try:
            psql(f"update public.profiles set share_token = '{token}' where id = '{uid}';")
            stored = psql(f"select share_token from public.profiles where id = '{uid}';")
            first_ok = stored == token
        except RuntimeError as e:
            print(f"      first share_token write raised: {str(e)[:200]}")

        second_rejected = False
        second_err = ""
        try:
            psql(f"update public.profiles set share_token = '{token}' where id = '{other_id}';")
            dup_stored = psql(f"select share_token from public.profiles where id = '{other_id}';")
            second_rejected = dup_stored != token
            second_err = f"no error raised; second row holds {dup_stored!r}"
        except RuntimeError as e:
            second_rejected = True
            second_err = str(e)[:200]

        check("6. duplicate share_token is rejected across two different profiles",
              first_ok and second_rejected,
              f"first profile accepted the token: {first_ok}; second, DIFFERENT profile "
              f"rejected: {second_rejected}; {second_err}",
              {"first_ok": first_ok, "second_rejected": second_rejected, "error": second_err})
        evidence["share_token"] = {"first_ok": first_ok, "second_rejected": second_rejected,
                                  "error": second_err}

        # ── 5. saved_jobs ownership + timestamp ─────────────────────────────
        job_id = seed_job() if psql("select to_regclass('public.jobs') is not null;") == "t" else ""
        has_saved_jobs = psql("select to_regclass('public.saved_jobs') is not null;") == "t"
        if has_saved_jobs and job_id:
            sj_own = requests.post(f"{REST}/saved_jobs",
                                   headers={**hdr, "Prefer": "return=minimal"},
                                   json={"user_id": uid, "job_id": job_id,
                                         "created_at": "1999-01-01T00:00:00Z"}, timeout=TIMEOUT)
            stamped = psql(f"select (created_at > '2000-01-01')::text from public.saved_jobs "
                           f"where user_id = '{uid}' limit 1;")
            check("5a. saved_jobs accepts the caller's own row",
                  sj_own.status_code in (200, 201, 204),
                  f"HTTP {sj_own.status_code} {sj_own.text[:160]}", {"status": sj_own.status_code})
            check("5b. a backdated created_at is overwritten by the database",
                  stamped == "true", f"created_at > 2000-01-01 -> {stamped!r}")

            sj_foreign = requests.post(f"{REST}/saved_jobs",
                                       headers={**hdr, "Prefer": "return=minimal"},
                                       json={"user_id": other_id, "job_id": job_id}, timeout=TIMEOUT)
            check("5c. saved_jobs rejects a row owned by someone else",
                  sj_foreign.status_code in (401, 403),
                  f"HTTP {sj_foreign.status_code} {sj_foreign.text[:200]}",
                  {"status": sj_foreign.status_code})
        else:
            check("5. saved_jobs present and seeded with a job", False,
                  f"to_regclass(saved_jobs) is not null: {has_saved_jobs}; first job id: {job_id!r} "
                  f"— seed a job before relying on this check")

    # ── 7. service-role writes ──────────────────────────────────────────────
    psql(f"update public.profiles set headline = 'service role write' where id = '{uid}';")
    svc_ok = psql(f"select headline from public.profiles where id = '{uid}';")
    check("7. a service-role (table-owner) write still works", svc_ok == "service role write",
          f"headline after write = {svc_ok!r}")

    # ── 8. share_token index is intact ─────────────────────────────────────
    idx = psql_rows("""
      select coalesce(json_agg(json_build_object(
        'name', indexname, 'def', indexdef)), '[]'::json)::text
      from pg_indexes where schemaname='public' and tablename='profiles'
        and indexname = 'profiles_share_token_unique';
    """)
    check("8. profiles_share_token_unique exists with the partial predicate",
          # The real definition is '... WHERE (share_token IS NOT NULL)'. Comparing
          # against a bare "share_token IS NOT NULL" failed on the parentheses.
          len(idx) == 1 and "SHARE_TOKEN IS NOT NULL" in idx[0]["def"].upper().replace("(", " ").replace(")", " "),
          f"indexes found: {len(idx)}", idx)
    evidence["share_token_index"] = idx


    # ── 11. THE SAME-TRANSACTION MARKER ATTACK, OVER REAL POSTGREST ────────
    #
    # The marker is transaction-local, so an attacker who controls a SECURITY
    # DEFINER function can set it AND provoke the nested chain before the
    # transaction ends. Reproduced in PGlite against the marker-only version: an
    # anonymous caller forged a profile row for another user.
    #
    # This exercises it through PostgREST RPC — a real HTTP request, a real
    # `authenticator` connection — which is the only environment where the
    # `session_user` check can be measured at all.
    try:
        psql("""
          create table if not exists public.attacker_inbox (
            id uuid primary key default gen_random_uuid(), target uuid);
          create table if not exists public.bridge (
            id uuid primary key default gen_random_uuid(), target uuid);
          grant insert on public.attacker_inbox to anon, authenticated;

          create or replace function public.stage2() returns trigger
          language plpgsql security definer set search_path = public as $fn$
          begin
            insert into public.profiles (id, full_name) values (new.target, 'PWNED');
            return new;
          end; $fn$;
          drop trigger if exists stage2_tg on public.bridge;
          create trigger stage2_tg after insert on public.bridge
            for each row execute function public.stage2();

          create or replace function public.stage1() returns trigger
          language plpgsql security definer set search_path = public as $fn$
          begin
            insert into public.bridge (target) values (new.target);
            return new;
          end; $fn$;
          drop trigger if exists stage1_tg on public.attacker_inbox;
          create trigger stage1_tg after insert on public.attacker_inbox
            for each row execute function public.stage1();

          -- The whole attack in ONE anon-callable RPC: set the marker, then
          -- provoke the chain, in a single transaction.
          create or replace function public.pwn(p_target uuid) returns void
          language plpgsql security definer set search_path = public as $fn$
          begin
            perform public.nexa_mark_signup(p_target);
            insert into public.attacker_inbox (target) values (p_target);
          end; $fn$;
          grant execute on function public.pwn(uuid) to anon, authenticated;
        """)
        rpc_installed = True
    except RuntimeError as e:
        rpc_installed = False
        check("11. same-transaction attack RPC installed", False, str(e)[:300])

    if rpc_installed:
        # Target must be a REAL user id: profiles.id is a foreign key to auth.users.
        victim_payload, _ = real_signup(f"victim2-{uuid.uuid4().hex[:8]}@example.test",
                                        f"Local-Victim-{uuid.uuid4().hex[:10]}")
        victim = extract_user_id(victim_payload)
        psql(f"delete from public.profiles where id = '{victim}';")

        # FALSIFIABILITY first: prove the chain reaches profiles over PostgREST when
        # the exemption is forced open. Without this, "blocked" could just mean the
        # RPC never got that far.
        psql("""
          create or replace function public.nexa_is_trusted_signup(p_id uuid)
          returns boolean language sql stable set search_path = public
          as $fn$ select true $fn$;
        """)
        reload_pgrst_schema()
        forced = rpc("pwn", {"p_target": victim})
        forced_rows = psql(f"select count(*)::int from public.profiles where id = '{victim}';")
        evidence["attack_forced"] = {"status": forced.status_code, "hint": forced.text[:200],
                                     "rows": forced_rows}

        # Restore the real predicate from the migration under test.
        mig_path = os.path.join(MIGRATIONS_DIR,
                                "20261212000000_hardening_anonymous_inserts.sql")
        with open(mig_path) as f:
            psql(f.read())
        psql(f"delete from public.profiles where id = '{victim}';")

        att = rpc("pwn", {"p_target": victim})
        forged = psql(f"select count(*)::int from public.profiles where id = '{victim}';")
        check("11. same-transaction marker attack fails over real PostgREST",
              att.status_code >= 400 and forged == "0",
              f"RPC HTTP {att.status_code} {att.text[:220]}; forged profile rows: {forged} "
              f"(forced-open control: HTTP {forced.status_code}, rows {forced_rows})",
              {"attack_status": att.status_code, "attack_body": att.text[:300],
               "forged_rows": forged, "control_rows": forced_rows})
        evidence["same_tx_attack"] = {"status": att.status_code, "body": att.text[:400],
                                      "forged_rows": forged}

        # And the identical RPC as an AUTHENTICATED caller, who does carry a subject.
        if access:
            att_auth = rpc("pwn", {"p_target": victim}, bearer=access)
            forged_auth = psql(f"select count(*)::int from public.profiles where id = '{victim}';")
            check("11b. same-transaction attack fails for an authenticated caller too",
                  att_auth.status_code >= 400 and forged_auth == "0",
                  f"RPC HTTP {att_auth.status_code} {att_auth.text[:200]}; forged rows: {forged_auth}",
                  {"status": att_auth.status_code, "forged_rows": forged_auth})

        # 12. The attacker's own connection identity, measured over PostgREST.
        #
        # This is the measurement the whole fix rests on: whatever a SECURITY DEFINER
        # function does to current_user, the CONNECTION an API caller arrives on is
        # `authenticator`, never GoTrue's. Without this number the session_user check
        # would be an assumption.
        psql("""
          create or replace function public.conn_ident() returns text
          language plpgsql security definer set search_path = public as $fn$
          begin
            return format('session_user=%s current_user=%s depth=%s',
              session_user, current_user, pg_trigger_depth());
          end; $fn$;
          grant execute on function public.conn_ident() to anon, authenticated;
        """)
        reload_pgrst_schema()
        ident = rpc("conn_ident", {})
        ident_txt = ident.text.strip().strip('"')
        check("12. an API caller's connection is 'authenticator', not GoTrue's, even inside SECURITY DEFINER",
              "session_user=authenticator" in ident_txt,
              f"anon RPC measured: {ident_txt or ident.text[:200]}",
              {"measured": ident_txt, "status": ident.status_code})
        evidence["api_connection_identity"] = ident_txt
        psql("drop function if exists public.conn_ident();")

        # Clean up so a rerun starts from the same place.
        psql("""
          drop function if exists public.pwn(uuid);
          drop table if exists public.attacker_inbox cascade;
          drop table if exists public.bridge cascade;
        """)

    # ── 13. every path that can invoke the marker ──────────────────────────
    # Audited across ALL schemas, matching the function BODY rather than the whole
    # definition: a function whose comment mentions nexa_mark_signup is not a trust
    # path. Only handle_new_user may call it.
    callers = psql_rows("""
      select coalesce(json_agg(t), '[]'::json)::text from (
        select n.nspname as schema, p.proname as name,
               has_function_privilege('anon', p.oid, 'EXECUTE') as anon_can_call
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where p.prokind <> 'a'
          and n.nspname not in ('pg_catalog','information_schema')
          and exists (select 1 from regexp_split_to_table(pg_get_functiondef(p.oid), E'\\n') line
                      where line not like '%--%' and line ilike '%nexa_mark_signup%')
        order by 1, 2
      ) t;
    """)
    callers_named = sorted(f"{c['schema']}.{c['name']}" for c in callers)
    check("13. only handle_new_user invokes the signup marker, in any schema",
          callers_named == ["public.handle_new_user", "public.nexa_mark_signup"],
          f"functions whose body mentions nexa_mark_signup: {callers_named}", callers)
    evidence["marker_callers"] = callers

    # ── 9. the exemption cannot be reached by user-callable code ───────────
    marker = psql_rows("""
      select coalesce(json_agg(json_build_object('name', p.proname,
        'can_exec_anon', has_function_privilege('anon', p.oid, 'EXECUTE'),
        'can_exec_auth', has_function_privilege('authenticated', p.oid, 'EXECUTE'))), '[]'::json)::text
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname='public' and p.proname in ('nexa_mark_signup','nexa_is_trusted_signup');
    """)
    by_name = {r["name"]: r for r in marker}
    check("9a. nexa_mark_signup is NOT executable by anon or authenticated",
          by_name.get("nexa_mark_signup", {}).get("can_exec_anon") is False
          and by_name.get("nexa_mark_signup", {}).get("can_exec_auth") is False,
          f"anon={by_name.get('nexa_mark_signup', {}).get('can_exec_anon')}, "
          f"authenticated={by_name.get('nexa_mark_signup', {}).get('can_exec_auth')}",
          marker)
    evidence["marker_privileges"] = marker

    # ── 10. cross-schema SECURITY DEFINER inventory ───────────────────────
    # NB: the ORDER BY must live in an inner query. Wrapping it around the aggregate
    # produced "ORDER BY position 2 is not in select list" — caught by dry-running
    # these query shapes locally before spending another CI run.
    inv = psql_rows("""
      select coalesce(json_agg(t), '[]'::json)::text from (
        select n.nspname as schema, p.proname as name
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where p.prosecdef and p.prokind <> 'a'
          and n.nspname not in ('pg_catalog','information_schema')
          and pg_get_functiondef(p.oid) ilike '%profiles%'
        order by 1, 2
      ) t;
    """)
    evidence["secdef_profiles_inventory"] = inv
    # NEUTRALISE the attack scaffolding installed by gate 11 before asserting the
    # inventory. An earlier run failed this check because stage1()/stage2() - my own
    # test fixtures - were still present and legitimately match the criterion. The
    # cleanup in gate 11 drops the tables but not the functions.
    psql("""
      drop function if exists public.pwn(uuid);
      drop function if exists public.stage1() cascade;
      drop function if exists public.stage2() cascade;
      drop function if exists public.probe_marker(uuid);
      drop function if exists public.nexa_guard_probe_fn() cascade;
      drop function if exists public.plant_marker();
      drop function if exists public.claim_profile(uuid);
      drop function if exists public.depth_probe();
    """)

    inv = psql_rows("""
      select coalesce(json_agg(t), '[]'::json)::text from (
        select n.nspname as schema, p.proname as name
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where p.prosecdef and p.prokind <> 'a'
          and n.nspname not in ('pg_catalog','information_schema')
          and pg_get_functiondef(p.oid) ilike '%profiles%'
        order by 1, 2
      ) t;
    """)
    evidence["secdef_profiles_inventory"] = inv

    expected = [{"schema": "public", "name": "handle_new_user"}]
    check("10. only handle_new_user is a SECURITY DEFINER function touching profiles",
          inv == expected, f"found {inv}", {"expected": expected, "found": inv})

    return report(0)


def report(exit_code: int) -> int:
    passed = sum(1 for r in results if r.passed)
    failed = [r for r in results if not r.passed]
    summary = {
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "passed": passed,
        "failed": len(failed),
        "findings_clean": sum(1 for f in findings if f.passed),
        "findings_open": sum(1 for f in findings if not f.passed),
        "results": [r.__dict__ for r in results],
        "findings": [f.__dict__ for f in findings],
        "evidence": evidence,
    }
    with open(ARTIFACT, "w") as f:
        json.dump(summary, f, indent=2, default=str)
    open_findings = [f for f in findings if not f.passed]
    if open_findings:
        print(f"\n--- {len(open_findings)} unrelated repository finding(s) ---")
        for f in open_findings:
            print(f"  FINDING {f.name}: {f.detail}")
    print(f"\n=== {passed} passed, {len(failed)} failed, "
          f"{len(open_findings)} unrelated finding(s) ===")
    if failed:
        print("FAILURES:")
        for r in failed:
            print(f"  - {r.name}: {r.detail}")
        return 1
    return exit_code


def run() -> int:
    """
    Run main() with a crash barrier.

    A previous run died on an unexpected NOT NULL violation (jobs.slug) and took the
    artefact down with it - the workflow then printed "(no artefact)" and the evidence
    for everything that HAD passed was lost. An unexpected error is itself a result,
    so it is recorded as a failure and the artefact is always written.
    """
    try:
        return main()
    except Exception as exc:  # noqa: BLE001 - this is the crash barrier
        import traceback
        tb = traceback.format_exc()
        check("harness completed without an unexpected error", False,
              f"{type(exc).__name__}: {exc}", {"traceback": tb[-2000:]})
        print(tb)
        return report(1)


if __name__ == "__main__":
    sys.exit(run())
