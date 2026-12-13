/**
 * Route-level contract tests.
 *
 * These import the ACTUAL route handlers and assert what they do at the HTTP
 * boundary: which worker runs, how many, whether AI is launched, whether stale
 * deactivation runs, and whether unauthenticated calls are rejected.
 *
 * Every side-effecting dependency is mocked, so no source is contacted, no
 * model is called, no row is written, and no self-invocation escapes the test.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// ── Mocks ────────────────────────────────────────────────────────────────────
const ingestCalls: string[] = []
const aiProcessCalls: number[] = []
let deactivateCalls = 0
const fetchCalls: string[] = []

vi.mock('@/lib/ingest/run', () => {
  const key = (s: any) => `${s.ats}:${s.slug}`
  const ok = (source: string) => ({ source, ok: true, fetched: 3, inserted: 2, skipped: 1, rejected: 0 })
  return {
    listAllSourceKeys: () => ['greenhouse:airbnb', 'greenhouse:stripe', 'lever:netflix'],
    listAtsSourceKeys: () => ['greenhouse:airbnb', 'greenhouse:stripe', 'lever:netflix'],
    runOneSource: async (s: string) => {
      ingestCalls.push(`one:${s}`)
      return [ok(s)]
    },
    runAtsFamily: async (a: string) => {
      ingestCalls.push(`ats:${a}`)
      return [ok(`${a}:member1`), ok(`${a}:member2`)]
    },
    runAllSources: async () => {
      ingestCalls.push('all')
      return [ok('all:1')]
    },
    runAllTier1: async () => {
      ingestCalls.push('tier1')
      return [ok('tier:1'), ok('tier:2')]
    },
  }
})

vi.mock('@/lib/ai/engine', () => ({
  processAIQueue: async (batch: number) => {
    aiProcessCalls.push(batch)
    return { processed: batch, failed: 0, pending: 0 }
  },
}))

vi.mock('@/lib/jobs/deactivateStale', () => ({
  runDeactivateStale: async () => {
    deactivateCalls += 1
    return { deactivated: { total: 9999 } }
  },
}))

vi.mock('@/lib/server/pipeline-config', () => ({
  serviceClientConfigured: () => true,
  pipelinePreflight: () => ({
    ok: true,
    missing: [],
    configured: { cronSecret: true, ingestToken: true, serviceClient: true, providerKeys: ['X'], providerCount: 1 },
  }),
}))

vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    from: () => ({ select: () => ({ eq: async () => ({ count: 0 }) }) }),
  }),
}))

const CRON = 'cron-secret'
const INGEST = 'ingest-token'
process.env.CRON_SECRET = CRON
process.env.INGEST_TOKEN = INGEST

// Block real network so a self-invocation can never leave the process.
globalThis.fetch = (async (input: any) => {
  fetchCalls.push(String(input))
  return { status: 200, json: async () => ({}) } as any
}) as any

// Imported inside beforeAll: top-level await is not allowed by this tsconfig,
// and the vi.mock calls above are hoisted, so the imports still receive mocks.
let ingestPOST: (req: Request) => Promise<Response>
let aiPOST: (req: Request) => Promise<Response>
beforeAll(async () => {
  ingestPOST = ((await import('@/app/api/ingest/run/route')) as any).POST
  aiPOST = ((await import('@/app/api/ai/process/route')) as any).POST
})

function req(url: string, token?: string): Request {
  return new Request(url, {
    method: 'POST',
    headers: token ? { authorization: `Bearer ${token}` } : {},
  })
}

const BASE_I = 'https://nexa.test/api/ingest/run'
const BASE_A = 'https://nexa.test/api/ai/process'

beforeEach(() => {
  ingestCalls.length = 0
  aiProcessCalls.length = 0
  fetchCalls.length = 0
  deactivateCalls = 0
  process.env.PIPELINE_INGEST_SCHEDULE_ENABLED = '0'
  process.env.PIPELINE_AI_SCHEDULE_ENABLED = '0'
  process.env.PIPELINE_INGEST_AUTO_AI_ENABLED = '0'
  process.env.PIPELINE_STALE_DEACTIVATION_ENABLED = '0'
})

// ── Ingest: authentication ───────────────────────────────────────────────────
describe('manual endpoints remain authenticated', () => {
  it('ingest rejects a request with no Authorization header', async () => {
    const res = await ingestPOST(req(BASE_I + '?source=greenhouse:airbnb'))
    expect(res.status).toBe(401)
    expect(ingestCalls).toEqual([])
  })

  it('ingest rejects a wrong bearer token', async () => {
    const res = await ingestPOST(req(BASE_I + '?source=greenhouse:airbnb', 'not-the-token'))
    expect(res.status).toBe(401)
    expect(ingestCalls).toEqual([])
  })

  it('ai rejects a request with no Authorization header', async () => {
    const res = await aiPOST(req(BASE_A, undefined))
    expect(res.status).toBe(401)
    expect(aiProcessCalls).toEqual([])
  })

  it('accepts the manual token', async () => {
    const res = await ingestPOST(req(BASE_I + '?source=greenhouse:airbnb', INGEST))
    expect(res.status).toBe(200)
  })
})

// ── Ingest: exactly one source ───────────────────────────────────────────────
describe('exactly one selected source executes', () => {
  it('runs one worker for one requested source, not the tier', async () => {
    const res = await ingestPOST(req(BASE_I + '?source=greenhouse:stripe', INGEST))
    const body = await res.json()
    expect(ingestCalls).toEqual(['one:greenhouse:stripe'])
    expect(body.selection).toMatchObject({ mode: 'source', source: 'greenhouse:stripe' })
    expect(body.sources).toBe(1)
  })

  it('an explicit source overrides a tier request (narrowest wins)', async () => {
    await ingestPOST(req(BASE_I + '?tier=1&source=lever:netflix', INGEST))
    expect(ingestCalls).toEqual(['one:lever:netflix'])
    expect(ingestCalls).not.toContain('tier1')
  })

  it('runs one family, not everything, for ?ats=', async () => {
    await ingestPOST(req(BASE_I + '?ats=greenhouse', INGEST))
    expect(ingestCalls).toEqual(['ats:greenhouse'])
  })
})

// ── Ingest: invalid source names are rejected ────────────────────────────────
describe('invalid source names are rejected', () => {
  it('returns 400 and runs NOTHING for an unknown source', async () => {
    const res = await ingestPOST(req(BASE_I + '?source=greenhouse:nope', INGEST))
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error).toBe('unknown_source')
    expect(body.allowed).toContain('greenhouse:airbnb')
    // The critical property: no silent fallback to a wider run.
    expect(ingestCalls).toEqual([])
  })

  it('returns 400 for an unknown ats family and runs nothing', async () => {
    const res = await ingestPOST(req(BASE_I + '?ats=myquery', INGEST))
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('unknown_ats')
    expect(ingestCalls).toEqual([])
  })

  it('returns 400 for a malformed source and runs nothing', async () => {
    const res = await ingestPOST(req(BASE_I + '?source=greenhouse/airbnb;drop', INGEST))
    expect(res.status).toBe(400)
    expect(ingestCalls).toEqual([])
  })

  it('returns 400 for a non-boolean autoAi flag instead of coercing it', async () => {
    const res = await ingestPOST(req(BASE_I + '?source=greenhouse:airbnb&autoAi=maybe', INGEST))
    expect(res.status).toBe(400)
    expect(ingestCalls).toEqual([])
  })
})

// ── Ingest: no automatic AI ──────────────────────────────────────────────────
describe('ingestion does not automatically launch AI unless explicitly enabled', () => {
  it('does not call the AI route for a plain ingest with insertions', async () => {
    const res = await ingestPOST(req(BASE_I + '?source=greenhouse:airbnb', INGEST))
    const body = await res.json()
    expect(body.totals.inserted).toBeGreaterThan(0) // there WAS something to process
    expect(body.aiHandoff.launched).toBe(false)
    expect(fetchCalls.filter((u) => u.includes('/api/ai/process'))).toEqual([])
  })

  it('does not call the AI route when autoAi=true but the switch is off', async () => {
    const res = await ingestPOST(req(BASE_I + '?source=greenhouse:airbnb&autoAi=true', INGEST))
    const body = await res.json()
    expect(body.aiHandoff.launched).toBe(false)
    expect(body.aiHandoff.reason).toContain('PIPELINE_INGEST_AUTO_AI_ENABLED')
    expect(fetchCalls.filter((u) => u.includes('/api/ai/process'))).toEqual([])
  })

  it('calls it only when autoAi=true AND the switch is on, and then bounded', async () => {
    process.env.PIPELINE_INGEST_AUTO_AI_ENABLED = '1'
    const res = await ingestPOST(req(BASE_I + '?source=greenhouse:airbnb&autoAi=true', INGEST))
    const body = await res.json()
    expect(body.aiHandoff.launched).toBe(true)
    const urls = fetchCalls.filter((u) => u.includes('/api/ai/process'))
    expect(urls).toHaveLength(1)
    // Never chain from an ingest-triggered drain.
    expect(urls[0]).toContain('chain=false')
    expect(urls[0]).toContain('stale=false')
    expect(body.aiHandoff.batch).toBeLessThanOrEqual(25)
  })
})

// ── Ingest: schedule gate ────────────────────────────────────────────────────
describe('scheduled ingestion is disabled for the recovery deployment', () => {
  it('refuses a CRON_SECRET (scheduled) call with 423 and runs nothing', async () => {
    const res = await ingestPOST(req(BASE_I + '?tier=1', CRON))
    expect(res.status).toBe(423)
    expect((await res.json()).error).toBe('schedule_disabled')
    expect(ingestCalls).toEqual([])
  })

  it('still allows a deliberate manual run using the same secret', async () => {
    const res = await ingestPOST(req(BASE_I + '?source=greenhouse:airbnb&trigger=manual', CRON))
    expect(res.status).toBe(200)
    expect(ingestCalls).toEqual(['one:greenhouse:airbnb'])
  })

  it('allows the scheduled path once the switch is explicitly enabled', async () => {
    process.env.PIPELINE_INGEST_SCHEDULE_ENABLED = '1'
    const res = await ingestPOST(req(BASE_I + '?tier=1', CRON))
    expect(res.status).toBe(200)
    expect(ingestCalls).toEqual(['tier1']) // cron path unchanged when enabled
  })
})

// ── AI: bounded mode, no self-invocation ────────────────────────────────────
describe('no-chain mode never self-invokes', () => {
  it('processes exactly one batch and does not call itself', async () => {
    const res = await aiPOST(req(BASE_A + '?batch=5', INGEST))
    const body = await res.json()
    expect(res.status).toBe(200)
    expect(aiProcessCalls).toEqual([5])
    expect(body.chained).toBe(false)
    expect(body.execution.bounded).toBe(true)
    expect(body.chainDecision.chain).toBe(false)
    expect(fetchCalls).toEqual([]) // nothing left the process
  })

  it('treats legacy chain=0 (the old chain HEAD) as bounded', async () => {
    const res = await aiPOST(req(BASE_A + '?batch=5&chain=0', INGEST))
    const body = await res.json()
    expect(body.execution.bounded).toBe(true)
    expect(body.chained).toBe(false)
    expect(fetchCalls).toEqual([])
  })

  it('refuses an explicit chain=true for a manual invocation', async () => {
    const res = await aiPOST(req(BASE_A + '?batch=5&chain=true', INGEST))
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('chain_requires_schedule')
    expect(aiProcessCalls).toEqual([])
  })

  it('refuses any AI work while the scheduled switch is off', async () => {
    const res = await aiPOST(req(BASE_A + '?batch=5', CRON))
    expect(res.status).toBe(423)
    expect(aiProcessCalls).toEqual([])
    expect(deactivateCalls).toBe(0)
  })
})

// ── AI: batch limits ────────────────────────────────────────────────────────
describe('AI batch limits are respected', () => {
  it('rejects a manual batch above 25 rather than clamping it', async () => {
    const res = await aiPOST(req(BASE_A + '?batch=150', INGEST))
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('batch_too_large')
    expect(aiProcessCalls).toEqual([])
  })

  it('accepts a batch at the manual ceiling', async () => {
    const res = await aiPOST(req(BASE_A + '?batch=25', INGEST))
    expect(res.status).toBe(200)
    expect(aiProcessCalls).toEqual([25])
  })

  it('rejects a non-numeric batch', async () => {
    const res = await aiPOST(req(BASE_A + '?batch=lots', INGEST))
    expect(res.status).toBe(400)
    expect(aiProcessCalls).toEqual([])
  })

  it('reports a provider-request budget, not a processed-job guess', async () => {
    const body = await (await aiPOST(req(BASE_A + '?batch=10', INGEST))).json()
    // The budget is a reservation counter with a cap. It deliberately does NOT
    // report `processed`: the AI engine is mocked in this suite (processed = 10)
    // while the mocked engine makes no provider calls, so spend is 0. Asserting
    // `spent === processed` here would re-introduce the exact confusion this
    // patch removes — one job may attempt up to 7 providers.
    expect(body.budget).toMatchObject({ cap: 10, spent: 0, exhausted: false })
    expect(body.budget).not.toHaveProperty('processed')
  })

  it('exposes the bounded execution link and maintenance gate in the response', async () => {
    const body = await (await aiPOST(req(BASE_A + '?batch=5', INGEST))).json()
    expect(body.execution.bounded).toBe(true)
    expect(body.maintenance).toMatchObject({ run: false })
    expect(String(body.link)).toContain('bounded')
  })

  it('rejects chain=true outright while scheduled chaining is disabled', async () => {
    process.env.PIPELINE_AI_SCHEDULE_ENABLED = '1'
    const res = await aiPOST(req(BASE_A + '?batch=5&chain=true', CRON))
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error).toBe('chain_disabled')
    expect(aiProcessCalls).toEqual([])
  })
})

// ── AI: stale deactivation ──────────────────────────────────────────────────
describe('stale-job deactivation remains disabled during recovery', () => {
  it('does not deactivate on a normal AI run', async () => {
    const res = await aiPOST(req(BASE_A + '?batch=3', INGEST))
    const body = await res.json()
    expect(deactivateCalls).toBe(0)
    expect(body.stale).toMatchObject({ skipped: true })
  })

  it('does not deactivate even when explicitly requested, while the switch is off', async () => {
    const res = await aiPOST(req(BASE_A + '?batch=3&stale=true', INGEST))
    const body = await res.json()
    expect(deactivateCalls).toBe(0)
    expect(body.stale.skipped).toBe(true)
  })

  it('deactivates only when requested AND explicitly enabled', async () => {
    process.env.PIPELINE_STALE_DEACTIVATION_ENABLED = '1'
    await aiPOST(req(BASE_A + '?batch=3&stale=true', INGEST))
    expect(deactivateCalls).toBe(1)
  })
})
