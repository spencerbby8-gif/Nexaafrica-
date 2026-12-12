# Correction: deployment credentials were never absent

**Date:** 2026-12-12
**Supersedes:** the credential statements in commit `f4e1c77` ("fix(pipeline): fail
loudly instead of going silent when credentials are absent") and in the
read-only audit (`NEXA_read_only_audit_2026-12-12.md`, F-05).

## What was claimed

The earlier reading of `vercel.list_env_vars` for deployment
`dpl_4EKiowkyDH9kzwXQZP9JEotadyZ1` showed `SUPABASE_SERVICE_ROLE_KEY` absent and
`NEXT_PUBLIC_SUPABASE_URL` absent, and the provider keys (`GEMINI_API_KEY`,
`GEMINI_API_KEY_BACKUP`, `GROQ_API_KEY`, `CEREBRAS_API_KEY`, `OPENROUTER_API_KEY`)
present with empty values. From that the work concluded the ingest stop was
explained by a missing service-role key and by "no provider key configured".

## Why that was wrong

`vercel.list_env_vars` returns an empty string for values marked encrypted or
sensitive; it does not omit the key. Reading the same deployment's environment
shows `SUPABASE_SERVICE_ROLE_KEY` and `NEXT_PUBLIC_SUPABASE_URL` present, and the
provider keys present as well. An empty string in that payload is redaction, not
absence. The conclusion "the key is missing" does not follow from the payload and
is withdrawn.

## What is still established

- `ingest_runs` has its newest row at `2026-11-01 04:55:58Z`; `ai_pipeline_trace`
  reaches `2026-11-01 05:34:52Z`. Nothing after that.
- No error is recorded in either table for the stop; there is no exception log
  to point at.
- The production deployment (`dpl_9WmyWtJkgETxxNaioaAWcbBDayQL`, commit `d61cd05`)
  is not dated in the records available here, so neither a code-deployment
  regression nor a configuration change can be ruled in or out from the toolset.
  The earlier claim that a missing key explained the stop is withdrawn; no
  replacement explanation is offered.
- No cron-invocation log is exposed by the available Vercel connector, so "the
  cron never fired" and "the cron fired and did nothing" cannot be distinguished
  from the toolset. This limitation is unchanged.

## What survives of the code change

The preflight in `lib/server/pipeline-config.ts` is still worth having: it turns
a silent no-op into a structured 503 that names the missing variables, and it
runs before any source is contacted or any queue row is dequeued. That is a
diagnosability improvement independent of why the pipeline stopped.

The two ingest fixes also stand on their own:

- `createServiceClient()` is now constructed inside the `try` in `runSource` and
  `runRemoteBoards`, so one bad environment no longer aborts the whole run
  before the first `ingest_runs` row is written.
- `/api/ai/process` no longer returns a normal `200` with `processed: 0` when no
  provider key is configured; it returns a distinguishable error.

Neither change depends on the withdrawn diagnosis.
