/**
 * Verdict preservation — an abstention must never erase a decision.
 *
 * Real production case being encoded (job 27abe1dc-c59a-4c7e-8222-34d5f7d3bef9,
 * confirmed in `ai_verification_history`):
 *
 *   2026-10-25  mistral:codestral-latest  restricted / 100 / evidence
 *   2026-12-13  cohere:command-a-03-2025  unknown    /   0 / ""
 *
 * The second write published a previously-restricted role, and because
 * `isAiRestricted('unknown')` is false the row fell through to the deterministic
 * classifier and became indexable.
 */
import { describe, expect, it } from 'vitest'
import { preserveAfricaVerdict, DECISIVE_VERDICTS } from '@/lib/ai/verdict-preservation'

const RESTRICTED_DECISIVE = {
  value: 'restricted',
  confidence: 100,
  evidence: 'Listing states: "Applicants must be based in the United States."',
}

const ABSTENTION = { value: 'unknown', confidence: 0, evidence: '' }

describe('abstention never overwrites a decisive verdict', () => {
  it('reproduces the production downgrade and preserves the restriction', () => {
    const d = preserveAfricaVerdict(RESTRICTED_DECISIVE, ABSTENTION)
    expect(d.value).toBe('restricted')
    expect(d.confidence).toBe(100)
    expect(d.evidence).toBe(RESTRICTED_DECISIVE.evidence)
    expect(d.preserved).toBe(true)
    expect(d.reason).toBe('abstention_preserved')
  })

  it('preserves when the incoming verdict is decisive but has zero confidence', () => {
    const d = preserveAfricaVerdict(RESTRICTED_DECISIVE, { value: 'explicit', confidence: 0, evidence: 'x' })
    expect(d.value).toBe('restricted')
    expect(d.preserved).toBe(true)
    expect(d.reason).toBe('abstention_preserved')
  })

  it('preserves when the incoming verdict is decisive but has no evidence', () => {
    const d = preserveAfricaVerdict(RESTRICTED_DECISIVE, { value: 'explicit', confidence: 90, evidence: '' })
    expect(d.value).toBe('restricted')
    expect(d.preserved).toBe(true)
    expect(d.reason).toBe('decisive_without_evidence_preserved')
  })

  it('preserves when incoming evidence is only whitespace', () => {
    const d = preserveAfricaVerdict(RESTRICTED_DECISIVE, { value: 'explicit', confidence: 90, evidence: '   ' })
    expect(d.preserved).toBe(true)
  })

  it('preserves against a null incoming evidence field', () => {
    const d = preserveAfricaVerdict(RESTRICTED_DECISIVE, { value: 'unknown', confidence: 0, evidence: null })
    expect(d.preserved).toBe(true)
    expect(d.value).toBe('restricted')
  })
})

describe('a legitimate, evidence-backed reversal IS allowed', () => {
  it('accepts restricted -> explicit when the new verdict is decisive and sourced', () => {
    const incoming = {
      value: 'explicit',
      confidence: 92,
      evidence: 'Careers page updated 2026-12-01: "Open to candidates in Nigeria, Kenya and South Africa."',
    }
    const d = preserveAfricaVerdict(RESTRICTED_DECISIVE, incoming)
    expect(d.value).toBe('explicit')
    expect(d.confidence).toBe(92)
    expect(d.evidence).toBe(incoming.evidence)
    expect(d.preserved).toBe(false)
    expect(d.reason).toBe('incoming_decisive_evidence_backed')
  })

  it('accepts explicit -> restricted on evidence (tightening is always allowed)', () => {
    const prev = { value: 'explicit', confidence: 80, evidence: 'Open to Africa' }
    const incoming = { value: 'restricted', confidence: 95, evidence: '"US-based candidates only" on the posting' }
    const d = preserveAfricaVerdict(prev, incoming)
    expect(d.value).toBe('restricted')
    expect(d.preserved).toBe(false)
  })

  it('accepts likely -> explicit on evidence', () => {
    const prev = { value: 'likely', confidence: 60, evidence: 'regional hint' }
    const d = preserveAfricaVerdict(prev, { value: 'explicit', confidence: 88, evidence: 'named African countries' })
    expect(d.value).toBe('explicit')
    expect(d.preserved).toBe(false)
  })
})

describe('first verification is accepted as-is', () => {
  it('writes an abstention when there is no previous row', () => {
    const d = preserveAfricaVerdict(null, ABSTENTION)
    expect(d.value).toBe('unknown')
    expect(d.preserved).toBe(false)
    expect(d.reason).toBe('previous_not_decisive_accepted')
  })

  it('writes a decisive verdict when there is no previous row', () => {
    const d = preserveAfricaVerdict(null, RESTRICTED_DECISIVE)
    expect(d.value).toBe('restricted')
    expect(d.reason).toBe('incoming_decisive_evidence_backed')
  })

  it('does not treat a zero-confidence previous verdict as decisive', () => {
    const prev = { value: 'restricted', confidence: 0, evidence: null }
    const d = preserveAfricaVerdict(prev, { value: 'likely', confidence: 55, evidence: 'region list' })
    expect(d.value).toBe('likely')
    expect(d.preserved).toBe(false)
  })

  it('an abstention cannot make a non-decisive row "more" decisive', () => {
    const prev = { value: 'unknown', confidence: 0, evidence: null }
    const d = preserveAfricaVerdict(prev, ABSTENTION)
    expect(d.value).toBe('unknown')
    expect(d.preserved).toBe(false)
  })
})

describe('contract guards', () => {
  it('only the three documented values are decisive', () => {
    expect([...DECISIVE_VERDICTS].sort()).toEqual(['explicit', 'likely', 'restricted'])
    expect(DECISIVE_VERDICTS).not.toContain('unknown')
  })

  it('is idempotent: re-applying the preserved decision changes nothing', () => {
    const first = preserveAfricaVerdict(RESTRICTED_DECISIVE, ABSTENTION)
    const second = preserveAfricaVerdict(first, ABSTENTION)
    expect(second.value).toBe(first.value)
    expect(second.confidence).toBe(first.confidence)
    expect(second.evidence).toBe(first.evidence)
    // Second application sees a decisive previous and still refuses to downgrade.
    expect(second.preserved).toBe(true)
  })
})
