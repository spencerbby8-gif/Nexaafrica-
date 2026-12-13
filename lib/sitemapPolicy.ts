import { JOB_VISIBILITY_WINDOW_DAYS } from '@/lib/jobs/freshness'

/**
 * [PHASE-3] What may enter the job sitemap — ONE indexability contract.
 *
 * A job URL is submitted to crawlers only when it is a legitimate, active,
 * publicly accessible listing:
 *   - active
 *   - eligible tier explicit|likely (restricted AND unknown are never indexed:
 *     unknown is never promoted, restricted must stay invisible)
 *   - flagged open to Africa (public-list contract)
 *   - not evidence-marked non-remote (Phase 2 hybrid/onsite write-back)
 *   - not a duplicate (duplicate_of unset)
 *   - fresh enough that /role/<slug> actually renders: `last_seen_at` inside
 *     the same window the feed uses (lib/jobs/freshness), and not expired
 *
 * The freshness window is deliberately shared with the feed. Previously the
 * sitemap used `posted_at` with a 90-day horizon while the feed used
 * `last_seen_at` with 30 days; jobs between the two horizons were advertised
 * to crawlers and then 404'd.
 *
 * The AI-restricted exclusion (job_ai_intelligence.africa_eligibility) is
 * applied on top at generation time in app/sitemaps/shared.ts.
 */

export const JOBS_PER_SITEMAP_CHUNK = 5000

/** Alias kept for callers/tests; now identical to the feed's visibility window. */
export const SITEMAP_JOB_MAX_AGE_DAYS = JOB_VISIBILITY_WINDOW_DAYS

export interface SitemapJobCandidate {
  slug: string | null
  last_seen_at: string | null
  created_at: string | null
  expires_at: string | null
}

/** Freshness/staleness gate for sitemap inclusion (dates only). */
export function isFreshJobForSitemap(
  job: SitemapJobCandidate,
  nowMs: number = Date.now(),
): boolean {
  if (!job.slug) return false
  if (job.expires_at) {
    const exp = new Date(job.expires_at).getTime()
    if (!Number.isNaN(exp) && exp < nowMs) return false
  }
  // Recency of observation, not the original posting date: a URL that
  // renders today is a URL crawlers can fetch today.
  const seenRaw = job.last_seen_at ?? job.created_at
  const seen = seenRaw ? new Date(seenRaw).getTime() : NaN
  if (Number.isNaN(seen)) return true // no date at all -> keep, lastModified falls back
  return seen >= nowMs - SITEMAP_JOB_MAX_AGE_DAYS * 86_400_000
}

/** How many job chunks the sitemap index needs (>=1 chunk always). */
export function jobChunkCount(totalIndexableJobs: number): number {
  return Math.max(1, Math.ceil(Math.max(0, totalIndexableJobs) / JOBS_PER_SITEMAP_CHUNK))
}


/**
 * Drop rows the AI layer will not promote (africa_eligibility other than
 * explicit/likely) and rows without a slug. Kept generic over the row shape so
 * the sitemap chunk builder and any future consumer share one contract.
 */
export function dropBlacklistedRows<T extends { id: string; slug: string | null }>(
  rows: T[],
  excludedIds: Set<string>,
): T[] {
  return rows.filter((r) => Boolean(r.slug) && !excludedIds.has(r.id))
}
