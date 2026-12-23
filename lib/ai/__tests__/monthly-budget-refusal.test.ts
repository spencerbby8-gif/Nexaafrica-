import { describe, it, expect, vi, beforeEach } from 'vitest'

/**
 * Monthly provider-budget refusal, end to end through reserveModelRequest.
 *
 * The monthly ceiling (2000 requests, see lib/ai/monthly-budget.ts) has to do
 * more than compute a number: it must stop a request BEFORE the provider is
 * called. This test drives the real reservation path with a ledger that already
 * shows the month at its ceiling, and asserts that
 *
 *   1. the reservation is refused with MonthlyBudgetExceededError,
 *   2. no transport (provider) call happens at all, and
 *   3. a month with room is still allowed, so the gate is a ceiling and not a
 *      blanket refusal.
 *
 * Nothing here touches a provider or a database: the ledger is a fake, so the
 * refusal path is proven without spending real quota.
 */

const ledger = vi.hoisted(() => ({ monthToDate: 0, rpcCalls: 0 }))

vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    rpc: async (_name: string, args: { p_request_id: string }) => {
      ledger.rpcCalls++
      return { data: args.p_request_id, error: null }
    },
    from: () => ({
      // The monthly gate reads month-to-date usage.
      select: () => ({
        gte: async () => ({
          data: [{ reserved: ledger.monthToDate }],
          error: null,
        }),
      }),
      update: () => ({ eq: async () => ({ error: null }) }),
    }),
  }),
}))

import { reserveModelRequest, withQueueLedger } from '@/lib/ai/request-budget'
import { MonthlyBudgetExceededError, DEFAULT_MONTHLY_REQUEST_LIMIT } from '@/lib/ai/monthly-budget'

beforeEach(() => {
  ledger.monthToDate = 0
  ledger.rpcCalls = 0
  vi.stubEnv('AI_MONTHLY_REQUEST_LIMIT', String(DEFAULT_MONTHLY_REQUEST_LIMIT))
})

describe('monthly provider budget is a hard ceiling', () => {
  it('refuses the request at the ceiling, before any provider reservation', async () => {
    ledger.monthToDate = DEFAULT_MONTHLY_REQUEST_LIMIT

    await withQueueLedger(async () => {
      await expect(
        reserveModelRequest({ jobId: 'job-1', provider: 'mistral', model: 'm', agentId: 'scorer' }),
      ).rejects.toBeInstanceOf(MonthlyBudgetExceededError)
    })

    // The daily ledger was never touched: the request died at the monthly gate.
    expect(ledger.rpcCalls).toBe(0)
  })

  it('refuses as soon as the month is exactly at the ceiling (used === limit)', async () => {
    ledger.monthToDate = DEFAULT_MONTHLY_REQUEST_LIMIT
    await withQueueLedger(async () => {
      await expect(
        reserveModelRequest({ jobId: 'job-2', provider: 'mistral', model: 'm', agentId: 'scorer' }),
      ).rejects.toBeInstanceOf(MonthlyBudgetExceededError)
    })
    expect(ledger.rpcCalls).toBe(0)
  })

  it('lets the last request of the month through (used === limit - 1)', async () => {
    ledger.monthToDate = DEFAULT_MONTHLY_REQUEST_LIMIT - 1
    const reserved = await withQueueLedger(() =>
      reserveModelRequest({ jobId: 'job-2b', provider: 'mistral', model: 'm', agentId: 'scorer' }),
    )
    expect(reserved.id).toBeTruthy()
    expect(ledger.rpcCalls).toBe(1)
  })

  it('still allows a request when the month has room', async () => {
    ledger.monthToDate = DEFAULT_MONTHLY_REQUEST_LIMIT - 2
    const reserved = await withQueueLedger(() =>
      reserveModelRequest({ jobId: 'job-3', provider: 'mistral', model: 'm', agentId: 'scorer' }),
    )
    expect(reserved.id).toBeTruthy()
    expect(ledger.rpcCalls).toBe(1)
  })

  it('honours a lowered ceiling from the environment', async () => {
    vi.stubEnv('AI_MONTHLY_REQUEST_LIMIT', '5')
    ledger.monthToDate = 5
    await withQueueLedger(async () => {
      await expect(
        reserveModelRequest({ jobId: 'job-4', provider: 'mistral', model: 'm', agentId: 'scorer' }),
      ).rejects.toBeInstanceOf(MonthlyBudgetExceededError)
    })
  })
})
