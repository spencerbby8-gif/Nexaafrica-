import { expect, it } from 'vitest'
import { applicationLink } from '@/lib/jobs/listing-labels'

it('reconstructs RSS query separators without changing identifiers or encoded values', () => {
  const base = 'https://weworkremotely.com/remote-jobs/example'
  const raw = `${base}?utm_source=rss&amp;utm_medium=feed&amp;utm_campaign=a%26b#x&amp;y=z`
  const actual = applicationLink('weworkremotely', raw)
  expect(actual).toBe(`${base}?utm_source=rss&utm_medium=feed&utm_campaign=a%26b#x&amp;y=z`)
  expect(applicationLink('weworkremotely', actual)).toBe(actual)
  expect(applicationLink(null, raw)).toBe(raw)
  expect(applicationLink(undefined, raw)).toBe(raw)
  expect(applicationLink('greenhouse', raw)).toBe(raw)
  expect(applicationLink('weworkremotely', base)).toBe(base)
})
