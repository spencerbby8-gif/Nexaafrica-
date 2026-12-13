/**
 * The status endpoint must not advertise capabilities the route refuses.
 *
 * `/api/pipeline/status` is the operator's read-only verification tool — the
 * runbook tells a human to check it before touching anything. It previously
 * reported:
 *
 *   chaining: 'refused for manual calls; scheduled chaining requires chain=true
 *              AND PIPELINE_AI_SCHEDULE_ENABLED=on'
 *
 * which reads as "chaining is available if you satisfy these conditions". It is
 * not: `BUDGETS.chainEnabled === false` makes `chain=true` a 400
 * `chain_disabled` for EVERY trigger. An operator following the runbook could
 * therefore enable the schedule switch and the AI cron expecting a drain, and get
 * a rejected cron instead.
 *
 * These tests assert the description agrees with the policy, in both directions.
 */
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/server/auth', () => ({
  isPipelineAuthorized: () => true,
  pipelineAuthConfigured: () => true,
}))
// Must match the real `PipelinePreflight` shape; the route reads
// `preflight.configured.*`, so an incomplete stub throws a TypeError that looks
// like a product failure.
vi.mock('@/lib/server/pipeline-config', () => ({
  pipelinePreflight: () => ({
    ok: true,
    missing: [],
    configured: { cronSecret: true, ingestToken: true, serviceClient: true, providerKeys: ['GROQ_API_KEY'], providerCount: 1 },
  }),
}))

import { GET } from '@/app/api/pipeline/status/route'
import { BUDGETS, planAiExecution } from '@/lib/pipeline/execution-control'

async function statusBody() {
  const res: any = await GET(new Request('http://localhost/api/pipeline/status'))
  return await res.json()
}

describe('/api/pipeline/status tells the truth about chaining', () => {
  it('reports chaining disabled when the master switch is off', async () => {
    expect(BUDGETS.chainEnabled).toBe(false)
    const body = await statusBody()
    const text: string = body.endpoints.ai.chaining
    expect(text).toMatch(/DISABLED/)
    expect(text).toContain('chain_disabled')
    // It must not present the conditions as if satisfying them enables chaining.
    expect(text).not.toMatch(/^refused for manual calls; scheduled chaining requires/)
  })

  it('the description agrees with what planAiExecution actually does', async () => {
    const body = await statusBody()
    const text: string = body.endpoints.ai.chaining
    for (const trigger of ['manual', 'schedule'] as const) {
      const plan = planAiExecution({
        trigger,
        chainRequested: true,
        batchRequested: 5,
        automation: { ingestScheduleEnabled: true, aiScheduleEnabled: true },
      } as any)
      expect(plan.ok).toBe(false)
      if (!plan.ok) {
        // The refusal CODE differs by trigger: a manual chained call is rejected
        // as `chain_requires_schedule` before the master switch is consulted,
        // while a scheduled chained call reaches `chain_disabled`. Both are
        // refusals, which is the property the endpoint description must reflect.
        expect(['chain_disabled', 'chain_requires_schedule']).toContain(plan.code)
        if (trigger === 'schedule') expect(plan.code).toBe('chain_disabled')
        // If the plan refuses chaining, the endpoint must not claim it is enabled.
        expect(text).not.toMatch(/^enabled/)
      }
    }
  })

  it('does not advertise an AI cron as active', async () => {
    const body = await statusBody()
    // Whatever the phrasing, it must not assert that scheduled AI work happens.
    expect(JSON.stringify(body)).not.toMatch(/scheduled AI.*enabled/i)
  })

  it('batch ceilings reported match the enforced budgets', async () => {
    const body = await statusBody()
    expect(body.endpoints.ai.batchCeilings.manual).toBe(BUDGETS.aiManualBatchMax)
    expect(body.endpoints.ai.batchCeilings.scheduled).toBe(BUDGETS.aiScheduledBatchMax)
  })

  it('stale deactivation and maintenance are described as opt-in', async () => {
    const body = await statusBody()
    expect(body.endpoints.ai.stale).toMatch(/skipped unless/)
    expect(body.endpoints.ingest.aiHandoff).toMatch(/off unless/)
  })
})
