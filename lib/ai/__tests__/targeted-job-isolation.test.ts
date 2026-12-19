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
  updates: [] as Array<{ table: string; id: string; patch: any }>,
  /** 'fail' walks the whole fallback chain; 'ok' returns a valid verdict. */
  providerMode: 'fail' as 'fail' | 'ok',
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
            if (!claiming) {
              state.updates.push({ table, id: idFilter ?? '', patch })
              return { data: [{ id: idFilter }], error: null }
            }
            const row = queue().find((r) => r.id === idFilter)
            if (!row) return { data: [], error: null }
            state.claimedJobIds.push(String(row.job_id).toLowerCase())
            return { data: [{ id: row.id }], error: null }
          },
          then: (resolve: any) => {
            // Every other write (completion, deferral, failure) lands here.
            if (!(table === 'ai_processing_queue' && patch?.status === 'processing')) {
              state.updates.push({ table, id: idFilter ?? '', patch })
            }
            return resolve({ data: null, error: null })
          },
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
      rpc: async (name: string, args: any) => ({ data: name === 'reserve_queue_request' ? args.p_request_id : null, error: null }),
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
function buildQueue(targetJobId: string = TARGET) {
  ;(globalThis as any).__nexaTestQueue = [
    { id: 'q-decoy', job_id: DECOY, attempts: 0, max_attempts: 3, next_retry_at: null },
    { id: 'q-target', job_id: targetJobId, attempts: 0, max_attempts: 3, next_retry_at: null },
  ]
  ;(globalThis as any).__nexaTestJob = {
    id: targetJobId,
    slug: 'senior-project-manager-mat-cover',
    title: 'Senior Project Manager (Mat. Cover)',
    company: 'GPC',
    location: 'South Africa',
    description_md:
      'Lead delivery of capital projects across the region. Coordinate vendors, budgets and schedules. ' +
      'Manage stakeholder reporting and site milestones for a multi-year programme of works.',
    apply_url: 'https://boards.greenhouse.io/gpc/jobs/7654321',
    is_active: true,
    is_remote: true,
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

/** A complete verdict payload the consolidated verifier accepts. */
const VERDICT_JSON = JSON.stringify({
  africa_eligibility: 'likely', africa_confidence: 80,
  africa_evidence: 'Open to candidates across Africa.',
  country_restrictions: [], visa_sponsorship: 'unknown', visa_confidence: 0,
  remote_eligibility: 'fully_remote', remote_confidence: 85, remote_evidence: 'remote-first company',
  timezone_requirements: null, salary_min: null, salary_max: null, salary_currency: null,
  salary_period: 'year', salary_is_estimated: false, salary_transparency: 'unknown',
  salary_confidence: 0, salary_evidence: null,
  company_legitimacy: 'unknown', company_confidence: 0, company_evidence: null,
  job_quality: 'medium', job_quality_confidence: 50, job_quality_evidence: 'Comprehensive posting',
  experience_level: 'senior', experience_confidence: 70, required_skills: [],
  transferable_skills: [], missing_skills: [], hiring_urgency: 'medium', hiring_urgency_confidence: 40,
})

beforeEach(() => {
  state.claimedJobIds.length = 0
  state.providerCalls = 0
  state.updates.length = 0
  state.providerMode = 'fail'
  buildProviders()
  buildQueue()
  // Transport fails, so the orchestrator walks the fallback chain cheaply.
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: any) => {
      const url = typeof input === 'string' ? input : String(input?.url ?? '')
      if (PROVIDER_HOSTS.some((h) => url.includes(h))) {
        state.providerCalls += 1
        if (state.providerMode === 'fail') throw new Error('provider down')
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ choices: [{ message: { content: VERDICT_JSON } }] }),
          json: async () => ({ choices: [{ message: { content: VERDICT_JSON } }] }),
        } as any
      }
      // Evidence/description page fetches are not provider calls.
      return {
        ok: true,
        status: 200,
        text: async () =>
          '<html><body><p>We are a global remote-first company hiring across Africa and EMEA. ' +
          'This role is open to applicants in South Africa, Nigeria and Kenya. Remote.</p></body></html>',
        json: async () => ({}),
      } as any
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

/**
 * TARGETED BUDGET — verified deliberately, not assumed.
 *
 * The route sizes a bounded run's budget as
 * `min(effectiveBatch, BUDGETS.aiMaxModelRequestsPerInvocation)`, and for a
 * targeted run `effectiveBatch` is the number of ids named. So **one target gets
 * a cap of exactly 1 provider request**. That is only safe if a single successful
 * call is genuinely enough to complete a verification, and if a failure is
 * deferred rather than retried. Both are measured below against the real engine.
 */
/**
 * Why each success-path test uses a UNIQUE job id:
 *
 * `lib/ai/gateway.ts` memoises a SUCCESSFUL gateway result in a module-level Map
 * for 24h, keyed on `agentId:jobId:prompt`. A cached hit returns before
 * `orchestrate()` runs, so `budget.reserve()` is never called and the provider
 * transport is never touched. Two tests sharing an id would therefore see
 * "providerCalls === 0" for the second one. This is a real production nuance
 * worth knowing — a re-verification of the *same* job within the cache TTL can
 * complete without spending a provider request — not a test artefact.
 */
describe('a single-target budget is sufficient and safe', () => {
  it('completes the verification on ONE provider response (cap 1 is enough)', async () => {
    state.providerMode = 'ok'
    // Unique id: avoids the gateway's 24h success cache (see note above).
    const JOB = 'aaaaaaaa-0000-4000-8000-00000000000a'
    buildQueue(JOB)
    const budget = new ProviderBudget(1)
    const res = await processAIQueue(1, { budget, maxRecords: 1, jobIds: [JOB] })

    // Exactly one provider request was needed and made.
    expect(state.providerCalls).toBe(1)
    expect(budget.snapshot()).toMatchObject({ cap: 1, spent: 1 })

    // The job reached a terminal success state rather than being deferred.
    expect(res.claimed).toBe(1)
    expect(res.deferred ?? 0).toBe(0)
    const terminal = state.updates.find(
      (u) => u.table === 'ai_processing_queue' && u.id === 'q-target' && u.patch?.status === 'completed',
    )
    expect(terminal?.patch?.outcome).toBe('persisted')
    expect(terminal?.patch?.error).toBeNull()
  })

  it('writes the verdict for the targeted job only, never for the decoy', async () => {
    state.providerMode = 'ok'
    const JOB = 'bbbbbbbb-0000-4000-8000-00000000000b'
    buildQueue(JOB)
    const budget = new ProviderBudget(1)
    await processAIQueue(1, { budget, maxRecords: 1, jobIds: [JOB] })

    const jobWrites = state.updates.filter((u) => u.table === 'jobs')
    expect(jobWrites.length).toBeGreaterThan(0)
    for (const w of jobWrites) expect(w.id).toBe(JOB)
    // The decoy's queue row is untouched in every sense.
    const decoyWrites = state.updates.filter((u) => u.id === 'q-decoy')
    expect(decoyWrites).toEqual([])
  })

  it('defers safely on provider failure: no second request, nothing failed or dropped', async () => {
    const budget = new ProviderBudget(1)
    const res = await processAIQueue(1, { budget, maxRecords: 1, jobIds: [TARGET] })

    // The first failure exhausts the budget; the fallback chain is NOT walked.
    expect(state.providerCalls).toBe(1)
    expect(budget.snapshot()).toMatchObject({ cap: 1, spent: 1, refused: 1, exhausted: true })

    // The row is returned to pending, not marked failed and not deleted.
    const deferral = state.updates.find(
      (u) => u.table === 'ai_processing_queue' && u.id === 'q-target' && u.patch?.status === 'pending',
    )
    expect(deferral).toBeTruthy()
    expect(deferral!.patch.error).toMatch(/Deferred: provider request budget exhausted/)
    expect(deferral!.patch.status).not.toBe('failed')
    // Retrying is exactly the spending the budget forbids, so no retry is scheduled.
    expect(deferral!.patch.next_retry_at).toBeNull()

    // Nothing was reported as processed, so no caller can read this as success.
    expect(res.processed).toBe(0)
    expect(res.failed).toBe(0)
  })

  it('leaves the decoy completely untouched on the failure path too', async () => {
    const budget = new ProviderBudget(1)
    await processAIQueue(1, { budget, maxRecords: 1, jobIds: [TARGET] })

    expect(state.claimedJobIds).toEqual([TARGET])
    expect(state.updates.filter((u) => u.id === 'q-decoy')).toEqual([])
    expect(state.updates.filter((u) => u.table === 'jobs' && u.id === DECOY)).toEqual([])
  })

  it('spends nothing at all when the target is not queued', async () => {
    const budget = new ProviderBudget(1)
    await processAIQueue(1, {
      budget,
      maxRecords: 1,
      jobIds: ['11111111-2222-4333-8444-555555555555'],
    })
    expect(state.providerCalls).toBe(0)
    expect(budget.snapshot().spent).toBe(0)
    expect(state.claimedJobIds).toEqual([])
  })
})

vi.mock('@/lib/ai/public-page', () => ({ publicPage: (url: string, init: RequestInit) => fetch(url, init) }))
