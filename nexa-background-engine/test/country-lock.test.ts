import { expect, it } from 'vitest'
import { countryRequirement, africanHiringEvidence, globalHiringEvidence } from '../src/ingest/eligibility-evidence'
import { classifyEligibility } from '../src/ingest/normalize'

it('does not widen compulsory national residence to the entire continent', () => {
  for (const rule of ['Applicants must be located in South Africa.', 'Must reside in Kenya.', 'Ghana residents only', 'Candidates need to live within Nigeria']) {
    const text = `We hire worldwide. ${rule}`
    expect(countryRequirement(text)).toBeTruthy()
    expect(globalHiringEvidence(text)).toBeNull()
    expect(africanHiringEvidence(text)).toBeNull()
    expect(classifyEligibility('Worldwide', 'Engineer', text)).toBe('restricted')
  }
  expect(classifyEligibility('South Africa', 'Applicants must be located in South Africa.')).toBe('explicit')
  expect(countryRequirement('Serving customers in South Africa.')).toBeNull()
  expect(countryRequirement('We welcome candidates in Kenya and Ghana.')).toBeNull()
})
