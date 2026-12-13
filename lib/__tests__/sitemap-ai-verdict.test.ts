import { describe, expect, it } from 'vitest'
import { dropBlacklistedRows } from '@/lib/sitemapPolicy'

/**
 * The sitemap must never advertise a URL that renders a 404. The detail route
 * hides a listing whenever its job_ai_intelligence row carries an
 * africa_eligibility other than explicit/likely — both 'restricted' (verified
 * closed) and 'unknown' (no usable verdict). Excluding only 'restricted' left
 * 111 advertised URLs that 404ed, so this filter is the last line of defence
 * before rows become <loc> entries.
 */
const row = (id: string, slug: string | null = 'slug') => ({
  id,
  slug,
  posted_at: '2026-10-28T04:55:54.136Z',
  last_seen_at: '2026-10-28T04:55:54.136Z',
  created_at: '2026-10-28T04:55:54.136Z',
  expires_at: null,
})

describe('sitemap AI-verdict exclusion', () => {
  it('drops rows whose intelligence verdict is not explicit/likely', () => {
    const rows = [row('keep-me'), row('restricted-me'), row('unknown-me')]
    const kept = dropBlacklistedRows(rows, new Set(['restricted-me', 'unknown-me']))
    expect(kept.map((r) => r.id)).toEqual(['keep-me'])
  })

  it('keeps every row when nothing is blacklisted', () => {
    const rows = [row('a'), row('b')]
    expect(dropBlacklistedRows(rows, new Set()).map((r) => r.id)).toEqual(['a', 'b'])
  })

  it('never emits a row without a slug', () => {
    expect(dropBlacklistedRows([row('no-slug', null), row('empty', '')], new Set())).toEqual([])
  })

  it('an empty exclusion set is not the same as a blanked-out filter', () => {
    expect(dropBlacklistedRows([row('a')], new Set(['a'])).length).toBe(0)
  })
})
