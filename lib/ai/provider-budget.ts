/**
 * Provider-request budget — enforced before every provider call.
 *
 * The gap this closes. `budgetAfterRun()` in the route computed a *post-hoc*
 * number from `processed`, which is not a count of provider calls:
 *
 *   - `orchestrator.executeRoutingChain()` tries up to 7 providers per job
 *     (`maxAttempts = Math.min(ranked.length, 7)`), so one processed job can be
 *     up to 7 real HTTP requests while the route reported 1;
 *   - the loop also *breaks early* on a circuit trip, so `processed` can be far
 *     below the number of calls already spent;
 *   - admission-rejected and not-found items count as `processed` while making
 *     zero provider calls, so the number can move the other way too.
 *
 * A budget must therefore be reserved where the call is made. `orchestrate()`
 * is the single choke point for all provider attempts (gateway → transport), so
 * the reservation lives there, and the counter is carried in AsyncLocalStorage
 * so code deep in the engine can reach it without threading a parameter through
 * every signature.
 *
 * Cumulative enforcement across a chain: separate invocations are separate
 * processes, so an in-process counter cannot span them. A chain link therefore
 * receives a signed token carrying `{cap, spent, depth}`; the route refuses to
 * continue when `spent >= cap`, and the token is HMAC-signed so it cannot be
 * fabricated or edited by a caller.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHmac, timingSafeEqual } from 'node:crypto'

export type BudgetSnapshot = {
  cap: number
  reserved: number
  /** Reservations that were handed back unused (pre-flight refusal). */
  released: number
  /** Right now: reservations that may still become real provider calls. */
  spent: number
  refused: number
  exhausted: boolean
}

export class ProviderBudget {
  readonly cap: number
  private reserved = 0
  private released = 0
  private refused = 0

  constructor(cap: number) {
    this.cap = Math.max(0, Math.floor(Number.isFinite(cap) ? cap : 0))
  }

  /**
   * Reserve capacity for exactly one provider attempt.
   *
   * Returns false when the budget is exhausted — the caller must then NOT make
   * the call. There is no "best effort" mode: an unattempted request is always
   * cheaper than an over-budget one.
   */
  tryReserve(): boolean {
    if (this.spent >= this.cap) {
      this.refused += 1
      return false
    }
    this.reserved += 1
    return true
  }

  /** Hand back a reservation that never became a provider call. */
  release(): void {
    if (this.spent > 0) this.released += 1
  }

  get spent(): number {
    return this.reserved - this.released
  }

  snapshot(): BudgetSnapshot {
    return {
      cap: this.cap,
      reserved: this.reserved,
      released: this.released,
      spent: this.spent,
      refused: this.refused,
      exhausted: this.spent >= this.cap,
    }
  }
}

// ── Ambient budget ──────────────────────────────────────────────────────────

const storage = new AsyncLocalStorage<{ budget: ProviderBudget }>()

/** Run `work` with `budget` visible to every provider attempt inside it. */
export function runWithProviderBudget<T>(budget: ProviderBudget, work: () => Promise<T>): Promise<T> {
  return storage.run({ budget }, work)
}

export function activeProviderBudget(): ProviderBudget | null {
  return storage.getStore()?.budget ?? null
}

/**
 * The gate `orchestrate()` calls before each attempt.
 *
 * With no ambient budget the call is allowed (this module must not break
 * routes that legitimately run without one, e.g. the pilot path which uses the
 * DB-backed pilot ledger instead). The queue worker always installs a budget.
 */
export function reserveProviderCall(): { ok: true } | { ok: false; reason: string } {
  const budget = activeProviderBudget()
  if (!budget) return { ok: true }
  if (budget.tryReserve()) return { ok: true }
  return {
    ok: false,
    reason: `provider request budget exhausted (cap ${budget.cap}); no further provider call was attempted`,
  }
}

// ── Cumulative chain budget ─────────────────────────────────────────────────

export type ChainBudget = {
  /** Total provider requests the whole chain may make. */
  cap: number
  /** Requests already reserved by earlier links. */
  spent: number
  /** 0-based link index. */
  depth: number
}

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64url')

/**
 * Sign a chain budget token. The secret is the same CRON_SECRET the caller
 * already presents, so no new credential is introduced.
 */
export function signChainBudget(payload: ChainBudget, secret: string): string {
  const body = b64(JSON.stringify({ cap: payload.cap, spent: payload.spent, depth: payload.depth }))
  const sig = createHmac('sha256', secret).update(body).digest('base64url')
  return `${body}.${sig}`
}

/** Verify and parse a chain token. Returns null for anything not signed by us. */
export function verifyChainBudget(token: string | null | undefined, secret: string | undefined): ChainBudget | null {
  if (!token || !secret) return null
  const parts = token.split('.')
  if (parts.length !== 2) return null
  const [body, sig] = parts
  const expected = createHmac('sha256', secret).update(body).digest('base64url')
  const a = Buffer.from(sig)
  const b = Buffer.from(expected)
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
    const cap = Number(parsed.cap)
    const spent = Number(parsed.spent)
    const depth = Number(parsed.depth)
    if (!Number.isFinite(cap) || !Number.isFinite(spent) || !Number.isFinite(depth)) return null
    if (cap < 0 || spent < 0 || depth < 0) return null
    return { cap: Math.floor(cap), spent: Math.floor(spent), depth: Math.floor(depth) }
  } catch {
    return null
  }
}

/**
 * Decide whether a chained link may run at all, given the carried budget.
 *
 * This is the enforcement point for "cumulative budget across chained
 * invocations". A link runs only when a valid token says the chain still has
 * capacity; a missing or invalid token on a chained request is refused, so a
 * caller cannot start a chain that bypasses the cap by omitting it.
 */
export function admitChainLink(input: {
  chainBudgetToken: string | null
  secret: string | undefined
  perLinkCap: number
}): { ok: true; budget: ChainBudget; linkCap: number } | { ok: false; code: string; message: string } {
  const carried = verifyChainBudget(input.chainBudgetToken, input.secret)
  if (!carried) {
    return {
      ok: false,
      code: 'chain_budget_required',
      message:
        'A chained invocation must carry a signed chain budget token. Nothing was processed. Without it the cumulative cap cannot be enforced, so the link is refused.',
    }
  }
  if (carried.spent >= carried.cap) {
    return {
      ok: false,
      code: 'chain_budget_exhausted',
      message: `The chain has spent ${carried.spent} of ${carried.cap} permitted provider requests. No further link was admitted.`,
    }
  }
  const linkCap = Math.max(0, Math.min(input.perLinkCap, carried.cap - carried.spent))
  if (linkCap < 1) {
    return {
      ok: false,
      code: 'chain_budget_exhausted',
      message: `No provider-request capacity remains for this link (spent ${carried.spent} of ${carried.cap}).`,
    }
  }
  return { ok: true, budget: carried, linkCap }
}
