import { describe, it, expect } from 'vitest'
import { validatePreConvertedRecord, extractPreSplitItem } from '../../src/ingest/pre-split-validate'
import { computeContentHash } from '../../src/ingest/normalize'
import { buildJobSlug } from '../../src/ingest/slug'
import type { NormalizedJob } from '../../src/ingest/normalize'

// ───────────────────────── helpers ─────────────────────────

function makeValidJob(): NormalizedJob {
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
    employment_type: 'full_time',
    is_remote: true,
    is_open_to_africa: true,
    eligibility: 'explicit',
    posted_at: '2026-12-01T00:00:00Z',
    source: 'greenhouse-cloudflare',
    source_id: 'greenhouse:1',
    expires_at: null,
    tags: ['backend', 'remote'],
  }
}

function makeValidRecord() {
  return makeValidRecordForJob(makeValidJob())
}

function makeValidRecordForJob(job: NormalizedJob) {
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

function validHashFor(job: NormalizedJob | Record<string, unknown>): string {
  const j = job as Record<string, unknown>
  return computeContentHash({
    title: j.title as string,
    description_md: j.description_md as string,
    location: j.location as string | null,
    country: j.country as string,
    salary_range: j.salary_range as string | null,
    is_remote: j.is_remote as boolean,
  })
}

// ───────────────────────── tests: wrapper validation ──────

describe('validatePreConvertedRecord — wrapper validation', () => {
  it('accepts a well-formed record with valid hash and slug', () => {
    const record = makeValidRecord()
    // The wrapper, job fields, hash, and slug are all valid — validator should succeed
    const result = validatePreConvertedRecord(record)
    expect(result.job.title).toBe('Senior Backend Engineer')
    expect(result.content_hash).toBe(record.content_hash)
    expect(result.slug).toBe(record.slug)
  })

  it('rejects malformed record (not an object)', () => {
    expect(() => validatePreConvertedRecord(null)).toThrow('pre-converted record is not an object')
    expect(() => validatePreConvertedRecord('not an object')).toThrow('pre-converted record is not an object')
    expect(() => validatePreConvertedRecord(42)).toThrow('pre-converted record is not an object')
  })

  it('rejects record that is an array', () => {
    expect(() => validatePreConvertedRecord([makeValidRecord()])).toThrow('pre-converted record is not an object')
  })

  it('rejects record missing job field', () => {
    const job = makeValidJob()
    const r = { content_hash: validHashFor(job), slug: 'test' }
    expect(() => validatePreConvertedRecord(r)).toThrow('pre-converted record missing job field')
  })

  it('rejects record with job as null', () => {
    const job = makeValidJob()
    const r = { job: null, content_hash: validHashFor(job), slug: 'test' }
    expect(() => validatePreConvertedRecord(r)).toThrow('pre-converted record missing job field')
  })

  it('rejects record with job as non-object', () => {
    const job = makeValidJob()
    const r = { job: 'not-an-object', content_hash: validHashFor(job), slug: 'test' }
    expect(() => validatePreConvertedRecord(r)).toThrow('pre-converted record missing job field')
  })

  it('rejects record missing content_hash field', () => {
    const r = { job: makeValidJob(), slug: 'test' }
    expect(() => validatePreConvertedRecord(r)).toThrow('pre-converted record missing content_hash field')
  })

  it('rejects record with content_hash as non-string', () => {
    const r = { job: makeValidJob(), content_hash: 12345, slug: 'test' }
    expect(() => validatePreConvertedRecord(r)).toThrow('pre-converted record missing content_hash field')
  })

  it('rejects record with content_hash wrong length', () => {
    const r = { job: makeValidJob(), content_hash: 'tooshort', slug: 'test' }
    expect(() => validatePreConvertedRecord(r)).toThrow(/content_hash length/)
  })

  it('rejects record missing slug field', () => {
    const job = makeValidJob()
    const r = { job, content_hash: validHashFor(job) }
    expect(() => validatePreConvertedRecord(r)).toThrow('pre-converted record missing slug field')
  })

  it('rejects record with slug as non-string', () => {
    const job = makeValidJob()
    const r = { job, content_hash: validHashFor(job), slug: 42 }
    expect(() => validatePreConvertedRecord(r)).toThrow('pre-converted record missing slug field')
  })
})

// ───────────────────────── tests: job field validation ─────

describe('validatePreConvertedRecord — job field validation', () => {
  it('rejects job with missing title field', () => {
    const job = makeValidJob() as unknown as Record<string, unknown>
    delete job.title
    const r = { job, content_hash: validHashFor(job), slug: 'test' }
    expect(() => validatePreConvertedRecord(r)).toThrow(/job.title must be string/)
  })

  it('rejects job with title as non-string', () => {
    const job = makeValidJob() as unknown as Record<string, unknown>
    job.title = 123
    const r = { job, content_hash: validHashFor(job), slug: 'test' }
    expect(() => validatePreConvertedRecord(r)).toThrow(/job.title must be string/)
  })

  it('rejects job with missing employment_type', () => {
    const job = makeValidJob() as unknown as Record<string, unknown>
    delete job.employment_type
    const r = { job, content_hash: validHashFor(job), slug: 'test' }
    expect(() => validatePreConvertedRecord(r)).toThrow(/job.employment_type must be one of/)
  })

  it('rejects job with employment_type as non-string', () => {
    const job = makeValidJob() as unknown as Record<string, unknown>
    job.employment_type = 99
    const r = { job, content_hash: validHashFor(job), slug: 'test' }
    expect(() => validatePreConvertedRecord(r)).toThrow(/job.employment_type must be one of/)
  })

  it('rejects job with employment_type as invalid union value', () => {
    const job = makeValidJob() as unknown as Record<string, unknown>
    job.employment_type = 'permanent'
    const r = { job, content_hash: validHashFor(job), slug: 'test' }
    expect(() => validatePreConvertedRecord(r)).toThrow(/job.employment_type must be one of/)
  })

  it('accepts each valid employment_type union value', () => {
    const validValues = ['full_time', 'part_time', 'contract', 'freelance', 'consultant', 'temporary', 'internship', 'unknown']
    for (const et of validValues) {
      const job = makeValidJob()
      job.employment_type = et as typeof job.employment_type
      const r = makeValidRecordForJob(job)
      expect(() => validatePreConvertedRecord(r)).not.toThrow()
    }
  })

  it('accepts job with null posted_at (nullable field)', () => {
    const job = makeValidJob()
    job.posted_at = null
    // Use genuinely valid hash and slug — the validator should accept null posted_at
    const r = makeValidRecordForJob(job)
    const result = validatePreConvertedRecord(r)
    expect(result.job.posted_at).toBeNull()
  })

  it('rejects job with posted_at as non-string non-null', () => {
    const job = makeValidJob() as unknown as Record<string, unknown>
    job.posted_at = 12345
    const r = { job, content_hash: validHashFor(job), slug: 'test' }
    expect(() => validatePreConvertedRecord(r)).toThrow(/job.posted_at must be string or null/)
  })

  it('rejects job with non-string tags (tags is string)', () => {
    const job = makeValidJob() as unknown as Record<string, unknown>
    job.tags = 'not-an-array'
    const r = { job, content_hash: validHashFor(job), slug: 'test' }
    expect(() => validatePreConvertedRecord(r)).toThrow(/job.tags must be array/)
  })

  it('rejects job with tags array containing non-string elements', () => {
    const job = makeValidJob() as unknown as Record<string, unknown>
    job.tags = ['valid', 42, 'also-valid']
    const r = { job, content_hash: validHashFor(job), slug: 'test' }
    expect(() => validatePreConvertedRecord(r)).toThrow(/job.tags\[1\] must be string/)
  })

  it('rejects job with tags as null', () => {
    const job = makeValidJob() as unknown as Record<string, unknown>
    job.tags = null
    const r = { job, content_hash: validHashFor(job), slug: 'test' }
    expect(() => validatePreConvertedRecord(r)).toThrow(/job.tags must be array/)
  })

  it('rejects job with wrong-type is_remote field', () => {
    const job = makeValidJob() as unknown as Record<string, unknown>
    job.is_remote = 'yes'
    const r = { job, content_hash: validHashFor(job), slug: 'test' }
    expect(() => validatePreConvertedRecord(r)).toThrow(/job.is_remote must be boolean/)
  })

  it('rejects job with wrong-type is_open_to_africa field', () => {
    const job = makeValidJob() as unknown as Record<string, unknown>
    job.is_open_to_africa = 1
    const r = { job, content_hash: validHashFor(job), slug: 'test' }
    expect(() => validatePreConvertedRecord(r)).toThrow(/job.is_open_to_africa must be boolean/)
  })

  it('rejects job with missing eligibility', () => {
    const job = makeValidJob() as unknown as Record<string, unknown>
    delete job.eligibility
    const r = { job, content_hash: validHashFor(job), slug: 'test' }
    expect(() => validatePreConvertedRecord(r)).toThrow(/job.eligibility must be one of/)
  })

  it('rejects job with invalid eligibility value', () => {
    const job = makeValidJob() as unknown as Record<string, unknown>
    job.eligibility = 'invalid-value'
    const r = { job, content_hash: validHashFor(job), slug: 'test' }
    expect(() => validatePreConvertedRecord(r)).toThrow(/job.eligibility must be one of/)
  })

  it('rejects job with eligibility as object (not string)', () => {
    const job = makeValidJob() as unknown as Record<string, unknown>
    job.eligibility = { can_work_in_africa: true }
    const r = { job, content_hash: validHashFor(job), slug: 'test' }
    expect(() => validatePreConvertedRecord(r)).toThrow(/job.eligibility must be one of/)
  })

  it('rejects job with missing company_logo (nullable but required key)', () => {
    const job = makeValidJob() as unknown as Record<string, unknown>
    delete job.company_logo
    // company_logo is nullable — missing key means undefined, which is not null
    const r = { job, content_hash: validHashFor(job), slug: 'test' }
    expect(() => validatePreConvertedRecord(r)).toThrow(/job.company_logo must be string or null/)
  })
})

// ───────────────────────── tests: hash and slug verification ─────

describe('validatePreConvertedRecord — hash and slug verification', () => {
  it('detects content_hash mismatch', () => {
    // Compute a valid slug so the slug check passes, then use a wrong
    // content_hash to trigger the hash mismatch error.
    const job = makeValidJob()
    const validSlug = buildJobSlug(job.title, job.company, job.country)
    const r = { job, content_hash: 'b'.repeat(32), slug: validSlug }
    expect(() => validatePreConvertedRecord(r)).toThrow(/content_hash mismatch/)
  })

  it('detects slug mismatch', () => {
    const job = makeValidJob()
    // Compute a valid hash so the content_hash check passes,
    // then use a wrong slug to trigger the slug mismatch error.
    const validHash = computeContentHash({
      title: job.title,
      description_md: job.description_md,
      location: job.location,
      country: job.country,
      salary_range: job.salary_range,
      is_remote: job.is_remote,
    })
    const r = { job, content_hash: validHash, slug: 'definitely-wrong-slug' }
    expect(() => validatePreConvertedRecord(r)).toThrow(/slug mismatch/)
  })
})

// ───────────────────────── tests: extractPreSplitItem ──────

describe('extractPreSplitItem — exact array format', () => {
  it('accepts a single-record array and returns the record', () => {
    const record = makeValidRecord()
    const result = extractPreSplitItem([record])
    expect(result).toEqual(record)
  })

  it('rejects a plain object (not wrapped in an array)', () => {
    const record = makeValidRecord()
    expect(() => extractPreSplitItem(record)).toThrow(/must be a JSON array/)
  })

  it('rejects null', () => {
    expect(() => extractPreSplitItem(null)).toThrow(/must be a JSON array/)
  })

  it('rejects an empty array', () => {
    expect(() => extractPreSplitItem([])).toThrow(/must contain exactly one record, got 0/)
  })

  it('rejects a multi-record array (length 2)', () => {
    const record = makeValidRecord()
    expect(() => extractPreSplitItem([record, record])).toThrow(/must contain exactly one record, got 2/)
  })

  it('rejects a multi-record array (length 3)', () => {
    const record = makeValidRecord()
    expect(() => extractPreSplitItem([record, record, record])).toThrow(/must contain exactly one record, got 3/)
  })

  it('rejects a string (not an array)', () => {
    expect(() => extractPreSplitItem('not-an-array')).toThrow(/must be a JSON array/)
  })
})
