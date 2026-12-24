import { countryRequirement } from '@/lib/eligibility-evidence'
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
  if (job.duplicate_of || /^(rejected|suppressed|removed|closed|blocked)$/i.test(job.moderation_status || '')) return false
  const seen = Date.parse(job.last_seen_at || '')
  if (seen > now || (job.expires_at && !Number.isFinite(Date.parse(job.expires_at)))) return false
  // Capped rotating feeds cannot prove removal. Withdraw from discovery after
  // two weeks without an observation; never deactivate the row on fetch error.
  if (['himalayas','weworkremotely','remoteok','remotive','greenhouse'].includes(job.source || '') && now - seen > 14 * 86400000) return false
  const location = job.location?.trim() || ''
  // Source-specific location vetoes were removed after measuring their real
  // cost against production data: the weworkremotely 'Worldwide' + no-expiry
  // rule hid 34 already-classified rows and the himalayas rule hid 54, purely
  // because the *location field* did not equal one of four literal tokens
  // ('Worldwide, Remote' and friends failed the string test). Both jobs were
  // already done by the shared policy below — `classifyEligibility` rejects a
  // bound location and requires explicit/likely evidence — so the hacks only
  // subtracted genuinely eligible roles. Region binding is now decided in one
  // place (`evaluateLocationPolicy`) for every source.
  if (/^(?:usa?|united states|asia|latin america|canada|europe|uk|australia)(?: only)?$/i.test(location)) return false
  if (job.is_active !== true || job.is_remote !== true || job.is_flagged === true) return false
  if (job.expires_at && new Date(job.expires_at).getTime() <= now) return false
  if (!isWithinVisibilityWindow(job.last_seen_at, now)) return false
  if (job.eligibility === 'restricted' || job.is_open_to_africa !== true) return false
  if (/^Rejected:/i.test(job._queueError || '') || job._queueStatus === 'rejected') return false
  const sourceVerdict = classifyEligibility(job.location, job.title, job.description_md)
  if (sourceVerdict !== 'explicit' && sourceVerdict !== 'likely') return false
  if (isAiDisqualified(job.aiIntelligence)) return false
  return !verifiedOnly || (!countryRequirement(job.description_md || '') && isVerifiedAfricaOpen(job.aiIntelligence))
}
