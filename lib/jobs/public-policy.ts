import type { Job } from '@/lib/types'
import { classifyEligibility } from '@/lib/ingest/normalize'
import { isVerifiedAfricaOpen } from '@/lib/ai/verified'
import { isWithinVisibilityWindow } from '@/lib/jobs/freshness'
import {
  AI_REMOTE_DISQUALIFY_CONFIDENCE,
  AI_DISQUALIFICATION_PREDICATE,
  isAiDisqualified,
  isAiRestricted,
  isAiRemoteDisqualified,
  resolveAfricaEligibility,
} from '@/lib/jobs/africa-eligibility'

export {
  AI_REMOTE_DISQUALIFY_CONFIDENCE,
  AI_DISQUALIFICATION_PREDICATE,
  isAiDisqualified,
  isAiRestricted,
  isAiRemoteDisqualified,
  resolveAfricaEligibility,
}

type PublicCandidate = Job & {
  aiIntelligence?: any
  _queueError?: string | null
  _queueStatus?: string | null
  is_stale?: boolean
}

/**
 * Single public-visibility predicate shared by the feed, job detail pages and
 * company pages. Freshness is delegated to `lib/jobs/freshness` so the feed,
 * the detail route and the sitemap cannot drift apart again.
 *
 * The AI layer can only veto, never grant: an explicit `restricted` verdict or a
 * high-confidence hybrid/onsite verdict hides the listing; `unknown` is neutral
 * and the deterministic classifier (explicit/likely, location, description)
 * decides. A missing intelligence row behaves the same way.
 */
export function isPublicJob(job: PublicCandidate, verifiedOnly = false, now = Date.now()): boolean {
  if (job.is_active !== true || job.is_remote !== true || job.is_flagged === true) return false
  if (job.expires_at && new Date(job.expires_at).getTime() <= now) return false
  if (!isWithinVisibilityWindow(job.last_seen_at, now)) return false
  if (job.eligibility === 'restricted' || job.is_open_to_africa !== true) return false
  if (/^Rejected:/i.test(job._queueError || '') || job._queueStatus === 'rejected') return false
  const sourceVerdict = classifyEligibility(job.location, job.title, job.description_md)
  if (sourceVerdict !== 'explicit' && sourceVerdict !== 'likely') return false
  if (isAiDisqualified(job.aiIntelligence)) return false
  return !verifiedOnly || isVerifiedAfricaOpen(job.aiIntelligence)
}
