import { describe, it, expect, vi, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fetchGreenhouse } from '../../../lib/ingest/sources/greenhouse'
import { mapGreenhouseJob, type GreenhouseJob } from '../../src/ingest/adapters'
import { computeContentHash } from '../../src/ingest/normalize'
import { buildJobSlug } from '../../src/ingest/slug'

const FEEDS = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures')

// ───────────────────────── fetch stub ─────────────────────────
// Stub fetch so fetchGreenhouse reads from fixture files, matching the
// differential parity test approach.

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

// ───────────────────────── helpers ───────────────────────────

/**
 * Deep comparison that handles arrays (the `tags` field is an array,
 * and `!==` does reference comparison for arrays, not value comparison).
 */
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

/**
 * Mirror the exact conversion in `scripts/pre-convert-greenhouse.ts`:
 * mapGreenhouseJob → computeContentHash → buildJobSlug.
 * Returns the same `[{ job, content_hash, slug }]` format the script writes.
 */
function preConvert(raw: GreenhouseJob, boardSlug: string, company: string) {
  const job = mapGreenhouseJob(raw, boardSlug, company)
  if (!job) return null
  const content_hash = computeContentHash({
    title: job.title,
    description_md: job.description_md,
    location: job.location,
    country: job.country,
    salary_range: job.salary_range,
    is_remote: job.is_remote,
  })
  const slug = buildJobSlug(job.title, job.company, job.country)
  return { job, content_hash, slug }
}

// ───────────────────────── tests ─────────────────────────────

describe('ingest pre-convert — Greenhouse reproducible conversion', () => {
  it('pre-convert output matches app fetchGreenhouse field-by-field (cloudflare fixture)', async () => {
    stubFetch([
      [/boards\/cloudflare/, 'gh_cf_page1.json', 'json'],
    ])
    const appJobs = await fetchGreenhouse('cloudflare', 'Cloudflare')

    const fixture = JSON.parse(readFileSync(join(FEEDS, 'gh_cf_page1.json'), 'utf8'))
    const fixtureItems = fixture.jobs as GreenhouseJob[]

    const preConverted = fixtureItems
      .map((j) => preConvert(j, 'cloudflare', 'Cloudflare'))
      .filter((x): x is NonNullable<typeof x> => x !== null)

    expect(preConverted.length, 'item count').toBe(appJobs.length)

    const mismatches: string[] = []
    for (let i = 0; i < appJobs.length; i++) {
      mismatches.push(...diffJobs(appJobs[i], preConverted[i].job, `job[${i}]`))
    }
    expect(mismatches, 'field parity').toEqual([])
  })

  it('pre-convert content_hash matches app computeContentHash on all items', async () => {
    stubFetch([
      [/boards\/cloudflare/, 'gh_cf_page1.json', 'json'],
    ])
    const appJobs = await fetchGreenhouse('cloudflare', 'Cloudflare')

    const fixture = JSON.parse(readFileSync(join(FEEDS, 'gh_cf_page1.json'), 'utf8'))
    const fixtureItems = fixture.jobs as GreenhouseJob[]

    const mismatches: string[] = []
    for (let i = 0; i < appJobs.length; i++) {
      const appHash = computeContentHash({
        title: appJobs[i].title,
        description_md: appJobs[i].description_md,
        location: appJobs[i].location,
        country: appJobs[i].country,
        salary_range: appJobs[i].salary_range,
        is_remote: appJobs[i].is_remote,
      })
      const workerResult = preConvert(fixtureItems[i], 'cloudflare', 'Cloudflare')
      if (!workerResult) continue
      if (workerResult.content_hash !== appHash) {
        mismatches.push(`item[${i}]: app=${appHash} worker=${workerResult.content_hash}`)
      }
    }
    expect(mismatches, 'content_hash parity').toEqual([])
  })

  it('pre-convert slug matches app buildJobSlug on all items', async () => {
    stubFetch([
      [/boards\/cloudflare/, 'gh_cf_page1.json', 'json'],
    ])
    const appJobs = await fetchGreenhouse('cloudflare', 'Cloudflare')

    const fixture = JSON.parse(readFileSync(join(FEEDS, 'gh_cf_page1.json'), 'utf8'))
    const fixtureItems = fixture.jobs as GreenhouseJob[]

    const mismatches: string[] = []
    for (let i = 0; i < appJobs.length; i++) {
      const appSlug = buildJobSlug(appJobs[i].title, appJobs[i].company, appJobs[i].country)
      const workerResult = preConvert(fixtureItems[i], 'cloudflare', 'Cloudflare')
      if (!workerResult) continue
      if (workerResult.slug !== appSlug) {
        mismatches.push(`item[${i}]: app=${appSlug} worker=${workerResult.slug}`)
      }
    }
    expect(mismatches, 'slug parity').toEqual([])
  })

  it('pre-convert output has the exact R2 item format [{ job, content_hash, slug }]', async () => {
    const fixture = JSON.parse(readFileSync(join(FEEDS, 'gh_cf_page1.json'), 'utf8'))
    const fixtureItems = fixture.jobs as GreenhouseJob[]

    const preConverted = fixtureItems
      .map((j) => preConvert(j, 'cloudflare', 'Cloudflare'))
      .filter((x): x is NonNullable<typeof x> => x !== null)

    for (let i = 0; i < preConverted.length; i++) {
      const item = preConverted[i]
      // The R2 item format is a JSON array with one element
      const r2Array = JSON.stringify([item])
      const parsed = JSON.parse(r2Array)
      expect(Array.isArray(parsed), 'item is array').toBe(true)
      expect(parsed.length, 'array length').toBe(1)
      expect(parsed[0].job, 'has job').toBeDefined()
      expect(parsed[0].content_hash, 'has content_hash').toBeDefined()
      expect(parsed[0].slug, 'has slug').toBeDefined()
      expect(typeof parsed[0].content_hash, 'content_hash is string').toBe('string')
      expect(typeof parsed[0].slug, 'slug is string').toBe('string')
    }
  })

  it('pre-convert handles the stripe fixture (second board)', async () => {
    stubFetch([
      [/boards\/stripe/, 'gh_stripe.json', 'json'],
    ])
    const appJobs = await fetchGreenhouse('stripe', 'Stripe')

    const fixture = JSON.parse(readFileSync(join(FEEDS, 'gh_stripe.json'), 'utf8'))
    const fixtureItems = fixture.jobs as GreenhouseJob[]

    const preConverted = fixtureItems
      .map((j) => preConvert(j, 'stripe', 'Stripe'))
      .filter((x): x is NonNullable<typeof x> => x !== null)

    expect(preConverted.length, 'item count').toBe(appJobs.length)

    const mismatches: string[] = []
    for (let i = 0; i < appJobs.length; i++) {
      mismatches.push(...diffJobs(appJobs[i], preConverted[i].job, `job[${i}]`))
    }
    expect(mismatches, 'field parity').toEqual([])
  })

  it('pre-convert handles the discord fixture (third board)', async () => {
    stubFetch([
      [/boards\/discord/, 'gh_discord.json', 'json'],
    ])
    const appJobs = await fetchGreenhouse('discord', 'Discord')

    const fixture = JSON.parse(readFileSync(join(FEEDS, 'gh_discord.json'), 'utf8'))
    const fixtureItems = fixture.jobs as GreenhouseJob[]

    const preConverted = fixtureItems
      .map((j) => preConvert(j, 'discord', 'Discord'))
      .filter((x): x is NonNullable<typeof x> => x !== null)

    expect(preConverted.length, 'item count').toBe(appJobs.length)

    const mismatches: string[] = []
    for (let i = 0; i < appJobs.length; i++) {
      mismatches.push(...diffJobs(appJobs[i], preConverted[i].job, `job[${i}]`))
    }
    expect(mismatches, 'field parity').toEqual([])
  })
})
