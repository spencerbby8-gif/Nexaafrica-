/**
 * Restored cron schedules must be executable under the CURRENT runtime policy.
 *
 * The defect this closes: `vercel.crons.disabled.json` scheduled
 * `/api/ai/process?batch=150&chain=true` while `BUDGETS.chainEnabled === false`
 * and `chainRequiresSchedule` rejects anything the plan refuses. Restoring the
 * documented file would therefore have produced a cron that fails with
 * `400 chain_disabled` every single day — automation that can never work, plus a
 * runbook promising a drain the code forbids.
 *
 * This test parses the real `vercel.crons.disabled.json` and pushes every
 * declared path through the real `planAiExecution()`. It is a parity test, not a
 * policy test: if someone changes the runtime rules, the schedule must change
 * with them (or this fails).
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { BUDGETS, planAiExecution } from '@/lib/pipeline/execution-control'

const CRON_FILE = join(process.cwd(), 'vercel.crons.disabled.json')

type CronEntry = { path: string; schedule: string }

function loadCrons(): { crons: CronEntry[]; raw: any } {
  const raw = JSON.parse(readFileSync(CRON_FILE, 'utf8'))
  return { crons: raw.crons ?? [], raw }
}

function queryOf(path: string): URLSearchParams {
  const q = path.split('?')[1] ?? ''
  return new URLSearchParams(q)
}

describe('vercel.crons.disabled.json is executable under runtime policy', () => {
  it('declares no cron that requests a chained drain while chaining is disabled', () => {
    const { crons } = loadCrons()
    expect(crons.length).toBeGreaterThan(0)
    for (const c of crons) {
      const chain = queryOf(c.path).get('chain')
      const wantsChain = chain !== null && chain !== 'false' && chain !== '0'
      if (!BUDGETS.chainEnabled) {
        expect(wantsChain, `cron ${c.path} requests chain=true but chainEnabled=false`).toBe(false)
        expect(c.path).not.toMatch(/chain=true/)
      }
    }
  })

  it('every declared AI cron is admitted by planAiExecution as a scheduled run', () => {
    const { crons } = loadCrons()
    const aiCrons = crons.filter((c) => c.path.startsWith('/api/ai/process'))
    for (const c of aiCrons) {
      const q = queryOf(c.path)
      const rawBatch = q.get('batch')
      const batch = rawBatch === null || rawBatch === '' ? null : Number(rawBatch)
      const plan = planAiExecution({
        trigger: 'schedule',
        chainRequested: q.get('chain') === 'true',
        batchRequested: batch,
        automation: { ingestScheduleEnabled: true, aiScheduleEnabled: true },
      } as any)
      expect(plan.ok, `cron ${c.path} is refused: ${plan.ok ? '' : (plan as any).code}`).toBe(true)
      if (plan.ok) {
        expect(plan.chain).toBe(false)
        // The batch must fit the provider-request ceiling, or the link aborts
        // mid-run: one job may attempt up to 7 providers.
        expect(plan.batch).toBeLessThanOrEqual(BUDGETS.aiMaxModelRequestsPerInvocation)
      }
    }
  })

  it('every declared ingest cron is admitted as a scheduled run', () => {
    const { crons } = loadCrons()
    for (const c of crons.filter((c) => c.path.startsWith('/api/ingest/run'))) {
      // Ingest has no chain concept; the assertion is that it declares a tier
      // and never a chain parameter.
      expect(queryOf(c.path).get('chain')).toBeNull()
      expect(c.path).toMatch(/tier=\d+/)
    }
  })

  it('all schedules are once-daily (Hobby restriction is preserved)', () => {
    const { crons } = loadCrons()
    for (const c of crons) {
      const [min, hour, dom, mon, dow] = c.schedule.split(' ')
      // A daily cron has literal minute+hour, `*` in day-of-month/month/weekday.
      expect(min).toMatch(/^\d+$/)
      expect(hour).toMatch(/^\d+$/)
      expect(dom).toBe('*')
      expect(mon).toBe('*')
      expect(dow).toBe('*')
    }
  })

  it('declares at most the documented 100-cron project limit', () => {
    const { crons } = loadCrons()
    expect(crons.length).toBeLessThanOrEqual(100)
  })

  it('the active file (vercel.json) schedules nothing during recovery', () => {
    const v = JSON.parse(readFileSync(join(process.cwd(), 'vercel.json'), 'utf8'))
    expect(v.crons ?? []).toEqual([])
  })

  it('the disabled AI cron is documented but not active', () => {
    const { crons, raw } = loadCrons()
    // Chaining is off, so no AI cron may be active unless it is bounded.
    const aiCrons = crons.filter((c) => c.path.includes('/api/ai/process'))
    for (const c of aiCrons) {
      expect(c.path).not.toContain('chain=true')
      const b = queryOf(c.path).get('batch')
      expect(b).not.toBeNull()
      expect(Number(b)).toBeLessThanOrEqual(BUDGETS.aiMaxModelRequestsPerInvocation)
    }
    // The disabled entry is retained for operator intent.
    expect(raw._disabled_ai_cron).toBeTruthy()
  })
})

describe('the parity test would have caught the original defect', () => {
  it('planAiExecution refuses chain=true the way the old cron would have hit it', () => {
    const plan = planAiExecution({
      trigger: 'schedule',
      chainRequested: true,
      batchRequested: 150,
      automation: { ingestScheduleEnabled: true, aiScheduleEnabled: true },
    } as any)
    expect(plan.ok).toBe(false)
    if (!plan.ok) expect(plan.code).toBe('chain_disabled')
  })
})
