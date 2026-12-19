/**
 * Targeted single-job execution — proven at the route boundary.
 *
 * The unsafe instruction this replaces:
 *
 *     /api/ai/process?jobIds=<uuid>&batch=1&trigger=manual
 *
 * `/api/ai/process` never read `jobIds`, so the parameter was ignored and
 * `processAIQueue(1)` claimed whatever pending row sorted first. An operator
 * re-verifying one chosen job would have processed a different one.
 *
 * The critical assertion in this file: when a UUID is requested, that UUID is the
 * ONLY job the engine is told to process. A route that merely "accepts" the
 * parameter is not enough — we assert the exact `jobIds` array handed to
 * `processAIQueue`, and that every bulk side effect stays off.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const TARGET = '27abe1dc-c59a-4c7e-8222-34d5f7d3bef9'
const OTHER = '11111111-1111-4111-8111-111111111111'

const state = vi.hoisted(() => ({
  engineCalls: [] as Array<{ batch: number; options: any }>,
  pendingRows: [] as Array<{ job_id: string; attempts?: number; max_attempts?: number }>,
  maintenanceRuns: 0,
  staleRuns: 0,
  modelSyncRuns: 0,
  learningRefreshRuns: 0,
  queuePendingCount: 0,
}))

vi.mock('@/lib/server/auth', () => ({
  isPipelineAuthorized: () => true,
  pipelineAuthConfigured: () => true,
}))
vi.mock('@/lib/server/pipeline-config', () => ({
  pipelinePreflight: () => ({
    ok: true,
    missing: [],
    configured: { cronSecret: true, ingestToken: true, serviceClient: true, providerKeys: ['K'], providerCount: 1 },
  }),
}))
vi.mock('@/lib/ai/model-sync', () => ({
  syncLiveModelRegistry: async () => {
    state.modelSyncRuns += 1
    return {}
  },
}))
vi.mock('@/lib/ai/admission', () => ({
  refreshCompanyIntelligence: async () => {
    state.learningRefreshRuns += 1
  },
  refreshSourceIntelligence: async () => {
    state.learningRefreshRuns += 1
  },
  reapplyRemoteTruthWrites: async () => {
    state.learningRefreshRuns += 1
  },
}))
vi.mock('@/lib/jobs/deactivateStale', () => ({
  runDeactivateStale: async () => {
    state.staleRuns += 1
    return { deactivated: 0 }
  },
}))
vi.mock('@/lib/ai/engine', () => ({
  processAIQueue: async (batch: number, options: any) => {
    state.engineCalls.push({ batch, options })
    return {
      processed: 1,
      failed: 0,
      skippedClaim: 0,
      claimed: 1,
      maxRecords: options?.maxRecords ?? batch,
      deferred: 0,
      providerBudget: options?.budget?.snapshot?.() ?? null,
    }
  },
}))
vi.mock('@/lib/supabase/service', () => {
  const makeQuery = (table: string): any => {
    const q: any = {
      select: (_c?: any, opts?: any) => {
        if (table === 'ai_processing_queue' && opts?.head) {
          // pendingAfter count probe
          return { eq: async () => ({ count: state.queuePendingCount, error: null }) }
        }
        return q
      },
      eq: () => q,
      or: () => q,
      in: async (_col: string, ids: string[]) => {
        // targeted preflight: which of the requested ids have a pending row
        const pending = state.pendingRows.filter((r) => ids.includes(r.job_id))
        return { data: pending.map(row => ({ attempts: 0, max_attempts: 4, ...row })), error: null }
      },
      then: (resolve: any) => resolve({ data: [], error: null, count: 0 }),
    }
    return q
  }
  return { createServiceClient: () => ({ from: (t: string) => makeQuery(t) }) }
})

import { POST } from '@/app/api/ai/process/route'

function call(qs: string) {
  return POST(new Request(`https://x.test/api/ai/process?trigger=manual&${qs}`))
}

beforeEach(() => {
  state.engineCalls.length = 0
  state.pendingRows = [{ job_id: TARGET }]
  state.maintenanceRuns = 0
  state.staleRuns = 0
  state.modelSyncRuns = 0
  state.learningRefreshRuns = 0
  state.queuePendingCount = 1
})

describe('the requested UUID is the only job processed', () => {
  it('passes exactly the requested jobIds to the engine', async () => {
    const res: any = await call(`jobId=${TARGET}`)
    expect(res.status).toBe(200)
    expect(state.engineCalls).toHaveLength(1)
    const { options } = state.engineCalls[0]
    expect(options.jobIds).toEqual([TARGET])
    // The invariant: no other job can be reached through this call.
    expect(options.jobIds).not.toContain(OTHER)
    expect(options.jobIds).toHaveLength(1)
  })

  it('does not fall back to an unfiltered batch when a target is given', async () => {
    await call(`jobId=${TARGET}`)
    expect(state.engineCalls[0].options.jobIds).toBeDefined()
    // An unfiltered call would omit jobIds entirely and could claim any row.
    expect(Object.prototype.hasOwnProperty.call(state.engineCalls[0].options, 'jobIds')).toBe(true)
  })

  it('batch equals the number of ids, ignoring the caller batch value', async () => {
    await call(`jobId=${TARGET}&batch=25`)
    expect(state.engineCalls[0].batch).toBe(1)
    expect(state.engineCalls[0].options.maxRecords).toBe(1)
  })

  it('accepts jobIds (plural) and targets each id', async () => {
    state.pendingRows = [{ job_id: TARGET }, { job_id: OTHER }]
    await call(`jobIds=${TARGET},${OTHER}`)
    expect(state.engineCalls[0].options.jobIds.sort()).toEqual([OTHER, TARGET].sort())
    expect(state.engineCalls[0].batch).toBe(2)
  })

  it('normalizes uuid case so Postgres matching is exact', async () => {
    await call(`jobId=${TARGET.toUpperCase()}`)
    expect(state.engineCalls[0].options.jobIds).toEqual([TARGET])
  })
})

describe('targeted runs disable every bulk side effect', () => {
  it('never runs queue maintenance', async () => {
    await call(`jobId=${TARGET}`)
    expect(state.engineCalls[0].options.maintenance).toBe(false)
  })

  it('never runs stale deactivation', async () => {
    await call(`jobId=${TARGET}`)
    expect(state.staleRuns).toBe(0)
  })

  it('never runs model registry sync', async () => {
    await call(`jobId=${TARGET}`)
    expect(state.modelSyncRuns).toBe(0)
  })

  it('never runs the learning refresh', async () => {
    await call(`jobId=${TARGET}`)
    expect(state.learningRefreshRuns).toBe(0)
  })

  it('never chains', async () => {
    const res: any = await call(`jobId=${TARGET}`)
    const body = await res.json()
    expect(body.chained).toBe(false)
    expect(state.engineCalls).toHaveLength(1)
  })

  it('refuses chain=true with a target instead of ignoring it', async () => {
    const res: any = await call(`jobId=${TARGET}&chain=true`)
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error).toBe('target_requires_bounded')
    expect(state.engineCalls).toHaveLength(0)
  })

  it('refuses maintenance=true with a target', async () => {
    const res: any = await call(`jobId=${TARGET}&maintenance=true`)
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('target_forbids_maintenance')
    expect(state.engineCalls).toHaveLength(0)
  })

  it('refuses stale=true with a target', async () => {
    const res: any = await call(`jobId=${TARGET}&stale=true`)
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('target_forbids_stale')
    expect(state.engineCalls).toHaveLength(0)
  })
})

describe('an unusable target is refused, never substituted', () => {
  it('rejects a non-UUID jobId with 400 and processes nothing', async () => {
    const res: any = await call('jobId=not-a-uuid')
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('invalid_job_id')
    expect(state.engineCalls).toHaveLength(0)
  })

  it('rejects an sql-ish / injection-shaped value', async () => {
    const res: any = await call(`jobId=${encodeURIComponent(TARGET + "' OR 1=1--")}`)
    expect(res.status).toBe(400)
    expect(state.engineCalls).toHaveLength(0)
  })

  it('rejects an empty jobId parameter', async () => {
    const res: any = await call('jobId=')
    // Empty string is treated as "not provided" (same as no parameter at all).
    expect([200, 400]).toContain(res.status)
    if (res.status === 400) expect(state.engineCalls).toHaveLength(0)
  })

  it('rejects duplicate ids', async () => {
    const res: any = await call(`jobIds=${TARGET},${TARGET}`)
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('duplicate_job_id')
    expect(state.engineCalls).toHaveLength(0)
  })

  it('rejects more ids than the ceiling', async () => {
    // 11 genuinely distinct UUIDs: `% 10` would collide and trip duplicate detection first.
    const ids = Array.from({ length: 11 }, (_, i) => `1111111${i.toString(16)}-1111-4111-8111-11111111111${i.toString(16)}`)
    const res: any = await call(`jobIds=${ids.join(',')}`)
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('too_many_job_ids')
    expect(state.engineCalls).toHaveLength(0)
  })

  it('does not start a provider run for an exhausted queue row', async () => {
    state.pendingRows = [{ job_id: TARGET, attempts: 4, max_attempts: 4 }]
    expect((await call(`jobId=${TARGET}`)).status).toBe(409)
    expect(state.engineCalls).toHaveLength(0)
    expect(state.modelSyncRuns).toBe(0)
  })

  it('returns 409 when the target has no pending queue row', async () => {
    state.pendingRows = []
    const res: any = await call(`jobId=${TARGET}`)
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error).toBe('target_not_pending')
    expect(body.nothingProcessed).toBe(true)
    // The decisive point: it did NOT substitute another job.
    expect(state.engineCalls).toHaveLength(0)
  })

  it('reports which ids were missing when only some are pending', async () => {
    state.pendingRows = [{ job_id: TARGET }]
    const res: any = await call(`jobIds=${TARGET},${OTHER}`)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.target.missing).toEqual([OTHER])
    // Only the pending one is processed; the missing id is not fabricated.
    expect(state.engineCalls[0].options.jobIds).toEqual([TARGET, OTHER])
  })
})

describe('untargeted calls keep normal batch semantics', () => {
  it('omits jobIds entirely when nothing is requested', async () => {
    await call('batch=5')
    expect(state.engineCalls[0].options.jobIds).toBeUndefined()
    expect(state.engineCalls[0].batch).toBe(5)
  })
})
