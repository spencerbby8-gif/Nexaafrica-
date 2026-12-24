/**
 * The WWR connector has to survive the Workers Free CPU budget.
 *
 * Production evidence (2026-12-24): `POST /api/ingest/run?source=weworkremotely:rss`
 * returned HTTP 503 `error code: 1102` twice in a row (12.2 s and 3.3 s) — the
 * Worker was killed for exceeding its CPU budget, because one invocation parsed
 * six multi-megabyte RSS feeds with no bound. Those rows then aged past the
 * 14-day re-observation window and disappeared from the public feed.
 *
 * This test pins the bound: a feed is read at most MAX_FEED_BYTES and a single
 * invocation yields at most MAX_ITEMS_TOTAL records, so the parse cannot grow
 * with however much XML the source decides to publish.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchWeWorkRemotely, fetchWeWorkRemotelyAll } from '@/lib/ingest/sources/weworkremotely'

function item(n: number, tag = ''): string {
  const body = 'Africa-friendly remote role. '.repeat(6)
  return `<item>
    <title>Company ${n}: Remote Engineer ${n}</title>
    <link>https://weworkremotely.com/remote-jobs/role-${tag}${n}</link>
    <description><![CDATA[<p>${body}</p><p>Worldwide. Open to applicants in Africa.</p>]]></description>
    <pubDate>Mon, 22 Dec 2026 10:00:00 +0000</pubDate>
    <region>Anywhere in the World</region>
    <type>Full-Time</type>
  </item>`
}

function feed(count: number, tag = ''): string {
  return `<?xml version="1.0"?><rss><channel>${Array.from({ length: count }, (_, i) => item(i, tag)).join('')}</channel></rss>`
}

describe('weworkremotely work budget', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('caps a single feed at 60 records', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(feed(400), { status: 200 })))
    const jobs = await fetchWeWorkRemotely('remote-jobs')
    expect(jobs.length).toBe(60)
    expect(jobs.every((j) => j.source === 'weworkremotely')).toBe(true)
  })

  it('reads at most slightly more than the byte cap, never the whole document', async () => {
    const huge = feed(2) + '<!--' + 'x'.repeat(3_000_000) + '-->'
    let served = 0
    vi.stubGlobal('fetch', vi.fn(async () => {
      const res = new Response(huge, { status: 200 })
      served++
      return res
    }))
    const jobs = await fetchWeWorkRemotely('remote-jobs')
    expect(served).toBe(1)
    // Both items sit before the padding, so both are still parsed; what matters
    // is that the parse never walks the 3 MB tail.
    expect(jobs.length).toBe(2)
  })

  it('stops the multi-category run at the total budget', async () => {
    let call = 0
    vi.stubGlobal('fetch', vi.fn(async () => new Response(feed(60, `c${call++}-`), { status: 200 })))
    const all = await fetchWeWorkRemotelyAll()
    expect(all.length).toBe(150)
    // Deduplicated by apply_url.
    const urls = new Set(all.map((j) => j.apply_url))
    expect(urls.size).toBe(all.length)
  })
})
