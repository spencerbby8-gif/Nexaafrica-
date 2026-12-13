import { NextResponse } from 'next/server'
import { isPipelineAuthorized, pipelineAuthConfigured } from '@/lib/server/auth'
import { serviceClientConfigured } from '@/lib/server/pipeline-config'
import {
  listAllSourceKeys,
  listAtsSourceKeys,
  runAllSources,
  runAllTier1,
  runAtsFamily,
  runOneSource,
  type SourceResult,
} from '@/lib/ingest/run'
import { ATS_KINDS } from '@/lib/pipeline/execution-control'
import {
  BUDGETS,
  parseFlag,
  planIngestHandoff,
  resolveAutomation,
  resolveSourceSelection,
  resolveTrigger,
} from '@/lib/pipeline/execution-control'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

/**
 * Triggered by Vercel cron (daily) or manually with INGEST_TOKEN / CRON_SECRET.
 *
 * Recovery-safety contract (see lib/pipeline/execution-control.ts):
 *
 *  - `?source=ats:slug` runs EXACTLY that connector. An unknown or ambiguous
 *    key is a 400 listing the valid keys — never a fallback to the full tier,
 *    which is what the pre-patch route did for every request.
 *  - `?ats=greenhouse` runs one connector family.
 *  - `tier=1` (default, used by the cron path) is unchanged.
 *  - AI processing is NOT launched unless `autoAi=true` is passed AND
 *    PIPELINE_INGEST_AUTO_AI_ENABLED is on. The previous behaviour started a
 *    chain unconditionally whenever anything was inserted.
 *  - Scheduled invocations stop being schedulable when
 *    PIPELINE_INGEST_SCHEDULE_ENABLED is off (default off during recovery);
 *    manual authenticated calls keep working.
 *  - `stale=1` is reported but can never run from this route: it belongs to the
 *    AI route's explicit switch.
 */
async function handle(req: Request): Promise<Response> {
  if (!isPipelineAuthorized(req)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const automation = resolveAutomation()
  const trigger = resolveTrigger(req, process.env)
  const url = new URL(req.url)

  if (trigger === 'schedule' && !automation.ingestScheduleEnabled) {
    return NextResponse.json(
      {
        error: 'schedule_disabled',
        message:
          'Scheduled ingestion is disabled (PIPELINE_INGEST_SCHEDULE_ENABLED is off). No source was contacted. Manual calls with INGEST_TOKEN remain available; pass trigger=manual to run one deliberately.',
        automation,
      },
      { status: 423 },
    )
  }

  // ── Source selection: validated, never guessed ───────────────────
  const selection = resolveSourceSelection({
    source: url.searchParams.get('source'),
    ats: url.searchParams.get('ats'),
    tier: url.searchParams.get('tier'),
    catalogue: { sources: listAllSourceKeys(), atsKinds: ATS_KINDS },
  })
  if (!selection.ok) {
    return NextResponse.json(
      { error: selection.code, message: selection.message, allowed: selection.allowed },
      { status: selection.status },
    )
  }

  // ── Explicit opt-ins ─────────────────────────────────────────────
  const autoAiFlag = parseFlag(url.searchParams.get('autoAi'), false)
  if (!autoAiFlag.ok) {
    return NextResponse.json({ error: autoAiFlag.code, message: `autoAi: ${autoAiFlag.message}` }, { status: 400 })
  }
  const strictFlag = parseFlag(url.searchParams.get('strict'), false)
  if (!strictFlag.ok) {
    return NextResponse.json({ error: strictFlag.code, message: `strict: ${strictFlag.message}` }, { status: 400 })
  }

  // Preflight: a missing service-role key makes createServiceClient() throw
  // before the first source runs, which leaves zero ingest_runs rows and looks
  // exactly like "the cron never fired". Fail loudly and specifically instead.
  if (!serviceClientConfigured()) {
    return NextResponse.json(
      {
        error: 'service_client_not_configured',
        message:
          'NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must both be set in the Production environment. No source was contacted.',
        missing: [
          ...(process.env.NEXT_PUBLIC_SUPABASE_URL ? [] : ['NEXT_PUBLIC_SUPABASE_URL']),
          ...(process.env.SUPABASE_SERVICE_ROLE_KEY ? [] : ['SUPABASE_SERVICE_ROLE_KEY']),
        ],
      },
      { status: 503 },
    )
  }

  const started = Date.now()
  let results: SourceResult[]
  try {
    if (selection.mode === 'source') {
      results = await runOneSource(selection.source)
    } else if (selection.mode === 'ats') {
      results = await runAtsFamily(selection.ats)
    } else if (selection.tier === '1') {
      results = await runAllTier1()
    } else {
      results = await runAllSources()
    }
  } catch (e) {
    // Record the failure instead of letting the invocation die silently.
    return NextResponse.json(
      {
        error: 'ingest_failed',
        message: e instanceof Error ? e.message : String(e),
        selection,
        elapsedMs: Date.now() - started,
      },
      { status: 500 },
    )
  }
  const elapsedMs = Date.now() - started

  const totals = results.reduce(
    (acc, r) => {
      acc.fetched += r.fetched
      acc.inserted += r.inserted
      acc.skipped += r.skipped
      acc.rejected += r.rejected
      if (!r.ok) acc.failed += 1
      return acc
    },
    { fetched: 0, inserted: 0, skipped: 0, rejected: 0, failed: 0 },
  )

  // ── AI hand-off: opt-in, switched, budgeted ──────────────────────
  // Was: `if (totals.inserted > 0)` → POST /api/ai/process?batch=100&chain=0,
  // where chain=0 started a drain chain. One ingest could therefore launch an
  // unbounded AI run with no switch and no budget.
  const handoff = planIngestHandoff({
    inserted: totals.inserted,
    trigger,
    autoAiRequested: autoAiFlag.value,
    automation,
    elapsedMs,
  })

  let aiHandoff: { launched: boolean; batch: number; status: number | null; reason: string; error?: string } = {
    launched: false,
    batch: 0,
    status: null,
    reason: handoff.reason,
  }

  if (handoff.launch) {
    try {
      const drainUrl = new URL(req.url)
      drainUrl.pathname = '/api/ai/process'
      drainUrl.searchParams.set('batch', String(handoff.batch))
      // Bounded: never chain from an ingest-triggered drain.
      drainUrl.searchParams.set('chain', 'false')
      drainUrl.searchParams.set('trigger', 'manual')
      drainUrl.searchParams.set('stale', 'false')
      const auth = req.headers.get('authorization') ?? ''
      const ctrl = new AbortController()
      const t = setTimeout(() => ctrl.abort(), 4000)
      const res = await fetch(drainUrl.toString(), {
        method: 'POST',
        headers: { authorization: auth },
        signal: ctrl.signal,
      }).catch(() => null)
      clearTimeout(t)
      aiHandoff = {
        launched: true,
        batch: handoff.batch,
        status: res?.status ?? null,
        reason: handoff.reason,
        ...(res ? {} : { error: 'hand-off request did not complete' }),
      }
    } catch (e) {
      aiHandoff = {
        launched: false,
        batch: handoff.batch,
        status: null,
        reason: handoff.reason,
        error: e instanceof Error ? e.message : String(e),
      }
    }
  }

  const body = {
    ok: true,
    elapsedMs,
    trigger,
    automation,
    selection,
    sources: results.length,
    // A failure is a failure: when strict=true a non-ok source makes this a 502
    // so a recovery script cannot read a failed probe as a success.
    totals,
    budgets: { maxModelRequestsPerInvocation: BUDGETS.aiMaxModelRequestsPerInvocation },
    aiHandoff,
    // Kept for backwards compatibility with existing callers/log parsers.
    drainTriggered: aiHandoff.launched,
    results: results.slice(0, 100), // limit response size
  }

  if (strictFlag.value && totals.failed > 0) {
    return NextResponse.json(body, { status: 502 })
  }
  return NextResponse.json(body, { status: 200 })
}

export async function GET(req: Request) {
  return handle(req)
}
export async function POST(req: Request) {
  return handle(req)
}
