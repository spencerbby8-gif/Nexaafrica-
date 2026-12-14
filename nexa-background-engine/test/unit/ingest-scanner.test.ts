import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  locateJsonArrayStart,
  scanJsonItems,
  scanRssItems,
  type ItemSpan,
} from '../../src/ingest/feed-scan'

const FEEDS = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures')
const DECODER = new TextDecoder('utf-8')

function rssRefSpans(xml: string): ItemSpan[] {
  const enc = new TextEncoder()
  const out: ItemSpan[] = []
  const itemRe = /<item>([\s\S]*?)<\/item>/gi
  let m: RegExpExecArray | null
  while ((m = itemRe.exec(xml)) !== null) {
    out.push({
      start: enc.encode(xml.slice(0, m.index + '<item>'.length)).length,
      end: enc.encode(xml.slice(0, m.index + m[0].length - '</item>'.length)).length,
    })
  }
  return out
}

/** Windowed scan loop: mirrors how the workflow reads R2 in bounded windows. */
function scanJsonAll(buf: Uint8Array, windowBytes = 1024 * 1024): ItemSpan[] {
  const loc = locateJsonArrayStart(buf.subarray(0, 4096))
  if (!loc.ok) throw new Error(`locate failed: ${loc.error}`)
  let next = loc.contentStart
  const out: ItemSpan[] = []
  let guard = 0
  while (guard++ < 500) {
    const base = Math.max(0, next - 2)
    const w = buf.subarray(base, Math.min(buf.length, base + windowBytes + 2))
    const r = scanJsonItems(w, base, next, { maxScanBytes: windowBytes, totalBytes: buf.length })
    out.push(...r.items)
    if (r.done) break
    if (r.error) throw new Error(r.error)
    // If the scanner couldn't complete any item in this window (item larger
    // than windowBytes), slide forward so we still make progress.
    if (r.next <= next) next = r.next + 1
    else next = r.next
  }
  return out
}

function scanRssAll(buf: Uint8Array, windowBytes = 1024 * 1024): ItemSpan[] {
  let next = 0
  const out: ItemSpan[] = []
  let guard = 0
  while (guard++ < 500) {
    const base = Math.max(0, next - 5)
    const w = buf.subarray(base, Math.min(buf.length, base + windowBytes + 5))
    const r = scanRssItems(w, base, next, { maxScanBytes: windowBytes, totalBytes: buf.length })
    out.push(...r.items)
    if (r.done) break
    if (r.next <= next) next = r.next + 1
    else next = r.next
  }
  return out
}

describe('ingest/feed-scan — JSON array scanner', () => {
  it('locates the "jobs" key and a top-level array', () => {
    const obj = new TextEncoder().encode('{"jobs":[{"a":1}]}')
    expect(locateJsonArrayStart(obj.subarray(0, 4096))).toEqual({
      ok: true,
      contentStart: 9,
      topLevelArray: false,
    })
    const arr = new TextEncoder().encode('[{"a":1}]')
    const loc = locateJsonArrayStart(arr.subarray(0, 4096))
    expect(loc.ok && loc.topLevelArray).toBe(true)
  })

  it('handles nested braces/brackets in strings (string-aware scan)', () => {
    const nasty =
      '{"jobs":[{"title":"a{b}","nested":{"x":"{y}","z":[[1,2],3]},"desc":"line\\nbreaks { with braces"},{"t":"ok"},{"u":"{nested [braces]}"}]}'
    const buf = new TextEncoder().encode(nasty)
    const spans = scanJsonAll(buf, 128)
    expect(spans).toHaveLength(3)
    expect(JSON.parse(DECODER.decode(buf.subarray(spans[0].start, spans[0].end)))).toEqual({
      title: 'a{b}',
      nested: { x: '{y}', z: [[1, 2], 3] },
      desc: 'line\nbreaks { with braces',
    })
    expect(JSON.parse(DECODER.decode(buf.subarray(spans[1].start, spans[1].end)))).toEqual({ t: 'ok' })
    expect(JSON.parse(DECODER.decode(buf.subarray(spans[2].start, spans[2].end)))).toEqual({
      u: '{nested [braces]}',
    })
  })

  it('scans every fixture with exact item counts and parseable spans', () => {
    const fixtures: Array<[string, number]> = [
      ['remotive.json', 12],
      ['himalayas_p0.json', 20],
      ['gh_discord.json', 28],
      ['gh_stripe.json', 733],
      ['gh_cf_page1.json', 551],
      ['remoteok.json', 101], // 100 jobs + legal notice element
    ]
    for (const [file, expected] of fixtures) {
      const buf = readFileSync(`${FEEDS}/${file}`)
      const spans = scanJsonAll(buf)
      expect(spans.length, `${file} item count`).toBe(expected)
      for (const sp of spans) {
        const item = JSON.parse(buf.subarray(sp.start, sp.end).toString('utf8'))
        expect(item, `${file} span parse`).toBeTypeOf('object')
      }
    }
  })

  it('resume-safe: small windows never duplicate or skip items', () => {
    const buf = readFileSync(`${FEEDS}/remotive.json`)
    const full = scanJsonAll(buf)
    // 64 KB window: larger than the largest remotive item (~45 KB) but much
    // smaller than the payload (~243 KB), so items straddle window boundaries.
    const small = scanJsonAll(buf, 64 * 1024)
    expect(small.length).toBe(full.length)
    for (let i = 0; i < full.length; i++) {
      expect(small[i].start).toBe(full[i].start)
      expect(small[i].end).toBe(full[i].end)
    }
  })
})

describe('ingest/feed-scan — RSS item scanner', () => {
  it('matches the reference regex byte-for-byte on every WWR feed', () => {
    const feeds = [
      'wwr_programming.rss',
      'wwr_design.rss',
      'wwr_product.rss',
      'wwr_customer-support.rss',
      'wwr_sales-and-marketing.rss',
    ]
    for (const file of feeds) {
      const buf = readFileSync(`${FEEDS}/${file}`)
      const xml = buf.toString('utf8')
      const refs = rssRefSpans(xml)
      const got = scanRssAll(buf)
      expect(got.length, `${file} count`).toBe(refs.length)
      for (let i = 0; i < refs.length; i++) {
        expect(got[i].start, `${file} span ${i} start`).toBe(refs[i].start)
        expect(got[i].end, `${file} span ${i} end`).toBe(refs[i].end)
      }
    }
  })

  it('is case-insensitive on item tags', () => {
    const xml = '<rss><channel><ITEM><title>One</title><link>http://a</link></ITEM><item><title>Two</title><link>http://b</link></item></channel></rss>'
    const buf = new TextEncoder().encode(xml)
    const got = scanRssAll(buf)
    expect(got).toHaveLength(2)
  })

  it('is resume-safe across small windows', () => {
    const buf = readFileSync(`${FEEDS}/wwr_programming.rss`)
    const full = scanRssAll(buf)
    // 32 KB window: larger than the largest WWR item (~21 KB) but much
    // smaller than the payload (~261 KB), so items straddle window boundaries.
    const small = scanRssAll(buf, 32 * 1024)
    expect(small.length).toBe(full.length)
    for (let i = 0; i < full.length; i++) {
      expect(small[i].start).toBe(full[i].start)
      expect(small[i].end).toBe(full[i].end)
    }
  })
})
