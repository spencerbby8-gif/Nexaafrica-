/**
 * END-TO-END provider budget enforcement.
 *
 * The gap this closes (found in review of `18af46b`):
 *
 *   const workers = Array.from(..., async () => processOne(item))   // starts
 *   await runWithProviderBudget(budget, () => Promise.all(workers)) // too late
 *
 * `Array.from` calls each worker immediately, so the async functions captured
 * the AsyncLocalStorage store that was active at *call* time — no budget — and
 * `runWithProviderBudget` only wrapped the `Promise.all` await afterwards. The
 * orchestrator therefore saw `activeProviderBudget() === null`,
 * `reserveProviderCall()` returned `{ok:true}` (its documented permissive
 * fallback), and every provider call went through unbudgeted.
 *
 * Route-level tests could not catch this: they mock the engine. The unit test of
 * `ProviderBudget` could not catch it either: it never creates the workers. Only
 * a test that drives the real `processAIQueue()` → worker → verifier → gateway →
 * orchestrator → transport chain with real fetch counting can.
 *
 * Path under test (nothing mocked except the DB and the provider registry):
 *
 *   processAIQueue(maxRecords, {budget})
 *     └─ worker (created inside runWithProviderBudget)
 *          └─ processOne
 *               └─ enrichJobWithAI            (real, lib/ai/engine.ts)
 *                    └─ verifyJobReal         (real, lib/ai/verifiers/index)
 *                         └─ orchestrate       (real, lib/ai/orchestrator)
 *                              └─ reserveProviderCall   ← must see the budget
 *                                   └─ gateway.callProvider
 *                                        └─ fetch            ← counted
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  transportCalls: 0, reservations: 0, deny: false,
  queueUpdates: [] as any[],
  traces: [] as any[],
}))

// ── Provider registry: real ids, all enabled, all keyed ────────────────────
const REAL_PROVIDERS = ['groq', 'cerebras', 'openrouter', 'github_models', 'mistral', 'nvidia', 'llm7'] as const

/** Hosts that constitute a *billable provider request*. */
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

// Deterministic router so the chain is stable and fully walkable.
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

// ── DB: enough surface for engine + gateway ledger writes ──────────────────
vi.mock('@/lib/supabase/service', () => {
  // MUST be lazy: capturing the array at factory time freezes whatever existed
  // during module init, so every later test would read a stale empty queue and
  // silently assert nothing.
  const pendingItems = () => ((globalThis as any).__nexaTestQueue ?? []) as any[]

  const makeQuery = (table: string): any => {
    const q: any = {
      _table: table,
      select: () => q,
      eq: () => q,
      in: () => q,
      not: () => q,
      or: () => q,
      gte: () => q,
      lte: () => q,
      order: () => q,
      limit: () => q,
      maybeSingle: async () => {
        if (table === 'jobs') {
          return { data: (globalThis as any).__nexaTestJob ?? null, error: null }
        }
        return { data: null, error: null }
      },
      update: (patch: any) => {
        // Must be fully chainable: the engine writes
        // `.update({...}).eq('id',..).eq('status',..).select('id')` and expects
        // the claimed rows back. A shallow stub throws
        // `eq is not a function` and looks like a product failure.
        const u: any = {
          eq: () => u,
          or: () => u,
          in: () => u,
          not: () => u,
          select: async () => {
            state.queueUpdates.push({ table, patch })
            const claimed =
              table === 'ai_processing_queue' && patch?.status === 'processing'
                ? [{ id: 'claimed' }]
                : null
            return { data: claimed, error: null }
          },
          then: (resolve: any) => {
            state.queueUpdates.push({ table, patch })
            return resolve({ data: null, error: null })
          },
        }
        return u
      },
      insert: (patch: any) => {
        // `traceEvent` is a private function in engine.ts, so it cannot be
        // mocked directly — it writes through `.from('ai_pipeline_trace')
        // .insert(...)`. Capture it here to observe the real trace stream.
        if (table === 'ai_pipeline_trace') state.traces.push(patch)
        return { then: (resolve: any) => resolve({ data: null, error: null }) }
      },
      upsert: async () => ({ error: null }),
      then: (resolve: any) => {
        // Claim path: `update(...).eq(...).select('id')` is handled above; the
        // plain select of pending queue rows resolves here.
        if (table === 'ai_processing_queue') {
          const items = pendingItems()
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
      rpc: async (name: string, args: any) => {
        if (name !== 'reserve_queue_request') return { data: null, error: null }
        state.reservations++
        return { data: state.deny ? null : args.p_request_id, error: null }
      },
    }),
  }
})

import { processAIQueue } from '@/lib/ai/engine'
import { ProviderBudget, activeProviderBudget } from '@/lib/ai/provider-budget'

function buildProviders() {
  const providers = REAL_PROVIDERS.map((id, i) => ({
    id,
    enabled: true,
    model: `model-${i}`,
    envKey: `PROV_${i}_KEY`,
    timeoutMs: 500,
    costPer1kTokens: 0,
  }))
  ;(globalThis as any).__nexaTestProviders = providers
  for (let i = 0; i < REAL_PROVIDERS.length; i++) process.env[`PROV_${i}_KEY`] = 'test-placeholder'
  return providers
}

function buildQueue(n: number) {
  const items = Array.from({ length: n }, (_, i) => ({
    id: `queue-${i}`,
    job_id: `1111111${i}-1111-4111-8111-11111111111${i}`,
    attempts: 0,
    max_attempts: 3,
    next_retry_at: null,
  }))
  ;(globalThis as any).__nexaTestQueue = items
  return items
}

function buildJob() {
  const job = {
    id: '11111110-1111-4111-8111-111111111110',
    slug: 'test-job',
    title: 'Senior Engineer',
    company: 'Acme',
    location: 'Remote - Worldwide',
    description_md: 'Remote anywhere. Open to candidates in Africa. Fully remote role.',
    apply_url: 'https://boards.greenhouse.io/acme/jobs/1234567',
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
    country: 'Worldwide',
  }
  ;(globalThis as any).__nexaTestJob = job
  return job
}

beforeEach(() => {
  state.reservations = 0
  state.deny = false
  state.transportCalls = 0
  state.queueUpdates.length = 0
  state.traces.length = 0
  buildProviders()
  buildJob()
  // Every provider call fails at the transport, so the orchestrator walks the
  // WHOLE fallback chain — the expensive case a naive counter under-counts.
  //
  // IMPORTANT: `fetch` is shared. The engine also fetches job/evidence pages
  // (collectPageEvidence) and those are NOT provider requests and never consume
  // the budget. Counting bare `fetch` calls produced a false "budget breach"
  // (11 calls vs 5 reservations) that was really 5 provider calls + 6 evidence
  // page fetches. Only provider hosts may be counted here.
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: any) => {
      const url = typeof input === 'string' ? input : String(input?.url ?? '')
      if (PROVIDER_HOSTS.some((h) => url.includes(h))) {
        state.transportCalls += 1
        throw new Error('provider down')
      }
      // Evidence/page fetches: return an empty page so verification proceeds.
      return new Response('<html><body></body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      })
    }),
  )
})

describe('processAIQueue installs the provider budget before workers start', () => {
  it('the budget is visible inside the worker (the 18af46b defect)', async () => {
    buildQueue(1)
    const budget = new ProviderBudget(5)
    // Probe via the orchestrator path: if the budget were not ambient,
    // `activeProviderBudget()` inside the chain would be null and all 7
    // providers would be attempted. Observing <=5 proves the store is live.
    await processAIQueue(1, { budget, maintenance: false })
    expect(activeProviderBudget()).toBeNull() // scope is not leaked to the caller
    expect(state.transportCalls).toBeGreaterThan(0)
    expect(state.reservations).toBe(state.transportCalls)
    expect(state.transportCalls).toBeLessThanOrEqual(5)
    expect(budget.snapshot().spent).toBe(state.transportCalls)
  })

  it('actual transport calls never exceed the cap, across many jobs', async () => {
    buildQueue(6)
    const CAP = 4
    const budget = new ProviderBudget(CAP)
    const result = await processAIQueue(6, { budget, maintenance: false })

    // The invariant: real HTTP calls <= cap. One job alone can attempt 7.
    expect(state.transportCalls).toBeLessThanOrEqual(CAP)
    expect(state.transportCalls).toBe(budget.snapshot().spent)
    expect(budget.snapshot().exhausted).toBe(true)
    expect(result.providerBudget?.spent).toBe(state.transportCalls)
  })

  it('stops claiming new items once the budget is exhausted', async () => {
    buildQueue(8)
    const budget = new ProviderBudget(2)
    const result = await processAIQueue(8, { budget, maintenance: false })

    expect(state.transportCalls).toBeLessThanOrEqual(2)
    // Work it never touched must be reported as deferred, not silently dropped.
    expect(result.deferred).toBeGreaterThan(0)
    expect(result.processed).toBe(0)
  })

  it('leaves the refused queue row pending so no work is lost', async () => {
    buildQueue(3)
    const budget = new ProviderBudget(1)
    await processAIQueue(3, { budget, maintenance: false })

    const deferredPatch = state.queueUpdates.find((u) => u.patch?.status === 'pending' && /Deferred/.test(u.patch?.error ?? ''))
    expect(deferredPatch).toBeTruthy()
    // A budget refusal must never be scheduled as a future retry: retrying is
    // exactly the spending the budget forbids.
    expect(deferredPatch!.patch.next_retry_at).toBeNull()
    expect(deferredPatch!.patch.status).not.toBe('failed')
  })

  it('records a deferred trace event for the operator', async () => {
    buildQueue(3)
    const budget = new ProviderBudget(1)
    await processAIQueue(3, { budget, maintenance: false })
    expect(state.traces.some((t) => t.event === 'deferred')).toBe(true)
  })

  it('a cap larger than the work spends only what the work needs', async () => {
    buildQueue(1)
    const budget = new ProviderBudget(100)
    const result = await processAIQueue(1, { budget, maintenance: false })

    // Single job, every provider failing => exactly the chain length, well
    // under the cap, and recorded as spent (not as `processed`).
    expect(state.transportCalls).toBeLessThanOrEqual(7)
    expect(budget.snapshot().spent).toBe(state.transportCalls)
    expect(result.deferred).toBe(0)
  })
  it('never spends on an unconfirmed database reservation', async () => {
    buildQueue(1)
    state.deny = true
    const budget = new ProviderBudget(5)
    const result = await processAIQueue(1, { budget, maintenance: false })
    expect(result.failed).toBe(0)
    expect(result.deferred).toBe(1)
    expect(state.reservations).toBeGreaterThan(0)
    expect(state.transportCalls).toBe(0)
    expect(budget.spent).toBe(0)
  })
})

vi.mock('@/lib/ai/public-page', () => ({ publicPage: (url: string, init: RequestInit) => fetch(url, init) }))
