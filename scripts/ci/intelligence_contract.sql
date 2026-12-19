-- Disposable empty PostgreSQL 15+ only. psql -X -v reversed=1 -f scripts/ci/intelligence_contract.sql
-- Repeat with reversed=0. All changes roll back, including role creation.
\set ON_ERROR_STOP on
BEGIN;
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role BYPASSRLS;
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon,authenticated,service_role;
CREATE TABLE public.jobs(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),title text,company text,posted_at timestamptz);
ALTER TABLE public.jobs ENABLE ROW LEVEL SECURITY;
CREATE POLICY discovery_fixture ON public.jobs FOR SELECT USING(true);
\if :reversed
\ir ../../supabase/migrations/20261219030000_private_intelligence.sql
\endif
\ir ../../supabase/migrations/20260726235959_job_intelligence_system.sql
\if :reversed
DO $$ BEGIN
 IF (SELECT count(*) FROM pg_class WHERE relnamespace='public'::regnamespace AND relname IN ('job_evidence','job_scores','job_moderation','job_investigations') AND NOT relrowsecurity)<>4 THEN RAISE EXCEPTION 'Unexpected baseline'; END IF;
END $$;
\echo Reversed migration order reproduced missing RLS
\else
\ir ../../supabase/migrations/20261219030000_private_intelligence.sql
\endif
\ir ../../supabase/migrations/20261220000000_enforce_intelligence_contract.sql
\ir ../../supabase/migrations/20261220000000_enforce_intelligence_contract.sql
DO $$ BEGIN
 IF (SELECT count(*) FROM pg_class WHERE relnamespace='public'::regnamespace AND relname IN ('job_evidence','job_scores','job_moderation','job_investigations') AND relrowsecurity AND relforcerowsecurity)<>4 THEN RAISE EXCEPTION 'Missing forced RLS after repeat application'; END IF;
END $$;
SET LOCAL ROLE service_role;
INSERT INTO public.jobs(title) VALUES ('Synthetic');
INSERT INTO public.job_evidence(job_id,evidence_type,evidence_data,verification_status) SELECT id,'ats_data','{}','pending' FROM public.jobs;
INSERT INTO public.job_scores(job_id) SELECT id FROM public.jobs;
UPDATE public.job_scores SET trust_score=42;
INSERT INTO public.job_moderation(job_id,status) SELECT id,'pending' FROM public.jobs;
INSERT INTO public.job_investigations(job_id,investigation_type,findings,conclusions) SELECT id,'initial','{}','{}' FROM public.jobs;
DO $$ BEGIN
 IF (SELECT count(*) FROM public.job_intelligence_summary WHERE evidence_count=1 AND trust_score=42)<>1 THEN RAISE EXCEPTION 'Summary mismatch'; END IF;
END $$;
\echo Service fixture writes and invoker read OK
RESET ROLE;
CREATE FUNCTION public.check_discovery_fixture() RETURNS void LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE obj text;
BEGIN
 IF (SELECT count(*) FROM public.jobs)<>1 THEN RAISE EXCEPTION 'Discovery fixture failed'; END IF;
 FOREACH obj IN ARRAY ARRAY['job_evidence','job_scores','job_moderation','job_investigations','job_intelligence_summary'] LOOP
   IF has_table_privilege(current_user,format('public.%I',obj),'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') OR has_any_column_privilege(current_user,format('public.%I',obj),'SELECT,INSERT,UPDATE,REFERENCES') THEN RAISE EXCEPTION 'Role contract failed: %, %',current_user,obj; END IF;
 END LOOP;
 RAISE NOTICE '%: discovery OK; five private ACLs OK',current_user;
END $$;
SET LOCAL ROLE anon;
SELECT public.check_discovery_fixture();
RESET ROLE;
SET LOCAL ROLE authenticated;
SELECT public.check_discovery_fixture();
RESET ROLE;
ROLLBACK;
