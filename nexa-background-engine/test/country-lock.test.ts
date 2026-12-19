import { expect, it } from 'vitest'
import { roleRestriction, africanHiringEvidence, globalHiringEvidence } from '../src/ingest/eligibility-evidence'
import { classifyEligibility } from '../src/ingest/normalize'

it('does not widen compulsory national residence to the entire continent', () => {
  for (const rule of ['Applicants must be located in South Africa.', 'Must reside in Kenya.', 'Ghana residents only', 'Candidates need to live within Nigeria']) {
    const text = `We hire worldwide. ${rule}`
    expect(roleRestriction(text)).toBeTruthy()
    expect(globalHiringEvidence(text)).toBeNull()
    expect(africanHiringEvidence(text)).toBeNull()
    expect(classifyEligibility('Worldwide', 'Engineer', text)).toBe('restricted')
  }
  expect(roleRestriction('Serving customers in South Africa.')).toBeNull()
  expect(roleRestriction('We welcome candidates in Kenya and Ghana.')).toBeNull()
})
