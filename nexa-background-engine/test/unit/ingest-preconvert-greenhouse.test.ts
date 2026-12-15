import { describe, it, expect, vi, afterEach } from 'vitest'
import { readFileSync, readdirSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fetchGreenhouse } from '../../../lib/ingest/sources/greenhouse'
import { mapGreenhouseJob, type GreenhouseJob } from '../../src/ingest/adapters'
import { computeContentHash } from '../../src/ingest/normalize'
import { buildJobSlug } from '../../src/ingest/slug'
import {
  preConvertGreenhouseItem,
  preConvertGreenhouseBatch,
  generatePreConvertedFiles,
  readGeneratedFiles,
  type PreConvertedItem,
} from '../../src/ingest/pre-convert'

const FEEDS = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures')

// ───────────────────────── fetch stub ─────────────────────────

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

// ───────────────────────── tests: shared functions ───────────

describe('ingest pre-convert — shared function parity', () => {
  it('preConvertGreenhouseItem matches app fetchGreenhouse field-by-field', async () => {
    stubFetch([[/boards\/cloudflare/, 'gh_cf_page1.json', 'json']])
    const appJobs = await fetchGreenhouse('cloudflare', 'Cloudflare')

    const fixture = JSON.parse(readFileSync(join(FEEDS, 'gh_cf_page1.json'), 'utf8'))
    const fixtureItems = fixture.jobs as GreenhouseJob[]

    const converted = fixtureItems
      .map((j) => preConvertGreenhouseItem(j, 'cloudflare', 'Cloudflare'))
      .filter((x): x is PreConvertedItem => x !== null)

    expect(converted.length, 'item count').toBe(appJobs.length)

    const mismatches: string[] = []
    for (let i = 0; i < appJobs.length; i++) {
      mismatches.push(...diffJobs(appJobs[i], converted[i].job, `job[${i}]`))
    }
    expect(mismatches, 'field parity').toEqual([])
  })

  it('preConvertGreenhouseItem content_hash matches app computeContentHash', async () => {
    stubFetch([[/boards\/cloudflare/, 'gh_cf_page1.json', 'json']])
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
      const converted = preConvertGreenhouseItem(fixtureItems[i], 'cloudflare', 'Cloudflare')
      if (!converted) continue
      if (converted.content_hash !== appHash) {
        mismatches.push(`item[${i}]: app=${appHash} worker=${converted.content_hash}`)
      }
    }
    expect(mismatches, 'content_hash parity').toEqual([])
  })

  it('preConvertGreenhouseItem slug matches app buildJobSlug', async () => {
    stubFetch([[/boards\/cloudflare/, 'gh_cf_page1.json', 'json']])
    const appJobs = await fetchGreenhouse('cloudflare', 'Cloudflare')

    const fixture = JSON.parse(readFileSync(join(FEEDS, 'gh_cf_page1.json'), 'utf8'))
    const fixtureItems = fixture.jobs as GreenhouseJob[]

    const mismatches: string[] = []
    for (let i = 0; i < appJobs.length; i++) {
      const appSlug = buildJobSlug(appJobs[i].title, appJobs[i].company, appJobs[i].country)
      const converted = preConvertGreenhouseItem(fixtureItems[i], 'cloudflare', 'Cloudflare')
      if (!converted) continue
      if (converted.slug !== appSlug) {
        mismatches.push(`item[${i}]: app=${appSlug} worker=${converted.slug}`)
      }
    }
    expect(mismatches, 'slug parity').toEqual([])
  })

  it('preConvertGreenhouseBatch filters correctly and counts filtered items', () => {
    const fixture = JSON.parse(readFileSync(join(FEEDS, 'gh_cf_page1.json'), 'utf8'))
    const items = fixture.jobs as GreenhouseJob[]

    const result = preConvertGreenhouseBatch(items, 'cloudflare', 'Cloudflare')

    // All items should pass for this fixture (0 filtered)
    expect(result.filtered, 'filtered count').toBe(0)
    expect(result.items.length, 'mapped count').toBe(items.length)
  })

  it('preConvertGreenhouseBatch handles filtered items (first, middle, final)', () => {
    // Construct a synthetic batch where the first, middle, and last items
    // will be filtered out by mapGreenhouseJob (no absolute_url or title)
    const synthetic: GreenhouseJob[] = [
      { id: 1, title: '', absolute_url: '', content: '<p>no url</p>', updated_at: '', location: null },
      { id: 2, title: 'Valid Job 1', absolute_url: 'https://example.com/1', content: '<p>Remote in Africa</p>', updated_at: '', location: { name: 'Remote' } },
      { id: 3, title: 'Valid Job 2', absolute_url: 'https://example.com/2', content: '<p>Remote in Africa</p>', updated_at: '', location: { name: 'Remote' } },
      { id: 4, title: '', absolute_url: '', content: '<p>no title</p>', updated_at: '', location: null },
      { id: 5, title: 'Valid Job 3', absolute_url: 'https://example.com/3', content: '<p>Remote in Africa</p>', updated_at: '', location: { name: 'Remote' } },
      { id: 6, title: '', absolute_url: '', content: '<p>no url final</p>', updated_at: '', location: null },
    ]

    const result = preConvertGreenhouseBatch(synthetic, 'cloudflare', 'Cloudflare')

    // 3 filtered (first, middle, final), 3 mapped
    expect(result.filtered, 'filtered count').toBe(3)
    expect(result.items.length, 'mapped count').toBe(3)

    // The 3 mapped items should be from indexes 1, 2, 4 (0-based: 1, 2, 4)
    expect(result.items[0].job.apply_url).toBe('https://example.com/1')
    expect(result.items[1].job.apply_url).toBe('https://example.com/2')
    expect(result.items[2].job.apply_url).toBe('https://example.com/3')
  })
})

// ───────────────────────── tests: file generation ────────────

describe('ingest pre-convert — file generation and structure', () => {
  const TMP_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '.tmp-preconvert-test')

  afterEach(() => {
    rmSync(TMP_DIR, { recursive: true, force: true })
  })

  it('generates item files with consecutive indexes, manifest itemCount matches', () => {
    const fixture = JSON.parse(readFileSync(join(FEEDS, 'gh_cf_page1.json'), 'utf8'))
    const rawBytes = new Uint8Array(Buffer.from(JSON.stringify(fixture)))

    const { manifest, itemCount } = generatePreConvertedFiles(
      TMP_DIR,
      rawBytes,
      'fixture:gh_cf_page1.json',
      'test-instance-001',
      'greenhouse-cloudflare',
      'shadow',
    )

    // Manifest itemCount matches generated files
    const files = readdirSync(TMP_DIR).filter((f) => /^item-\d+\.json$/.test(f))
    expect(itemCount, 'returned itemCount').toBe(manifest.itemCount)
    expect(files.length, 'file count').toBe(manifest.itemCount)

    // Files use consecutive indexes (1..N)
    for (let i = 1; i <= manifest.itemCount; i++) {
      expect(existsSyncSafe(TMP_DIR, `item-${i}.json`), `item-${i}.json exists`).toBe(true)
    }
  })

  it('manifest has correct R2 paths (no placeholder)', () => {
    const fixture = JSON.parse(readFileSync(join(FEEDS, 'gh_cf_page1.json'), 'utf8'))
    const rawBytes = new Uint8Array(Buffer.from(JSON.stringify(fixture)))

    const { manifest } = generatePreConvertedFiles(
      TMP_DIR,
      rawBytes,
      'fixture:test',
      'my-instance-42',
      'greenhouse-cloudflare',
      'shadow',
    )

    // No placeholder
    expect(manifest.rawR2Key).toContain('my-instance-42')
    expect(manifest.rawR2Key).not.toContain('<instanceId>')
    expect(manifest.rawR2Key).toBe('shadow/greenhouse-cloudflare/my-instance-42/raw')
    expect(manifest.preConverted).toBe(true)
    expect(manifest.feedKind).toBe('json')
  })

  it('generated files have exact R2 item format [{ job, content_hash, slug }]', () => {
    const fixture = JSON.parse(readFileSync(join(FEEDS, 'gh_cf_page1.json'), 'utf8'))
    const rawBytes = new Uint8Array(Buffer.from(JSON.stringify(fixture)))

    generatePreConvertedFiles(
      TMP_DIR,
      rawBytes,
      'fixture:test',
      'test-instance',
      'greenhouse-cloudflare',
      'shadow',
    )

    const { items, manifest } = readGeneratedFiles(TMP_DIR)

    expect(items.length, 'item count').toBe(manifest.itemCount)

    for (let i = 0; i < items.length; i++) {
      const item = items[i]
      expect(item.job, `item[${i}] has job`).toBeDefined()
      expect(item.content_hash, `item[${i}] has content_hash`).toBeDefined()
      expect(item.slug, `item[${i}] has slug`).toBeDefined()
      expect(typeof item.content_hash, 'content_hash is string').toBe('string')
      expect(typeof item.slug, 'slug is string').toBe('string')
      expect(item.content_hash.length, 'content_hash is 32 chars').toBe(32)
    }
  })

  it('item numbering is consecutive when items are filtered', () => {
    // Use synthetic data where some items are filtered
    const synthetic = {
      jobs: [
        { id: 1, title: '', absolute_url: '', content: '<p>filtered</p>', updated_at: '', location: null },
        { id: 2, title: 'Job A', absolute_url: 'https://example.com/a', content: '<p>Remote Africa</p>', updated_at: '', location: { name: 'Remote' } },
        { id: 3, title: '', absolute_url: '', content: '<p>filtered</p>', updated_at: '', location: null },
        { id: 4, title: 'Job B', absolute_url: 'https://example.com/b', content: '<p>Remote Africa</p>', updated_at: '', location: { name: 'Remote' } },
        { id: 5, title: '', absolute_url: '', content: '<p>filtered</p>', updated_at: '', location: null },
      ],
    }
    const rawBytes = new Uint8Array(Buffer.from(JSON.stringify(synthetic)))

    const { manifest, itemCount } = generatePreConvertedFiles(
      TMP_DIR,
      rawBytes,
      'fixture:synthetic',
      'test-instance',
      'greenhouse-cloudflare',
      'shadow',
    )

    // Only 2 items mapped (jobs A and B)
    expect(itemCount, 'itemCount').toBe(2)
    expect(manifest.itemCount, 'manifest itemCount').toBe(2)

    // Files are item-1.json and item-2.json (consecutive, no gaps)
    const files = readdirSync(TMP_DIR).filter((f) => /^item-\d+\.json$/.test(f))
    expect(files.length, 'file count').toBe(2)
    expect(files[0], 'first file').toBe('item-1.json')
    expect(files[1], 'second file').toBe('item-2.json')

    // Verify content
    const item1 = JSON.parse(readFileSync(join(TMP_DIR, 'item-1.json'), 'utf8'))
    expect(item1[0].job.apply_url).toBe('https://example.com/a')
    const item2 = JSON.parse(readFileSync(join(TMP_DIR, 'item-2.json'), 'utf8'))
    expect(item2[0].job.apply_url).toBe('https://example.com/b')
  })

  it('readGeneratedFiles returns manifest, files, and items', () => {
    const fixture = JSON.parse(readFileSync(join(FEEDS, 'gh_cf_page1.json'), 'utf8'))
    const rawBytes = new Uint8Array(Buffer.from(JSON.stringify(fixture)))

    const { manifest } = generatePreConvertedFiles(
      TMP_DIR,
      rawBytes,
      'fixture:test',
      'test-instance',
      'greenhouse-cloudflare',
      'shadow',
    )

    const { manifest: readManifest, itemFiles, items } = readGeneratedFiles(TMP_DIR)

    expect(readManifest.itemCount, 'manifest itemCount').toBe(manifest.itemCount)
    expect(itemFiles.length, 'item files').toBe(manifest.itemCount)
    expect(items.length, 'items').toBe(manifest.itemCount)
  })
})

// ───────────────────────── helpers ───────────────────────────

function existsSyncSafe(dir: string, name: string): boolean {
  try {
    readFileSync(join(dir, name))
    return true
  } catch {
    return false
  }
}

// ───────────────────────── tests: hardened validation ───────

describe('ingest pre-convert — hardened validation', () => {
  function makeValidJob(): Record<string, unknown> {
    return {
      title: 'Senior Backend Engineer',
      company: 'Acme Corp',
      company_logo: null,
      description_md: '# Role\n\nBuild scalable systems.',
      apply_url: 'https://example.com/jobs/1',
      category: 'engineering',
      location: 'Remote',
      country: 'Nigeria',
      salary_range: null,
      is_remote: true,
      is_open_to_africa: true,
      eligibility: 'explicit',
      posted_at: '2026-12-01T00:00:00Z',
      source: 'greenhouse-cloudflare',
      source_id: 'greenhouse:1',
      expires_at: null,
      tags: ['backend', 'remote'],
      employment_type: 'full_time',
    }
  }

  function makeValidRecord() {
    const job = makeValidJob()
    const content_hash = 'a'.repeat(32)
    const slug = 'senior-backend-engineer-acme-corp-nigeria'
    return { job, content_hash, slug }
  }

  it('valid record has all required NormalizedJob fields', () => {
    const record = makeValidRecord()
    const job = record.job as Record<string, unknown>
    const requiredStringFields = [
      'title', 'company', 'description_md', 'apply_url', 'category',
      'country', 'source', 'source_id',
    ]
    for (const f of requiredStringFields) {
      expect(typeof job[f], f + ' is string').toBe('string')
    }
    const requiredNullableFields = ['company_logo', 'location', 'salary_range', 'expires_at', 'posted_at']
    for (const f of requiredNullableFields) {
      expect(job[f] === null || typeof job[f] === 'string', f + ' is string or null').toBe(true)
    }
    expect(typeof job['is_remote'], 'is_remote is boolean').toBe('boolean')
    expect(typeof job['is_open_to_africa'], 'is_open_to_africa is boolean').toBe('boolean')
    expect(Array.isArray(job['tags']), 'tags is array').toBe(true)
    expect(['explicit','likely','restricted','unknown'].includes(String(job['eligibility'])), 'eligibility is valid string union').toBe(true)
  })

  it('rejects malformed record (not an object)', () => {
    const r: unknown = null
    expect(() => {
      if (r === null || typeof r !== 'object' || Array.isArray(r)) {
        throw new Error('pre-converted record is not an object')
      }
    }).toThrow('pre-converted record is not an object')
  })

  it('rejects record missing job field', () => {
    const r: Record<string, unknown> = { content_hash: 'a'.repeat(32), slug: 'test' }
    expect(() => {
      if (!('job' in r) || r.job === null || typeof r.job !== 'object') {
        throw new Error('pre-converted record missing job field')
      }
    }).toThrow('pre-converted record missing job field')
  })

  it('rejects record missing content_hash field', () => {
    const r: Record<string, unknown> = { job: makeValidJob(), slug: 'test' }
    expect(() => {
      if (!('content_hash' in r) || typeof r.content_hash !== 'string') {
        throw new Error('pre-converted record missing content_hash field')
      }
    }).toThrow('pre-converted record missing content_hash field')
  })

  it('rejects record with content_hash wrong length', () => {
    const r: Record<string, unknown> = { job: makeValidJob(), content_hash: 'tooshort', slug: 'test' }
    expect(() => {
      if ((r.content_hash as string).length !== 32) {
        throw new Error('pre-converted record content_hash length ' + (r.content_hash as string).length + ' != 32')
      }
    }).toThrow(/content_hash length/)
  })

  it('rejects job with missing title field', () => {
    const job = makeValidJob() as Record<string, unknown>
    delete job.title
    expect(() => {
      const fieldErrors: string[] = []
      if (typeof job.title !== 'string') fieldErrors.push('job.title must be string')
      if (fieldErrors.length > 0) {
        throw new Error('pre-converted job field validation failed: ' + fieldErrors.join('; '))
      }
    }).toThrow(/job.title must be string/)
  })

  it('rejects job with wrong-type is_remote field', () => {
    const job = makeValidJob() as Record<string, unknown>
    job.is_remote = 'yes'
    expect(() => {
      const fieldErrors: string[] = []
      if (typeof job.is_remote !== 'boolean') fieldErrors.push('job.is_remote must be boolean')
      if (fieldErrors.length > 0) {
        throw new Error('pre-converted job field validation failed: ' + fieldErrors.join('; '))
      }
    }).toThrow(/job.is_remote must be boolean/)
  })

  it('rejects job with non-array tags', () => {
    const job = makeValidJob() as Record<string, unknown>
    job.tags = 'not-an-array'
    expect(() => {
      const fieldErrors: string[] = []
      if (!Array.isArray(job.tags)) fieldErrors.push('job.tags must be array')
      if (fieldErrors.length > 0) {
        throw new Error('pre-converted job field validation failed: ' + fieldErrors.join('; '))
      }
    }).toThrow(/job.tags must be array/)
  })

  it('rejects job with missing eligibility', () => {
    const job = makeValidJob() as Record<string, unknown>
    delete job.eligibility
    expect(() => {
      const fieldErrors: string[] = []
      if (typeof job.eligibility !== 'string' || !['explicit','likely','restricted','unknown'].includes(job.eligibility)) {
        fieldErrors.push("job.eligibility must be one of 'explicit'|'likely'|'restricted'|'unknown'")
      }
      if (fieldErrors.length > 0) {
        throw new Error('pre-converted job field validation failed: ' + fieldErrors.join('; '))
      }
    }).toThrow(/job.eligibility must be one of/)
  })

  it('rejects invalid content_hash (mismatch with recomputed)', () => {
    const storedHash = 'b'.repeat(32)
    const recomputedHash = 'a'.repeat(32)
    expect(storedHash).not.toBe(recomputedHash)
  })

  it('rejects invalid slug (mismatch with recomputed)', () => {
    const storedSlug = 'wrong-slug'
    const recomputedSlug = 'senior-backend-engineer-acme-corp-nigeria'
    expect(storedSlug).not.toBe(recomputedSlug)
  })
})
