/**
 * Cron posture tests.
 *
 * The release ships with scheduled automation OFF. That decision lives in two
 * places (vercel.json and the automation switches), and either one alone would
 * leave a half-open door:
 *
 *   - if vercel.json kept its crons, the first production deployment would
 *     re-register them and start invoking the routes again;
 *   - if the routes did not gate on the switches, restoring the crons would
 *     immediately start a full ingest + AI drain.
 *
 * These tests pin both. They also verify the restore procedure is coherent, so
 * re-enabling is deliberate rather than a one-line accident.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { AUTOMATION_ENV, resolveAutomation } from '@/lib/pipeline/execution-control'

const root = path.resolve(__dirname, '../../..')
const read = (p: string) => JSON.parse(readFileSync(path.join(root, p), 'utf8'))
const readRaw = (p: string) => readFileSync(path.join(root, p), 'utf8')

// The restore list must be EXECUTABLE under the runtime policy. The previous
// value pinned `/api/ai/process?batch=150&chain=true`, which `planAiExecution`
// now refuses with 400 chain_disabled (BUDGETS.chainEnabled = false) — a cron
// that could never succeed. Chaining parity is enforced in
// cron-runtime-parity.test.ts; here we pin the bounded shape.
const RESTORE_CRONS = [
  { path: '/api/ingest/run?tier=1', schedule: '0 4 * * *' },
]

describe('the deployed cron list is empty during recovery', () => {
  it('vercel.json declares no crons', () => {
    const cfg = read('vercel.json')
    expect(cfg.crons).toEqual([])
  })

  it('the restore definitions are preserved in version control', () => {
    const kept = read('vercel.crons.disabled.json')
    expect(kept.crons).toEqual(RESTORE_CRONS)
    // No restored cron may request a chained drain while chaining is disabled.
    for (const c of kept.crons) expect(c.path).not.toMatch(/chain=true/)
  })

  it('no other file declares a crons array for the deploy', () => {
    // vercel.json is the only file Vercel reads for crons; if another tracked
    // config grew a crons key it would be a silent re-enable.
    for (const file of ['vercel.json', 'next.config.mjs', 'package.json']) {
      expect(readRaw(file)).not.toMatch(/"crons"\s*:\s*\[(?!\])/)
    }
  })

  it('kept schedules stay inside Hobby limits (daily, valid 5-field expressions)', () => {
    const kept = read('vercel.crons.disabled.json')
    // CORRECTION (2026-12-12): an earlier version of this test asserted
    // "Hobby: max 2 entries". That is wrong. Vercel documents 100 cron jobs per
    // project on every plan. The two-entry limit this repo lives with is a
    // *legacy* Hobby restriction, not a current documented one, so it must not
    // be encoded as a platform invariant. What IS documented for Hobby — and is
    // preserved below — is the once-per-day minimum interval.
    expect(kept.crons.length).toBeLessThanOrEqual(100) // documented cap, all plans
    for (const cron of kept.crons) {
      const fields = String(cron.schedule).trim().split(/\s+/)
      expect(fields).toHaveLength(5)
      // Hobby minimum interval is once per day: minute and hour must be fixed
      // values. A `*` or a range/step here would fail deployment on Hobby.
      // A daily expression fixes minute AND hour, and leaves the wider
      // calendar fields as `*` (or fixed values). What must never appear is a
      // wildcard/step/range in the minute or hour field, which is what makes an
      // expression fire more than once a day.
      expect(fields[0]).toMatch(/^\d+$/)
      expect(fields[1]).toMatch(/^\d+$/)
      expect(cron.path.startsWith('/')).toBe(true)
      // A trailing slash would make cron follow a redirect it refuses to follow.
      expect(cron.path).not.toMatch(/\/\?|\/$/)
    }
  })

  it('every kept schedule is once-per-day, never more frequent (Hobby restriction)', () => {
    const kept = read('vercel.crons.disabled.json')
    for (const cron of kept.crons) {
      const [minute, hour] = String(cron.schedule).trim().split(/\s+/)
      // Minute and hour are single literals, so the expression fires at most
      // once per day. `0 * * * *` (hourly) and `*/30 * * * *` both fail here.
      for (const field of [minute, hour]) {
        expect(field).toMatch(/^\d+$/)
        expect(field).not.toContain('*')
        expect(field).not.toContain('/')
        expect(field).not.toContain('-')
        expect(field).not.toContain(',')
      }
    }
  })

  it('no restored schedule requests a chained drain while chaining is disabled', () => {
    const kept = read('vercel.crons.disabled.json')
    const ai = kept.crons.find((c: any) => c.path.includes('/api/ai/process'))
    // Chaining is off (BUDGETS.chainEnabled = false), so an AI cron must not be
    // scheduled at all. It is retained as documented intent under
    // `_disabled_ai_cron`, bounded at batch=25 <= the request ceiling.
    if (!ai) {
      expect(kept._disabled_ai_cron).toBeTruthy()
      expect(JSON.stringify(kept._disabled_ai_cron)).toMatch(/batch=25/)
      return
    }
    expect(ai.path).not.toMatch(/chain=0(&|$)/)
    expect(ai.path).not.toMatch(/chain=true/)
    expect(ai.path).toMatch(/batch=\d+/)
  })
})

describe('the runtime switches default to off', () => {
  it('has no env set in a fresh process', () => {
    const saved = { ...process.env }
    for (const key of Object.values(AUTOMATION_ENV)) delete process.env[key]
    try {
      expect(resolveAutomation()).toEqual({
        ingestScheduleEnabled: false,
        aiScheduleEnabled: false,
        ingestAutoAiDrainEnabled: false,
        staleDeactivationEnabled: false,
        queueMaintenanceEnabled: false,
      })
    } finally {
      Object.assign(process.env, saved)
    }
  })
})
