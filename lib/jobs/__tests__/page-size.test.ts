/**
 * Page size contract for the paged job feed.
 *
 * The parser used to hard-code `limit: 10` and throw away `?limit=`, so every
 * page of /jobs showed ten roles no matter what the caller asked for, while the
 * API route only honoured a limit on the cursor path. These assertions pin the
 * new contract: default 20, explicit limit honoured, clamped to 1..100.
 */
import { describe, expect, it } from 'vitest'
import { parseSearch } from '@/lib/jobs/filters'

const parse = (qs: string) => parseSearch(new URLSearchParams(qs))

describe('feed page size', () => {
  it('defaults to 20 rows', () => {
    expect(parse('').limit).toBe(20)
    expect(parse('page=2').limit).toBe(20)
  })

  it('honours an explicit limit', () => {
    expect(parse('limit=50').limit).toBe(50)
    expect(parse('page=3&limit=24').limit).toBe(24)
  })

  it('clamps nonsense instead of trusting it', () => {
    expect(parse('limit=0').limit).toBe(20)      // 0 is falsy -> default
    expect(parse('limit=-5').limit).toBe(1)
    expect(parse('limit=100000').limit).toBe(100)
    expect(parse('limit=abc').limit).toBe(20)
  })
})
