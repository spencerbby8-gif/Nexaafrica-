import { NextResponse } from 'next/server'
import { isPipelineAuthorized, pipelineAuthConfigured } from '@/lib/server/auth'
import { pipelinePreflight } from '@/lib/server/pipeline-config'
import { BUDGETS, AUTOMATION_ENV, resolveAutomation } from '@/lib/pipeline/execution-control'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * Read-only pipeline control surface.
 *
 * Why it exists: the release decided to ship with scheduled automation OFF.
 * "Is it actually off in production?" was previously unanswerable without
 * reading deployment logs or triggering a run. This returns the *effective*
 * switches the routes will apply, plus the budgets they will enforce.
 *
 * It reads presence, never values. It performs no model call, no query against
 * application tables, and no write. Authenticated like the other pipeline
 * routes so the operational posture is not public.
 */
export async function GET(req: Request) {
  if (!pipelineAuthConfigured()) {
    return NextResponse.json({ error: 'No auth secret configured (CRON_SECRET or INGEST_TOKEN)' }, { status: 500 })
  }
  if (!isPipelineAuthorized(req)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const preflight = pipelinePreflight()
  const automation = resolveAutomation()

  return NextResponse.json({
    ok: true,
    automation,
    envKeys: AUTOMATION_ENV,
    defaults: {
      note: 'Unset switches resolve to false (fail-safe): scheduled automation off, ingest-launched AI off, stale deactivation off.',
    },
    budgets: BUDGETS,
    preflight: {
      ok: preflight.ok,
      missing: preflight.missing,
      configured: {
        cronSecret: preflight.configured.cronSecret,
        ingestToken: preflight.configured.ingestToken,
        serviceClient: preflight.configured.serviceClient,
        providerCount: preflight.configured.providerCount,
      },
    },
    endpoints: {
      ingest: {
        method: 'GET|POST /api/ingest/run',
        auth: 'Authorization: Bearer $INGEST_TOKEN (or $CRON_SECRET)',
        modes: [
          '?source=ats:slug — exactly one connector',
          '?ats=greenhouse — one connector family',
          '?tier=1 — full tier (cron path, unchanged)',
        ],
        aiHandoff: 'off unless autoAi=true AND PIPELINE_INGEST_AUTO_AI_ENABLED=on',
        scheduleGate: 'scheduled calls return 423 unless PIPELINE_INGEST_SCHEDULE_ENABLED=on; pass trigger=manual to run deliberately',
      },
      ai: {
        method: 'GET|POST /api/ai/process',
        auth: 'Authorization: Bearer $CRON_SECRET (or $INGEST_TOKEN)',
        default: 'bounded: one batch, returns, never self-invokes',
        batchCeilings: { manual: BUDGETS.aiManualBatchMax, scheduled: BUDGETS.aiScheduledBatchMax },
        // Must reflect the master switch, not just the per-call rules: an
        // operator reading this endpoint to decide whether chaining is available
        // would otherwise be told "requires chain=true AND schedule switch" while
        // BUDGETS.chainEnabled=false rejects chain=true for EVERY trigger.
        chaining: BUDGETS.chainEnabled
          ? 'enabled: scheduled chaining requires chain=true AND PIPELINE_AI_SCHEDULE_ENABLED=on'
          : 'DISABLED (BUDGETS.chainEnabled=false): chain=true is rejected with 400 chain_disabled for every trigger',
        stale: 'skipped unless stale=true AND PIPELINE_STALE_DEACTIVATION_ENABLED=on',
      },
    },
  })
}
