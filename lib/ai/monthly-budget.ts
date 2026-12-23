/**
 * Monthly provider budget.
 *
 * WHY: `ai_queue_daily_budget` enforces a hard DAILY ceiling atomically
 * (`reserve_queue_request` increments under a row lock and refuses past
 * `request_limit`). A daily cap alone still permits, in the worst case,
 * `limit × 31` requests in a month — so a stuck queue that drains every day
 * could multiply the intended spend. This module adds the second, monthly gate
 * on top of the same ledger: the daily table has one row per UTC day, so the
 * month-to-date total is `sum(reserved)` for the current month — no new table,
 * no migration, no drift.
 *
 * WHERE IT APPLIES: normal (queue-scoped) AI work. Pilot runs keep their own
 * explicit per-run `max_requests` reservation in `ai_pilot_runs`, which is
 * already a durable operator-defined cap.
 *
 * CONSERVATIVE CEILING: 2000 requests/month by default. The planned workload is
 * five sources refreshed once per week at ≤100 records each (≈ 500 jobs/week
 * ≈ 2 150/month of scoring work), and the daily cap is 100. 2000 sits below the
 * theoretical 31×100 = 3100 and a little below the full-sweep figure on purpose:
 * the queue is durable, so work that exceeds the budget is DEFERRED to the next
 * month rather than dropped or paid for. Override with
 * `AI_MONTHLY_REQUEST_LIMIT` (Worker var) once a provider plan with a known
 * quota is wired in.
 *
 * HONESTY ABOUT ATOMICITY: the daily increment is atomic; this monthly check is
 * a read-before-reserve. With `MAX_CONCURRENCY` writers the hard ceiling can be
 * exceeded by at most that many requests, never by a burst or a retry storm.
 * That bound is why the ceiling is set conservatively.
 */

export const DEFAULT_MONTHLY_REQUEST_LIMIT = 2000

/** Parse the configured limit; anything unusable falls back to the default. */
export function monthlyRequestLimit(raw: string | number | undefined | null): number {
  const n = typeof raw === 'number' ? raw : Number(raw)
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_MONTHLY_REQUEST_LIMIT
  return Math.floor(n)
}

/** True when `requested` more requests would breach the monthly ceiling. */
export function monthlyExceeded(used: number, limit: number, requested = 1): boolean {
  const alreadyUsed = Number.isFinite(used) && used > 0 ? used : 0
  const ask = Number.isFinite(requested) && requested > 0 ? requested : 1
  return alreadyUsed + ask > limit
}

/** First instant of the current UTC month, as a `YYYY-MM-DD` date string. */
export function monthStartUtc(now: Date = new Date()): string {
  return `${now.toISOString().slice(0, 8)}01`
}

export class MonthlyBudgetExceededError extends Error {
  constructor(readonly used: number, readonly limit: number) {
    super(`Monthly provider request budget exhausted (${used}/${limit})`)
    this.name = 'MonthlyBudgetExceededError'
  }
}

/** Minimal PostgREST surface this module needs (keeps it mockable). */
export interface BudgetLedgerClient {
  from(table: 'ai_queue_daily_budget'): {
    select(columns: string): {
      gte(column: string, value: string): PromiseLike<{ data: Array<{ reserved: number }> | null; error: unknown }>
    }
  }
}

/**
 * Read month-to-date usage and throw when the next request would breach the
 * ceiling. A ledger read failure is a FAILURE, not a pass: the caller treats it
 * as "budget unavailable" and the request is not made.
 */
export async function assertMonthlyBudget(
  client: BudgetLedgerClient,
  env: Record<string, string | undefined> = typeof process === 'undefined' ? {} : process.env,
  now: Date = new Date(),
): Promise<{ used: number; limit: number }> {
  const limit = monthlyRequestLimit(env.AI_MONTHLY_REQUEST_LIMIT)
  const { data, error } = await client
    .from('ai_queue_daily_budget')
    .select('reserved')
    .gte('day_utc', monthStartUtc(now))
  if (error) throw new Error('Monthly budget ledger unavailable')
  const used = (data ?? []).reduce((sum, row) => sum + (Number(row.reserved) || 0), 0)
  if (monthlyExceeded(used, limit)) throw new MonthlyBudgetExceededError(used, limit)
  return { used, limit }
}
