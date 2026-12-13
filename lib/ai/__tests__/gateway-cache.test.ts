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
  evictExpiredGatewayCacheEntries,
  CACHE_TTL,
  CACHE_MAX_ENTRIES,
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
    expect(gatewayCacheStats()).toMatchObject({ entries: 0, ttlMs: CACHE_TTL, expired: 0 })
    await aiGateway({ ...REQ })
    expect(gatewayCacheStats()).toMatchObject({ entries: 1 })
    expect(CACHE_TTL).toBe(24 * 60 * 60 * 1000)
  })

  it('lookup reports hit/age without mutating', async () => {
    const before = gatewayCacheLookup({ ...REQ })
    expect(before).toMatchObject({ cached: false, ageMs: null, cacheable: true })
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

// ─────────────────────────────────────────────────────────────────────────────
// Eviction: the Map must not grow without bound, and expiry must be honoured on
// write, not only on read.
// ─────────────────────────────────────────────────────────────────────────────

describe('expired entries are evicted, not just ignored', () => {
  it('a sweep drops expired entries and keeps live ones', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      await aiGateway({ ...REQ, jobId: 'aaaaaaaa-0000-4000-8000-000000000001' })
      await aiGateway({ ...REQ, jobId: 'aaaaaaaa-0000-4000-8000-000000000002' })
      expect(gatewayCacheStats().entries).toBe(2)

      // Advance past the TTL: both are now dead but still resident.
      vi.setSystemTime(Date.now() + CACHE_TTL + 1000)
      expect(gatewayCacheStats().expired).toBe(2)

      // A single gateway call sweeps them before doing its own work.
      await aiGateway({ ...REQ, jobId: 'aaaaaaaa-0000-4000-8000-000000000003' })
      const stats = gatewayCacheStats()
      expect(stats.expired).toBe(0)
      expect(stats.entries).toBe(1) // only the fresh write survives
    } finally {
      vi.useRealTimers()
    }
  })

  it('evictExpiredGatewayCacheEntries is pure w.r.t. live entries', async () => {
    await aiGateway({ ...REQ })
    expect(evictExpiredGatewayCacheEntries()).toBe(0)
    expect(gatewayCacheStats().entries).toBe(1)
    // And the live entry is still a hit afterwards.
    const again = await aiGateway({ ...REQ })
    expect(again.servedFrom).toBe('cache')
  })

  it('the cache never exceeds CACHE_MAX_ENTRIES', async () => {
    // Fill well past the cap with distinct job ids.
    for (let i = 0; i < CACHE_MAX_ENTRIES + 12; i++) {
      const jobId = `bbbbbbbb-0000-4000-8000-${String(i).padStart(12, '0')}`
      await aiGateway({ ...REQ, jobId })
    }
    const stats = gatewayCacheStats()
    expect(stats.entries).toBeLessThanOrEqual(CACHE_MAX_ENTRIES)
    expect(stats.maxEntries).toBe(CACHE_MAX_ENTRIES)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// jobId-less requests must never share a cache entry.
// ─────────────────────────────────────────────────────────────────────────────

describe('a request without a job id is never cached', () => {
  it('two job-less calls with the same prompt BOTH reach the provider', async () => {
    // Before the fix these collapsed onto one key (`agentId::prompt:...`), so the
    // second call — a different job's work — was handed the first job's verdict.
    const { jobId: _omitted, ...noJob } = REQ
    const a = await aiGateway({ ...noJob })
    const b = await aiGateway({ ...noJob })

    expect(state.transportCalls).toBe(2)
    expect(a.servedFrom).toBe('provider')
    expect(b.servedFrom).toBe('provider')
    // The answers differ, so this is genuinely two requests, not a replay.
    expect(a.response.text).not.toBe(b.response.text)
  })

  it('a job-less call can never hit an entry written by a job-ful call', async () => {
    await aiGateway({ ...REQ })
    expect(state.transportCalls).toBe(1)

    const { jobId: _omitted, ...noJob } = REQ
    const r = await aiGateway({ ...noJob })
    expect(r.servedFrom).toBe('provider')
    expect(state.transportCalls).toBe(2)
  })

  it('gatewayCacheLookup reports job-less requests as not cacheable', () => {
    const { jobId: _omitted, ...noJob } = REQ
    expect(gatewayCacheLookup({ ...noJob })).toMatchObject({ cached: false, cacheable: false })
    expect(gatewayCacheLookup({ ...REQ }).cacheable).toBe(true)
  })

  it('a job-less request does not evict or corrupt keyed entries', async () => {
    await aiGateway({ ...REQ })
    const { jobId: _omitted, ...noJob } = REQ
    await aiGateway({ ...noJob })
    // The keyed entry is untouched and still a hit.
    const again = await aiGateway({ ...REQ })
    expect(again.servedFrom).toBe('cache')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// The targeted fresh-provider guarantee must survive all of the above.
// ─────────────────────────────────────────────────────────────────────────────

describe('bypassCache still guarantees a real provider request', () => {
  it('bypasses a live entry, calls the provider, and refreshes the entry', async () => {
    const first = await aiGateway({ ...REQ })
    expect(first.servedFrom).toBe('provider')

    const fresh = await aiGateway({ ...REQ, bypassCache: true })
    expect(fresh.servedFrom).toBe('provider')
    expect(fresh.cacheBypassed).toBe(true)
    expect(state.transportCalls).toBe(2)
    expect(fresh.response.text).not.toBe(first.response.text)

    // The bypass replaced the memoised result, so a later normal call is NOT stale.
    const after = await aiGateway({ ...REQ })
    expect(after.servedFrom).toBe('cache')
    expect(after.response.text).toBe(fresh.response.text)
  })

  it('bypassCache on a job-less request still reaches the provider', async () => {
    const { jobId: _omitted, ...noJob } = REQ
    const r = await aiGateway({ ...noJob, bypassCache: true })
    expect(r.servedFrom).toBe('provider')
    expect(state.transportCalls).toBe(1)
  })
})
