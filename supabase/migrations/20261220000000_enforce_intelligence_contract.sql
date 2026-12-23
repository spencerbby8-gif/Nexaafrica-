-- Forward only. Require the legacy schema; never record a successful no-op.
-- One atomic statement. The discovery policy on public.jobs is out of scope.
DO $contract$
DECLARE
  item text;
  obj regclass;
  reader text;
  summary boolean;
BEGIN
  PERFORM set_config('lock_timeout','3s',true);
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname='service_role' AND rolbypassrls) THEN
    RAISE EXCEPTION 'Expected Supabase service role semantics';
  END IF;
  FOREACH item IN ARRAY ARRAY['job_evidence','job_scores','job_moderation','job_investigations','job_intelligence_summary'] LOOP
    obj := format('public.%I',item)::regclass;
    summary := item='job_intelligence_summary';
    IF NOT EXISTS (SELECT FROM pg_catalog.pg_class WHERE oid=obj AND relkind=CASE WHEN summary THEN 'v'::"char" ELSE 'r'::"char" END AND pg_get_userbyid(relowner)='postgres') THEN
      RAISE EXCEPTION 'Review unexpected owner or object type: %',obj;
    END IF;
    IF summary THEN
      ALTER VIEW public.job_intelligence_summary SET (security_invoker=true);
    ELSE
      EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY',obj);
      EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY',obj);
    END IF;
    EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE %s FROM PUBLIC,anon,authenticated,service_role',obj);
    IF summary THEN
      GRANT SELECT ON public.job_intelligence_summary TO service_role;
    ELSE
      EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON TABLE %s TO service_role',obj);
    END IF;
    FOREACH reader IN ARRAY ARRAY['anon','authenticated'] LOOP
      IF has_table_privilege(reader,obj,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         OR has_any_column_privilege(reader,obj,'SELECT,INSERT,UPDATE,REFERENCES') THEN
        RAISE EXCEPTION 'Unexpected effective privileges for % on %',reader,obj;
      END IF;
    END LOOP;
    IF NOT has_table_privilege('service_role',obj,'SELECT') OR
       (NOT summary AND (NOT has_table_privilege('service_role',obj,'INSERT') OR NOT has_table_privilege('service_role',obj,'UPDATE') OR NOT has_table_privilege('service_role',obj,'DELETE'))) OR
       (summary AND has_table_privilege('service_role',obj,'INSERT,UPDATE,DELETE')) THEN
      RAISE EXCEPTION 'Service permissions do not match contract on %',obj;
    END IF;
    IF NOT EXISTS (SELECT FROM pg_catalog.pg_class WHERE oid=obj AND CASE WHEN summary THEN 'security_invoker=true'=ANY(reloptions) ELSE relrowsecurity AND relforcerowsecurity END) THEN
      RAISE EXCEPTION 'Catalog postcondition failed on %',obj;
    END IF;
  END LOOP;
END $contract$;
