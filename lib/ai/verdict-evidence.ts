/**
 * Evidence quality for verdict CHANGES.
 *
 * `preserveAfricaVerdict()` answers "may this result replace the stored one?" —
 * it refuses abstentions and unevidenced results. That is necessary but not
 * sufficient. A *widening* change (a role previously judged `restricted` now
 * judged `likely`/`explicit`, i.e. newly opened to African applicants) is the
 * direction that can expose an ineligible listing to the public index. Prose
 * from a model that merely asserts openness is not enough to justify it.
 *
 * The case that forced this module — job 27abe1dc-c59a-4c7e-8222-34d5f7d3bef9
 * ("Senior Project Manager (Mat. Cover)", GPC):
 *
 *   stored verdict      restricted / 100, evidence "This role is UK-based.",
 *                       source himalayas.app/.../senior-project-manager-mat-cover
 *   jobs.location       "South Africa"
 *   description_md      contains no mention of "South Africa", "United Kingdom",
 *                       "remote", or any eligibility phrase (8,814 chars checked)
 *
 * So on that row the *evidence* says UK and the *structured record* says South
 * Africa, and neither is corroborated by the description. Any automatic flip in
 * either direction would be inventing a resolution. The correct outcome is to
 * refuse the change and mark it for human review.
 *
 * Threshold (asymmetric on purpose — narrowing is always allowed):
 *
 *   closing  (explicit/likely -> restricted)  any evidence-backed confidence
 *   widening (restricted -> likely/explicit)  ALL of:
 *       - mechanically grounded basis: quote | regex | metadata
 *         (NOT free model prose / null)
 *       - page evidence actually retrieved (pageStatus not blocked/error)
 *       - a source URL beyond the provider listing that produced the record
 *       - confidence >= 70
 *       - no unresolved conflict with the structured location
 */

/** Grounded bases: the text was extracted, not generated. */
export const GROUNDED_BASES: readonly string[] = ['quote', 'regex', 'metadata']

/** Widening needs stronger support than closing. */
export const MIN_CONFIDENCE_FOR_WIDENING = 70

/**
 * HTTP statuses that prove the posting was actually served to us.
 *
 * `pageStatus` is `number | null` — `ConsolidatedResult.pageStatus` is the HTTP
 * code, and `fetchJobPage()` yields `null` when every retry failed (or the URL is
 * unprobeable). It is never a string like "blocked". An earlier version of this
 * gate compared it against a string list, so the comparison could only ever miss:
 * `(null ?? '').toLowerCase()` is `''`, which is not in the list, so an
 * *unread* page was treated as a *read* page and the gate failed OPEN. Any status
 * outside 2xx/3xx is therefore a rejection, not a pass.
 */
function pageWasRead(status: number | null | undefined): boolean {
  if (typeof status !== 'number' || !Number.isFinite(status)) return false
  return Number.isInteger(status) && status >= 200 && status < 400
}

/**
 * How a dimension's verdict was evidenced, mirroring
 * `ConsolidatedResult.evidenceBasis` in `lib/ai/verifiers/consolidated.ts`.
 *
 *   'quote'    verbatim text the model copied from the source
 *   'regex'    deterministic extraction sliced from the source text
 *   'metadata' verdict backed only by ATS feed flags
 *   null       no evidence / dimension abstained
 *
 * There is no 'prose' value and no page-state string anywhere in the real
 * provenance; modelling either would be fiction.
 */
export type EvidenceBasis = 'quote' | 'regex' | 'metadata' | null | undefined

export type VerdictSupport = {
  /** evidence_refs.basis for the africa dimension (`'quote'|'regex'|'metadata'|null`). */
  evidenceBasis?: EvidenceBasis
  /**
   * HTTP status of the fetched posting, as `ConsolidatedResult.pageStatus`.
   * `null` means the fetch failed through every retry: the page was NOT read.
   */
  pageStatus?: number | null
  /** All source URLs supplied with the verdict. */
  sourceUrls?: string[] | null
  /** The provider/API listing URL that created the jobs row. */
  providerUrl?: string | null
  /** jobs.location (free text, e.g. "South Africa", "Remote - Worldwide"). */
  location?: string | null
  /** Full posting text, when available, for the conflict check. */
  descriptionText?: string | null
}

export type WideningCheck = {
  /** True when the change to a wider verdict is permitted. */
  allowed: boolean
  reason:
    | 'not_a_widening'
    | 'allowed'
    | 'ungrounded_basis'
    | 'page_not_read'
    | 'no_independent_source'
    | 'confidence_below_widening_threshold'
    | 'unresolved_source_conflict'
    | 'description_missing_conflict'
}

const WIDE = ['explicit', 'likely']

/** Country names that appear inside the African continent (subset used for the
 *  structured-record conflict check; not an eligibility determination). */
const AFRICAN_COUNTRIES = [
  'south africa', 'nigeria', 'kenya', 'ghana', 'egypt', 'morocco', 'tunisia',
  'algeria', 'ethiopia', 'uganda', 'tanzania', 'rwanda', 'senegal', 'cameroon',
  'zimbabwe', 'zambia', 'botswana', 'namibia', 'mozambique', 'angola', 'malawi',
  'ivory coast', "cote d'ivoire", 'benin', 'togo', 'mali', 'niger', 'libya',
  'sudan', 'somalia', 'eritrea', 'mauritius', 'madagascar', 'lesotho',
  'eswatini', 'swaziland', 'gambia', 'guinea', 'burkina faso', 'chad',
]

const NON_AFRICAN_MARKERS = [
  'united kingdom', 'uk', 'england', 'scotland', 'wales', 'ireland',
  'united states', 'usa', 'us-only', 'canada', 'germany', 'france', 'spain',
  'portugal', 'italy', 'netherlands', 'belgium', 'sweden', 'norway', 'denmark',
  'finland', 'poland', 'australia', 'new zealand', 'singapore', 'japan',
  'india', 'brazil', 'mexico', 'argentina',
]

function referencesAfricanCountry(text: string): boolean {
  const t = text.toLowerCase()
  return AFRICAN_COUNTRIES.some((c) => t.includes(c))
}

/** Narrow word-boundary check so "uk" does not match inside "ukulele". */
function referencesNonAfricanCountry(text: string): boolean {
  const t = text.toLowerCase()
  return NON_AFRICAN_MARKERS.some((c) => new RegExp(`(^|[^a-z])${c}([^a-z]|$)`).test(t))
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return ''
  }
}

/**
 * Decide whether a verdict change may widen eligibility.
 *
 * Pure: no clock, no DB, no env. The caller supplies what it knows.
 */
export function checkWidening(input: {
  previousVerdict: string | null | undefined
  incomingVerdict: string | null | undefined
  incomingConfidence: number | null | undefined
  incomingEvidence: string | null | undefined
  support?: VerdictSupport
}): WideningCheck {
  const prev = (input.previousVerdict ?? '').toLowerCase()
  const next = (input.incomingVerdict ?? '').toLowerCase()

  // Closing or sideways is always permitted; this module only guards widening.
  const isWidening = prev === 'restricted' && WIDE.includes(next)
  if (!isWidening) return { allowed: true, reason: 'not_a_widening' }

  const support = input.support ?? {}

  // 1. Grounded basis only. Free model prose is not evidence of eligibility.
  const basis = support.evidenceBasis
  if (!basis || !GROUNDED_BASES.includes(String(basis))) {
    return { allowed: false, reason: 'ungrounded_basis' }
  }

  // 2. The page must positively have been read. Fail CLOSED: a null, undefined,
  //    NaN or non-2xx/3xx status is a rejection, never a pass.
  if (!pageWasRead(support.pageStatus)) {
    return { allowed: false, reason: 'page_not_read' }
  }

  // 3. Corroboration: at least one source that is not the provider listing
  //    which created the row. The provider URL is the source of the record we
  //    are trying to overturn, so it cannot corroborate itself.
  const providerHost = support.providerUrl ? hostOf(support.providerUrl) : ''
  const urls = (support.sourceUrls ?? []).filter(Boolean)
  const independent = urls.filter((u) => hostOf(u) && hostOf(u) !== providerHost)
  if (independent.length === 0) {
    return { allowed: false, reason: 'no_independent_source' }
  }

  // 4. Confidence floor.
  const conf = Number(input.incomingConfidence ?? 0)
  if (!(conf >= MIN_CONFIDENCE_FOR_WIDENING)) {
    return { allowed: false, reason: 'confidence_below_widening_threshold' }
  }

  // 5. Unresolved conflict between the stored verdict's evidence and the
  //    structured location/description. If the record says an African country
  //    but nothing in the posting text supports that, the record and the
  //    evidence disagree and we do not get to pick a winner automatically.
  const location = support.location ?? ''
  const evidence = input.incomingEvidence ?? ''
  const locationNamesAfrican = referencesAfricanCountry(location)
  const evidenceNamesNonAfrican = referencesNonAfricanCountry(evidence)

  // A posting that mentions an African country AND a non-African one is
  // ambiguous in itself, whatever the description says.
  if (locationNamesAfrican && evidenceNamesNonAfrican) {
    return { allowed: false, reason: 'unresolved_source_conflict' }
  }

  // Absent description text is the common case on provider listings, and it is
  // exactly the case an earlier version mishandled: `desc ? ... : false` made
  // `descSupportsLocation` false and then `desc && ...` skipped the second test
  // entirely, so an unresolved conflict was silently cleared by the *absence* of
  // the only material that could have resolved it. Absence of description cannot
  // discharge the conflict — it must be refused and sent to review.
  const desc = (support.descriptionText ?? '').trim()
  const descriptionAbsent =
    desc.length === 0 ||
    desc.toLowerCase() === 'undefined' ||
    desc.toLowerCase() === 'null'

  if (locationNamesAfrican) {
    if (descriptionAbsent) {
      return { allowed: false, reason: 'description_missing_conflict' }
    }
    // The structured record says an African country; the posting text must at
    // least corroborate that, or a remote/work-from-anywhere term.
    if (!referencesAfricanCountry(desc) && !/\bremote\b|work from anywhere|anywhere in the world/i.test(desc)) {
      return { allowed: false, reason: 'unresolved_source_conflict' }
    }
  }

  return { allowed: true, reason: 'allowed' }
}
