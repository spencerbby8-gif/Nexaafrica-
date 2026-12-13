import { NextResponse } from 'next/server'
import { runDeactivateStale } from '@/lib/jobs/deactivateStale'
import { isPipelineAuthorized, pipelineAuthConfigured } from '@/lib/server/auth'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * Manual entry point for stale-job cleanup. It is folded into /api/ai/process
 * behind an explicit switch (`PIPELINE_STALE_DEACTIVATION_ENABLED`), not because
 * of a cron-count limit: Vercel documents 100 cron jobs per project on all plans
 * including Hobby. The historical "Hobby allows only 2 crons" note was wrong; the
 * real Hobby constraint is once-daily scheduling. Logic lives in
 * lib/jobs/deactivateStale so both paths share one implementation.
 */
export async function POST(req: Request) {
  if (!pipelineAuthConfigured()) {
    return NextResponse.json(
      { error: 'No auth secret configured (CRON_SECRET or INGEST_TOKEN)' },
      { status: 500 },
    )
  }
  if (!isPipelineAuthorized(req)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const url = new URL(req.url)
  const days = Number(url.searchParams.get('days')) || 60
  const notSeenDays = Number(url.searchParams.get('notSeenDays')) || 14

  try {
    const result = await runDeactivateStale(days, notSeenDays)
    return NextResponse.json({ ok: true, ...result, ranAt: new Date().toISOString() })
  } catch (e) {
    return NextResponse.json({ error: (e instanceof Error ? e.message : String(e)).slice(0, 300) }, { status: 500 })
  }
}

export const GET = POST
