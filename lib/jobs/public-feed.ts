import { mentionsLocation } from './listing-labels'
import 'server-only'
import { sourceRecord } from './source-record'
import { publication } from './dates'
import { truthVeto } from '@/lib/research/truth-query'
import { createClient } from '@/lib/supabase/server'
import {
  getAIIntelligenceWithQueueStatus,
  type JobWithAI,
} from '@/lib/ai/queries'
import type { Job, JobFilters } from '@/lib/types'
import { JOB_COLUMNS } from './columns'
import { decodeJobCursor, encodeJobCursor } from './cursor'
import { isPublicJob } from './public-policy'
import { isStaleListing, visibilityCutoffIso } from './freshness'

/** One contract for SSR and continuation. Stable posted_at + id order, with the
 * cursor anchored to the last examined row, never a discarded display window. */
export async function getPublicJobsPage(
  filters: JobFilters = {},
  cursor: string | null = null,
) {
  const supabase = await createClient()
  const limit = Math.min(100, Math.max(1, Number(filters.limit) || 20))
  // Numbered discovery pages and legacy cursor feeds share the same SQL and vetoes.
  const numbered = filters.page !== undefined
  const skip = ((filters.page || 1) - 1) * limit
  const ascending = filters.sort === 'oldest'
  const seen = new Set<string>()
  let matched = 0
  let exhausted = false
  const jobs: JobWithAI<Job>[] = []
  let anchor = cursor ? decodeJobCursor(cursor) : null
  let hasMore = false
  for (
    let window = 0;
    window < 20 && (numbered || jobs.length < limit);
    window++
  ) {
    let query = supabase
      .from('jobs')
      .select(JOB_COLUMNS)
      .eq('is_active', true)
      .eq('is_remote', true)
      .eq('is_open_to_africa', true)
      .not('eligibility', 'eq', 'restricted')
      .gte('last_seen_at', visibilityCutoffIso())
    if (filters.sort === 'company' || filters.sort === 'title')
      query = query.order(filters.sort, { ascending: true })
    query = query.order('posted_at', { ascending }).order('id', { ascending })
    if (numbered) query = query.range(window * 100, window * 100 + 99)
    else query = query.limit(100)
    if (!numbered && anchor)
      query = query.or(
        `posted_at.lt.${anchor.posted_at},and(posted_at.eq.${anchor.posted_at},id.lt.${anchor.id})`,
      )
    if (filters.level) query = query.ilike('title', `%${filters.level}%`)
    if (filters.category) query = query.eq('category', filters.category)
    if (filters.usdOnly)
      query = query.or(
        'salary_currency.eq.USD,and(salary_currency.is.null,salary_range.ilike.%USD%)',
      )
    if (filters.freshDays && filters.freshDays > 0)
      query = query.gte(
        'posted_at',
        new Date(Date.now() - filters.freshDays * 86400000).toISOString(),
      )
    if (filters.location)
      query = query.ilike(
        'location',
        `%${filters.location.replace(/[%_*\\]/g, ' ')}%`,
      )
    if (filters.annual)
      query = query
        .eq('salary_currency', 'USD')
        .in('salary_period', ['year', 'annual', 'yearly', 'annually'])
        .gte('salary_min', filters.annual)
    if (filters.q) {
      // Never interpolate raw PostgREST syntax into an OR expression.
      const safe = filters.q.replace(/[^\p{L}\p{N}+# .-]/gu, ' ').trim()
      if (!safe)
        return { jobs, hasMore: false, nextCursor: null, total: 0, matched: 0 }
      for (const term of safe.split(/\s+/).slice(0, 10)) {
        query = query.or(
          ['title', 'company', 'description_md']
            .map((k) => `${k}.ilike."%${term}%"`)
            .join(','),
        )
      }
    }
    const { data, error } = await query
    if (error) throw new Error('Job feed query failed')
    const rows = (data || []) as unknown as Job[]
    if (!rows.length) {
      exhausted = true
      hasMore = false
      break
    }
    const { aiMap, queueStatus, queueError } =
      await getAIIntelligenceWithQueueStatus(rows.map((j) => j.id))
    const veto = filters.verifiedOnly
      ? await truthVeto(rows.map((j) => j.id))
      : null
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]
      anchor = { posted_at: row.posted_at, id: row.id }
      const job = {
        ...sourceRecord(row),
        aiIntelligence: aiMap.get(row.id) || null,
        _queueStatus: queueStatus.get(row.id) || null,
        _queueError: queueError.get(row.id) || null,
        is_stale: isStaleListing(row.last_seen_at),
      }
      if (filters.country && !mentionsLocation(job,filters.country)) continue
      if (filters.employmentType && job.employment_type !== filters.employmentType) continue
      if (filters.freshDays && filters.freshDays > 0 &&
          !(Date.parse(publication(job) || '') >= Date.now() - filters.freshDays * 86400000)) continue
      if (
        filters.level &&
        !row.title
          .toLowerCase()
          .split(/[^a-z]+/)
          .includes(filters.level)
      )
        continue
      if (
        !seen.has(row.slug || row.id) &&
        !veto?.has(row.id) &&
        isPublicJob(job, filters.verifiedOnly)
      ) {
        seen.add(row.slug || row.id)
        if (matched++ >= skip && jobs.length < limit) jobs.push(job)
      }
      if (numbered) continue
      hasMore = i < rows.length - 1 || rows.length === 100
      if (jobs.length === limit) break
    }
    if (rows.length < 100) {
      exhausted = true
      break
    }
    if (numbered ? matched > skip + limit : jobs.length === limit) break
  }
  if (numbered) {
    if (!exhausted && matched <= skip + limit)
      throw new Error('Search window exceeded; narrow your filters')
    return {
      jobs,
      hasMore: matched > skip + limit,
      nextCursor: null,
      total: exhausted ? matched : null,
      matched,
    }
  }
  return {
    jobs,
    total: hasMore ? null : matched,
    matched,
    nextCursor: hasMore && anchor ? encodeJobCursor(anchor) : null,
    hasMore,
  }
}
