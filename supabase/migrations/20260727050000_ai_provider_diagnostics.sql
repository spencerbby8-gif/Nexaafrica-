-- Nexa AI gateway diagnostics — persistent provider failure tracking
-- Records every provider call attempt so we can audit:
--   1. Which providers fail / succeed
--   2. Why (HTTP status, error code, message)
--   3. How long each call takes
--   4. Retry counts and failover paths
-- Used by the instrumented gateway (lib/ai/gateway.ts).

CREATE TABLE IF NOT EXISTS public.ai_provider_log (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id          uuid REFERENCES public.jobs(id) ON DELETE CASCADE,
  agent_id        text NOT NULL,
  provider        text NOT NULL,
  model           text NOT NULL,
  event           text NOT NULL CHECK (event IN ('attempt','success','failure')),
  http_status     int,
  error_code      text,
  error_message   text,
  error_body      text,
  retry_count     int NOT NULL DEFAULT 0,
  duration_ms     int,
  prompt_len      int,
  response_len    int,
  fallback_used   boolean NOT NULL DEFAULT false,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_provider_log_job_id_idx     ON public.ai_provider_log (job_id);
CREATE INDEX IF NOT EXISTS ai_provider_log_provider_idx   ON public.ai_provider_log (provider, event);
CREATE INDEX IF NOT EXISTS ai_provider_log_created_at_idx ON public.ai_provider_log (created_at DESC);
ALTER TABLE public.ai_provider_log ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "ai_provider_log public read" ON public.ai_provider_log;
CREATE POLICY "ai_provider_log public read"
  ON public.ai_provider_log FOR SELECT
  USING (true);
