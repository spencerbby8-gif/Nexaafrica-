import { describe, expect, it } from 'vitest'
import {
  DEFAULT_MONTHLY_REQUEST_LIMIT,
  MonthlyBudgetExceededError,
  assertMonthlyBudget,
  monthStartUtc,
  monthlyExceeded,
  monthlyRequestLimit,
  type BudgetLedgerClient,
} from '@/lib/ai/monthly-budget'

/** Ledger stub: `reserved` per day, filtered by the same `gte` the real query uses. */
const ledger = (rows: Array<{ day: string; reserved: number }>, opts: { error?: unknown } = {}) => {
  const calls: Array<{ column: string; value: string }> = []
  const client: BudgetLedgerClient = {
    from: () => ({
      select: () => ({
        gte: (column: string, value: string) => {
          calls.push({ column, value })
          return Promise.resolve({
            data: opts.error ? null : rows.filter((r) => r.day >= value).map((r) => ({ reserved: r.reserved })),
            error: opts.error ?? null,
          })
        },
      }),
    }),
  }
  return { client, calls }
}

describe('monthly provider budget', () => {
  it('parses the configured limit and falls back safely', () => {
    expect(monthlyRequestLimit('2000')).toBe(2000)
    expect(monthlyRequestLimit(750)).toBe(750)
    expect(monthlyRequestLimit(undefined)).toBe(DEFAULT_MONTHLY_REQUEST_LIMIT)
    expect(monthlyRequestLimit('')).toBe(DEFAULT_MONTHLY_REQUEST_LIMIT)
    expect(monthlyRequestLimit('0')).toBe(DEFAULT_MONTHLY_REQUEST_LIMIT)
    expect(monthlyRequestLimit('-5')).toBe(DEFAULT_MONTHLY_REQUEST_LIMIT)
    expect(monthlyRequestLimit('not-a-number')).toBe(DEFAULT_MONTHLY_REQUEST_LIMIT)
  })

  it('computes the UTC month boundary', () => {
    expect(monthStartUtc(new Date('2026-12-23T15:35:00Z'))).toBe('2026-12-01')
    expect(monthStartUtc(new Date('2026-01-01T00:00:01Z'))).toBe('2026-01-01')
  })

  it('refuses the request that would breach the ceiling', () => {
    expect(monthlyExceeded(0, 2000)).toBe(false)
    expect(monthlyExceeded(1999, 2000)).toBe(false)
    expect(monthlyExceeded(2000, 2000)).toBe(true)
    expect(monthlyExceeded(2001, 2000)).toBe(true)
  })

  it('sums month-to-date usage and allows work under the ceiling', async () => {
    const { client, calls } = ledger([
      { day: '2026-11-30', reserved: 999 }, // previous month: excluded
      { day: '2026-12-01', reserved: 800 },
      { day: '2026-12-02', reserved: 700 },
    ])
    const res = await assertMonthlyBudget(client, { AI_MONTHLY_REQUEST_LIMIT: '2000' }, new Date('2026-12-23T00:00:00Z'))
    expect(res).toEqual({ used: 1500, limit: 2000 })
    expect(calls).toEqual([{ column: 'day_utc', value: '2026-12-01' }])
  })

  it('REFUSES once the month is spent (no bypass by retrying)', async () => {
    const { client } = ledger([
      { day: '2026-12-01', reserved: 1200 },
      { day: '2026-12-02', reserved: 800 },
    ])
    await expect(
      assertMonthlyBudget(client, { AI_MONTHLY_REQUEST_LIMIT: '2000' }, new Date('2026-12-23T00:00:00Z')),
    ).rejects.toBeInstanceOf(MonthlyBudgetExceededError)

    // Repeated attempts keep failing: nothing resets the ledger.
    for (let i = 0; i < 3; i += 1) {
      await expect(
        assertMonthlyBudget(client, { AI_MONTHLY_REQUEST_LIMIT: '2000' }, new Date('2026-12-23T00:00:00Z')),
      ).rejects.toThrow(/Monthly provider request budget exhausted/)
    }
  })

  it('an empty month admits work', async () => {
    const { client } = ledger([])
    await expect(
      assertMonthlyBudget(client, { AI_MONTHLY_REQUEST_LIMIT: '10' }, new Date('2026-12-23T00:00:00Z')),
    ).resolves.toEqual({ used: 0, limit: 10 })
  })

  it('fails closed when the ledger cannot be read', async () => {
    const { client } = ledger([], { error: new Error('connection reset') })
    await expect(
      assertMonthlyBudget(client, { AI_MONTHLY_REQUEST_LIMIT: '2000' }, new Date('2026-12-23T00:00:00Z')),
    ).rejects.toThrow(/ledger unavailable/)
  })
})
