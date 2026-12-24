import { describe, expect, it } from 'vitest'
import { isPublicJob } from '@/lib/jobs/public-policy'
import type { Job } from '@/lib/types'

const NOW = Date.parse('2026-12-21T12:00:00Z')

const base = {
  id: '00000000-0000-0000-0000-0000000000aa',
  title: 'Customer Support Specialist',
  company: 'Example',
  source: 'weworkremotely',
  source_id: 'weworkremotely:one',
  slug: 'support-example',
  is_active: true,
  is_remote: true,
  is_open_to_africa: true,
  eligibility: 'likely',
  location: 'Worldwide',
  country: 'Worldwide',
  description_md: 'We hire worldwide. Work from anywhere, any time zone.',
  posted_at: '2026-12-10T13:00:00Z',
  created_at: '2026-12-12T14:00:00Z',
  last_seen_at: '2026-12-20T11:00:00Z',
  expires_at: null,
  employment_type: 'unknown',
  apply_url: 'https://example.org/jobs/1',
} as unknown as Job

const visible = (j: Partial<Job> = {}) => isPublicJob({ ...base, ...j }, false, NOW)

describe('public feed location policy (no per-source vetoes)', () => {
  it('publishes a weworkremotely Worldwide role with no expiry once global evidence exists', () => {
    // Regression: this exact shape was hidden by a source-specific rule that
    // dropped every Worldwide/no-expiry WWR row (34 in production).
    expect(visible()).toBe(true)
    expect(visible({ expires_at: '2027-01-15T00:00:00Z' })).toBe(true)
  })

  it('publishes multi-token global locations that an exact-string test used to veto', () => {
    // 'Worldwide, Remote' failed the literal-token test but is plainly global.
    expect(visible({ source: 'himalayas', location: 'Worldwide, Remote' })).toBe(true)
    expect(visible({ source: 'himalayas', location: 'Remote - Anywhere in the World' })).toBe(true)
  })

  it('keeps region-bound postings out regardless of source', () => {
    expect(visible({ description_md: 'Remote - United States. We hire worldwide.' })).toBe(false)
    expect(visible({ description_md: 'You must be authorized to work in the US.' })).toBe(false)
    expect(
      visible({ description_md: 'We are looking for a Regional Director based in Germany. We hire worldwide.' }),
    ).toBe(false)
    expect(visible({ location: 'Europe Only', description_md: 'We hire worldwide.' })).toBe(false)
    expect(visible({ location: 'USA Only', description_md: 'We hire worldwide.' })).toBe(false)
  })

  it('does not resurrect rows the classifier never proved open', () => {
    // Location says Worldwide but nothing in the posting says so: stays unknown.
    expect(visible({ description_md: 'Support our customers. Answer tickets daily.' })).toBe(false)
    expect(visible({ eligibility: 'restricted' })).toBe(false)
    expect(visible({ is_open_to_africa: false })).toBe(false)
    // The stored tier can only veto: the gate re-derives eligibility from the
    // stored source text, so a stale `unknown` never hides a proven-global role
    // (and a stale `likely` never publishes an unproven one — case above).
    expect(visible({ eligibility: 'unknown' })).toBe(true)
  })

  it('does not revive stale, expired, duplicated or flagged rows', () => {
    expect(visible({ last_seen_at: '2026-12-06T00:00:00Z' })).toBe(false)
    expect(visible({ expires_at: '2026-12-20T00:00:00Z' })).toBe(false)
    expect(visible({ duplicate_of: 'parent' })).toBe(false)
    expect(visible({ is_flagged: true })).toBe(false)
  })
})
