import { NextRequest, NextResponse } from 'next/server'
import { isPipelineAuthorized, pipelineAuthConfigured } from '@/lib/server/auth'
import { bumpGeneration, readGeneration } from '@/worker/r2-cache-store'

/**
 * Publish a new public-cache generation.
 *
 * Called by the background engine ONLY AFTER a weekly ingestion run finishes
 * successfully. Two properties matter:
 *
 *   1. Nothing is bumped on failure. The engine does not call this endpoint
 *      when a run fails, so the previous snapshot stays live and fresh — the
 *      "last known-good snapshot" is preserved by construction.
 *   2. Nothing is deleted. Old entries remain readable and are served as STALE
 *      while they re-render one at a time, so a publication never empties the
 *      cache and never causes a render stampede.
 *
 * Auth: the same `Authorization: Bearer $CRON_SECRET` used by the other
 * pipeline endpoints (lib/server/auth.ts).
 */

export const dynamic = 'force-dynamic'

const WARM_PATHS = ['/', '/jobs', '/companies', '/sitemaps.xml', '/sitemaps/core', '/how-it-works']
const MAX_WARM = 20

type Bucket = Parameters<typeof bumpGeneration>[0]

function bucket(): Bucket {
  return (process.env as unknown as { CACHE_BODIES?: Bucket }).CACHE_BODIES
}

export async function POST(req: NextRequest) {
  if (!pipelineAuthConfigured()) {
    return NextResponse.json({ error: 'No auth secret configured' }, { status: 500 })
  }
  if (!isPipelineAuthorized(req)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const url = new URL(req.url)
  const dryRun = url.searchParams.get('dry') === '1'
  const warm = url.searchParams.get('warm') === '1'

  const before = await readGeneration(bucket())

  if (dryRun) {
    return NextResponse.json({ ok: true, dryRun: true, generation: before, warm })
  }

  const generation = await bumpGeneration(bucket())

  const warmed: string[] = []
  const failed: Array<{ path: string; status: number | string }> = []

  if (warm) {
    const origin = new URL(req.url).origin
    const paths = [...WARM_PATHS]
    // The few job pages a visitor is most likely to land on first. Bounded on
    // purpose: warming all 15k role pages would be a self-inflicted stampede.
    try {
      const feed = await fetch(`${origin}/api/jobs?limit=14`, {
        headers: { 'user-agent': 'nexa-cache-warm/1.0', accept: 'application/json' },
      })
      if (feed.ok) {
        const data = (await feed.json()) as { jobs?: Array<{ slug?: string }> }
        for (const job of data.jobs ?? []) {
          if (job.slug) paths.push(`/role/${job.slug}`)
        }
      }
    } catch {
      // Warming is best-effort; a missing feed only means fewer warm pages.
    }

    for (const path of paths.slice(0, MAX_WARM)) {
      try {
        const res = await fetch(origin + path, {
          headers: { 'user-agent': 'nexa-cache-warm/1.0', accept: 'text/html' },
        })
        if (res.ok) {
          warmed.push(path)
          // Drain the body so the render completes and the entry is stored.
          await res.arrayBuffer()
        } else {
          failed.push({ path, status: res.status })
        }
      } catch (error) {
        failed.push({ path, status: error instanceof Error ? error.message : 'error' })
      }
    }
  }

  return NextResponse.json({ ok: true, previousGeneration: before, generation, warm, warmed, failed })
}

export async function GET(req: NextRequest) {
  if (!isPipelineAuthorized(req)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  return NextResponse.json({ ok: true, generation: await readGeneration(bucket()) })
}
