import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  AI_DISQUALIFICATION_PREDICATE,
  isAiDisqualified,
  isAiRemoteDisqualified,
  isAiRestricted,
  resolveAfricaEligibility,
} from '@/lib/jobs/africa-eligibility'
import { isPublicJob } from '@/lib/jobs/public-policy'
import { JOBS_PER_SITEMAP_CHUNK } from '@/lib/sitemapPolicy'

/**
 * The blocker this guards: /role/data-scientist-fraud-moniepoint-africa
 * returned 404 while its row satisfied every database filter. The record has
 * africa_eligibility='explicit', location 'South Africa', is_flagged=false,
 * expires_at=null, last_seen_at inside the 90-day window — and an AI verdict of
 * `unknown`. The old predicate (`ai.africa_eligibility must be explicit/likely`)
 * treated an abstention as a rejection, so the detail route 404'd while the
 * sitemap still advertised the URL. One contract now governs all four surfaces.
 */
const base = {
  id: '00000000-0000-0000-0000-0000000000aa',
  slug: 'data-scientist-fraud-moniepoint-africa',
  title: 'Data Scientist (Fraud)',
  company: 'Moniepoint',
  location: 'South Africa',
  country: 'South Africa',
  description_md: 'We are hiring a data scientist for our fraud team.',
  eligibility: 'explicit',
  is_active: true,
  is_remote: true,
  is_open_to_africa: true,
  is_flagged: false,
  expires_at: null,
  last_seen_at: new Date().toISOString(),
  posted_at: new Date().toISOString(),
  aiIntelligence: {
    model_version: 'mistral:codestral-2508',
    africa_eligibility: 'unknown',
    africa_confidence: 0,
    remote_eligibility: 'fully_remote',
    remote_confidence: 40,
    quality_score: 38,
    overall_confidence: 32,
  },
} as any

describe('public eligibility contract — one rule for four surfaces', () => {
  it('renders the reported job: an unknown AI verdict is not a rejection', () => {
    expect(isPublicJob({ ...base })).toBe(true)
    // ...and the deterministic classification is what readers see.
    expect(resolveAfricaEligibility('unknown', 'explicit')).toBe('explicit')
  })

  it('still hides a genuine restriction', () => {
    expect(isPublicJob({ ...base, aiIntelligence: { ...base.aiIntelligence, africa_eligibility: 'restricted' } })).toBe(false)
    expect(isAiRestricted({ africa_eligibility: 'restricted' })).toBe(true)
    expect(isAiDisqualified({ africa_eligibility: 'restricted' })).toBe(true)
  })

  it('treats a missing intelligence row like an abstention, not like a rejection', () => {
    expect(isPublicJob({ ...base, aiIntelligence: null })).toBe(true)
    expect(isAiDisqualified(null)).toBe(false)
  })

  it('hides only high-confidence hybrid/onsite verdicts', () => {
    expect(isAiRemoteDisqualified({ remote_eligibility: 'hybrid', remote_confidence: 60 })).toBe(true)
    expect(isAiRemoteDisqualified({ remote_eligibility: 'onsite', remote_confidence: 95 })).toBe(true)
    expect(isAiRemoteDisqualified({ remote_eligibility: 'hybrid', remote_confidence: 45 })).toBe(false)
    expect(isPublicJob({ ...base, aiIntelligence: { ...base.aiIntelligence, remote_eligibility: 'hybrid', remote_confidence: 90 } })).toBe(false)
    expect(isPublicJob({ ...base, aiIntelligence: { ...base.aiIntelligence, remote_eligibility: 'hybrid', remote_confidence: 40 } })).toBe(true)
  })

  it('keeps the deterministic gates independent of any AI verdict', () => {
    const overrides: Array<[Record<string, unknown>, boolean]> = [
      [{ is_active: false }, false],
      [{ is_remote: false }, false],
      [{ is_flagged: true }, false],
      [{ expires_at: new Date(Date.now() - 60_000).toISOString() }, false],
      [{ last_seen_at: new Date(Date.now() - 91 * 86_400_000).toISOString() }, false],
      [{ eligibility: 'restricted' }, false],
      [{ is_open_to_africa: false }, false],
      [{ _queueStatus: 'rejected' }, false],
      [{ _queueError: 'Rejected: work authorization' }, false],
      [{ description_md: 'Must be authorized to work in the US.' }, false],
    ]
    for (const [override, expected] of overrides) {
      expect(isPublicJob({ ...base, ...override })).toBe(expected)
    }
  })

  it('never advertises a generic-location listing the detail route hides', () => {
    // 26 of the 115 sitemap URLs returned 404 for exactly this reason: location
    // 'Worldwide' classifies as `unknown`, so the deterministic gate rejects the
    // listing while the sitemap (DB filters + AI veto only) kept advertising it.
    expect(isPublicJob({ ...base, location: 'Worldwide' })).toBe(false)
  })

  it('exposes the same disqualification rule the SQL filters use', () => {
    expect(AI_DISQUALIFICATION_PREDICATE).toContain('africa_eligibility.eq.restricted')
    expect(AI_DISQUALIFICATION_PREDICATE).not.toContain('africa_eligibility.in')
    // The predicate must not be able to reclassify `unknown` as excluded.
    expect(isAiDisqualified({ africa_eligibility: 'unknown', remote_eligibility: 'unknown' })).toBe(false)
  })

  it('feeds, detail, sitemap and homepage share one implementation', () => {
    const root = process.cwd()
    const sitemap = readFileSync(join(root, 'app/sitemaps/shared.ts'), 'utf8')
    const queries = readFileSync(join(root, 'lib/queries.ts'), 'utf8')
    const detail = readFileSync(join(root, 'app/role/[slug]/page.tsx'), 'utf8')
    // Sitemap chunks and the homepage counter must subtract the same predicate.
    expect(sitemap).toContain('AI_DISQUALIFICATION_PREDICATE')
    expect(queries).toContain('AI_DISQUALIFICATION_PREDICATE')
    // The detail route must load through the shared public predicate.
    expect(detail).toContain('getJobBySlugWithAI')
    expect(queries).toContain('isPublicJob(result)')
    // The sitemap chunk builder must apply the same predicate before emitting
    // <loc> entries, not just the database filters.
    expect(sitemap).toContain('isPublicJob(')
    // The chunk size still has to leave headroom under the 50k protocol limit.
    expect(JOBS_PER_SITEMAP_CHUNK).toBeLessThanOrEqual(50_000)
  })
})
