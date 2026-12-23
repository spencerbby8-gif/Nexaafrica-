import { NextRequest, NextResponse } from 'next/server'
import { isPipelineAuthorized, pipelineAuthConfigured } from '@/lib/server/auth'
import { bumpGeneration, cacheBucket, readGeneration } from '@/worker/r2-cache-store'

/**
 * Publish a new public-cache generation.
 *
 * Called by the background engine ONLY AFTER a weekly ingestion run finishes
 * successfully. Two properties matter:
 *
 *   1. Nothing is bumped on failure. The engine does not call this endpoint
 *      when a run fails, so the previous snapshot stays live and fresh — the
 *      "last known-good snapshot" is preserved by construction.
 *   2. Nothing is deleted and nothing is re-rendered here. Old entries keep
 *      being served as STALE while each one re-renders once, in the background,
 *      on its next request (single-flight per key). A Worker cannot re-enter
 *      itself over HTTP, so an in-endpoint "warm" pass would 404; doing the
 *      renders inline would charge their CPU to the caller's invocation. The
 *      stale-while-revalidate path is what makes publication cheap and
 *      storm-free.
 *
 * Auth: the same `Authorization: Bearer $CRON_SECRET` used by the other
 * pipeline endpoints (lib/server/auth.ts).
 */

export const dynamic = 'force-dynamic'

type Bucket = Parameters<typeof bumpGeneration>[0]

function bucket(): Bucket {
  // Prefer the binding the Worker entry registered on this request; fall back to
  // process.env in case the framework mirrors object bindings there.
  return (process.env as unknown as { CACHE_BODIES?: Bucket }).CACHE_BODIES ?? cacheBucket()
}

/**
 * Two callers may publish: the operator (CRON_SECRET, like every other pipeline
 * endpoint) and the background engine, which holds CACHE_PUBLISH_TOKEN — a
 * dedicated secret so the engine never needs the cron credential.
 */
function publishAuthorized(req: NextRequest): boolean {
  if (isPipelineAuthorized(req)) return true
  const token = (process.env as unknown as { CACHE_PUBLISH_TOKEN?: string }).CACHE_PUBLISH_TOKEN
  if (!token) return false
  const auth = req.headers.get('authorization') ?? ''
  return auth.length === `Bearer ${token}`.length && auth === `Bearer ${token}`
}

export async function POST(req: NextRequest) {
  if (!pipelineAuthConfigured() && !(process.env as unknown as { CACHE_PUBLISH_TOKEN?: string }).CACHE_PUBLISH_TOKEN) {
    return NextResponse.json({ error: 'No auth secret configured' }, { status: 500 })
  }
  if (!publishAuthorized(req)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const url = new URL(req.url)
  const dryRun = url.searchParams.get('dry') === '1'

  const before = await readGeneration(bucket())

  if (dryRun) {
    return NextResponse.json({ ok: true, dryRun: true, generation: before })
  }

  const generation = await bumpGeneration(bucket())

  return NextResponse.json({ ok: true, previousGeneration: before, generation })
}

export async function GET(req: NextRequest) {
  if (!publishAuthorized(req)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  return NextResponse.json({ ok: true, generation: await readGeneration(bucket()) })
}
