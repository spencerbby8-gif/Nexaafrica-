/**
 * Africa-eligibility verdict preservation.
 *
 * The defect this closes (observed in production on 2026-12-13):
 *
 *   job 27abe1dc-c59a-4c7e-8222-34d5f7d3bef9
 *     2026-10-25  mistral:codestral-latest  restricted / confidence 100
 *     2026-12-13  cohere:command-a-03-2025  unknown    / confidence 0 / evidence ""
 *
 * A re-verification that produced NO evidence overwrote a decisive,
 * evidence-backed "restricted" verdict with an abstention. Because
 * `isAiRestricted('unknown') === false`, `isPublicJob()` then treated the row as
 * neutral, fell back to the deterministic classifier, and published a role page
 * that is in the sitemap and marked `index, follow`.
 *
 * The rule: an abstention is not new information. It may never erase a decisive
 * verdict. Only FRESH, DECISIVE, SOURCE-BACKED evidence may reverse one.
 *
 *   previous decisive + incoming abstention        -> preserve previous
 *   previous decisive + incoming decisive+evidence -> accept incoming (reversal)
 *   previous decisive + incoming decisive, no ev.  -> preserve previous
 *   no previous                                   -> accept incoming
 *
 * The previous row is never lost from the audit trail: `job_ai_intelligence`
 * has an AFTER INSERT OR UPDATE trigger (`archive_ai_verification_after_write`)
 * that writes every version into `ai_verification_history`. This module decides
 * what the *current* row becomes; history records what happened either way.
 */

export type DecisiveVerdict = 'explicit' | 'likely' | 'restricted'

export const DECISIVE_VERDICTS: readonly string[] = ['explicit', 'likely', 'restricted']

export type AfricaVerdict = {
  value: string | null
  confidence: number
  evidence: string | null
}

export type VerdictDecision = AfricaVerdict & {
  /** True when the incoming verdict was rejected in favour of the previous one. */
  preserved: boolean
  /** Stable machine-readable reason, written to the pipeline trace. */
  reason:
    | 'no_previous'
    | 'incoming_decisive_evidence_backed'
    | 'abstention_preserved'
    | 'decisive_without_evidence_preserved'
    | 'previous_not_decisive_accepted'
    // Set by the engine when the separate evidence threshold
    // (lib/ai/verdict-evidence.ts) refuses to WIDEN a restriction.
    | `widening_refused:${string}`
}

function isDecisive(v: string | null | undefined): boolean {
  return typeof v === 'string' && DECISIVE_VERDICTS.includes(v)
}

function isAbstention(v: AfricaVerdict): boolean {
  // `unknown`, null, zero confidence or no evidence all mean "I could not tell".
  return !isDecisive(v.value) || !(Number(v.confidence) > 0) || !v.evidence || !String(v.evidence).trim()
}

/**
 * Decide which Africa verdict the current row should carry.
 *
 * Deliberately pure: no DB, no clock, no env. The caller passes the stored row
 * and the fresh result, and gets back exactly what to persist.
 */
export function preserveAfricaVerdict(
  previous: AfricaVerdict | null | undefined,
  incoming: AfricaVerdict,
): VerdictDecision {
  const prev = previous ?? null
  const prevDecisive = prev !== null && isDecisive(prev.value) && Number(prev.confidence) > 0

  if (!prev || !prevDecisive) {
    const accepted = isDecisive(incoming.value) && Number(incoming.confidence) > 0
    return {
      ...incoming,
      preserved: false,
      reason: accepted ? 'incoming_decisive_evidence_backed' : 'previous_not_decisive_accepted',
    }
  }

  // From here the previous verdict is decisive, so it is only replaceable by a
  // fresh, decisive, source-backed verdict.
  const incomingDecisive = isDecisive(incoming.value) && Number(incoming.confidence) > 0
  const incomingBacked = Boolean(incoming.evidence && String(incoming.evidence).trim())

  if (!incomingDecisive) {
    return {
      value: prev.value,
      confidence: Number(prev.confidence),
      evidence: prev.evidence,
      preserved: true,
      reason: 'abstention_preserved',
    }
  }

  if (!incomingBacked) {
    return {
      value: prev.value,
      confidence: Number(prev.confidence),
      evidence: prev.evidence,
      preserved: true,
      reason: 'decisive_without_evidence_preserved',
    }
  }

  // Legitimate reversal: decisive AND source-backed. A `restricted` row can
  // still become `explicit`, but only on evidence.
  return { ...incoming, preserved: false, reason: 'incoming_decisive_evidence_backed' }
}
