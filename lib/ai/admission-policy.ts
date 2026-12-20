/**
 * Intelligent Job Admission (Nexa Intelligence Phase 2)
 *
 * Lightweight deterministic screening BEFORE any expensive AI model call.
 * Rejects jobs that clearly don't belong in the pipeline, saving quota.
 *
 * Decision: 'accept' (proceed to AI) | 'reject' (skip with reason)
 */

export type AdmissionDecision =
  | { admitted: true }
  | { admitted: false; reason: string; gate: string }

import { evaluateLocationPolicy } from '@/lib/locationPolicy'
import { roleRestriction } from '@/lib/eligibility-evidence'

// Work-authorization restrictions that exclude African applicants
const RESTRICTION_RE = /must be (?:based|located|residing|licensed|registered) in|work authorization for|authorized to work in the (?:us|uk|eu|canada)|citizens? of|residents? of (?:the )?(?:us|uk|eu|canada) only|(?:us|uk|eu) (?:only|residents only|citizens only|based only)|(?:based|located|residing|licensed|registered) in (?:the )?(?:us|usa|united states|uk|u\.?k\.?|united kingdom|canada|eu|europe|germany|france|spain|italy|netherlands|poland|sweden|norway|denmark|finland|belgium|austria|switzerland|ireland|portugal|australia|new zealand|india|singapore|japan|israel|uae|dubai|qatar|saudi arabia|turkey|brazil|mexico|argentina|colombia|chile|philippines|indonesia|vietnam|thailand|malaysia|south korea|taiwan|hong kong|latam|apac)|(?:based|located|residing|licensed|registered|board[- ]certified) in (?:the )?(?:state of )?(?:connecticut|california|texas|new york|florida|illinois|pennsylvania|ohio|georgia|north carolina|south carolina|michigan|new jersey|virginia|washington|arizona|massachusetts|tennessee|indiana|missouri|maryland|wisconsin|colorado|minnesota|alabama|louisiana|kentucky|oregon|oklahoma|utah|iowa|nevada|arkansas|mississippi|kansas|new mexico|nebraska|west virginia|idaho|hawaii|maine|new hampshire|montana|rhode island|delaware|south dakota|north dakota|alaska|vermont|wyoming)|(?:us|united states) (?:work )?(?:authorization|eligibility|citizenship|resident|remote|only)|(?:must )?(?:be|hold|have) (?:a )?(?:valid )?(?:us|state|medical|nursing|law|attorney|teaching) licen[cs]e|licensed to (?:work|practice) in (?:the )?(?:us|usa|united states|uk|canada)|(?:within|inside) the (?:us|united states|uk|united kingdom|eu|canada)|(?:candidates?|applicants?) (?:must be|need to be|should be|will be) (?:based|located|residing|in)|no (?:visa )?(?:sponsorship|sponsoring)|(?:cannot|cannot|can'?t|do not|don'?t) (?:provide )?(?:visa )?sponsorship|(?:work|employment) authorization (?:is )?required|(?:location|locations?)\s*[:—-]\s*(?:us|usa|united states|uk|u\.?k\.?|canada|eu)/i

// Dead/placeholder apply URLs
const DEAD_URL_RE = /^(about:blank|javascript:|#)/i


interface AdmissionJob {
  eligibility: string
  is_open_to_africa: boolean
  is_remote: boolean | null
  apply_url: string
  country: string
  location: string | null
  description_md: string
  company: string
  source: string | null
  source_id: string | null
  expires_at: string | null
  is_active?: boolean | null
}

/**
 * Deterministic admission gate. Runs before enrichJobWithAI.
 * Each check is O(1) or O(text-scan) — no network, no AI.
 */
export function admit(job: AdmissionJob): AdmissionDecision {
  if (job.is_active === false) return { admitted: false, reason: 'Listing is inactive', gate: 'inactive' }
  // 1. Africa eligibility (from ingest-time classifier)
  if (job.eligibility === 'restricted' || job.is_open_to_africa === false) {
    return { admitted: false, reason: 'Not open to African applicants', gate: 'africa_eligibility' }
  }

  // 2. Work authorization restrictions in description
  if (roleRestriction(job.description_md)) {
    return { admitted: false, reason: 'Requires work authorization unavailable to African applicants', gate: 'work_authorization' }
  }

  // 2b. Location policy — ONE shared rule with the ingest classifier
  // (lib/locationPolicy.ts). Covers the legacy Western restriction lock AND
  // the generic specific-location rule (Phase 2): a posting bound to ANY
  // specific place without strong global outreach is not Africa-compatible,
  // whatever the source feed claims about is_remote.
  const locVerdict = evaluateLocationPolicy(job.location, job.country, job.description_md)
  if (locVerdict.bound) {
    return {
      admitted: false,
      reason: locVerdict.kind === 'restricted_region'
        ? 'Located in a region restricted for African applicants'
        : 'Location-bound role without global outreach evidence',
      gate: 'work_authorization',
    }
  }

  // 3. On-site only outside supported hiring regions
  // (we only serve remote/open-to-Africa roles)
  if (job.is_remote === false) {
    return { admitted: false, reason: 'On-site only — not remote', gate: 'onsite_only' }
  }

  // 4. Expired listing
  if (job.expires_at) {
    const exp = new Date(job.expires_at).getTime()
    if (!isNaN(exp) && exp < Date.now()) {
      return { admitted: false, reason: 'Job listing has expired', gate: 'expired' }
    }
  }

  // 5. Dead/invalid apply URL
  if (DEAD_URL_RE.test(job.apply_url) || job.apply_url.length < 10) {
    return { admitted: false, reason: 'Invalid or dead application URL', gate: 'dead_url' }
  }

  // 6. Placeholder company (already caught at ingest, but defense-in-depth)
  const placeholderCos = new Set(['name', 'company', 'company name', 'unknown', 'n/a', 'none', 'test', 'example'])
  if (placeholderCos.has(job.company.trim().toLowerCase())) {
    return { admitted: false, reason: 'Placeholder company name', gate: 'placeholder_company' }
  }

  return { admitted: true }
}

