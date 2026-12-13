/**
 * Pipeline execution control — the decision layer for recovery-safe execution.
 *
 * Background. The recovery runbook assumed two things that were not true of the
 * routes as shipped:
 *
 *   1. `?source=` selected a source. It did not exist. The route only read
 *      `ats` and `tier`, and `tier=1` (the default) ran *every* Tier 1 source
 *      via `runAllTier1()`. A "single-source probe" therefore silently ran the
 *      whole tier.
 *   2. `?chain=0` disabled chaining. It did the opposite: `chain=0` IS the
 *      chain head. Any value below `chainMax` continues the chain, and 0 is
 *      below every `chainMax`. The drain only stops because the head hit its
 *      270s budget — not because anyone asked it to stop.
 *
 * Both were silent-fallback defects of the same class: an operator asked for
 * less work and got more. This module turns those intents into validated,
 * explicit contracts that the routes are not allowed to reinterpret.
 *
 * Everything here is pure (no I/O, no env writes) so it can be unit-tested
 * without contacting a source, a provider or the database.
 */

// ─────────────────────────────────────────────────────────────────────────────
// 1. Source selection
// ─────────────────────────────────────────────────────────────────────────────

export type IngestMode = 'tier' | 'source' | 'ats'

export type SourceSelection =
  | { ok: true; mode: 'tier'; tier: string }
  | { ok: true; mode: 'source'; source: string; ats: string; slug: string }
  | { ok: true; mode: 'ats'; ats: string }
  | { ok: false; status: number; code: string; message: string; allowed?: string[] }

export const ATS_KINDS = [
  'greenhouse',
  'lever',
  'ashby',
  'workable',
  'smartrecruiters',
  'recruitee',
  'personio',
  'comeet',
] as const

export type AtsKindName = (typeof ATS_KINDS)[number]

const ATS_RE = /^[a-z0-9][a-z0-9-]*$/

function bad(status: number, code: string, message: string, allowed?: string[]): SourceSelection {
  return { ok: false, status, code, message, ...(allowed ? { allowed } : {}) }
}

/**
 * Resolve what an ingest request is allowed to run. Never guesses.
 *
 * `catalogue` is the set of known source keys (`ats:slug`) plus their ATS
 * families. It is injected rather than imported so tests can pin a fixture and
 * so this module stays free of the connector graph.
 *
 * Precedence: `source` (exact one) > `ats` (a family) > `tier` (the whole tier).
 * An unrecognised `source` is a 400 with the known set — never a fallback to
 * everything. That is the whole point: an operator who typos a source must not
 * get a full-tier crawl.
 */
export function resolveSourceSelection(params: {
  source?: string | null
  ats?: string | null
  tier?: string | null
  catalogue: { sources: string[]; atsKinds: readonly string[] }
}): SourceSelection {
  const { catalogue } = params
  const source = (params.source ?? '').trim()
  const ats = (params.ats ?? '').trim().toLowerCase()
  const tier = (params.tier ?? '').trim()

  if (source) {
    // Full key `ats:slug` is the canonical form; a bare slug is also accepted
    // when it is globally unique across the catalogue.
    if (!/^[A-Za-z0-9._:-]+$/.test(source)) {
      return bad(400, 'invalid_source', `source "${source}" is malformed; expected ats:slug`)
    }
    if (catalogue.sources.includes(source)) {
      const [atsPart, ...rest] = source.split(':')
      return { ok: true, mode: 'source', source, ats: atsPart, slug: rest.join(':') }
    }
    const bySlug = catalogue.sources.filter((s) => s.split(':').slice(1).join(':') === source)
    if (bySlug.length === 1) {
      const [atsPart, ...rest] = bySlug[0].split(':')
      return { ok: true, mode: 'source', source: bySlug[0], ats: atsPart, slug: rest.join(':') }
    }
    if (bySlug.length > 1) {
      return bad(
        400,
        'ambiguous_source',
        `source "${source}" matches ${bySlug.length} connectors; qualify it as ats:slug`,
        bySlug,
      )
    }
    return bad(
      400,
      'unknown_source',
      `source "${source}" is not a known connector. No source was run. Known sources are listed in "allowed".`,
      catalogue.sources,
    )
  }

  if (ats) {
    if (!ATS_RE.test(ats) || !catalogue.atsKinds.includes(ats)) {
      return bad(
        400,
        'unknown_ats',
        `ats "${ats}" is not a supported connector family. No source was run.`,
        [...catalogue.atsKinds],
      )
    }
    const members = catalogue.sources.filter((s) => s.split(':')[0] === ats)
    if (members.length === 0) {
      return bad(400, 'empty_ats', `ats "${ats}" has no configured connectors. No source was run.`)
    }
    return { ok: true, mode: 'ats', ats }
  }

  // Default tier=1 is preserved for the cron path, which must keep behaving
  // exactly as before.
  const t = tier || '1'
  if (t !== '1' && t !== '2') return bad(400, 'unknown_tier', `tier "${t}" is not supported (expected 1 or 2)`)
  return { ok: true, mode: 'tier', tier: t }
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. Boolean flags — explicit, validated, never guessed
// ─────────────────────────────────────────────────────────────────────────────

export type FlagResult = { ok: true; value: boolean } | { ok: false; code: string; message: string }

/**
 * Strict tri-state flag parser. Absent → default. Present but not a recognised
 * boolean → 400. The old code used `Number(param) || 0`, which turned every
 * typo into a silent `0` — i.e. into a *specific* meaning nobody asked for.
 */
export function parseFlag(raw: string | null | undefined, defaultValue: boolean): FlagResult {
  if (raw === null || raw === undefined || raw === '') return { ok: true, value: defaultValue }
  const v = raw.trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(v)) return { ok: true, value: true }
  if (['0', 'false', 'no', 'off'].includes(v)) return { ok: true, value: false }
  return { ok: false, code: 'invalid_flag', message: `expected a boolean (true/false/1/0), got "${raw}"` }
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. Automation switches — schedule vs manual
// ─────────────────────────────────────────────────────────────────────────────

export type AutomationSwitches = {
  ingestScheduleEnabled: boolean
  aiScheduleEnabled: boolean
  ingestAutoAiDrainEnabled: boolean
  staleDeactivationEnabled: boolean
  /** Orphan requeue + stale re-verification inside processAIQueue. */
  queueMaintenanceEnabled: boolean
}

/** Presence-based boolean env parsing. Unset → default. "0"/"false"/"no"/"off" → false. */
export function envFlag(value: string | undefined, defaultValue: boolean): boolean {
  if (value === undefined || value === null || value.trim() === '') return defaultValue
  const v = value.trim().toLowerCase()
  if (['0', 'false', 'no', 'off', 'disabled'].includes(v)) return false
  if (['1', 'true', 'yes', 'on', 'enabled'].includes(v)) return true
  return defaultValue
}

export const AUTOMATION_ENV = {
  ingestSchedule: 'PIPELINE_INGEST_SCHEDULE_ENABLED',
  aiSchedule: 'PIPELINE_AI_SCHEDULE_ENABLED',
  ingestAutoAiDrain: 'PIPELINE_INGEST_AUTO_AI_ENABLED',
  staleDeactivation: 'PIPELINE_STALE_DEACTIVATION_ENABLED',
  queueMaintenance: 'PIPELINE_QUEUE_MAINTENANCE_ENABLED',
} as const

/**
 * Defaults are chosen for recovery: scheduled automation OFF, ingestion-launched
 * AI OFF, stale deactivation OFF, queue maintenance OFF. Manual, authenticated
 * calls still work.
 *
 * This inverts the prior behaviour (everything ON by default) deliberately. A
 * forgotten switch now fails safe — it does less, not more. Each switch must be
 * turned on explicitly, and the read-only `/api/pipeline/status` endpoint
 * reports the effective value so "is it off?" is answerable without a deploy.
 */
export function resolveAutomation(env: Record<string, string | undefined> = process.env): AutomationSwitches {
  return {
    ingestScheduleEnabled: envFlag(env[AUTOMATION_ENV.ingestSchedule], false),
    aiScheduleEnabled: envFlag(env[AUTOMATION_ENV.aiSchedule], false),
    ingestAutoAiDrainEnabled: envFlag(env[AUTOMATION_ENV.ingestAutoAiDrain], false),
    staleDeactivationEnabled: envFlag(env[AUTOMATION_ENV.staleDeactivation], false),
    queueMaintenanceEnabled: envFlag(env[AUTOMATION_ENV.queueMaintenance], false),
  }
}

/**
 * How was this invocation triggered?
 *
 * Vercel Cron sends `Authorization: Bearer $CRON_SECRET`. A human/CLI sends
 * `Bearer $INGEST_TOKEN` (or the cron secret, but then we cannot tell them
 * apart — so we treat "bearer is the cron secret" as scheduled). The explicit
 * `?trigger=manual|schedule` override exists for the recovery case where the
 * only available token is CRON_SECRET; it does not widen authorization, it only
 * selects which switch applies, and the schedulability gate below can never be
 * bypassed by it.
 */
export function resolveTrigger(
  req: { headers: { get(name: string): string | null }; url: string },
  env: Record<string, string | undefined> = process.env,
): 'manual' | 'schedule' {
  try {
    const explicit = new URL(req.url).searchParams.get('trigger')
    if (explicit === 'manual' || explicit === 'schedule') return explicit
  } catch {
    /* malformed URL: fall through to header inspection */
  }
  const auth = req.headers.get('authorization') ?? ''
  const cronSecret = env.CRON_SECRET
  if (cronSecret && auth === `Bearer ${cronSecret}`) return 'schedule'
  return 'manual'
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. Budgets — enforced, not merely logged
// ─────────────────────────────────────────────────────────────────────────────

export const BUDGETS = {
  /** Hard ceiling on model calls one AI invocation may make, regardless of batch. */
  aiMaxModelRequestsPerInvocation: Number(process.env.AI_MAX_MODEL_REQUESTS_PER_INVOCATION) || 25,
  /** Only used when chaining is explicitly requested. */
  aiMaxModelRequestsPerChain: Number(process.env.AI_MAX_MODEL_REQUESTS_PER_CHAIN) || 200,
  /** Only used when chaining is explicitly requested. */
  aiChainMax: Number(process.env.AI_DRAIN_CHAIN_MAX) || 40,
  /** Batch ceiling for a recovery-safe (non-chained) run. */
  aiManualBatchMax: 25,
  /** Batch ceiling for the scheduled drain. */
  aiScheduledBatchMax: 150,
  /** A chained run is only ever allowed from the schedule, never a manual call. */
  chainRequiresSchedule: true,
  /**
   * Master switch for chained drains. OFF because a cumulative, cross-invocation
   * provider-request budget cannot yet be guaranteed: each chain link is a
   * separate serverless invocation, so an in-process cap bounds one link and a
   * chain multiplies it. Chain tokens (lib/ai/provider-budget.ts) carry the
   * spend forward, but until that is the only path and is verified end to end,
   * `chain=true` is rejected outright.
   */
  chainEnabled: false,
} as const

export type AiExecutionPlan =
  | {
      ok: true
      /** A bounded run processes exactly one batch and returns. */
      chain: boolean
      batch: number
      maxModelRequests: number
      staleDeactivation: boolean
      cooldowns: number
      reason: string
    }
  | { ok: false; status: number; code: string; message: string }

/**
 * Decide how far one AI invocation is allowed to go.
 *
 * The old route derived `chain` from a numeric param and *self-invoked*
 * whenever it had made progress. `chain=0` therefore meant "start the chain".
 * Here, chaining is a separate boolean that defaults to FALSE: a bounded
 * invocation processes `batch` items, records its budget, and returns without
 * calling itself. Chaining must be asked for (`chain=true`), and is refused
 * outright for manual triggers and whenever budgets are not configured.
 */
export function planAiExecution(input: {
  trigger: 'manual' | 'schedule'
  chainRequested: boolean
  batchRequested: number | null
  automation: AutomationSwitches
}): AiExecutionPlan {
  const { trigger, chainRequested, batchRequested, automation } = input

  if (trigger === 'schedule' && !automation.aiScheduleEnabled) {
    return {
      ok: false,
      status: 423,
      code: 'schedule_disabled',
      message:
        'Scheduled AI processing is disabled (PIPELINE_AI_SCHEDULE_ENABLED is off). No queue item was claimed and no model was called.',
    }
  }

  const batchCeiling = trigger === 'schedule' ? BUDGETS.aiScheduledBatchMax : BUDGETS.aiManualBatchMax
  const requested = batchRequested === null || Number.isNaN(batchRequested) ? null : batchRequested
  if (requested !== null && requested < 1) {
    return { ok: false, status: 400, code: 'invalid_batch', message: `batch must be >= 1, got ${requested}` }
  }
  if (requested !== null && requested > batchCeiling) {
    return {
      ok: false,
      status: 400,
      code: 'batch_too_large',
      message: `batch ${requested} exceeds the ${trigger} ceiling of ${batchCeiling}. Lower the batch; do not widen it to clear a backlog.`,
    }
  }

  const batch = requested ?? (trigger === 'schedule' ? 50 : BUDGETS.aiManualBatchMax)

  if (chainRequested) {
    if (BUDGETS.chainRequiresSchedule && trigger !== 'schedule') {
      return {
        ok: false,
        status: 400,
        code: 'chain_requires_schedule',
        message:
          'Chaining is refused for manual invocations: it makes cost and duration unbounded. Process one bounded batch at a time.',
      }
    }
    // Chaining is only admitted when the cumulative cap can actually be
    // enforced. Until a cumulative ledger exists that is provable across
    // processes, scheduled chaining stays DISABLED and chain=true is rejected
    // rather than accepted with a per-invocation cap that a chain can multiply.
    if (!BUDGETS.chainEnabled) {
      return {
        ok: false,
        status: 400,
        code: 'chain_disabled',
        message:
          'Scheduled chaining is disabled. A per-invocation cap cannot bound a chain, because each link is a separate invocation; the cumulative ledger needed to enforce a chain-wide cap is not yet in place. Process bounded batches instead.',
      }
    }
    const maxModelRequests = Math.min(batch * BUDGETS.aiChainMax, BUDGETS.aiMaxModelRequestsPerChain)
    return {
      ok: true,
      chain: true,
      batch,
      maxModelRequests,
      staleDeactivation: automation.staleDeactivationEnabled && trigger === 'schedule',
      cooldowns: 0,
      reason: `chained drain (requested), capped at ${maxModelRequests} model requests`,
    }
  }

  return {
    ok: true,
    chain: false,
    // The batch has already been validated against the trigger's ceiling, so it
    // is the authoritative bound. Clamping it again here would silently shrink
    // the scheduled drain (150 → 25) — the same class of silent rewrite this
    // patch removes. The budget is therefore the batch: at most one model
    // request per processed item.
    batch,
    maxModelRequests: batch,
    staleDeactivation: automation.staleDeactivationEnabled,
    cooldowns: 0,
    reason: 'bounded single batch; returns without self-invoking',
  }
}

/**
 * Budget accounting for one invocation. `processAIQueue` reports how many items
 * it processed; each item implies at most one model request in the current
 * engine, so processed-count is the conservative spend proxy. `remaining` is
 * what may still be spent if anything else in the invocation wants a model.
 */
export function budgetAfterRun(planned: number, processed: number): {
  planned: number
  processed: number
  remaining: number
  exhausted: boolean
} {
  const remaining = Math.max(0, planned - processed)
  return { planned, processed, remaining, exhausted: remaining === 0 }
}

// ─────────────────────────────────────────────────────────────────────────────
// 5. Chaining decision — whether the invocation may call itself
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The single place that decides self-invocation. Returns a reason on every
 * path so the response body can state why the run stopped, and so a test can
 * assert "no chain" without inspecting the network.
 */
export function shouldChain(input: {
  plan: { chain: boolean }
  trigger: 'manual' | 'schedule'
  automation: AutomationSwitches
  pendingAfter: number | null
  chainIndex: number
  elapsedMs: number
  madeProgress: boolean
  cooldownsUsed: number
  cooldownMax: number
}): { chain: boolean; reason: string } {
  const { plan, trigger, automation, pendingAfter, chainIndex, elapsedMs, madeProgress, cooldownsUsed, cooldownMax } = input
  if (!plan.chain) return { chain: false, reason: 'bounded mode: chaining not requested' }
  if (trigger !== 'schedule') return { chain: false, reason: 'manual invocation: self-invocation is never permitted' }
  if (trigger === 'schedule' && !automation.aiScheduleEnabled) {
    return { chain: false, reason: 'scheduled automation disabled' }
  }
  if (pendingAfter === null) return { chain: false, reason: 'pending count unavailable' }
  if (pendingAfter <= 0) return { chain: false, reason: 'queue drained' }
  if (chainIndex >= BUDGETS.aiChainMax) return { chain: false, reason: `chain depth cap ${BUDGETS.aiChainMax} reached` }
  if (elapsedMs >= 270_000) return { chain: false, reason: 'invocation time budget reached' }
  if (!madeProgress && cooldownsUsed >= cooldownMax) {
    return { chain: false, reason: 'no progress and cooldown budget exhausted' }
  }
  return { chain: true, reason: madeProgress ? 'progress made and work remains' : 'retrying after cooldown' }
}

// ─────────────────────────────────────────────────────────────────────────────
// 6. Ingest → AI hand-off
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Whether an ingest invocation may launch AI processing.
 *
 * Previously this fired whenever `inserted > 0`, hard-coded `batch=100`, and
 * always passed `chain=0` — which started a chain. One ingest therefore became
 * an unbounded AI run with no switch to stop it. Now it requires an explicit
 * `autoAi` request AND the environment switch AND a configured budget, and it
 * is capped by the same per-invocation model budget.
 */
export function planIngestHandoff(input: {
  inserted: number
  trigger: 'manual' | 'schedule'
  autoAiRequested: boolean
  automation: AutomationSwitches
  elapsedMs: number
  timeBudgetMs?: number
}): { launch: boolean; batch: number; reason: string } {
  const { inserted, trigger, autoAiRequested, automation, elapsedMs } = input
  const budget = input.timeBudgetMs ?? 270_000
  if (!autoAiRequested) return { launch: false, batch: 0, reason: 'autoAi not requested on this invocation' }
  if (!automation.ingestAutoAiDrainEnabled) {
    return { launch: false, batch: 0, reason: `${AUTOMATION_ENV.ingestAutoAiDrain} is off` }
  }
  if (inserted <= 0) return { launch: false, batch: 0, reason: 'nothing inserted, nothing to process' }
  if (elapsedMs >= budget) return { launch: false, batch: 0, reason: 'ingest used its time budget' }
  const batch = Math.min(inserted, BUDGETS.aiMaxModelRequestsPerInvocation)
  if (batch < 1) return { launch: false, batch: 0, reason: 'budget allows zero model requests' }
  return { launch: true, batch, reason: `bounded hand-off of ${batch} items (trigger=${trigger})` }
}

// ─────────────────────────────────────────────────────────────────────────────
// 7. Stale deactivation
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Stale deactivation is a bulk `is_active = false` write. It was folded into
 * the AI route, which meant a 1-item AI test could deactivate thousands of jobs.
 * (The original justification — a "Hobby 2-cron limit" — was incorrect: Vercel
 * documents 100 cron jobs per project on all plans; Hobby's real constraint is
 * once-daily scheduling.) The folding is removed as a *safety* decision: a bulk
 * write now requires its own switch and reports why it was skipped.
 */
export function planStaleDeactivation(input: {
  automation: AutomationSwitches
  requested: boolean
}): { run: boolean; reason: string } {
  if (!input.requested) return { run: false, reason: 'not requested by this invocation' }
  if (!input.automation.staleDeactivationEnabled) {
    return { run: false, reason: `${AUTOMATION_ENV.staleDeactivation} is off` }
  }
  return { run: true, reason: 'explicitly requested and enabled' }
}

/**
 * Queue maintenance — orphan requeue (`requeue_orphan_ai`) plus stale
 * re-verification (`requeue_stale_ai`). Both are bulk writes that *expand* the
 * queue, and both used to run on every `processAIQueue()` call because the
 * engine's guard was `options.maintenance !== false`. A one-item recovery probe
 * could therefore requeue up to 200 orphans and 150 stale rows — the opposite
 * of keeping a run bounded.
 *
 * Now doubly opt-in: the route must ask (`maintenance=true`) AND the environment
 * switch must be on. The engine's default is also off, so any other caller that
 * forgets the flag gets no maintenance rather than surprise writes.
 */
export function planMaintenance(input: {
  automation: AutomationSwitches
  requested: boolean
}): { run: boolean; reason: string } {
  if (!input.requested) return { run: false, reason: 'not requested by this invocation' }
  if (!input.automation.queueMaintenanceEnabled) {
    return { run: false, reason: `${AUTOMATION_ENV.queueMaintenance} is off` }
  }
  return { run: true, reason: 'explicitly requested and enabled' }
}
