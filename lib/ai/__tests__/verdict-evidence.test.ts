/**
 * Evidence threshold for widening a restriction.
 *
 * Fixtures are the real production values for
 * job 27abe1dc-c59a-4c7e-8222-34d5f7d3bef9 ("Senior Project Manager (Mat.
 * Cover)", GPC), read from production on 2026-12-13:
 *
 *   stored verdict   restricted / 100 / "This role is UK-based."
 *   source           himalayas.app/companies/gpc/jobs/senior-project-manager-mat-cover
 *   jobs.location    "South Africa"
 *   description_md   8,814 chars; contains NO "South Africa", NO "United Kingdom",
 *                    NO "remote", NO eligibility phrase
 *
 * That row is the reason this rule exists: the evidence says UK, the structured
 * record says South Africa, and the posting text supports neither. A decisive
 * model that then claims `likely` must not be allowed to publish the role.
 */
import { describe, expect, it } from 'vitest'
import {
  checkWidening,
  MIN_CONFIDENCE_FOR_WIDENING,
  GROUNDED_BASES,
} from '@/lib/ai/verdict-evidence'

const HIMALAYAS = 'https://himalayas.app/companies/gpc/jobs/senior-project-manager-mat-cover?utm_source=api'

/** The real, unresolved MAT Cover conflict. */
const MAT_COVER = {
  previousVerdict: 'restricted',
  incomingVerdict: 'likely',
  incomingConfidence: 90,
  incomingEvidence: 'Open to remote candidates worldwide.',
  support: {
    evidenceBasis: 'quote' as const,
    pageStatus: 'ok',
    sourceUrls: [HIMALAYAS, 'https://greenparkcontent.com/careers'],
    providerUrl: HIMALAYAS,
    location: 'South Africa',
    descriptionText: 'FTC until the end of July 2027. About Greenpark. Greenpark is a global, award-winning digital agency specialising in omnichannel search and social.',
  },
}

describe('the real MAT Cover conflict is refused', () => {
  it('refuses restricted -> likely while the source conflict is unresolved', () => {
    const d = checkWidening(MAT_COVER)
    expect(d.allowed).toBe(false)
    expect(d.reason).toBe('unresolved_source_conflict')
  })

  it('still refuses even at maximum confidence', () => {
    const d = checkWidening({ ...MAT_COVER, incomingConfidence: 100 })
    expect(d.allowed).toBe(false)
    expect(d.reason).toBe('unresolved_source_conflict')
  })
})

describe('narrowing is always allowed (asymmetric by design)', () => {
  it('explicit -> restricted needs no widening evidence', () => {
    const d = checkWidening({
      previousVerdict: 'explicit',
      incomingVerdict: 'restricted',
      incomingConfidence: 55,
      incomingEvidence: 'US-based only',
    })
    expect(d.allowed).toBe(true)
    expect(d.reason).toBe('not_a_widening')
  })

  it('likely -> restricted is allowed', () => {
    expect(
      checkWidening({
        previousVerdict: 'likely',
        incomingVerdict: 'restricted',
        incomingConfidence: 10,
        incomingEvidence: null,
      }).allowed,
    ).toBe(true)
  })

  it('unknown -> restricted is allowed', () => {
    expect(
      checkWidening({ previousVerdict: 'unknown', incomingVerdict: 'restricted', incomingConfidence: 80, incomingEvidence: 'x' }).allowed,
    ).toBe(true)
  })

  it('restricted -> restricted is not a widening', () => {
    expect(
      checkWidening({ previousVerdict: 'restricted', incomingVerdict: 'restricted', incomingConfidence: 99, incomingEvidence: 'x' }).allowed,
    ).toBe(true)
  })
})

describe('widening requires grounded, corroborated, confident evidence', () => {
  const CLEAN = {
    previousVerdict: 'restricted',
    incomingVerdict: 'likely',
    incomingConfidence: 85,
    incomingEvidence: 'Hiring in Nigeria, Kenya and South Africa.',
    support: {
      evidenceBasis: 'quote' as const,
      pageStatus: 'ok',
      sourceUrls: [HIMALAYAS, 'https://example.com/careers'],
      providerUrl: HIMALAYAS,
      location: 'Remote - Africa',
      descriptionText: 'We are hiring across Nigeria, Kenya and South Africa. Remote.',
    },
  }

  it('allows a fully evidenced widening', () => {
    const d = checkWidening(CLEAN)
    expect(d.allowed).toBe(true)
    expect(d.reason).toBe('allowed')
  })

  it('refuses free model prose (no mechanical basis)', () => {
    const d = checkWidening({ ...CLEAN, support: { ...CLEAN.support, evidenceBasis: 'prose' } })
    expect(d.allowed).toBe(false)
    expect(d.reason).toBe('ungrounded_basis')
  })

  it('refuses when the basis is unknown', () => {
    const d = checkWidening({ ...CLEAN, support: { ...CLEAN.support, evidenceBasis: null } })
    expect(d.allowed).toBe(false)
    expect(d.reason).toBe('ungrounded_basis')
  })

  it.each([...GROUNDED_BASES])('accepts grounded basis %s', (b) => {
    const d = checkWidening({ ...CLEAN, support: { ...CLEAN.support, evidenceBasis: b as any } })
    expect(d.allowed).toBe(true)
  })

  it('refuses when the posting page was blocked', () => {
    const d = checkWidening({ ...CLEAN, support: { ...CLEAN.support, pageStatus: 'blocked' } })
    expect(d.allowed).toBe(false)
    expect(d.reason).toBe('page_not_read')
  })

  it('refuses when the page errored', () => {
    const d = checkWidening({ ...CLEAN, support: { ...CLEAN.support, pageStatus: 'error' } })
    expect(d.reason).toBe('page_not_read')
  })

  it('refuses when the only source is the provider listing itself', () => {
    const d = checkWidening({ ...CLEAN, support: { ...CLEAN.support, sourceUrls: [HIMALAYAS] } })
    expect(d.allowed).toBe(false)
    expect(d.reason).toBe('no_independent_source')
  })

  it('refuses when no source URLs are supplied', () => {
    const d = checkWidening({ ...CLEAN, support: { ...CLEAN.support, sourceUrls: [] } })
    expect(d.reason).toBe('no_independent_source')
  })

  it(`refuses confidence below ${MIN_CONFIDENCE_FOR_WIDENING}`, () => {
    const d = checkWidening({ ...CLEAN, incomingConfidence: MIN_CONFIDENCE_FOR_WIDENING - 1 })
    expect(d.allowed).toBe(false)
    expect(d.reason).toBe('confidence_below_widening_threshold')
  })

  it(`accepts exactly ${MIN_CONFIDENCE_FOR_WIDENING}`, () => {
    const d = checkWidening({ ...CLEAN, incomingConfidence: MIN_CONFIDENCE_FOR_WIDENING })
    expect(d.allowed).toBe(true)
  })

  it('treats a missing confidence as zero (never widens)', () => {
    const d = checkWidening({ ...CLEAN, incomingConfidence: null })
    expect(d.allowed).toBe(false)
    expect(d.reason).toBe('confidence_below_widening_threshold')
  })
})

describe('the threshold is documented, not magic', () => {
  it('exposes a confidence floor of 70 and the three grounded bases', () => {
    expect(MIN_CONFIDENCE_FOR_WIDENING).toBe(70)
    expect([...GROUNDED_BASES].sort()).toEqual(['metadata', 'quote', 'regex'])
  })
})
