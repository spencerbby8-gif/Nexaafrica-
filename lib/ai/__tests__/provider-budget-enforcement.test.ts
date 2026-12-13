/**
 * Engine-level budget enforcement.
 *
 * These tests exercise the REAL orchestrator and gateway call path and count
 * actual transport invocations (`fetch`). The route tests only proved what the
 * route *planned*; they could not show that a provider call is refused before
 * it is made, because the engine was mocked away.
 *
 * What is proven here:
 *   1. one job can consume up to 7 provider attempts (the fallback chain), so
 *      "processed" is not a spend figure;
 *   2. a budget is reserved BEFORE each call and the call is not made once the
 *      budget is spent — the transport call count stops exactly at the cap;
 *   3. a budget refusal stops the chain instead of falling through to the next
 *      provider (falling through would spend more);
 *   4. the cumulative chain token is signed, refuses tampering, and refuses a
 *      link once the chain cap is reached.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const registry = vi.hoisted(() => ({
  providers: [] as any[],
  calls: 0,
}))

// A provider registry with many healthy providers, so `routeTaskAll` yields a
// long enough chain for the 7-attempt path to be reachable.
vi.mock('@/lib/ai/providers/dynamic-registry', () => ({
  getProvider: (id: string) => registry.providers.find((p) => p.id === id) ?? null,
  getProviders: () => registry.providers,
  refreshProviderRegistry: async () => {},
}))

// The pilot ledger writes to the DB; this suite is about the in-process budget,
// so the ledger is a no-op that never refuses.
vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    rpc: async () => ({ error: null }),
    from: () => ({ update: () => ({ eq: async () => ({ error: null }) }) }),
  }),
}))

// Routing itself is not what this suite measures, and the real router keeps
// module-level health state that persists across tests (a failed provider is
// scored 0 forever, which would make the second test see "no candidates").
// A deterministic router keeps the subject of these tests — the per-call
// reservation — while leaving the orchestrator loop and gateway untouched.
vi.mock('@/lib/ai/smart-router', () => ({
  routeTaskAll: () =>
    registry.providers.map((p) => ({ provider: p, score: 100, reasoning: ['test-fixture'] })),
  routeTask: () => ({ provider: registry.providers[0], score: 100, reasoning: ['test-fixture'] }),
  recordRouterSuccess: () => {},
  recordRouterFailure: () => {},
  syncHealthFromDB: async () => {},
  logRoutingDecision: () => {},
  tagPendingTask: () => {},
  getRouterHealthSnapshot: () => ({}),
}))

import { orchestrate } from '@/lib/ai/orchestrator'
import {
  ProviderBudget,
  admitChainLink,
  reserveProviderCall,
  runWithProviderBudget,
  signChainBudget,
  verifyChainBudget,
  activeProviderBudget,
} from '@/lib/ai/provider-budget'

// Real provider ids, because the gateway transport only implements the actual
// OpenRouter-compatible providers; an invented id would throw before any HTTP
// call and the test would stop measuring what it claims to measure.
const REAL_PROVIDERS = [
  'groq',
  'cerebras',
  'openrouter',
  'github_models',
  'mistral',
  'nvidia',
  'llm7',
] as const

function buildProviders() {
  return REAL_PROVIDERS.map((id, i) => ({
    id: id as any,
    enabled: true,
    model: `model-${i}`,
    envKey: `PROV_${i}_KEY`,
    timeoutMs: 1000,
    costPer1kTokens: 0,
  }))
}

beforeEach(() => {
  registry.providers = buildProviders()
  registry.calls = 0
  for (let i = 0; i < REAL_PROVIDERS.length; i++) process.env[`PROV_${i}_KEY`] = 'test-placeholder'
})

/** A transport that always fails, so the orchestrator walks its whole chain. */
function failingTransport() {
  return vi.fn(async () => {
    registry.calls += 1
    throw new Error('provider down')
  })
}

const req = { agentId: 'job_intelligence_agent', jobId: '11111111-1111-4111-8111-111111111111', prompt: 'x' }

describe('one job can attempt many providers, so processed != spend', () => {
  it('walks the fallback chain and makes one transport call per provider', async () => {
    const transport = failingTransport()
    vi.stubGlobal('fetch', transport)

    // No ambient budget: this documents the pre-patch exposure — every
    // provider in the chain is attempted.
    await expect(orchestrate({ ...req })).rejects.toThrow()
    expect(transport.mock.calls.length).toBeGreaterThan(1)
    expect(transport.mock.calls.length).toBeLessThanOrEqual(7) // maxAttempts cap
    vi.unstubAllGlobals()
  })
})

describe('provider-request budget is reserved before every call', () => {
  it('stops the transport at exactly the cap, not after it', async () => {
    const transport = failingTransport()
    vi.stubGlobal('fetch', transport)
    const budget = new ProviderBudget(3)

    await runWithProviderBudget(budget, async () => {
      await expect(orchestrate({ ...req })).rejects.toThrow(/budget exhausted/)
    })

    // The critical assertion: 3 permitted requests produced exactly 3 calls,
    // even though the chain would otherwise have tried 7 providers.
    expect(transport.mock.calls).toHaveLength(3)
    const snap = budget.snapshot()
    expect(snap).toMatchObject({ cap: 3, reserved: 3, released: 0, spent: 3, refused: 1, exhausted: true })
    vi.unstubAllGlobals()
  })

  it('refuses immediately with a cap of 0 and makes no call at all', async () => {
    const transport = failingTransport()
    vi.stubGlobal('fetch', transport)
    const budget = new ProviderBudget(0)
    await runWithProviderBudget(budget, async () => {
      await expect(orchestrate({ ...req })).rejects.toThrow(/budget exhausted/)
    })
    expect(transport.mock.calls).toHaveLength(0)
    expect(budget.snapshot().refused).toBe(1)
    vi.unstubAllGlobals()
  })

  it('does not fall through to another provider after a refusal', async () => {
    const transport = failingTransport()
    vi.stubGlobal('fetch', transport)
    const budget = new ProviderBudget(1)
    await runWithProviderBudget(budget, async () => {
      await expect(orchestrate({ ...req })).rejects.toThrow()
    })
    // 1 provider attempted, then refused — NOT a second attempt at provider 2.
    expect(transport.mock.calls).toHaveLength(1)
    expect(budget.snapshot().spent).toBe(1)
    vi.unstubAllGlobals()
  })

  it('records a success within budget and releases nothing', async () => {
    const transport = vi.fn(async () => {
      registry.calls += 1
      return {
        ok: true,
        json: async () => ({ choices: [{ message: { content: '{"ok":true}' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }),
      }
    })
    vi.stubGlobal('fetch', transport)
    const budget = new ProviderBudget(5)
    const result = await runWithProviderBudget(budget, () => orchestrate({ ...req }))
    expect(result.response).toBeDefined()
    expect(transport.mock.calls.length).toBeGreaterThanOrEqual(1)
    expect(budget.snapshot().spent).toBe(transport.mock.calls.length)
    vi.unstubAllGlobals()
  })
})

describe('budget accounting primitives', () => {
  it('reserve/release/snapshot behave monotonically', () => {
    const b = new ProviderBudget(2)
    expect(b.tryReserve()).toBe(true)
    expect(b.tryReserve()).toBe(true)
    expect(b.tryReserve()).toBe(false)
    expect(b.snapshot()).toMatchObject({ spent: 2, refused: 1, exhausted: true })
    b.release()
    expect(b.snapshot()).toMatchObject({ spent: 1, exhausted: false })
    expect(b.tryReserve()).toBe(true)
  })

  it('is only visible inside its own async scope', async () => {
    const outer = new ProviderBudget(1)
    expect(activeProviderBudget()).toBeNull()
    await runWithProviderBudget(outer, async () => {
      expect(activeProviderBudget()).toBe(outer)
      await new Promise((r) => setTimeout(r, 1))
      expect(activeProviderBudget()).toBe(outer)
    })
    expect(activeProviderBudget()).toBeNull()
  })

  it('allows calls when no budget is installed (pilot path unchanged)', () => {
    expect(reserveProviderCall()).toEqual({ ok: true })
  })
})

describe('cumulative chain budget across invocations', () => {
  const SECRET = 'chain-secret'

  it('signs and verifies a chain token', () => {
    const token = signChainBudget({ cap: 100, spent: 10, depth: 0 }, SECRET)
    expect(verifyChainBudget(token, SECRET)).toEqual({ cap: 100, spent: 10, depth: 0 })
  })

  it('rejects a tampered token (spend cannot be rewritten downward)', () => {
    const token = signChainBudget({ cap: 100, spent: 90, depth: 3 }, SECRET)
    const [body] = token.split('.')
    const forgedBody = Buffer.from(JSON.stringify({ cap: 100, spent: 0, depth: 3 }), 'utf8').toString('base64url')
    expect(verifyChainBudget(`${forgedBody}.${token.split('.')[1]}`, SECRET)).toBeNull()
    expect(body).not.toBe(forgedBody)
  })

  it('rejects a token signed with a different secret, or a missing token', () => {
    const token = signChainBudget({ cap: 10, spent: 0, depth: 0 }, SECRET)
    expect(verifyChainBudget(token, 'other-secret')).toBeNull()
    expect(verifyChainBudget(null, SECRET)).toBeNull()
    expect(verifyChainBudget('garbage', SECRET)).toBeNull()
  })

  it('admits a link with the remaining capacity, shrinking as the chain spends', () => {
    const first = admitChainLink({
      chainBudgetToken: signChainBudget({ cap: 100, spent: 0, depth: 0 }, SECRET),
      secret: SECRET,
      perLinkCap: 60,
    })
    expect(first.ok && first.linkCap === 60).toBe(true)

    const later = admitChainLink({
      chainBudgetToken: signChainBudget({ cap: 100, spent: 70, depth: 4 }, SECRET),
      secret: SECRET,
      perLinkCap: 60,
    })
    // 30 remain, so the link is capped at 30, not 60.
    expect(later.ok && later.linkCap === 30).toBe(true)
  })

  it('refuses a link once the chain cap is reached', () => {
    const r = admitChainLink({
      chainBudgetToken: signChainBudget({ cap: 100, spent: 100, depth: 9 }, SECRET),
      secret: SECRET,
      perLinkCap: 25,
    })
    expect(r.ok).toBe(false)
    if (r.ok) throw new Error('unreachable')
    expect(r.code).toBe('chain_budget_exhausted')
  })

  it('refuses a chained link that carries no signed token', () => {
    const r = admitChainLink({ chainBudgetToken: null, secret: SECRET, perLinkCap: 25 })
    expect(r.ok).toBe(false)
    if (r.ok) throw new Error('unreachable')
    expect(r.code).toBe('chain_budget_required')
  })

  it('enforces a cumulative cap end to end across simulated links', async () => {
    const transport = failingTransport()
    vi.stubGlobal('fetch', transport)
    const SECRET2 = 'chain-secret'
    const CHAIN_CAP = 5
    let spent = 0
    let depth = 0
    let links = 0

    // Simulate successive chain links handing the spend forward.
    for (;;) {
      const admitted = admitChainLink({
        chainBudgetToken: signChainBudget({ cap: CHAIN_CAP, spent, depth }, SECRET2),
        secret: SECRET2,
        perLinkCap: 3,
      })
      if (!admitted.ok) break
      const budget = new ProviderBudget(admitted.linkCap)
      await runWithProviderBudget(budget, async () => {
        await expect(orchestrate({ ...req })).rejects.toThrow()
      })
      spent += budget.snapshot().spent
      depth += 1
      links += 1
      if (links > 10) throw new Error('chain failed to terminate')
    }

    // The whole chain never exceeded its cap, and it did terminate.
    expect(spent).toBe(CHAIN_CAP)
    expect(transport.mock.calls).toHaveLength(CHAIN_CAP)
    vi.unstubAllGlobals()
  })
})
