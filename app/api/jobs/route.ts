import { publication } from '@/lib/jobs/dates'
import { NextRequest, NextResponse } from 'next/server'
import { getPublicJobsPage } from '@/lib/jobs/public-feed'
import { decodeJobCursor } from '@/lib/jobs/cursor'
import { parseSearch } from '@/lib/jobs/filters'
export const dynamic = 'force-dynamic'
export async function GET(request: NextRequest) {
  const p = request.nextUrl.searchParams
  const cursor = p.get('cursor')
  if (cursor) {
    try {
      decodeJobCursor(cursor)
    } catch {
      return NextResponse.json({ error: 'Invalid cursor' }, { status: 400 })
    }
  }
  const filters = parseSearch(p)
  if (!p.has('page') && !filters.sort) {
    delete filters.page
    filters.limit = Math.min(
      100,
      Math.max(1, Math.trunc(Number(p.get('limit')) || 20)),
    )
  } else if (cursor)
    return NextResponse.json(
      { error: 'Choose page or cursor' },
      { status: 400 },
    )
  try {
    const page = await getPublicJobsPage(filters, cursor)
    const jobs = page.jobs.map(job => ({ ...job, posted_at: publication(job) }))
    return NextResponse.json({...page,jobs}, {headers: {'Cache-Control': 'private, max-age=0, must-revalidate'}})
  } catch {
    return NextResponse.json({ error: 'Unable to load jobs' }, { status: 503 })
  }
}
