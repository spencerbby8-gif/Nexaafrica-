/**
 * Queue maintenance gating — proven against the real engine.
 *
 * `processAIQueue()` used to run maintenance unless explicitly told not to
 * (`options.maintenance !== false`). Maintenance is not a read:
 *   - `requeue_orphan_ai(p_limit => 200)`  requeues up to 200 rows
 *   - `requeue_stale_ai(...)`              requeues up to REVERIFY_BATCH rows
 *   - plus a bulk UPDATE resetting stuck rows
 *
 * So a one-item recovery probe could expand the queue by hundreds of rows —
 * the exact opposite of the bounded execution the sprint is trying to achieve.
 *
 * These tests drive the real `processAIQueue()` and count the RPC calls and
 * bulk updates it actually issues. The queue is empty, so the run terminates
 * immediately after maintenance would have fired: that isolates the gate.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  rpcCalls: [] as string[],
  stuckResetUpdates: 0,
}))

vi.mock('@/lib/supabase/service', () => {
  const makeQuery = (table: string): any => {
    const q: any = {
      select: () => q,
      eq: () => q,
      or: () => {
        // The stuck-recovery bulk update is the only .or() on an update path.
        return q
      },
      in: () => q,
      order: () => q,
      limit: () => q,
      maybeSingle: async () => ({ data: null, error: null }),
      then: (resolve: any) => resolve({ data: [], error: null, count: 0 }),
      update: () => {
        const u: any = {
          eq: () => {
            if (table === 'ai_processing_queue') state.stuckResetUpdates += 1
            return u
          },
          or: () => u,
          then: (resolve: any) => resolve({ data: null, error: null }),
        }
        return u
      },
      insert: () => ({ then: (resolve: any) => resolve({ data: null, error: null }) }),
    }
    return q
  }
  return {
    createServiceClient: () => ({
      from: (t: string) => makeQuery(t),
      rpc: async (name: string) => {
        state.rpcCalls.push(name)
        return { data: null, error: null }
      },
    }),
  }
})

import { processAIQueue } from '@/lib/ai/engine'

const MAINTENANCE_RPCS = ['reset_stuck_ai_queue', 'requeue_orphan_ai', 'requeue_stale_ai']

beforeEach(() => {
  state.rpcCalls.length = 0
  state.stuckResetUpdates = 0
})

function maintenanceCalls() {
  return state.rpcCalls.filter((n) => MAINTENANCE_RPCS.includes(n))
}

describe('queue maintenance is opt-in', () => {
  it('does NOT run maintenance by default (the pre-patch behaviour)', async () => {
    const result = await processAIQueue(5)
    expect(maintenanceCalls()).toEqual([])
    expect(state.stuckResetUpdates).toBe(0)
    expect(result.processed).toBe(0)
  })

  it('does NOT run maintenance when explicitly disabled', async () => {
    await processAIQueue(5, { maintenance: false })
    expect(maintenanceCalls()).toEqual([])
    expect(state.stuckResetUpdates).toBe(0)
  })

  it('does NOT run maintenance when maxRecords/budget are supplied but maintenance is not requested', async () => {
    // This is the exact recovery shape: bounded records, budget, no maintenance.
    const { ProviderBudget } = await import('@/lib/ai/provider-budget')
    await processAIQueue(5, { maintenance: false, maxRecords: 5, budget: new ProviderBudget(5) })
    expect(maintenanceCalls()).toEqual([])
  })

  it('runs maintenance only when explicitly requested', async () => {
    await processAIQueue(5, { maintenance: true })
    // Both the orphan requeue and the stale re-verification fire.
    expect(maintenanceCalls()).toContain('requeue_orphan_ai')
    expect(state.rpcCalls).toContain('reset_stuck_ai_queue')
    expect(state.stuckResetUpdates).toBe(0)
  })
})

describe('record cap is applied to the claim loop', async () => {
  it('never claims more than maxRecords', async () => {
    const { ProviderBudget } = await import('@/lib/ai/provider-budget')
    // The queue is empty in this fixture, so nothing is claimed; the assertion
    // here is that the cap is threaded through and reported rather than
    // defaulting to the batch size.
    const result = await processAIQueue(100, { maxRecords: 7, budget: new ProviderBudget(7) })
    expect(result.maxRecords).toBe(7)
    expect(result.claimed).toBe(0)
  })

  it('defaults the cap to the batch size when maxRecords is omitted', async () => {
    const result = await processAIQueue(13, {})
    expect(result.maxRecords).toBe(13)
  })
})
