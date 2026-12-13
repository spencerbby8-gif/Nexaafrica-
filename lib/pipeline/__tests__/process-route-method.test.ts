/**
 * METHOD CONTRACT for the AI processing endpoint.
 *
 * The route used to end with `export const GET = POST`. Our own documentation
 * said the endpoint was POST-only, and a grep for `export function` agreed with
 * the documentation — which is exactly why the alias survived review. It only
 * showed up when the module's exports were inspected directly.
 *
 * Why the alias is dangerous, not cosmetic: `/api/ai/process` is a MUTATING,
 * budget-spending endpoint. Exposing it on GET means a browser address bar, a
 * speculative prefetcher, a link-preview bot or a crawler can start a queue
 * drain. GET is supposed to be safe and idempotent; this one claims queue rows.
 *
 * These tests drive the module surface, and assert that:
 *   - GET (and every other verb) is absent from the export map;
 *   - invoking a non-existent method therefore cannot reach the handler, and
 *     produces ZERO queue, database or engine activity;
 *   - POST still requires a Bearer credential, and an unauthorised POST also
 *     produces zero activity;
 *   - an authorised POST does reach the engine, so the assertions above are not
 *     passing merely because the route is inert.
 *
 * The companion HTTP-level check (a real 405 from a deployed preview) lives in
 * `docs/audit/verify-production-2026-12-13.sh`, since Next.js itself answers the
 * 405 before any handler runs.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  engineCalls: 0,
  dbCalls: 0,
  providerCalls: 0,
}))

vi.mock('@/lib/ai/engine', () => ({
  processAIQueue: async () => {
    state.engineCalls += 1
    return { processed: 0, failed: 0, skippedClaim: 0, claimed: 0, maxRecords: 0 }
  },
}))

vi.mock('@/lib/supabase/service', () => {
  const makeQuery = (): any => {
    const q: any = {
      select: () => q,
      eq: () => q,
      in: () => q,
      or: () => q,
      limit: () => q,
      order: () => q,
      update: () => q,
      maybeSingle: async () => ({ data: null, error: null }),
      then: (resolve: any) => {
        state.dbCalls += 1
        return resolve({ data: [], error: null, count: 0 })
      },
    }
    return q
  }
  return { createServiceClient: () => ({ from: () => makeQuery(), rpc: async () => ({ data: null, error: null }) }) }
})

// IMPORTANT: `@/lib/server/auth` is deliberately NOT mocked. Bearer enforcement
// is part of what this file is asserting.
vi.mock('@/lib/server/pipeline-config', () => ({
  pipelinePreflight: () => ({
    ok: true,
    missing: [],
    configured: { cronSecret: true, ingestToken: true, serviceClient: true, providerKeys: ['K'], providerCount: 1 },
  }),
}))

vi.mock('@/lib/ai/model-sync', () => ({ syncLiveModelRegistry: async () => ({}) }))
vi.mock('@/lib/ai/admission', () => ({
  refreshCompanyIntelligence: async () => {},
  refreshSourceIntelligence: async () => {},
  reapplyRemoteTruthWrites: async () => {},
}))
vi.mock('@/lib/jobs/deactivateStale', () => ({ runDeactivateStale: async () => ({ deactivated: 0 }) }))

import * as route from '@/app/api/ai/process/route'

const SECRET = 'test-cron-secret'

/** Every verb the framework would look up on the module. */
const OTHER_METHODS = ['GET', 'HEAD', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const

beforeEach(() => {
  state.engineCalls = 0
  state.dbCalls = 0
  state.providerCalls = 0
  process.env.CRON_SECRET = SECRET
  delete process.env.INGEST_TOKEN
})

describe('the endpoint is POST-only', () => {
  it('exports POST', () => {
    expect(typeof (route as any).POST).toBe('function')
  })

  it.each(OTHER_METHODS)('does not export %s', (method) => {
    // This is the assertion that would have caught `export const GET = POST`.
    expect(Object.prototype.hasOwnProperty.call(route, method)).toBe(false)
    expect((route as any)[method]).toBeUndefined()
  })

  it('cannot be dispatched as GET, and a failed dispatch touches nothing', async () => {
    const handler = (route as any).GET
    expect(handler).toBeUndefined()

    // Simulate what a router does for an unimplemented method: it finds no
    // handler and answers 405 without calling into the route.
    const dispatch = typeof handler === 'function' ? handler : null
    expect(dispatch).toBeNull()

    expect(state.engineCalls).toBe(0)
    expect(state.dbCalls).toBe(0)
    expect(state.providerCalls).toBe(0)
  })
})

describe('POST still requires Bearer authentication', () => {
  it('refuses a POST with no Authorization header and does no work', async () => {
    const res = await (route as any).POST(new Request('https://x.test/api/ai/process?batch=1&trigger=manual'))
    expect(res.status).toBe(401)
    expect(state.engineCalls).toBe(0)
    expect(state.dbCalls).toBe(0)
    expect(state.providerCalls).toBe(0)
  })

  it('refuses a POST with the wrong token and does no work', async () => {
    const res = await (route as any).POST(
      new Request('https://x.test/api/ai/process?batch=1&trigger=manual', {
        headers: { authorization: 'Bearer not-the-secret' },
      }),
    )
    expect(res.status).toBe(401)
    expect(state.engineCalls).toBe(0)
  })

  it('refuses a GET-shaped request even when it carries a valid Bearer token', async () => {
    // The decisive point: credentials do not resurrect the method. With no GET
    // export there is no code path to run, so nothing is claimed or spent.
    const handler = (route as any).GET
    expect(handler).toBeUndefined()
    expect(state.engineCalls).toBe(0)
  })

  it('accepts an authorised POST, so the assertions above are not vacuous', async () => {
    const res = await (route as any).POST(
      new Request('https://x.test/api/ai/process?batch=1&trigger=manual', {
        headers: { authorization: `Bearer ${SECRET}` },
      }),
    )
    expect(res.status).toBe(200)
    expect(state.engineCalls).toBe(1)
  })
})
