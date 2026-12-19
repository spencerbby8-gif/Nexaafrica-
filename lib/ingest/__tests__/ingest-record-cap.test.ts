/**
 * Ingestion record cap — proven at the write path, not in a runbook.
 *
 * `runOneSource()` used to iterate every job the source returned and upsert
 * each one. A single ATS can return hundreds or thousands of postings, so a
 * "bounded probe" had no bound at all: it could write N rows and enqueue N AI
 * items.
 *
 * These tests drive the real `runOneSource()` with a stubbed connector and a
 * recording Supabase client, then assert how many rows were actually sent to
 * the database. That is the number that matters — a cap that is only described
 * in documentation is not a cap.
 */
import { describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  fetched: [] as any[],
  upserts: [] as any[],
  queueUpserts: [] as any[],
  runInserts: [] as any[],
}))

function job(n: number) {
  return {
    title: `Engineer ${n}`,
    company: 'Acme',
    company_logo: null,
    description_md: `Description for job ${n}. `.repeat(6),
    apply_url: `https://boards.greenhouse.io/acme/jobs/${1000000 + n}`,
    category: 'Engineering',
    location: 'Remote',
    country: 'Worldwide',
    salary_range: null,
    tags: [],
    is_remote: true,
    is_open_to_africa: true,
    eligibility: 'explicit',
    source: 'greenhouse',
    source_id: `src-${n}`,
    posted_at: '2026-12-01T00:00:00.000Z',
    expires_at: null,
    employment_type: 'full_time',
  }
}

// One ATS connector returning a large feed.
vi.mock('@/lib/ingest/companies', () => ({
  INGEST_SOURCES: [{ ats: 'greenhouse', slug: 'acme', company: 'Acme' }],
  ATS_KINDS: ['greenhouse'],
}))
vi.mock('@/lib/ingest/remoteBoards', () => ({ REMOTE_BOARD_SOURCES: [] }))
vi.mock('@/lib/ingest/sources/greenhouse', () => ({
  fetchGreenhouse: async () => state.fetched,
}))
// vi.mock is hoisted, so the factories must be literal and top-level.
vi.mock('@/lib/ingest/sources/lever', () => ({ fetchLever: async () => [] }))
vi.mock('@/lib/ingest/sources/ashby', () => ({ fetchAshby: async () => [] }))
vi.mock('@/lib/ingest/sources/workable', () => ({ fetchWorkable: async () => [] }))
vi.mock('@/lib/ingest/sources/smartrecruiters', () => ({ fetchSmartRecruiters: async () => [] }))
vi.mock('@/lib/ingest/sources/recruitee', () => ({ fetchRecruitee: async () => [] }))
vi.mock('@/lib/ingest/sources/personio', () => ({ fetchPersonio: async () => [] }))
vi.mock('@/lib/ingest/sources/comeet', () => ({ fetchComeet: async () => [] }))

// A recording client: every table access resolves empty, every write is counted.
vi.mock('@/lib/supabase/service', () => {
  const makeQuery = (table: string): any => {
    const q: any = {
      select: () => q,
      eq: () => q,
      neq: () => q,
      in: () => q,
      gte: () => q,
      limit: () => q,
      order: () => q,
      maybeSingle: async () => ({ data: null, error: null }),
      then: (resolve: any) => resolve({ data: [], error: null }),
      upsert: (row: any) => {
        if (table === 'jobs') state.upserts.push(row)
        if (table === 'ai_processing_queue') state.queueUpserts.push(row)
        return {
          select: async () => ({ data: [{ id: `job-${state.upserts.length}` }], error: null }),
          then: (resolve: any) => resolve({ data: null, error: null }),
        }
      },
      update: () => q,
      insert: (row: any) => {
        if (table === 'ingest_runs') state.runInserts.push(row)
        return { then: (resolve: any) => resolve({ data: null, error: null }) }
      },
    }
    return q
  }
  return { createServiceClient: () => ({ from: (t: string) => makeQuery(t) }) }
})

vi.mock('@/lib/ai/admission', () => ({
  reapplyRemoteTruthWrites: async () => {},
  refreshCompanyIntelligence: async () => {},
  refreshSourceIntelligence: async () => {},
}))

import { INGEST_MAX_RECORDS_PER_SOURCE, runOneSource } from '@/lib/ingest/run'

describe('a single source cannot write an unbounded number of records', () => {
  it('exposes a 400-record ceiling', () => {
    expect(INGEST_MAX_RECORDS_PER_SOURCE).toBe(400)
  })

  it('stops at the cap when the source returns far more, and reports the remainder', async () => {
    state.fetched = Array.from({ length: 1500 }, (_, i) => job(i))
    state.upserts.length = 0
    state.queueUpserts.length = 0
    state.runInserts.length = 0

    const results = await runOneSource('greenhouse:acme')
    expect(results).toHaveLength(1) // exactly one source ran
    const result = results[0]

    // The write path is bounded, which is the property that matters.
    expect(state.upserts.length).toBeLessThanOrEqual(INGEST_MAX_RECORDS_PER_SOURCE)
    expect(state.upserts.length).toBe(INGEST_MAX_RECORDS_PER_SOURCE)
    // ...and so is the AI queue it can create.
    expect(state.queueUpserts.length).toBeLessThanOrEqual(INGEST_MAX_RECORDS_PER_SOURCE)

    // Truncation is reported, so "400" is never mistaken for "the feed had 400".
    expect(result.truncated).toBe(1500 - INGEST_MAX_RECORDS_PER_SOURCE)
    expect(result.cap).toBe(INGEST_MAX_RECORDS_PER_SOURCE)
    expect(result.fetched).toBe(1500)
    expect(result.inserted).toBe(INGEST_MAX_RECORDS_PER_SOURCE)
    expect(result.ok).toBe(true)

    // The run log records the truth for later audit.
    expect(state.runInserts).toHaveLength(1)
    expect(state.runInserts[0].fetched).toBe(1500)
    expect(state.runInserts[0].inserted).toBe(INGEST_MAX_RECORDS_PER_SOURCE)
  })

  it('processes everything when the feed is under the cap (no false truncation)', async () => {
    state.fetched = Array.from({ length: 37 }, (_, i) => job(i))
    state.upserts.length = 0
    state.queueUpserts.length = 0
    state.runInserts.length = 0

    const [result] = await runOneSource('greenhouse:acme')
    expect(state.upserts).toHaveLength(37)
    expect(result.truncated).toBeUndefined()
    expect(result.inserted).toBe(37)
  })

  it('an unknown source still runs nothing and reports it', async () => {
    state.upserts.length = 0
    state.fetched = Array.from({ length: 10 }, (_, i) => job(i))
    const [result] = await runOneSource('greenhouse:nonexistent')
    expect(state.upserts).toHaveLength(0)
    expect(result.ok).toBe(false)
    expect(result.error).toContain('source_not_found')
  })
})

it('assigns distinct URLs when the feed repeats a title at one company', async () => {
  const first = job(1)
  state.fetched = [first, { ...job(2), title: first.title }]
  state.upserts.length = 0
  await runOneSource('greenhouse:acme')
  expect(state.upserts).toHaveLength(2)
  const [base, other] = state.upserts.map(row => row.slug)
  expect(other).toMatch(new RegExp(`^${base}-[a-z0-9]{6}$`))
})
