/**
 * The feed cursor must page in the direction the feed is sorted.
 *
 * Production symptom: `/api/jobs?sort=oldest` walked to page 2 with a `lt`
 * anchor on an ascending feed, re-read rows it had already returned, deduped them
 * away and came back with 10 listings instead of the ~150 that qualify.
 */
import { describe, expect, it } from 'vitest'

// The helper lives in the pure cursor module, so it can be tested without the
// Next server runtime (`public-feed` imports `server-only`).
import { buildAnchorClause } from '@/lib/jobs/cursor'

const anchor = { posted_at: '2026-12-01T00:00:00.000Z', id: 'abc' }

describe('feed cursor direction', () => {
  it('pages backwards for the default newest-first feed', () => {
    const clause = buildAnchorClause(anchor, false)
    expect(clause).toBe(
      `posted_at.lt.${anchor.posted_at},and(posted_at.eq.${anchor.posted_at},id.lt.${anchor.id})`,
    )
  })

  it('pages forwards for sort=oldest', () => {
    const clause = buildAnchorClause(anchor, true)
    expect(clause).toBe(
      `posted_at.gt.${anchor.posted_at},and(posted_at.eq.${anchor.posted_at},id.gt.${anchor.id})`,
    )
  })

  it('never mixes directions inside one clause', () => {
    for (const ascending of [true, false]) {
      const clause = buildAnchorClause(anchor, ascending)
      const ops = [...clause.matchAll(/\.(lt|gt)\./g)].map((m) => m[1])
      expect(new Set(ops).size, clause).toBe(1)
      expect(ops[0]).toBe(ascending ? 'gt' : 'lt')
    }
  })
})
