-- Staging bootstrap, final word: reproduce production's ROLE, GRANT and TRIGGER shape.
--
-- Discovered by extending scripts/staging-parity-diff.mjs from 4 aspects
-- (indexes / constraints / functions / policies) to 8 (adding privileges, roles, triggers,
-- columns) and running the identical SQL against production ydjnobnddcevbwytdvyw and the
-- rebuilt stack, read-only, 2026-12-16. Production side, verbatim:
--
--   privs   anon#jobs#RIUDF            anon#ai_processing_queue#(none)  anon#ingest_runs#(none)
--           authenticated#jobs|queue|ingest_runs#RIUDF   service_role#(all three)#RIUDF
--   roles   anon#login=false#bypassrls=false#inherit=true
--           authenticated#false#false#true   service_role#false#true#true
--           supabase_auth_admin#login=true#...#inherit=false
--           supabase_storage_admin#login=true#...#inherit=false
--   triggers jobs#trg_set_posted_at_default#55#O   (function set_posted_at_default)
--
--   object                    stack before this file                       vs production
--   anon on ai_processing_queue  SELECT  <- from the harness default-privileges rule   NOTHING
--   anon on ingest_runs          SELECT                                        NOTHING
--   anon on jobs                 SELECT                      (needs full DML)  RIUDF
--   authenticated on all three   SELECT                                        RIUDF
--   all 5 roles                  NOINHERIT                                     INHERIT for the API roles
--   supabase_auth_admin          NOLOGIN                                       LOGIN
--   supabase_storage_admin       NOLOGIN                                       LOGIN
--   jobs trigger                 jobs_set_posted_at_default                    trg_set_posted_at_default
--
-- WHY THIS IS NOT COSMETICS
-- -------------------------
-- Grants decide what a JWT-role request is ALLOWED to do, so a stack with different grants
-- than production cannot reproduce production's failure modes in either direction:
--   * too STRICT here (anon could not INSERT into jobs): an app-side anonymous write that
--     succeeds in production would fail here, and the failure would be misattributed to
--     the Worker under test;
--   * too LOOSE here (anon could SELECT ai_processing_queue and ingest_runs): a real
--     production over-exposure would be invisible in staging. ai_processing_queue carries
--     internal error text and ingest_runs carries pipeline counts — production keeps both
--     closed to the public role deliberately, and that is exactly the invariant a staging
--     mirror exists to catch.
-- The INHERIT difference changes role-membership resolution for a JWT request, and
-- LOGIN on supabase_auth_admin/storage_admin is what GoTrue and the Storage API need.
--
-- These statements REPRODUCE production. They do not "improve" it: tightening anon on jobs
-- would be a production behaviour change smuggled in as a staging fix.
--
-- ORDERING REQUIREMENT: scripts/staging-stack.mjs applies a blanket
-- `grant select on all tables in schema public to anon, authenticated` AFTER the migration
-- directories. That would silently re-open ai_processing_queue / ingest_runs to anon, so
-- the harness now runs that blanket BEFORE migrations/staging, making this file the last
-- word on grants. The test in test/unit/staging-bootstrap.test.ts asserts the resulting
-- shape, so if the harness is ever reordered again the suite fails instead of drifting.

-- ── 1. role attributes ──────────────────────────────────────────────────────
-- Cluster-wide, so they survive DROP DATABASE: a warm cluster needs ALTER, not just CREATE.
alter role anon              with nologin inherit;
alter role authenticated     with nologin inherit;
alter role service_role      with nologin inherit bypassrls;
alter role supabase_auth_admin    with login noinherit;
alter role supabase_storage_admin with login noinherit;

-- ── 2. table privileges ─────────────────────────────────────────────────────
-- jobs is the public-facing catalogue: production grants anon full DML and lets RLS
-- (policy `jobs are public`, qual = true) decide visibility, with the real restriction
-- living in lib/jobs/public-policy.ts in the application.
grant select, insert, update, delete, references on table public.jobs to anon;
grant select, insert, update, delete, references on table public.jobs to authenticated;
grant select, insert, update, delete, references on table public.ai_processing_queue to authenticated;
grant select, insert, update, delete, references on table public.ingest_runs to authenticated;

-- Internal tables are not reachable by the public role at all.
revoke all on table public.ai_processing_queue from anon;
revoke all on table public.ingest_runs from anon;

-- ...and revoke the DEFAULT-privileges rule too, or the next table anyone creates reopens
-- the same exposure without a single grant statement being written.
alter default privileges in schema public revoke select on tables from anon;

-- ── 3. column-level parity: type and default ────────────────────────────────
-- The four differences the old 4-aspect check could not see:
--
--   jobs.salary_min / salary_max   staging integer, PRODUCTION numeric
--     A feed that reports "$45.50 an hour" or "80000.50" is ROUNDED on this stack and
--     stored exactly in production. Any parity test comparing a decimal salary between the
--     two would then disagree for a reason that has nothing to do with the Worker. This is
--     the one column difference that can produce a wrong number rather than a wrong error.
--
--   ingest_runs.ok   staging DEFAULT false, PRODUCTION no default
--     With a silent default, a code path that forgets to set `ok` writes a row that reads
--     as a clean run. Production rejects the insert instead — which is the behaviour the
--     audit table exists to guarantee, so the default is dropped here.
--
--   ingest_runs.created_at   staging NOT NULL DEFAULT now, PRODUCTION NULLABLE DEFAULT now
--     Not NULL in staging means the column cannot be used to distinguish "row created" from
--     "row inserted with no created_at", matching production avoids a difference nobody
--     asked for.
-- numeric WITHOUT precision/scale: production's information_schema reports
-- numeric_precision = null, numeric_scale = null, i.e. unconstrained numeric. A
-- numeric(12,2) here would itself be drift — it would reject a salary someone typed with
-- three decimals, which production accepts.
alter table public.jobs     alter column salary_min type numeric using salary_min::numeric;
alter table public.jobs     alter column salary_max type numeric using salary_max::numeric;
alter table public.ingest_runs alter column ok drop default;
alter table public.ingest_runs alter column created_at drop not null;

-- ── 4. trigger identifier parity ────────────────────────────────────────────
-- This is a REAL semantic drift, not a naming one, and it took the switch to
-- pg_get_triggerdef() text to see it:
--
--   production  CREATE TRIGGER trg_set_posted_at_default BEFORE INSERT ON public.jobs ...
--   app chain   CREATE TRIGGER jobs_set_posted_at_default BEFORE INSERT OR UPDATE ON ...
--
-- Different NAME and different EVENT. Consequence of the event difference: in production a
-- later UPDATE that clears posted_at leaves it NULL, while on this stack the same UPDATE
-- would silently re-default it to now(). Any test that refreshed a job and compared
-- posted_at would then pass locally and behave differently in production.
--
-- Production is the schema authority, so staging mirrors production's form. PostgreSQL has
-- no ALTER TRIGGER ... RENAME, hence drop + recreate. The guard makes it re-runnable.
--
-- REPORTED, NOT FIXED HERE: the app's own migration file still says INSERT OR UPDATE, so a
-- fresh production deploy from that chain would reintroduce the update-time default. That is
-- an app-schema decision for the PR description, not something this staging file should
-- silently overrule.
do $$
begin
  if exists (select 1 from pg_trigger t join pg_class c on c.oid = t.tgrelid
              join pg_namespace n on n.oid = c.relnamespace
             where n.nspname = 'public' and c.relname = 'jobs'
               and t.tgname <> 'trg_set_posted_at_default' and not t.tgisinternal) then
    execute 'drop trigger jobs_set_posted_at_default on public.jobs';
    execute $trg$create trigger trg_set_posted_at_default before insert on public.jobs
             for each row execute function public.set_posted_at_default()$trg$;
  end if;
end $$;

-- COMMENT ON takes a plain string literal, not an expression: a `||` here is a syntax error
-- (it was, on the first run of this file).
comment on schema public is
  'NEXA staging bootstrap (rebuilt): migrations chain + 20261214 drift fix + 20261215 cf queue claim + 20261216 parity fix + 20261216b grant/role/column/trigger parity. NOT a copy of production data.';
