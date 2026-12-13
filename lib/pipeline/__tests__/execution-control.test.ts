import { describe, expect, it } from 'vitest'
import {
  ATS_KINDS,
  AUTOMATION_ENV,
  BUDGETS,
  budgetAfterRun,
  envFlag,
  parseFlag,
  planAiExecution,
  planIngestHandoff,
  planStaleDeactivation,
  resolveAutomation,
  resolveSourceSelection,
  resolveTrigger,
  shouldChain,
  type AutomationSwitches,
} from '@/lib/pipeline/execution-control'

// A fixture catalogue. Injected so these tests never import the connector graph
// (which would pull in `server-only` and real fetch functions).
const catalogue = {
  sources: [
    'greenhouse:airbnb',
    'greenhouse:stripe',
    'lever:netflix',
    'ashby:linear',
    'remoteok:api',
    'remotive:api',
  ],
  atsKinds: ATS_KINDS,
}

const ALL_OFF: AutomationSwitches = {
  ingestScheduleEnabled: false,
  aiScheduleEnabled: false,
  ingestAutoAiDrainEnabled: false,
  staleDeactivationEnabled: false,
  queueMaintenanceEnabled: false,
}

const ALL_ON: AutomationSwitches = {
  ingestScheduleEnabled: true,
  aiScheduleEnabled: true,
  ingestAutoAiDrainEnabled: true,
  staleDeactivationEnabled: true,
  queueMaintenanceEnabled: true,
}

describe('source selection — exactly one source, never a silent fallback', () => {
  it('selects exactly one connector for a full ats:slug key', () => {
    const sel = resolveSourceSelection({ source: 'greenhouse:airbnb', catalogue })
    expect(sel).toEqual({ ok: true, mode: 'source', source: 'greenhouse:airbnb', ats: 'greenhouse', slug: 'airbnb' })
  })

  it('accepts a bare slug when it is globally unique', () => {
    const sel = resolveSourceSelection({ source: 'linear', catalogue })
    expect(sel.ok && sel.mode === 'source' && sel.source === 'ashby:linear').toBe(true)
  })

  it('rejects an unknown source with 400 instead of running everything', () => {
    const sel = resolveSourceSelection({ source: 'greenhouse:does-not-exist', catalogue })
    expect(sel.ok).toBe(false)
    if (sel.ok) throw new Error('unreachable')
    expect(sel.status).toBe(400)
    expect(sel.code).toBe('unknown_source')
    // The operator must be able to correct themselves without another explorer.
    expect(sel.allowed).toEqual(catalogue.sources)
  })

  it('rejects an ambiguous bare slug rather than picking one', () => {
    const amb = { ...catalogue, sources: [...catalogue.sources, 'lever:airbnb'] }
    const sel = resolveSourceSelection({ source: 'airbnb', catalogue: amb })
    expect(sel.ok).toBe(false)
    if (sel.ok) throw new Error('unreachable')
    expect(sel.code).toBe('ambiguous_source')
    expect(sel.allowed).toEqual(['greenhouse:airbnb', 'lever:airbnb'])
  })

  it('rejects a malformed source string', () => {
    const sel = resolveSourceSelection({ source: 'greenhouse/airbnb;drop table', catalogue })
    expect(sel.ok).toBe(false)
    if (sel.ok) throw new Error('unreachable')
    expect(sel.code).toBe('invalid_source')
  })

  it('validates the ats family and rejects an unknown one', () => {
    const good = resolveSourceSelection({ ats: 'greenhouse', catalogue })
    expect(good).toEqual({ ok: true, mode: 'ats', ats: 'greenhouse' })
    const bad = resolveSourceSelection({ ats: 'myquery', catalogue })
    expect(bad.ok).toBe(false)
    if (bad.ok) throw new Error('unreachable')
    expect(bad.code).toBe('unknown_ats')
  })

  it('source wins over ats and tier (narrowest request is honoured)', () => {
    const sel = resolveSourceSelection({ source: 'lever:netflix', ats: 'greenhouse', tier: '1', catalogue })
    expect(sel.ok && sel.mode === 'source' && sel.source === 'lever:netflix').toBe(true)
  })

  it('keeps the cron path intact: no params means tier 1', () => {
    expect(resolveSourceSelection({ catalogue })).toEqual({ ok: true, mode: 'tier', tier: '1' })
  })

  it('rejects an unsupported tier', () => {
    const sel = resolveSourceSelection({ tier: '9', catalogue })
    expect(sel.ok).toBe(false)
    if (sel.ok) throw new Error('unreachable')
    expect(sel.code).toBe('unknown_tier')
  })
})

describe('flags — invalid input is an error, not a silent default', () => {
  it('parses the documented boolean spellings', () => {
    for (const v of ['1', 'true', 'yes', 'on', 'TRUE']) expect(parseFlag(v, false)).toEqual({ ok: true, value: true })
    for (const v of ['0', 'false', 'no', 'off', 'OFF']) expect(parseFlag(v, true)).toEqual({ ok: true, value: false })
  })

  it('uses the default when the flag is absent', () => {
    expect(parseFlag(null, false)).toEqual({ ok: true, value: false })
    expect(parseFlag('', true)).toEqual({ ok: true, value: true })
  })

  it('rejects anything else instead of coercing it to false', () => {
    // The old `Number(x) || 0` turned every typo into 0 — a meaning nobody asked for.
    for (const v of ['2', 'maybe', 'ye', 'null']) {
      const r = parseFlag(v, false)
      expect(r.ok).toBe(false)
    }
  })
})

describe('automation switches — recovery defaults are OFF (fail-safe)', () => {
  it('defaults every switch to false when no env is set', () => {
    expect(resolveAutomation({})).toEqual(ALL_OFF)
  })

  it('treats only explicit truthy values as enabled', () => {
    expect(envFlag('1', false)).toBe(true)
    expect(envFlag('true', false)).toBe(true)
    expect(envFlag('yes', false)).toBe(true)
    expect(envFlag('0', true)).toBe(false)
    expect(envFlag('false', true)).toBe(false)
    expect(envFlag('off', true)).toBe(false)
    // An unrecognised value keeps the safe side, it does not enable anything.
    expect(envFlag('enabled-ish', false)).toBe(false)
  })

  it('reads the four documented env keys', () => {
    const env = {
      [AUTOMATION_ENV.ingestSchedule]: 'true',
      [AUTOMATION_ENV.aiSchedule]: 'false',
      [AUTOMATION_ENV.ingestAutoAiDrain]: 'true',
      [AUTOMATION_ENV.staleDeactivation]: '0',
    }
    expect(resolveAutomation(env)).toEqual({
      ingestScheduleEnabled: true,
      aiScheduleEnabled: false,
      ingestAutoAiDrainEnabled: true,
      staleDeactivationEnabled: false,
      queueMaintenanceEnabled: false,
    })
  })
})

describe('trigger detection', () => {
  const req = (url: string, auth?: string) => ({
    url,
    headers: { get: (n: string) => (n.toLowerCase() === 'authorization' ? auth ?? null : null) },
  })

  it('treats a CRON_SECRET bearer as a scheduled invocation', () => {
    expect(resolveTrigger(req('https://x/api/ingest/run', 'Bearer cron-secret'), { CRON_SECRET: 'cron-secret' })).toBe('schedule')
  })

  it('treats an INGEST_TOKEN bearer as manual', () => {
    expect(resolveTrigger(req('https://x/api/ingest/run', 'Bearer ingest'), { CRON_SECRET: 'cron-secret', INGEST_TOKEN: 'ingest' })).toBe('manual')
  })

  it('allows an explicit override so a cron-secret holder can test deliberately', () => {
    expect(resolveTrigger(req('https://x/api/ingest/run?trigger=manual', 'Bearer cron-secret'), { CRON_SECRET: 'cron-secret' })).toBe('manual')
  })
})

describe('AI execution planning — bounded by default', () => {
  it('plans a bounded single batch when nothing is requested (recovery default)', () => {
    const plan = planAiExecution({ trigger: 'manual', chainRequested: false, batchRequested: null, automation: ALL_ON })
    expect(plan.ok).toBe(true)
    if (!plan.ok) throw new Error('unreachable')
    expect(plan.chain).toBe(false)
    expect(plan.batch).toBe(BUDGETS.aiManualBatchMax)
    // Budget equals the validated batch: at most one model request per item.
    expect(plan.maxModelRequests).toBe(plan.batch)
    expect(plan.reason).toContain('without self-invoking')
  })

  it('refuses a manual batch above the manual ceiling instead of clamping it', () => {
    const plan = planAiExecution({ trigger: 'manual', chainRequested: false, batchRequested: 150, automation: ALL_ON })
    expect(plan.ok).toBe(false)
    if (plan.ok) throw new Error('unreachable')
    expect(plan.code).toBe('batch_too_large')
    expect(plan.status).toBe(400)
  })

  it('allows a larger batch for a scheduled run but still caps it', () => {
    const ok = planAiExecution({ trigger: 'schedule', chainRequested: false, batchRequested: 150, automation: ALL_ON })
    expect(ok.ok && ok.batch === 150).toBe(true)
    const tooBig = planAiExecution({ trigger: 'schedule', chainRequested: false, batchRequested: 151, automation: ALL_ON })
    expect(tooBig.ok).toBe(false)
  })

  it('refuses chaining for a manual invocation', () => {
    const plan = planAiExecution({ trigger: 'manual', chainRequested: true, batchRequested: 5, automation: ALL_ON })
    expect(plan.ok).toBe(false)
    if (plan.ok) throw new Error('unreachable')
    expect(plan.code).toBe('chain_requires_schedule')
  })

  it('refuses any work when the schedule switch is off, even if chaining is requested', () => {
    const plan = planAiExecution({ trigger: 'schedule', chainRequested: true, batchRequested: 50, automation: ALL_OFF })
    expect(plan.ok).toBe(false)
    if (plan.ok) throw new Error('unreachable')
    expect(plan.code).toBe('schedule_disabled')
    expect(plan.status).toBe(423)
  })

  it('rejects a non-positive batch', () => {
    const plan = planAiExecution({ trigger: 'manual', chainRequested: false, batchRequested: 0, automation: ALL_ON })
    expect(plan.ok).toBe(false)
    if (plan.ok) throw new Error('unreachable')
    expect(plan.code).toBe('invalid_batch')
  })
})

describe('no-chain mode never self-invokes', () => {
  it('never chains in bounded mode, whatever the queue looks like', () => {
    const plan = planAiExecution({ trigger: 'schedule', chainRequested: false, batchRequested: 25, automation: ALL_ON })
    expect(plan.ok && plan.chain === false).toBe(true)
    for (const pendingAfter of [0, 1, 1000, null]) {
      for (const madeProgress of [true, false]) {
        const d = shouldChain({
          plan: { chain: false },
          trigger: 'schedule',
          automation: ALL_ON,
          pendingAfter,
          chainIndex: 0,
          elapsedMs: 1000,
          madeProgress,
          cooldownsUsed: 0,
          cooldownMax: 3,
        })
        expect(d.chain).toBe(false)
        expect(d.reason).toContain('not requested')
      }
    }
  })

  it('never chains from a manual invocation even when chaining was requested upstream', () => {
    const d = shouldChain({
      plan: { chain: true },
      trigger: 'manual',
      automation: ALL_ON,
      pendingAfter: 500,
      chainIndex: 0,
      elapsedMs: 1000,
      madeProgress: true,
      cooldownsUsed: 0,
      cooldownMax: 3,
    })
    expect(d.chain).toBe(false)
    expect(d.reason).toContain('manual invocation')
  })

  it('chains only when every condition holds, and says why when it stops', () => {
    const base = {
      plan: { chain: true },
      trigger: 'schedule' as const,
      automation: ALL_ON,
      pendingAfter: 100,
      chainIndex: 0,
      elapsedMs: 10_000,
      madeProgress: true,
      cooldownsUsed: 0,
      cooldownMax: 3,
    }
    expect(shouldChain(base).chain).toBe(true)
    expect(shouldChain({ ...base, pendingAfter: 0 }).reason).toBe('queue drained')
    expect(shouldChain({ ...base, pendingAfter: null }).reason).toBe('pending count unavailable')
    expect(shouldChain({ ...base, chainIndex: BUDGETS.aiChainMax }).reason).toContain('chain depth cap')
    expect(shouldChain({ ...base, elapsedMs: 280_000 }).reason).toContain('time budget')
    // A stalled chain with cooldowns exhausted must stop, not loop.
    expect(shouldChain({ ...base, madeProgress: false, cooldownsUsed: 3 }).chain).toBe(false)
    // ...but one cooldown retry is still allowed.
    expect(shouldChain({ ...base, madeProgress: false, cooldownsUsed: 1 }).chain).toBe(true)
  })
})

describe('budget accounting', () => {
  it('reports remaining budget and exhaustion', () => {
    expect(budgetAfterRun(25, 10)).toEqual({ planned: 25, processed: 10, remaining: 15, exhausted: false })
    expect(budgetAfterRun(25, 25)).toEqual({ planned: 25, processed: 25, remaining: 0, exhausted: true })
    // Never negative, even if the engine over-delivers.
    expect(budgetAfterRun(25, 40).remaining).toBe(0)
  })
})

describe('ingest → AI hand-off is opt-in', () => {
  const base = { inserted: 200, trigger: 'manual' as const, autoAiRequested: true, automation: ALL_ON, elapsedMs: 1000 }

  it('does not launch when autoAi was not requested (the pre-patch unconditional path)', () => {
    const p = planIngestHandoff({ ...base, autoAiRequested: false })
    expect(p.launch).toBe(false)
    expect(p.batch).toBe(0)
  })

  it('does not launch when the environment switch is off', () => {
    const p = planIngestHandoff({ ...base, automation: { ...ALL_ON, ingestAutoAiDrainEnabled: false } })
    expect(p.launch).toBe(false)
    expect(p.reason).toContain(AUTOMATION_ENV.ingestAutoAiDrain)
  })

  it('does not launch when nothing was inserted', () => {
    expect(planIngestHandoff({ ...base, inserted: 0 }).launch).toBe(false)
  })

  it('does not launch when ingestion used its time budget', () => {
    expect(planIngestHandoff({ ...base, elapsedMs: 280_000 }).launch).toBe(false)
  })

  it('launches a bounded hand-off when request and switch agree, capped by the budget', () => {
    const p = planIngestHandoff(base)
    expect(p.launch).toBe(true)
    expect(p.batch).toBe(BUDGETS.aiMaxModelRequestsPerInvocation)
    expect(p.batch).toBeLessThanOrEqual(25)
  })
})

describe('stale deactivation is independently controlled', () => {
  it('is skipped by default even when requested', () => {
    const p = planStaleDeactivation({ automation: ALL_OFF, requested: true })
    expect(p.run).toBe(false)
    expect(p.reason).toContain(AUTOMATION_ENV.staleDeactivation)
  })

  it('is skipped when not requested even if enabled', () => {
    expect(planStaleDeactivation({ automation: ALL_ON, requested: false }).run).toBe(false)
  })

  it('runs only when both the request and the switch agree', () => {
    expect(planStaleDeactivation({ automation: ALL_ON, requested: true })).toEqual({
      run: true,
      reason: 'explicitly requested and enabled',
    })
  })

  it('a bounded AI run never deactivates stale jobs (regression: bulk write on a 1-item test)', () => {
    const plan = planAiExecution({ trigger: 'manual', chainRequested: false, batchRequested: 1, automation: ALL_OFF })
    expect(plan.ok).toBe(true)
    if (!plan.ok) throw new Error('unreachable')
    expect(plan.staleDeactivation).toBe(false)
    expect(planStaleDeactivation({ automation: ALL_OFF, requested: false }).run).toBe(false)
  })
})
