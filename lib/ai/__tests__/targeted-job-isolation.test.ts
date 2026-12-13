/**
 * TARGETED ISOLATION — the decisive proof for release blocker 1.
 *
 * The route-level test (`lib/pipeline/__tests__/targeted-job-route.test.ts`)
 * proves `/api/ai/process` *forwards* the requested UUIDs. That is necessary but
 * not sufficient: the original defect was that the route forwarded nothing and
 * `processAIQueue` then claimed the highest-priority pending row. A test that
 * mocks the engine cannot distinguish "processed the named job" from "processed
 * whatever came first".
 *
 * This test therefore drives the REAL `processAIQueue()` with a queue that holds
 * several pending jobs, and a DB stub whose `.in('job_id', ids)` actually
 * filters. What it asserts:
 *
 *   - with `options.jobIds = [TARGET]`, exactly one queue row is claimed, and it
 *     is the TARGET row — never the higher-priority decoy;
 *   - with no `jobIds`, the decoy IS claimed, proving the harness is capable of
 *     observing a wrong target (so the first assertion is not vacuous).
 *
 * Nothing here exercises a real provider: the transport fails so the run is
 * cheap, and provider spend is bounded by the budget passed in.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const TARGET = '27abe1dc-c59a-4c7e-8222-34d5f7d3bef9'
const DECOY = '9f000000-0000-4000-8000-000000000001'

const state = vi.hoisted(() => ({
  claimedJobIds: [] as string[],
  providerCalls: 0,
}))

const REAL_PROVIDERS = ['groq', 'cerebras', 'openrouter', 'github_models', 'mistral', 'nvidia', 'llm7'] as const
const PROVIDER_HOSTS = [
  'api.groq.com',
  'cerebras.ai',
  'openrouter.ai',
  'models.inference.ai.azure.com',
  'api.mistral.ai',
  'integrate.api.nvidia.com',
  'llm7.io',
]

vi.mock('@/lib/ai/providers/dynamic-registry', () => {
  const providers = (globalThis as any).__nexaTestProviders ?? []
  return {
    getProvider: (id: string) => providers.find((p: any) => p.id === id) ?? null,
    getProviders: () => providers,
    refreshProviderRegistry: async () => {},
  }
})

vi.mock('@/lib/ai/smart-router', () => ({
  routeTaskAll: () => ((globalThis as any).__nexaTestProviders ?? []).map((p: any) => ({ provider: p, score: 100, reasoning: ['test'] })),
  routeTask: () => ({ provider: ((globalThis as any).__nexaTestProviders ?? [])[0], score: 100, reasoning: ['test'] }),
  recordRouterSuccess: () => {},
  recordRouterFailure: () => {},
  syncHealthFromDB: async () => {},
  logRoutingDecision: () => {},
  tagPendingTask: () => {},
  getRouterHealthSnapshot: () => ({}),
}))

/**
 * Filter-aware DB stub. `jobFilters` records the `job_id` set the engine asked
 * for; the pending-row select applies it. This is the whole point: a stub that
 * ignores `.in()` makes the isolation assertion unfalsifiable.
 */
vi.mock('@/lib/supabase/service', () => {
  const queue = () => ((globalThis as any).__nexaTestQueue ?? []) as any[]

  const makeQuery = (table: string): any => {
    // Filters accumulate per query object, not globally.
    let jobFilter: string[] | null = null
    let idFilter: string | null = null

    const q: any = {
      select: () => q,
      eq: (col: string, val: any) => {
        if (col === 'id') idFilter = String(val)
        return q
      },
      in: (col: string, vals: any[]) => {
        if (col === 'job_id') jobFilter = (vals ?? []).map((v) => String(v).toLowerCase())
        return q
      },
      not: () => q,
      or: () => q,
      gte: () => q,
      lte: () => q,
      order: () => q,
      limit: () => q,
      maybeSingle: async () =>
        table === 'jobs'
          ? { data: (globalThis as any).__nexaTestJob ?? null, error: null }
          : { data: null, error: null },
      update: (patch: any) => {
        const u: any = {
          eq: (col: string, val: any) => {
            if (col === 'id') idFilter = String(val)
            return u
          },
          or: () => u,
          in: (col: string, vals: any[]) => {
            if (col === 'job_id') jobFilter = (vals ?? []).map((v) => String(v).toLowerCase())
            return u
          },
          not: () => u,
          select: async () => {
            // The atomic claim: the engine asks for the row back. Record which
            // queue row it actually took.
            const claiming = table === 'ai_processing_queue' && patch?.status === 'processing'
            if (!claiming) return { data: null, error: null }
            const row = queue().find((r) => r.id === idFilter)
            if (!row) return { data: [], error: null }
            state.claimedJobIds.push(String(row.job_id).toLowerCase())
            return { data: [{ id: row.id }], error: null }
          },
          then: (resolve: any) => resolve({ data: null, error: null }),
        }
        return u
      },
      insert: () => ({ then: (resolve: any) => resolve({ data: null, error: null }) }),
      upsert: async () => ({ error: null }),
      then: (resolve: any) => {
        if (table === 'ai_processing_queue') {
          // Honour the job_id filter — this is what `options.jobIds` becomes.
          let items = queue()
          if (jobFilter) items = items.filter((r) => jobFilter!.includes(String(r.job_id).toLowerCase()))
          return resolve({ data: items, error: null, count: items.length })
        }
        return resolve({ data: [], error: null, count: 0 })
      },
    }
    return q
  }

  return {
    createServiceClient: () => ({
      from: (t: string) => makeQuery(t),
      rpc: async () => ({ data: null, error: null }),
    }),
  }
})

import { processAIQueue } from '@/lib/ai/engine'
import { ProviderBudget } from '@/lib/ai/provider-budget'

function buildProviders() {
  const providers = REAL_PROVIDERS.map((id, i) => ({
    id,
    enabled: true,
    model: `model-${i}`,
    envKey: `PROV_${i}_KEY`,
    timeoutMs: 200,
    costPer1kTokens: 0,
  }))
  ;(globalThis as any).__nexaTestProviders = providers
  for (let i = 0; i < REAL_PROVIDERS.length; i++) process.env[`PROV_${i}_KEY`] = 'test-placeholder'
}

/**
 * Two pending rows. The decoy sorts FIRST (higher priority, older created_at),
 * so an unfiltered batch would claim it — exactly the old production failure.
 */
function buildQueue() {
  ;(globalThis as any).__nexaTestQueue = [
    { id: 'q-decoy', job_id: DECOY, attempts: 0, max_attempts: 3, next_retry_at: null },
    { id: 'q-target', job_id: TARGET, attempts: 0, max_attempts: 3, next_retry_at: null },
  ]
  ;(globalThis as any).__nexaTestJob = {
    id: TARGET,
    slug: 'senior-project-manager-mat-cover',
    title: 'Senior Project Manager (Mat. Cover)',
    company: 'GPC',
    location: 'South Africa',
    description_md:
      'Lead delivery of capital projects across the region. Coordinate vendors, budgets and schedules. ' +
      'Manage stakeholder reporting and site milestones for a multi-year programme of works.',
    apply_url: 'https://boards.greenhouse.io/gpc/jobs/7654321',
    is_active: true,
    is_remote: false,
    is_open_to_africa: true,
    is_flagged: false,
    eligibility: 'explicit',
    posted_at: new Date().toISOString(),
    last_seen_at: new Date().toISOString(),
    created_at: new Date().toISOString(),
    expires_at: null,
    salary_currency: null,
    salary_range: null,
    country: 'Africa',
  }
}

beforeEach(() => {
  state.claimedJobIds.length = 0
  state.providerCalls = 0
  buildProviders()
  buildQueue()
  // Transport fails, so the orchestrator walks the fallback chain cheaply.
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: any) => {
      const url = typeof input === 'string' ? input : String(input?.url ?? '')
      if (PROVIDER_HOSTS.some((h) => url.includes(h))) {
        state.providerCalls += 1
        throw new Error('provider down')
      }
      // Evidence/description page fetches are not provider calls.
      return { ok: true, status: 200, text: async () => '' } as any
    }),
  )
})

describe('processAIQueue honours a targeted job list', () => {
  it('claims ONLY the requested uuid and never the higher-priority decoy', async () => {
    const budget = new ProviderBudget(1)
    await processAIQueue(1, { budget, maxRecords: 1, jobIds: [TARGET] })

    expect(state.claimedJobIds).toEqual([TARGET])
    expect(state.claimedJobIds).not.toContain(DECOY)
  })

  it('is falsifiable: without jobIds the decoy IS claimed (old behaviour)', async () => {
    const budget = new ProviderBudget(1)
    await processAIQueue(1, { budget, maxRecords: 1 })

    // Proves the harness can observe a wrong target. If this asserted [TARGET]
    // the isolation test above would be meaningless.
    expect(state.claimedJobIds).toEqual([DECOY])
  })

  it('targets a row that sorts last even when a big batch is allowed', async () => {
    const budget = new ProviderBudget(2)
    await processAIQueue(2, { budget, maxRecords: 2, jobIds: [TARGET] })

    expect(state.claimedJobIds).toEqual([TARGET])
  })

  it('makes no provider call for a job that is not pending', async () => {
    const budget = new ProviderBudget(1)
    const res = await processAIQueue(1, {
      budget,
      maxRecords: 1,
      jobIds: ['11111111-2222-4333-8444-555555555555'],
    })

    expect(res.processed).toBe(0)
    expect(state.claimedJobIds).toEqual([])
    expect(state.providerCalls).toBe(0)
  })

  it('keeps the empty-queue return shape when the target is not queued', async () => {
    const budget = new ProviderBudget(1)
    const res = await processAIQueue(1, {
      budget,
      maxRecords: 1,
      jobIds: ['11111111-2222-4333-8444-555555555555'],
    })

    // Regression guard for the earlier 2-key empty return.
    expect(res).toMatchObject({ processed: 0, failed: 0, skippedClaim: 0, claimed: 0 })
    expect(res).toHaveProperty('maxRecords')
    expect(res).toHaveProperty('providerBudget')
  })
})
