import { NextResponse } from 'next/server'
import { processAIQueue } from '@/lib/ai/engine'
import { runDeactivateStale } from '@/lib/jobs/deactivateStale'
import { isPipelineAuthorized, pipelineAuthConfigured } from '@/lib/server/auth'
import { createServiceClient } from '@/lib/supabase/service'
import { pipelinePreflight } from '@/lib/server/pipeline-config'
import { ProviderBudget, admitChainLink, signChainBudget } from '@/lib/ai/provider-budget'
import {
  BUDGETS,
  parseFlag,
  planAiExecution,
  planMaintenance,
  planStaleDeactivation,
  resolveAutomation,
  resolveTrigger,
  shouldChain,
} from '@/lib/pipeline/execution-control'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

/**
 * AI queue worker — drains the intelligence backlog.
 *
 * Execution contract (see lib/pipeline/execution-control.ts):
 *
 *  - DEFAULT IS BOUNDED. One invocation processes one batch and returns. It
 *    never calls itself. This is the only shape allowed during recovery.
 *  - `?chain=true` requests a chained drain. It is refused for manual triggers
 *    and is only honoured for a scheduled invocation with
 *    PIPELINE_AI_SCHEDULE_ENABLED on. The old `chain=<number>` parameter is
 *    still accepted for compatibility but no longer *means* "chain": the old
 *    `chain=0` was the chain HEAD, so `chain=0` now means bounded, which is
 *    what every caller of it intended.
 *  - Batch is validated, not clamped silently. Manual ceiling is 25, scheduled
 *    ceiling is 150. An over-large batch is a 400 telling you to lower it —
 *    widening the batch to clear a backlog is exactly the uncontrolled drain
 *    this patch exists to prevent.
 *  - Every invocation carries a model-request budget and reports whether it
 *    was exhausted.
 *  - Stale-job deactivation (`?stale=true`) is opt-in AND requires
 *    PIPELINE_STALE_DEACTIVATION_ENABLED. It no longer rides along with every
 *    AI run, where a 1-item test could deactivate thousands of jobs.
 */
export async function POST(req: Request) {
  if (!pipelineAuthConfigured()) {
    return NextResponse.json(
      { error: 'No auth secret configured (CRON_SECRET or INGEST_TOKEN)' },
      { status: 500 },
    )
  }
  if (!isPipelineAuthorized(req)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const automation = resolveAutomation()
  const trigger = resolveTrigger(req, process.env)
  const url = new URL(req.url)

  // ── Execution plan: bounded by default ───────────────────────────
  // `chain` is a boolean opt-in. Legacy `chain=<number>` (which the pre-patch
  // route used as a chain depth, where 0 meant "chain head" i.e. chaining ON)
  // is accepted and read as BOUNDED — the opposite of what it used to do, and
  // the safe direction for an old caller to land in.
  const rawChain = (url.searchParams.get('chain') ?? '').trim()
  const legacyNumericChain = /^\d+$/.test(rawChain)
  let chainRequested = false
  if (!legacyNumericChain) {
    const chainFlag = parseFlag(rawChain, false)
    if (!chainFlag.ok) {
      return NextResponse.json(
        { error: chainFlag.code, message: `chain: ${chainFlag.message} (use chain=true to request a chained drain)` },
        { status: 400 },
      )
    }
    chainRequested = chainFlag.value
  }
  const staleFlag = parseFlag(url.searchParams.get('stale'), false)
  if (!staleFlag.ok) {
    return NextResponse.json({ error: staleFlag.code, message: `stale: ${staleFlag.message}` }, { status: 400 })
  }
  const maintenanceFlag = parseFlag(url.searchParams.get('maintenance'), false)
  if (!maintenanceFlag.ok) {
    return NextResponse.json(
      { error: maintenanceFlag.code, message: `maintenance: ${maintenanceFlag.message}` },
      { status: 400 },
    )
  }
  // Chain depth is an internal continuation counter, never operator input.
  const chainDepth = Math.max(0, Number(url.searchParams.get('chainDepth')) || 0)

  const rawBatch = url.searchParams.get('batch')
  const batchRequested = rawBatch === null || rawBatch === '' ? null : Number(rawBatch)
  if (batchRequested !== null && !Number.isFinite(batchRequested)) {
    return NextResponse.json({ error: 'invalid_batch', message: `batch "${rawBatch}" is not a number` }, { status: 400 })
  }

  const plan = planAiExecution({ trigger, chainRequested, batchRequested, automation })
  if (!plan.ok) {
    return NextResponse.json(
      { error: plan.code, message: plan.message, trigger, automation, budgets: BUDGETS },
      { status: plan.status },
    )
  }

  // ── Cumulative provider-request budget ───────────────────────────
  // A bounded run gets its own budget. A chained run must present a signed
  // token carrying how much of the chain's cap earlier links already spent;
  // the link is refused if it cannot be enforced, and the token is re-signed
  // with the updated spend for the next link.
  const chainSecret = process.env.CRON_SECRET || process.env.INGEST_TOKEN
  let providerBudget: ProviderBudget
  let chainBudget: { cap: number; spent: number; depth: number } | null = null
  let linkReason: string

  if (plan.chain) {
    const admitted = admitChainLink({
      chainBudgetToken: url.searchParams.get('chainBudget'),
      secret: chainSecret,
      perLinkCap: Math.min(plan.batch, BUDGETS.aiMaxModelRequestsPerChain),
    })
    if (!admitted.ok) {
      return NextResponse.json(
        { error: admitted.code, message: admitted.message, budgets: BUDGETS },
        { status: 400 },
      )
    }
    chainBudget = admitted.budget
    providerBudget = new ProviderBudget(admitted.linkCap)
    linkReason = `chain link ${admitted.budget.depth}: ${admitted.linkCap} of ${admitted.budget.cap - admitted.budget.spent} remaining chain requests`
  } else {
    providerBudget = new ProviderBudget(Math.min(plan.batch, BUDGETS.aiMaxModelRequestsPerInvocation))
    linkReason = `bounded: ${providerBudget.cap} provider requests permitted this invocation`
  }

  // Preflight: an invocation with no provider key cannot produce a single
  // inference. Previously it returned a normal 200 with `processed: 0` —
  // indistinguishable from "the queue was already empty".
  const preflight = pipelinePreflight()
  if (!preflight.configured.serviceClient) {
    return NextResponse.json(
      {
        error: 'service_client_not_configured',
        message: 'NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must both be set.',
        missing: preflight.missing,
      },
      { status: 503 },
    )
  }
  if (preflight.configured.providerCount === 0) {
    return NextResponse.json(
      {
        error: 'no_provider_configured',
        message:
          'No AI provider credential is set in the Production environment, so no inference is possible. Nothing was dequeued and no attempt was recorded.',
        missing: preflight.missing,
      },
      { status: 503 },
    )
  }

  // ── Live model truth sync (chained drain head only) ──────────────
  // Bounded runs skip this: discovery + verification is itself a burst of model
  // calls, and a bounded recovery step must spend its budget on the queue.
  let modelSync: unknown = null
  let companyIntel: unknown = null
  let sourceIntel: unknown = null
  if (plan.chain && chainDepth === 0) {
    try {
      const { syncLiveModelRegistry } = await import('@/lib/ai/model-sync')
      modelSync = await syncLiveModelRegistry({
        force: url.searchParams.get('discover') === '1',
        budgetMs: Math.max(80_000, Math.min(200_000, Number(process.env.MODEL_SYNC_BUDGET_MS) || 140_000)),
      })
    } catch (e) {
      modelSync = { error: (e instanceof Error ? e.message : String(e)).slice(0, 300) }
    }
  }

  const started = Date.now()
  // maintenance is opt-in at the engine AND gated here: recovery runs must not
  // orphan-requeue or stale-reverify unrelated jobs.
  const maintenancePlan = planMaintenance({ automation, requested: maintenanceFlag.value })
  const result = await processAIQueue(plan.batch, {
    maintenance: maintenancePlan.run,
    maxRecords: plan.batch,
    budget: providerBudget,
  })
  // REAL spend: reservations made before provider calls, not processed jobs.
  const budget = providerBudget.snapshot()

  // ── Stale deactivation: independently controlled ─────────────────
  const stalePlan = planStaleDeactivation({ automation, requested: staleFlag.value })
  let stale: unknown = stalePlan.run ? null : { skipped: true, reason: stalePlan.reason }
  if (stalePlan.run) {
    try {
      stale = await runDeactivateStale()
    } catch (e) {
      stale = { error: (e instanceof Error ? e.message : String(e)).slice(0, 200) }
    }
  }

  // Learning refresh belongs with the chained drain head only; it is a bulk
  // recompute and has no place in a bounded recovery step.
  if (plan.chain && chainDepth === 0) {
    try {
      const { refreshCompanyIntelligence, refreshSourceIntelligence, reapplyRemoteTruthWrites } = await import('@/lib/ai/admission')
      const [ci, si] = await Promise.all([refreshCompanyIntelligence(), refreshSourceIntelligence(), reapplyRemoteTruthWrites()])
      companyIntel = ci
      sourceIntel = si
    } catch {}
  }

  let pendingAfter: number | null = null
  try {
    const supabase = createServiceClient()
    const { count } = await supabase
      .from('ai_processing_queue')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'pending')
    pendingAfter = count ?? 0
  } catch {}

  const elapsedMs = Date.now() - started

  // ── Chaining decision: one place, one reason ─────────────────────
  const chainDecision = shouldChain({
    plan,
    trigger,
    automation,
    pendingAfter,
    chainIndex: chainDepth,
    elapsedMs,
    madeProgress: (result.processed ?? 0) > 0,
    cooldownsUsed: Math.max(0, Math.min(10, Number(url.searchParams.get('cooldowns')) || 0)),
    cooldownMax: Math.max(0, Math.min(10, Number(process.env.AI_COOLDOWN_MAX) || 3)),
  })

  let chained = false
  let cooldownWaited = false
  if (chainDecision.chain) {
    const waitMs = Math.min(60_000, 270_000 - elapsedMs)
    if ((result.processed ?? 0) === 0 && waitMs > 5000) {
      console.log(JSON.stringify({ scope: 'ai_process', event: 'cooldown_wait', chain: chainDepth, pendingAfter, elapsedMs }))
      await new Promise((r) => setTimeout(r, waitMs))
      cooldownWaited = true
    }
    try {
      const nextUrl = new URL(req.url)
      nextUrl.searchParams.set('batch', String(plan.batch))
      nextUrl.searchParams.set('chain', 'true')
      nextUrl.searchParams.set('chainDepth', String(chainDepth + 1))
      nextUrl.searchParams.set('stale', 'false')
      nextUrl.searchParams.set('maintenance', 'false')
      // Carry the cumulative spend forward, signed: the next link can only
      // continue if the chain still has capacity.
      if (chainBudget && chainSecret) {
        nextUrl.searchParams.set(
          'chainBudget',
          signChainBudget(
            { cap: chainBudget.cap, spent: chainBudget.spent + budget.spent, depth: chainDepth + 1 },
            chainSecret,
          ),
        )
      }
      const auth = req.headers.get('authorization') ?? ''
      const ctrl = new AbortController()
      const t = setTimeout(() => ctrl.abort(), 4000)
      await fetch(nextUrl.toString(), {
        method: 'POST',
        headers: { authorization: auth },
        signal: ctrl.signal,
      }).catch(() => {})
      clearTimeout(t)
      chained = true
    } catch {}
  }

  return NextResponse.json(
    {
      ok: true,
      elapsedMs,
      ...result,
      trigger,
      execution: {
        bounded: !plan.chain,
        chain: plan.chain,
        chainDepth,
        batch: plan.batch,
        reason: plan.reason,
      },
      budget,
      link: linkReason,
      chainBudget: chainBudget
        ? { cap: chainBudget.cap, spentBefore: chainBudget.spent, spentAfter: chainBudget.spent + budget.spent }
        : null,
      maintenance: maintenancePlan,
      stale,
      chained,
      chainDecision,
      cooldowns: 0,
      cooldownWaited,
      pendingAfter,
      automation,
      modelSync,
      companyIntel,
      sourceIntel,
    },
    { status: 200 },
  )
}

export const GET = POST
