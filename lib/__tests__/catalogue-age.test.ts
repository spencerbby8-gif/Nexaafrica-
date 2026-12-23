import { expect, it } from 'vitest'
import { olderPublication, publication } from '@/lib/jobs/dates'

it('counts an old publication even when observed today, never a substituted date', () => {
  const now = Date.UTC(2026, 11, 19)
  const old = new Date(now - 91 * 86400000).toISOString()
  const current = new Date(now).toISOString()
  expect(olderPublication(publication({posted_at: old, created_at: current}, now), now)).toBe(true)
  expect(olderPublication(publication({posted_at: old, created_at: old}, now), now)).toBe(false)
  expect(olderPublication(new Date(now - 90 * 86400000).toISOString(), now)).toBe(false)
  expect(olderPublication('invalid', now)).toBe(false)
})
