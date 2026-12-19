/**
 * Remote-board record cap — `weworkremotely:rss`, the exact production case.
 *
 * On 2026-12-13 the production `weworkremotely:rss` run reported:
 *
 *   fetched 1079 · inserted 654 · skipped 0 · rejected 425
 *
 * One execution processed 1,079 records — there was no bound at all. The ATS
 * path already had a cap test; the remote-board path is a *separate* loop
 * (`lib/ingest/run.ts`, "Hard record cap — same bound as the ATS path") and was
 * never covered. A cap tested on one code path proves nothing about the other.
 *
 * This test drives the real `runOneSource('weworkremotely:rss')` with 1,079
 * records from the real connector module and asserts on the write path: how many
 * rows were actually upserted and how many AI queue items were created.
 */
import { describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  fetched: [] as any[],
  upserts: [] as any[],
  queueUpserts: [] as any[],
  runInserts: [] as any[],
}))

/** A realistic WWR posting that passes validateNormalizedJob. */
function wwrJob(n: number) {
  return {
    title: `Remote Engineer ${n}`,
    company: `Company ${n % 97}`,
    company_logo: null,
    description_md: `We are a fully remote team hiring globally. Role ${n}. Open to candidates in Africa. `.repeat(4),
    apply_url: `https://weworkremotely.com/remote-jobs/company-${n % 97}-remote-engineer-${n}`,
    category: 'Engineering',
    location: 'Remote - Anywhere',
    country: 'Worldwide',
    salary_range: null,
    tags: ['remote'],
    is_remote: true,
    is_open_to_africa: true,
    eligibility: 'explicit',
    source: 'weworkremotely',
    source_id: `wwr-${n}`,
    posted_at: '2026-12-01T00:00:00.000Z',
    expires_at: null,
    employment_type: 'full_time',
  }
}

// No ATS sources for this suite; the subject is the remote-board loop.
vi.mock('@/lib/ingest/companies', () => ({
  INGEST_SOURCES: [],
  ATS_KINDS: ['greenhouse'],
}))
// The real connector module path the runner imports at run time.
vi.mock('@/lib/ingest/sources/weworkremotely', () => ({
  fetchWeWorkRemotelyAll: async () => state.fetched,
}))
// The other remote boards must not run (single-source selection is strict).
// `runOneSource` -> `findRemoteBoard` matches on `id` and then refuses the run
// unless `enabled` is true; `runRemoteBoard` calls `board.fetch()`. A fixture
// missing either field yields `source_disabled` and zero writes — which looks
// exactly like a broken cap, so both are modelled explicitly.
vi.mock('@/lib/ingest/remoteBoards', () => ({
  REMOTE_BOARD_SOURCES: [
    {
      kind: 'weworkremotely',
      id: 'weworkremotely:rss',
      name: 'We Work Remotely',
      enabled: true,
      rateLimitMs: 0,
      trustScore: 85,
      fetch: async () => state.fetched,
    },
  ],
}))
vi.mock('@/lib/ai/admission', () => ({
  reapplyRemoteTruthWrites: async () => {},
  refreshCompanyIntelligence: async () => {},
  refreshSourceIntelligence: async () => {},
}))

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
      single: async () => ({ data: null, error: null }),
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

import { INGEST_MAX_RECORDS_PER_SOURCE, runOneSource } from '@/lib/ingest/run'

const PRODUCTION_FETCHED = 1079

describe('weworkremotely:rss cannot process more than 400 records', () => {
  it('bounds the exact production volume (1,079 fetched) to 400 writes', async () => {
    state.fetched = Array.from({ length: PRODUCTION_FETCHED }, (_, i) => wwrJob(i))
    state.upserts.length = 0
    state.queueUpserts.length = 0
    state.runInserts.length = 0

    const results = await runOneSource('weworkremotely:rss')
    expect(results).toHaveLength(1)
    const result = results[0]

    // The property that matters: the write path is bounded.
    expect(state.upserts.length).toBeLessThanOrEqual(INGEST_MAX_RECORDS_PER_SOURCE)
    expect(state.upserts.length).toBe(INGEST_MAX_RECORDS_PER_SOURCE)
    // ...and no unbounded AI queue was created as a side effect.
    expect(state.queueUpserts.length).toBeLessThanOrEqual(INGEST_MAX_RECORDS_PER_SOURCE)

    // The production run's 1,079 is reported, never silently rewritten as 400.
    expect(result.fetched).toBe(PRODUCTION_FETCHED)
    expect(result.cap).toBe(INGEST_MAX_RECORDS_PER_SOURCE)
    expect(result.truncated).toBe(PRODUCTION_FETCHED - INGEST_MAX_RECORDS_PER_SOURCE)
    expect(result.inserted).toBe(INGEST_MAX_RECORDS_PER_SOURCE)
    expect(result.ok).toBe(true)

    // Audit log preserves the real volume.
    expect(state.runInserts).toHaveLength(1)
    expect(state.runInserts[0].fetched).toBe(PRODUCTION_FETCHED)
    expect(state.runInserts[0].inserted).toBe(INGEST_MAX_RECORDS_PER_SOURCE)
  })

  it('processes every record when the board is under the cap', async () => {
    state.fetched = Array.from({ length: 276 }, (_, i) => wwrJob(i))
    state.upserts.length = 0
    state.queueUpserts.length = 0
    state.runInserts.length = 0

    const results = await runOneSource('weworkremotely:rss')
    const result = results[0]

    expect(state.upserts.length).toBe(276)
    expect(result.truncated).toBeUndefined()
    expect(result.cap).toBeUndefined()
    expect(result.inserted).toBe(276)
  })

  it('processes exactly 400 (boundary) with no false truncation', async () => {
    state.fetched = Array.from({ length: 400 }, (_, i) => wwrJob(i))
    state.upserts.length = 0
    state.queueUpserts.length = 0
    state.runInserts.length = 0

    const results = await runOneSource('weworkremotely:rss')
    const result = results[0]

    expect(state.upserts.length).toBe(400)
    // At exactly the cap nothing was dropped, so nothing is reported truncated.
    expect(result.truncated).toBeUndefined()
    expect(result.inserted).toBe(400)
  })

  it('never processes 401 records', async () => {
    state.fetched = Array.from({ length: 401 }, (_, i) => wwrJob(i))
    state.upserts.length = 0
    state.queueUpserts.length = 0
    state.runInserts.length = 0

    const results = await runOneSource('weworkremotely:rss')
    expect(state.upserts.length).toBe(400)
    expect(results[0].truncated).toBe(1)
  })
})

it('assigns distinct URLs when the feed repeats a title at one company', async () => {
  const first = wwrJob(1)
  state.fetched = [first, { ...wwrJob(2), title: first.title, company: first.company }]
  state.upserts.length = 0
  await runOneSource('weworkremotely:rss')
  expect(state.upserts).toHaveLength(2)
  const [base, other] = state.upserts.map(row => row.slug)
  expect(other).toMatch(new RegExp(`^${base}-[a-z0-9]{6}$`))
})
