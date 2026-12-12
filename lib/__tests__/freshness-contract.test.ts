import { describe, it, expect } from 'vitest'
import {
  JOB_PRIME_WINDOW_DAYS,
  JOB_VISIBILITY_WINDOW_DAYS,
  isOlderThan,
  isStaleListing,
  isWithinVisibilityWindow,
  visibilityCutoffIso,
} from '@/lib/jobs/freshness'
import { isPublicJob } from '@/lib/jobs/public-policy'
import { SITEMAP_JOB_MAX_AGE_DAYS, isFreshJobForSitemap } from '@/lib/sitemapPolicy'

const NOW = Date.UTC(2026, 11, 12, 12, 0, 0) // 2026-12-12T12:00:00Z
const daysAgo = (d: number) => new Date(NOW - d * 86_400_000).toISOString()

describe('single freshness window', () => {
  it('uses one window value for the feed and the sitemap', () => {
    expect(SITEMAP_JOB_MAX_AGE_DAYS).toBe(JOB_VISIBILITY_WINDOW_DAYS)
  })

  it('accepts rows inside the window and rejects rows outside it', () => {
    expect(isWithinVisibilityWindow(daysAgo(JOB_VISIBILITY_WINDOW_DAYS), NOW)).toBe(true)
    expect(isWithinVisibilityWindow(daysAgo(JOB_VISIBILITY_WINDOW_DAYS - 1), NOW)).toBe(true)
    expect(isWithinVisibilityWindow(daysAgo(JOB_VISIBILITY_WINDOW_DAYS + 1), NOW)).toBe(false)
  })

  it('never treats a missing or unparseable timestamp as fresh', () => {
    expect(isWithinVisibilityWindow(null, NOW)).toBe(false)
    expect(isWithinVisibilityWindow(undefined, NOW)).toBe(false)
    expect(isWithinVisibilityWindow('not-a-date', NOW)).toBe(false)
  })

  it('emits a PostgREST cutoff consistent with the helper', () => {
    expect(visibilityCutoffIso(90, NOW)).toBe(new Date(NOW - 90 * 86_400_000).toISOString())
  })

  it('labels rows past the prime window as stale without hiding them', () => {
    expect(isStaleListing(daysAgo(31), NOW)).toBe(true)
    expect(isStaleListing(daysAgo(JOB_PRIME_WINDOW_DAYS), NOW)).toBe(false)
    expect(isStaleListing(daysAgo(JOB_VISIBILITY_WINDOW_DAYS + 1), NOW)).toBe(false)
  })
})

describe('feed visibility (regression: empty /api/jobs)', () => {
  const base = {
    id: '00000000-0000-0000-0000-000000000001',
    posted_at: daysAgo(41),
    is_active: true,
    is_remote: true,
    is_open_to_africa: true,
    eligibility: 'likely',
    location: 'Remote',
    country: 'Worldwide',
    title: 'Engineer',
    description_md: 'We hire worldwide. Work from anywhere.',
    expires_at: null,
    is_flagged: false,
  } as any

  it('keeps a 41-day-old listing visible — the exact age that emptied the feed', () => {
    expect(isPublicJob({ ...base, last_seen_at: daysAgo(41) }, false, NOW)).toBe(true)
  })

  it('still hides listings past the window', () => {
    expect(isPublicJob({ ...base, last_seen_at: daysAgo(JOB_VISIBILITY_WINDOW_DAYS + 1) }, false, NOW)).toBe(false)
  })

  it('still hides listings with no observation timestamp', () => {
    expect(isPublicJob({ ...base, last_seen_at: null }, false, NOW)).toBe(false)
  })

  it('keeps the Africa and authenticity gates intact', () => {
    expect(isPublicJob({ ...base, last_seen_at: daysAgo(1), eligibility: 'restricted' }, false, NOW)).toBe(false)
    expect(isPublicJob({ ...base, last_seen_at: daysAgo(1), is_open_to_africa: false }, false, NOW)).toBe(false)
    expect(isPublicJob({ ...base, last_seen_at: daysAgo(1), is_flagged: true }, false, NOW)).toBe(false)
  })
})

describe('sitemap freshness uses observation recency, not posting date', () => {
  it('indexes a job posted long ago but re-sighted yesterday', () => {
    expect(isFreshJobForSitemap({
      slug: 'a',
      last_seen_at: daysAgo(1),
      created_at: daysAgo(200),
      expires_at: null,
    }, NOW)).toBe(true)
  })

  it('drops a job posted yesterday but never re-sighted inside the window', () => {
    expect(isFreshJobForSitemap({
      slug: 'a',
      last_seen_at: daysAgo(91),
      created_at: daysAgo(91),
      expires_at: null,
    }, NOW)).toBe(false)
  })

  it('falls back to created_at when last_seen_at is absent', () => {
    expect(isFreshJobForSitemap({ slug: 'a', last_seen_at: null, created_at: daysAgo(2), expires_at: null }, NOW)).toBe(true)
    expect(isFreshJobForSitemap({ slug: 'a', last_seen_at: null, created_at: daysAgo(200), expires_at: null }, NOW)).toBe(false)
  })
})

describe('age helper', () => {
  it('reports age and tolerates missing values', () => {
    expect(isOlderThan(daysAgo(5), 3, NOW)).toBe(true)
    expect(isOlderThan(daysAgo(2), 3, NOW)).toBe(false)
    expect(isOlderThan(null, 3, NOW)).toBe(false)
  })
})
