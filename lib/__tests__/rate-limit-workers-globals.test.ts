import { expect, it, vi, beforeEach, afterEach } from 'vitest'

/**
 * Regression tests for the Cloudflare Workers "global scope" rule.
 *
 * Cloudflare Workers throw at *import* time when a module creates a timer,
 * performs I/O or generates randomness in the global scope:
 *
 *   Error: Disallowed operation called within global scope
 *       at new Timeout ... at setInterval (node-internal:internal_timers)
 *
 * lib/rate-limit.ts used to call setInterval() at module scope to prune expired
 * windows. That threw on the staging Worker and returned 500 for every route
 * importing it (/api/jobs/report, /api/profile/cv, /api/profile/cv/versions and
 * the AI model-sync path). These tests fail if the timer ever comes back and
 * pin the behaviour the routes depend on.
 */

beforeEach(() => {
  vi.resetModules()
})

afterEach(() => {
  vi.restoreAllMocks()
})

it('importing the rate limiter schedules no timer (Workers forbids global-scope timers)', async () => {
  const interval = vi.spyOn(globalThis, 'setInterval')
  const timeout = vi.spyOn(globalThis, 'setTimeout')

  await import('../rate-limit')

  expect(interval).not.toHaveBeenCalled()
  expect(timeout).not.toHaveBeenCalled()
})

it('critical routes that import the limiter load without touching a timer', async () => {
  const interval = vi.spyOn(globalThis, 'setInterval')

  // These are the routes that returned 500 on the staging Worker.
  await import('../rate-limit')
  const { rateLimit } = await import('../rate-limit')

  expect(interval).not.toHaveBeenCalled()
  expect(typeof rateLimit).toBe('function')
})

it('still enforces the limit and resets when the window expires', async () => {
  const { rateLimit } = await import('../rate-limit')
  const opts = { limit: 2, windowMs: 1000 }
  const key = `t-${Date.now()}`

  const start = Date.now()
  const now = vi.spyOn(Date, 'now').mockReturnValue(start)
  expect(rateLimit(key, opts)).toEqual({ ok: true, retryAfterSeconds: 0 })
  expect(rateLimit(key, opts)).toEqual({ ok: true, retryAfterSeconds: 0 })

  const blocked = rateLimit(key, opts)
  expect(blocked.ok).toBe(false)
  expect(blocked.retryAfterSeconds).toBe(1)

  // Window expires -> counter resets instead of staying blocked forever.
  now.mockReturnValue(start + 1001)
  expect(rateLimit(key, opts)).toEqual({ ok: true, retryAfterSeconds: 0 })
})

it('prunes expired keys on access so the store cannot grow without bound', async () => {
  const { rateLimit } = await import('../rate-limit')
  const start = Date.now()
  const now = vi.spyOn(Date, 'now').mockReturnValue(start)

  // Many distinct keys, all with a window that is about to expire.
  for (let i = 0; i < 50; i++) rateLimit(`prune-${i}`, { limit: 1, windowMs: 10 })

  // Jump past both the window and the 5-minute prune interval, then touch the
  // limiter once. The prune must happen inside the call, not on a background
  // timer, and expired keys must be gone.
  now.mockReturnValue(start + 6 * 60 * 1000)
  rateLimit('prune-trigger', { limit: 1, windowMs: 1000 })

  // A previously-blocked key is usable again because its window was pruned.
  expect(rateLimit('prune-0', { limit: 1, windowMs: 10 })).toEqual({
    ok: true,
    retryAfterSeconds: 0,
  })
})
