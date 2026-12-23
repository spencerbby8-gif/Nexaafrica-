-- Forward-only lockdown of the legacy intelligence tables and the mutating
-- intelligence RPCs.
--
-- Measured live state of production (ydjnobnddcevbwytdvyw) on 2026-12-23, via
-- pg_class / pg_policies / information_schema.role_table_grants /
-- has_function_privilege:
--
--   relation                 owner     relkind  rls   forced  policies
--   job_scores               postgres  r         off   off     0
--   job_evidence             postgres  r         off   off     0
--   job_moderation           postgres  r         off   off     0
--   job_investigations       postgres  r         off   off     0
--   job_intelligence_summary postgres  v         -     -       -
--
--   anon / authenticated hold DELETE,INSERT,REFERENCES,SELECT,TRIGGER,TRUNCATE,
--   UPDATE on all four tables. With RLS disabled, those grants are effective:
--   a request carrying only the public anon key can insert, rewrite, delete or
--   truncate the intelligence trail. All four tables are currently EMPTY
--   (count = 0), so no data has leaked *yet* — the exposure is write-path
--   integrity and availability, not disclosure.
--
--   anon can also EXECUTE deactivate_stale_jobs(), refresh_company_intelligence()
--   and aggregate_company_intelligence(). Application code only ever calls them
--   through createServiceClient() (lib/jobs/deactivateStale.ts,
--   lib/ai/admission.ts), so public EXECUTE is not required.
--
-- Why this migration exists in addition to 20261219030000_private_intelligence:
-- that file guards every statement with `to_regclass(...) is not null`, so it
-- silently records success on a database where the legacy tables do not exist
-- yet. Production ran it before those tables were created, the ledger recorded
-- it as applied, and the tables were never locked down. 20261220000000 then
-- re-asserts the contract but only after the 20260801-20261220 migration set,
-- which production has not applied. This migration is self-contained so the
-- live exposure can be closed without first replaying thirteen historical
-- migrations onto production.
--
-- Properties:
--   * idempotent — safe to re-run, and safe after 20261220000000 eventually
--     applies (it re-asserts the same postconditions);
--   * forward-only — no table or row data is modified;
--   * fails loudly — every relation it touches is checked after the change and
--     the transaction aborts if a postcondition does not hold;
--   * skips absent objects instead of resurrecting them (production must not be
--     given tables it never had), but records nothing as "success" for a
--     relation it did not verify.

do $lockdown$
declare
  t text;
  obj regclass;
  reader text;
  missing text[] := '{}';
begin
  foreach t in array array['job_scores','job_evidence','job_moderation','job_investigations'] loop
    obj := to_regclass('public.' || t);
    if obj is null then
      missing := missing || t;
      continue;
    end if;

    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('revoke all privileges on table public.%I from public, anon, authenticated, service_role', t);
    execute format('grant select, insert, update, delete on table public.%I to service_role', t);

    -- postconditions: lock is really on, and no client role kept a privilege
    if not exists (
      select from pg_class
      where oid = obj and relrowsecurity and relforcerowsecurity
    ) then
      raise exception 'RLS postcondition failed on public.%', t;
    end if;

    foreach reader in array array['anon','authenticated'] loop
      if has_table_privilege(reader, obj, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         or has_any_column_privilege(reader, obj, 'SELECT,INSERT,UPDATE,REFERENCES') then
        raise exception 'client role % retained a privilege on public.% after revoke', reader, t;
      end if;
    end loop;

    if not has_table_privilege('service_role', obj, 'SELECT')
       or not has_table_privilege('service_role', obj, 'INSERT')
       or not has_table_privilege('service_role', obj, 'UPDATE')
       or not has_table_privilege('service_role', obj, 'DELETE') then
      raise exception 'service_role lost DML on public.% — service paths would break', t;
    end if;
  end loop;

  -- The public summary view must read with the caller's rights, not the
  -- owner's, and must not be reachable with a client key either.
  if to_regclass('public.job_intelligence_summary') is not null then
    if (select relkind from pg_class where oid = to_regclass('public.job_intelligence_summary')) = 'v' then
      alter view public.job_intelligence_summary set (security_invoker = true);
    end if;
    revoke all privileges on table public.job_intelligence_summary from public, anon, authenticated, service_role;
    grant select on table public.job_intelligence_summary to service_role;
    if has_table_privilege('anon', 'public.job_intelligence_summary', 'SELECT')
       or has_table_privilege('authenticated', 'public.job_intelligence_summary', 'SELECT') then
      raise exception 'client role retained SELECT on public.job_intelligence_summary';
    end if;
    if not has_table_privilege('service_role', 'public.job_intelligence_summary', 'SELECT') then
      raise exception 'service_role lost SELECT on public.job_intelligence_summary';
    end if;
  end if;

  if cardinality(missing) > 0 then
    raise notice 'lockdown skipped absent relations: %', array_to_string(missing, ', ');
  end if;
end
$lockdown$;

-- Mutating intelligence RPCs: service_role only. These are invoked exclusively
-- through the service-role client, never with a user or anon key.
do $rpc_lockdown$
declare
  fn text;
  proc regprocedure;
begin
  foreach fn in array array[
    'public.deactivate_stale_jobs(integer,integer)',
    'public.refresh_company_intelligence()',
    'public.aggregate_company_intelligence()'
  ] loop
    proc := to_regprocedure(fn);
    if proc is null then
      -- Signature drift is a contract failure, not something to skip silently:
      -- the grant would then silently stay open under the new signature.
      raise exception 'expected function % is missing; refusing to report a partial lockdown', fn;
    end if;

    execute format('revoke all privileges on function %s from public, anon, authenticated', proc);
    execute format('grant execute on function %s to service_role', proc);

    if has_function_privilege('anon', proc, 'EXECUTE')
       or has_function_privilege('authenticated', proc, 'EXECUTE') then
      raise exception 'client role retained EXECUTE on %', fn;
    end if;
    if not has_function_privilege('service_role', proc, 'EXECUTE') then
      raise exception 'service_role lost EXECUTE on %', fn;
    end if;
  end loop;
end
$rpc_lockdown$;
