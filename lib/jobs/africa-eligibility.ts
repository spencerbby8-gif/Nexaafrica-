/**
 * Africa-eligibility verdicts: what counts as a veto, and what is merely
 * missing information. Kept dependency-free (no crypto, no Supabase) so both
 * server-side predicates and client components can share it.
 */

/** Confidence at which an AI "hybrid"/"onsite" verdict may hide a remote listing. */
export const AI_REMOTE_DISQUALIFY_CONFIDENCE = 60

/**
 * Only a POSITIVE restriction is a veto. `restricted` means the model found
 * explicit exclusionary language; `unknown` means the verifier abstained (dead
 * page, unparseable page, no evidence) — an abstention is not a rejection.
 * Conflating the two hid 106 of the 120 database-eligible listings.
 *
 * The write side agrees: lib/ai/engine.ts converts a real admission rejection
 * into `eligibility = 'restricted'` plus `is_open_to_africa = false` on the
 * jobs row, so genuine restrictions are already mirrored in the record.
 */
export function isAiRestricted(ai: any): boolean {
  return ai?.africa_eligibility === 'restricted'
}

/** A high-confidence hybrid/onsite verdict disqualifies a remote listing. */
export function isAiRemoteDisqualified(ai: any): boolean {
  const verdict = ai?.remote_eligibility
  if (verdict !== 'hybrid' && verdict !== 'onsite') return false
  return (ai?.remote_confidence ?? 0) >= AI_REMOTE_DISQUALIFY_CONFIDENCE
}

/** Either AI veto. Anything else — including `unknown` or a missing row — is neutral. */
export function isAiDisqualified(ai: any): boolean {
  return isAiRestricted(ai) || isAiRemoteDisqualified(ai)
}

/**
 * The single Africa-eligibility value presented to readers. An AI verdict wins
 * only when it is decisive; `unknown` falls back to the deterministic record
 * instead of shadowing it (previously `aiElig || jobElig` made `unknown` win
 * and suppressed the badge on listings that were still publicly eligible).
 */
export function resolveAfricaEligibility(aiElig: unknown, jobElig: unknown): string | null {
  const verdict = typeof aiElig === 'string' ? aiElig : null
  if (verdict === 'explicit' || verdict === 'likely' || verdict === 'restricted') return verdict
  return typeof jobElig === 'string' ? jobElig : verdict
}

/**
 * PostgREST predicate equivalent to `isAiDisqualified()`. Used by the sitemap
 * chunk builder and by the homepage counter so both subtract exactly the same
 * rows the detail route hides. Keep the two definitions in lockstep.
 */
export const AI_DISQUALIFICATION_PREDICATE =
  'africa_eligibility.eq.restricted,and(remote_eligibility.in.(hybrid,onsite),remote_confidence.gte.60)'
