import { describe, it, expect, vi, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fetchRemotive } from '../../../lib/ingest/sources/remotive'
import { fetchRemoteOK } from '../../../lib/ingest/sources/remoteok'
import { fetchHimalayas } from '../../../lib/ingest/sources/himalayas'
import { fetchWeWorkRemotely } from '../../../lib/ingest/sources/weworkremotely'
import { fetchGreenhouse } from '../../../lib/ingest/sources/greenhouse'

import {
  mapRemotiveJob,
  mapRemoteOkJob,
  mapHimalayasJob,
  parseWwrItem,
  mapGreenhouseJob,
  type RemotiveJob,
  type RemoteOKJob,
  type HimalayasJob,
  type GreenhouseJob,
} from '../../src/ingest/adapters'

const FEEDS = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures')

// ───────────────────────── fetch stub ─────────────────────────
// Map feed URLs to fixture files so the app's adapters run against the exact
// same payloads the Worker scanner consumes.

type FixtureMap = Array<[RegExp, string, 'json' | 'text']>

function makeFetchStub(map: FixtureMap): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input)
    for (const [re, file, kind] of map) {
      if (re.test(url)) {
        const body = readFileSync(`${FEEDS}/${file}`)
        const res = new Response(body, {
          status: 200,
          headers: { 'content-type': kind === 'json' ? 'application/json' : 'text/xml' },
        })
        return res
      }
    }
    return new Response('not found', { status: 404 })
  }) as typeof fetch
}

function stubFetch(map: FixtureMap) {
  vi.stubGlobal('fetch', makeFetchStub(map))
}

afterEach(() => {
  vi.unstubAllGlobals()
})

// ───────────────────────── comparison helpers ─────────────────────────

function diffJobs(a: unknown, b: unknown, path: string): string[] {
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) {
    if (a !== b) return [`${path}: app=${JSON.stringify(a)} worker=${JSON.stringify(b)}`]
    return []
  }
  const keys = new Set([...Object.keys(a as object), ...Object.keys(b as object)])
  const diffs: string[] = []
  for (const k of keys) {
    const av = (a as Record<string, unknown>)[k]
    const bv = (b as Record<string, unknown>)[k]
    if (Array.isArray(av) && Array.isArray(bv)) {
      if (av.length !== bv.length) {
        diffs.push(`${path}.${k}: app len ${av.length} vs worker len ${bv.length}`)
      } else {
        for (let i = 0; i < av.length; i++) {
          diffs.push(...diffJobs(av[i], bv[i], `${path}.${k}[${i}]`))
        }
      }
    } else {
      diffs.push(...diffJobs(av, bv, `${path}.${k}`))
    }
  }
  return diffs
}

function assertJobsEqual(appJobs: unknown[], workerJobs: unknown[], label: string) {
  expect(workerJobs.length, `${label}: count`).toBe(appJobs.length)
  const allDiffs: string[] = []
  for (let i = 0; i < appJobs.length; i++) {
    allDiffs.push(...diffJobs(appJobs[i], workerJobs[i], `job[${i}]`))
  }
  expect(allDiffs, `${label}: field-by-field parity`).toEqual([])
}

// ───────────────────────── tests ─────────────────────────

describe('ingest adapters — differential parity vs app adapters', () => {
  it('remotive: worker mapper matches app fetchRemotive', async () => {
    stubFetch([
      [/remotive\.com\/api\/remote-jobs/, 'remotive.json', 'json'],
    ])
    const appJobs = await fetchRemotive()

    // Worker side: same fixture, same raw items.
    const data = JSON.parse(readFileSync(`${FEEDS}/remotive.json`, 'utf8'))
    const workerJobs = (data.jobs as RemotiveJob[])
      .map(mapRemotiveJob)
      .filter((j): j is NonNullable<typeof j> => j !== null)

    assertJobsEqual(appJobs, workerJobs, 'remotive')
  })

  it('remoteok: worker mapper matches app fetchRemoteOK', async () => {
    stubFetch([
      [/remoteok\.com\/api/, 'remoteok.json', 'json'],
    ])
    const appJobs = await fetchRemoteOK()

    const data = JSON.parse(readFileSync(`${FEEDS}/remoteok.json`, 'utf8')) as RemoteOKJob[]
    const workerJobs = data
      .slice(1) // skip legal notice, same as app
      .map(mapRemoteOkJob)
      .filter((j): j is NonNullable<typeof j> => j !== null)

    assertJobsEqual(appJobs, workerJobs, 'remoteok')
  })

  it('himalayas: worker mapper matches app fetchHimalayas (all 5 pages)', async () => {
    stubFetch([
      [/himalayas\.app\/jobs\/api\?limit=20&offset=0$/, 'himalayas_p0.json', 'json'],
      [/himalayas\.app\/jobs\/api\?limit=20&offset=20$/, 'himalayas_p20.json', 'json'],
      [/himalayas\.app\/jobs\/api\?limit=20&offset=40$/, 'himalayas_p40.json', 'json'],
      [/himalayas\.app\/jobs\/api\?limit=20&offset=60$/, 'himalayas_p60.json', 'json'],
      [/himalayas\.app\/jobs\/api\?limit=20&offset=80$/, 'himalayas_p80.json', 'json'],
    ])
    const appJobs = await fetchHimalayas(100)

    const all: HimalayasJob[] = []
    for (const f of ['himalayas_p0.json', 'himalayas_p20.json', 'himalayas_p40.json', 'himalayas_p60.json', 'himalayas_p80.json']) {
      const d = JSON.parse(readFileSync(`${FEEDS}/${f}`, 'utf8'))
      all.push(...(d.jobs as HimalayasJob[]))
    }
    const workerJobs = all
      .map(mapHimalayasJob)
      .filter((j): j is NonNullable<typeof j> => j !== null)

    assertJobsEqual(appJobs, workerJobs, 'himalayas')
  })

  it('weworkremotely: worker parseWwrItem matches app fetchWeWorkRemotely', async () => {
    const categories = ['programming', 'design', 'product', 'customer-support', 'sales-and-marketing']
    const fixtures: Record<string, string> = {
      programming: 'wwr_programming.rss',
      design: 'wwr_design.rss',
      product: 'wwr_product.rss',
      'customer-support': 'wwr_customer-support.rss',
      'sales-and-marketing': 'wwr_sales-and-marketing.rss',
    }
    stubFetch(
      categories.map((cat) => [
        new RegExp(`weworkremotely\\.com/categories/remote-${cat}-jobs\\.rss`),
        fixtures[cat],
        'text',
      ]),
    )

    const appJobs = []
    for (const cat of categories) {
      appJobs.push(...(await fetchWeWorkRemotely(cat)))
    }

    const workerJobs = []
    for (const cat of categories) {
      const xml = readFileSync(`${FEEDS}/${fixtures[cat]}`, 'utf8')
      const itemRe = /<item>([\s\S]*?)<\/item>/gi
      let m: RegExpExecArray | null
      while ((m = itemRe.exec(xml)) !== null) {
        const j = parseWwrItem(m[1], cat)
        if (j) workerJobs.push(j)
      }
    }

    assertJobsEqual(appJobs, workerJobs, 'weworkremotely')
  })

  it('greenhouse: worker mapper matches app fetchGreenhouse (3 boards)', async () => {
    stubFetch([
      [/boards\/cloudflare/, 'gh_cf_page1.json', 'json'],
      [/boards\/stripe/, 'gh_stripe.json', 'json'],
      [/boards\/discord/, 'gh_discord.json', 'json'],
    ])

    const appJobs = []
    for (const [slug, company] of [['cloudflare', 'Cloudflare'], ['stripe', 'Stripe'], ['discord', 'Discord']] as const) {
      appJobs.push(...(await fetchGreenhouse(slug, company)))
    }

    const workerJobs = []
    for (const [slug, company, file] of [['cloudflare', 'Cloudflare', 'gh_cf_page1.json'], ['stripe', 'Stripe', 'gh_stripe.json'], ['discord', 'Discord', 'gh_discord.json']] as const) {
      const d = JSON.parse(readFileSync(`${FEEDS}/${file}`, 'utf8'))
      for (const j of d.jobs as GreenhouseJob[]) {
        const mapped = mapGreenhouseJob(j, slug, company)
        if (mapped) workerJobs.push(mapped)
      }
    }

    assertJobsEqual(appJobs, workerJobs, 'greenhouse')
  })
})

describe('ingest adapters — content_hash and source_id parity', () => {
  // Even when the full-object diff passes, confirm the two Worker-only hashes
  // (content_hash via pure sha256, source_id via stableSourceId) match the
  // app's Node implementations on real items.

  it('computeContentHash matches app computeContentHash', async () => {
    const { computeContentHash: appComputeContentHash } = await import('../../../lib/ingest/normalize')
    const { computeContentHash: workerComputeContentHash } = await import('../../src/ingest/normalize')

    stubFetch([
      [/remotive\.com\/api\/remote-jobs/, 'remotive.json', 'json'],
      [/remoteok\.com\/api/, 'remoteok.json', 'json'],
      [/himalayas\.app\/jobs\/api\?limit=20&offset=0$/, 'himalayas_p0.json', 'json'],
      [/boards\/cloudflare/, 'gh_cf_page1.json', 'json'],
      [/boards\/stripe/, 'gh_stripe.json', 'json'],
      [/boards\/discord/, 'gh_discord.json', 'json'],
    ])

    // Collect jobs from app adapters and re-hash both sides.
    const appJobs = [
      ...(await fetchRemotive()),
      ...(await fetchRemoteOK()),
      ...(await fetchHimalayas(20)),
      ...(await fetchGreenhouse('cloudflare', 'Cloudflare')),
      ...(await fetchGreenhouse('stripe', 'Stripe')),
      ...(await fetchGreenhouse('discord', 'Discord')),
    ]

    expect(appJobs.length).toBeGreaterThan(0)
    const mismatches: string[] = []
    for (const job of appJobs) {
      const appHash = appComputeContentHash({
        title: job.title,
        description_md: job.description_md,
        location: job.location,
        country: job.country,
        salary_range: job.salary_range,
        is_remote: job.is_remote,
      })
      const workerHash = workerComputeContentHash({
        title: job.title,
        description_md: job.description_md,
        location: job.location,
        country: job.country,
        salary_range: job.salary_range,
        is_remote: job.is_remote,
      })
      if (appHash !== workerHash) mismatches.push(`${job.source_id}: ${appHash} vs ${workerHash}`)
    }
    expect(mismatches, 'content_hash parity').toEqual([])
  })

  it('stableSourceId matches app stableSourceId', async () => {
    const { stableSourceId } = await import('../../../lib/ingest/source-id')
    const { stableSourceId: workerStable } = await import('../../src/ingest/source-id')

    const urls = [
      'https://weworkremotely.com/jobs/12345',
      'https://weworkremotely.com/jobs/67890?ref=abc',
      'https://example.com/apply/99999',
      'https://example.com/apply/88888',
    ]
    const mismatches: string[] = []
    for (const url of urls) {
      if (stableSourceId('weworkremotely', url) !== workerStable('weworkremotely', url)) {
        mismatches.push(`${url}`)
      }
    }
    expect(mismatches, 'source_id parity').toEqual([])
  })
})
