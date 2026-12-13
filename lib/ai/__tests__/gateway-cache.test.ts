/**
 * THE 24-HOUR AI GATEWAY CACHE, and how a re-verification guarantees freshness.
 *
 * `aiGateway` memoises a SUCCESSFUL result in a module-level Map for `CACHE_TTL`
 * (24h), keyed on `agentId:jobId:prompt:systemInstruction`. A cache hit returns
 * before `orchestrate()` runs, so:
 *
 *   - no provider request is made;
 *   - `ProviderBudget.reserve()` is never called, so `spent` stays 0;
 *   - the caller receives the PREVIOUS answer.
 *
 * That is fine for cost, and dangerous for a "re-verify this job" operation: an
 * operator who re-runs a targeted verification inside the TTL gets the old verdict
 * back and sees `spent: 0`, which reads as "checked, nothing new" rather than
 * "replayed". These tests pin the distinction.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ transportCalls: 0, answers: [] as string[] }))

const REAL_PROVIDERS = ['groq', 'cerebras', 'openrouter'] as const
const PROVIDER_HOSTS = ['api.groq.com', 'cerebras.ai', 'openrouter.ai']

vi.mock('@/lib/ai/providers/dynamic-registry', () => ({
  // MUST read lazily: capturing the array at factory time freezes the empty value
  // that exists during module init, so every test would see zero providers.
  getProvider: (id: string) =>
    ((globalThis as any).__nexaTestProviders ?? []).find((p: any) => p.id === id) ?? null,
  getProviders: () => (globalThis as any).__nexaTestProviders ?? [],
  refreshProviderRegistry: async () => {},
}))

vi.mock('@/lib/ai/smart-router', () => ({
  routeTaskAll: () => ((globalThis as any).__nexaTestProviders ?? []).map((p: any) => ({ provider: p, score: 100, reasoning: ['t'] })),
  routeTask: () => ({ provider: ((globalThis as any).__nexaTestProviders ?? [])[0], score: 100, reasoning: ['t'] }),
  recordRouterSuccess: () => {},
  recordRouterFailure: () => {},
  syncHealthFromDB: async () => {},
  logRoutingDecision: () => {},
  tagPendingTask: () => {},
  getRouterHealthSnapshot: () => ({}),
}))

vi.mock('@/lib/ai/request-budget', () => ({
  reserveModelRequest: async () => ({}),
  finishModelRequest: async () => {},
}))

vi.mock('@/lib/ai/audit/logger', () => ({ logAudit: async () => {} }))

import {
  aiGateway,
  gatewayCacheStats,
  gatewayCacheLookup,
  clearGatewayCache,
  clearGatewayCacheEntry,
  CACHE_TTL,
} from '@/lib/ai/gateway'

function buildProviders() {
  const providers = REAL_PROVIDERS.map((id, i) => ({
    id, enabled: true, model: `model-${i}`, envKey: `PROV_${i}_KEY`, timeoutMs: 500, costPer1kTokens: 0,
  }))
  ;(globalThis as any).__nexaTestProviders = providers
  for (let i = 0; i < REAL_PROVIDERS.length; i++) process.env[`PROV_${i}_KEY`] = 'test-placeholder'
}

const REQ = {
  prompt: 'Verify this job for Africa eligibility. Reply with JSON.',
  systemInstruction: 'You are a verifier.',
  agentId: 'verifier:consolidated',
  jobId: '27abe1dc-c59a-4c7e-8222-34d5f7d3bef9',
}

beforeEach(() => {
  state.transportCalls = 0
  state.answers = []
  clearGatewayCache()
  buildProviders()
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: any) => {
      const url = typeof input === 'string' ? input : String(input?.url ?? '')
      if (!PROVIDER_HOSTS.some((h) => url.includes(h))) {
        return { ok: true, status: 200, text: async () => '', json: async () => ({}) } as any
      }
      state.transportCalls += 1
      // Each real call returns a DIFFERENT answer, so a replay is detectable by
      // comparing payloads rather than by trusting a counter.
      state.answers.push(`answer-${state.transportCalls}`)
      const body = JSON.stringify({ choices: [{ message: { content: `answer-${state.transportCalls}` } }] })
      return { ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) } as any
    }),
  )
})

describe('the cache replays a success without touching a provider', () => {
  it('second identical call makes no provider request and returns the SAME text', async () => {
    const first = await aiGateway({ ...REQ })
    expect(state.transportCalls).toBe(1)
    expect(first.servedFrom).toBe('provider')

    const second = await aiGateway({ ...REQ })
    // The decisive assertions: no new provider call, and the answer is replayed.
    expect(state.transportCalls).toBe(1)
    expect(second.servedFrom).toBe('cache')
    expect(second.response.text).toBe(first.response.text)
    expect(second.cacheAgeMs).toBeGreaterThanOrEqual(0)
  })

  it('a different job id is a different cache key', async () => {
    await aiGateway({ ...REQ })
    await aiGateway({ ...REQ, jobId: '11111111-2222-4333-8444-555555555555' })
    expect(state.transportCalls).toBe(2)
  })

  it('a changed prompt is a different cache key', async () => {
    await aiGateway({ ...REQ })
    await aiGateway({ ...REQ, prompt: `${REQ.prompt} (second pass)` })
    expect(state.transportCalls).toBe(2)
  })
})

describe('bypassCache guarantees a fresh provider request', () => {
  it('forces a second real request and returns a DIFFERENT answer', async () => {
    const first = await aiGateway({ ...REQ })
    const fresh = await aiGateway({ ...REQ, bypassCache: true })

    expect(state.transportCalls).toBe(2)
    expect(fresh.servedFrom).toBe('provider')
    expect(fresh.cacheBypassed).toBe(true)
    // Proven by payload, not just by the counter: a replay would return the same
    // text.
    expect(fresh.response.text).not.toBe(first.response.text)
  })

  it('the bypassed result also updates the cache, so the next plain call replays it', async () => {
    await aiGateway({ ...REQ })
    const fresh = await aiGateway({ ...REQ, bypassCache: true })
    const after = await aiGateway({ ...REQ })

    expect(state.transportCalls).toBe(2)
    expect(after.servedFrom).toBe('cache')
    expect(after.response.text).toBe(fresh.response.text)
  })
})

describe('cache observability and purge', () => {
  it('reports entries and the TTL', async () => {
    expect(gatewayCacheStats()).toEqual({ entries: 0, ttlMs: CACHE_TTL })
    await aiGateway({ ...REQ })
    expect(gatewayCacheStats()).toMatchObject({ entries: 1 })
    expect(CACHE_TTL).toBe(24 * 60 * 60 * 1000)
  })

  it('lookup reports hit/age without mutating', async () => {
    const before = gatewayCacheLookup({ ...REQ })
    expect(before).toEqual({ cached: false, ageMs: null })
    await aiGateway({ ...REQ })
    const after = gatewayCacheLookup({ ...REQ })
    expect(after.cached).toBe(true)
    expect(after.ageMs).toBeGreaterThanOrEqual(0)
  })

  it('clearGatewayCacheEntry forces exactly one refreshed request', async () => {
    await aiGateway({ ...REQ })
    clearGatewayCacheEntry({ ...REQ })
    expect(gatewayCacheLookup({ ...REQ }).cached).toBe(false)
    await aiGateway({ ...REQ })
    expect(state.transportCalls).toBe(2)
  })

  it('clearGatewayCache empties everything', async () => {
    await aiGateway({ ...REQ })
    clearGatewayCache()
    expect(gatewayCacheStats().entries).toBe(0)
  })
})
