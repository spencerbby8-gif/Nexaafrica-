/**
 * Truth guard: a correct verdict must not be discarded because the model quoted
 * badly.
 *
 * Measured in production on a South Africa posting (Northern Sotho/Sepedi
 * Language Project Contributor, Productive Playhouse), Workers AI answered:
 *
 *   { "africa_eligibility": "explicit", "africa_confidence": 1,
 *     "africa_evidence": "South Africa | Africa" }
 *
 * "South Africa | Africa" is two field fragments joined by a pipe, not a
 * contiguous sentence, so the verbatim check nulled it — and the follow-up guard
 * then demoted a CORRECT verdict to `unknown`, which is why every persisted row
 * read africa_eligibility=unknown / confidence=0 / evidence='' while the provider
 * log showed 1.3–1.8 KB of good JSON.
 *
 * The guard now recovers a real quote from the posting (never an invented one)
 * and caps confidence, abstaining only when the posting supports nothing.
 */
import { describe, expect, it, vi } from 'vitest'

vi.mock('../gateway', () => ({ aiGateway: vi.fn() }))
vi.mock('../orchestrator', () => ({ orchestrate: vi.fn() }))

import { enforceTruthfulness } from '../verifiers/consolidated'

const DESCRIPTION = `Northern Sotho (Sepedi) Language Project Contributor.
Location: South Africa.
Work from anywhere, on your schedule. Project-based rates confirmed before each assignment.`

function merged(over: Record<string, unknown> = {}) {
  return {
    africa_eligibility: 'unknown', africa_confidence: 0, africa_evidence: null,
    country_restrictions: [], visa_sponsorship: 'unknown', visa_confidence: 0,
    remote_eligibility: 'unknown', remote_confidence: 0, remote_evidence: null, timezone_requirements: null,
    salary_min: null, salary_max: null, salary_currency: null, salary_period: null, salary_is_estimated: false,
    salary_transparency: 'unknown', salary_confidence: 0, salary_evidence: null,
    company_legitimacy: 'unknown', company_confidence: 0, company_evidence: null,
    job_quality: 'unknown', job_quality_confidence: 0, job_quality_evidence: null,
    experience_level: 'unknown', experience_confidence: 0,
    required_skills: [], transferable_skills: [], missing_skills: [],
    hiring_urgency: 'unknown', hiring_urgency_confidence: 0,
    ...over,
  } as any
}

const job = {
  id: 'job-1', title: 'Northern Sotho (Sepedi) Language Project Contributor',
  company: 'Productive Playhouse', location: 'South Africa', country: 'South Africa',
  description_md: DESCRIPTION, apply_url: 'https://example.com/apply', is_remote: true,
  source: 'himalayas', employment_type: 'Contract',
} as any

const opts = { job, truth: DESCRIPTION, jobTruth: DESCRIPTION, hasCompanyPage: false }

// A posting whose text itself carries African hiring evidence, so a verbatim
// quote can be validated without any recovery.
const DESCRIPTION_HIRING = `${DESCRIPTION}\nOpen to candidates based in South Africa.`

describe('truth guard evidence recovery', () => {
  it('keeps a correct explicit verdict when the model joins fragments', () => {
    const out = enforceTruthfulness(
      merged({ africa_eligibility: 'explicit', africa_confidence: 100, africa_evidence: 'South Africa | Africa' }),
      opts,
    )
    expect(out.africa_eligibility).toBe('explicit')
    expect(out.africa_evidence).toBe('South Africa')       // the real location, not the pipe-joined string
    expect(out.africa_confidence).toBe(75)                 // capped: the model's own citation was replaced
  })

  it('still abstains when nothing in the posting supports an explicit claim', () => {
    const bare = 'Senior Backend Engineer. Fast-growing team. Salary competitive.'
    const out = enforceTruthfulness(
      merged({ africa_eligibility: 'explicit', africa_confidence: 90, africa_evidence: 'Open to Africa' }),
      { job: { ...job, location: 'Remote', description_md: bare }, truth: bare, jobTruth: bare, hasCompanyPage: false },
    )
    expect(out.africa_eligibility).toBe('unknown')
    expect(out.africa_evidence).toBeNull()
    expect(out.africa_confidence).toBe(0)
  })

  it('never recovers from generic global-marketing copy', () => {
    // The DEUNA regression: "we hire worldwide" in marketing prose must not
    // authenticate eligibility, even though the verdict claims "likely".
    const text = 'Our platform revolutionizes global commerce. We hire worldwide.'
    const out = enforceTruthfulness(
      merged({ africa_eligibility: 'likely', africa_confidence: 90, africa_evidence: 'Our platform revolutionizes global commerce.' }),
      { job: { ...job, location: 'Remote', description_md: text }, truth: text, jobTruth: text, hasCompanyPage: false },
    )
    expect(out.africa_eligibility).toBe('unknown')
    expect(out.africa_confidence).toBe(0)
  })

  it('leaves a verbatim, supported quote untouched', () => {
    const quoted = merged({
      africa_eligibility: 'explicit', africa_confidence: 80,
      africa_evidence: 'Open to candidates based in South Africa',
    })
    const out = enforceTruthfulness(quoted, {
      job: { ...job, description_md: DESCRIPTION_HIRING },
      truth: DESCRIPTION_HIRING,
      jobTruth: DESCRIPTION_HIRING,
      hasCompanyPage: false,
    })
    expect(out.africa_eligibility).toBe('explicit')
    expect(out.africa_confidence).toBe(80)
  })
})
