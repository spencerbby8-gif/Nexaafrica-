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
    pageStatus: 200,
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

/** Fully evidenced widening used as the positive control. */
const CLEAN = {
  previousVerdict: 'restricted',
  incomingVerdict: 'likely',
  incomingConfidence: 85,
  incomingEvidence: 'Hiring in Nigeria, Kenya and South Africa.',
  support: {
    evidenceBasis: 'quote' as const,
    pageStatus: 200,
    sourceUrls: [HIMALAYAS, 'https://example.com/careers'],
    providerUrl: HIMALAYAS,
    location: 'Remote - Africa',
    descriptionText: 'We are hiring across Nigeria, Kenya and South Africa. Remote.',
  },
}

describe('widening requires grounded, corroborated, confident evidence', () => {

  it('allows a fully evidenced widening', () => {
    const d = checkWidening(CLEAN)
    expect(d.allowed).toBe(true)
    expect(d.reason).toBe('allowed')
  })

  it('refuses a non-provenance basis value', () => {
    // 'prose' was never a real EvidenceBasis; the point is that ANY value
    // outside the grounded set is rejected rather than trusted.
    const d = checkWidening({ ...CLEAN, support: { ...CLEAN.support, evidenceBasis: 'prose' as any } })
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

  it('refuses when the page returned 403', () => {
    const d = checkWidening({ ...CLEAN, support: { ...CLEAN.support, pageStatus: 403 } })
    expect(d.allowed).toBe(false)
    expect(d.reason).toBe('page_not_read')
  })

  it('refuses when the page returned 500', () => {
    const d = checkWidening({ ...CLEAN, support: { ...CLEAN.support, pageStatus: 500 } })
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

/**
 * REGRESSION MATRIX — release blocker 2.
 *
 * The gate used to fail OPEN in two ways, both reproduced below:
 *
 *  1. `pageStatus` was compared against a list of strings ('blocked','error',…)
 *     but the real provenance is `number | null`. `(null ?? '').toLowerCase()`
 *     is `''`, which matched nothing, so an *unread* posting was treated as a
 *     *read* one. Every null/undefined/unknown status now rejects.
 *
 *  2. The location-conflict check was guarded by `desc && …`, and
 *     `descSupportsLocation` was hard-false when `desc` was empty. So a missing
 *     description skipped one branch and failed the other in the permissive
 *     direction: absence of the only resolving material silently CLEARED an
 *     unresolved conflict. It must not.
 */
describe('page-read status fails closed (null / undefined / unknown)', () => {
  const cases: Array<[string, any]> = [
    ['null (fetch failed through all retries)', null],
    ['undefined (field absent from provenance)', undefined],
    ['NaN', Number.NaN],
    ['0 (not a success)', 0],
    ['999 (not a real response)', 999],
  ]

  it.each(cases)('refuses widening when pageStatus is %s', (_label, status) => {
    const d = checkWidening({ ...CLEAN, support: { ...CLEAN.support, pageStatus: status } })
    expect(d.allowed).toBe(false)
    expect(d.reason).toBe('page_not_read')
  })

  it('refuses when the support object omits pageStatus entirely', () => {
    const support = { ...CLEAN.support } as any
    delete support.pageStatus
    const d = checkWidening({ ...CLEAN, support })
    expect(d.allowed).toBe(false)
    expect(d.reason).toBe('page_not_read')
  })

  it('refuses when no support object is supplied at all', () => {
    const d = checkWidening({ ...CLEAN, support: undefined })
    expect(d.allowed).toBe(false)
    // Grounded basis is checked first and is equally absent.
    expect(d.reason).toBe('ungrounded_basis')
  })

  it('still reads a genuine 2xx as read', () => {
    for (const status of [200, 201, 204, 301]) {
      expect(checkWidening({ ...CLEAN, support: { ...CLEAN.support, pageStatus: status } }).reason).toBe('allowed')
    }
  })
})

describe('a missing description cannot clear a location conflict', () => {
  const MISSING: Array<[string, any]> = [
    ['null', null],
    ['undefined', undefined],
    ['empty string', ''],
    ['whitespace only', '   \n\t '],
    ['literal "undefined"', 'undefined'],
    ['literal "null"', 'null'],
  ]

  it.each(MISSING)('refuses when descriptionText is %s and location is African', (_label, desc) => {
    const d = checkWidening({
      ...CLEAN,
      support: { ...CLEAN.support, location: 'South Africa', descriptionText: desc },
    })
    expect(d.allowed).toBe(false)
    expect(d.reason).toBe('description_missing_conflict')
  })

  it('refuses when descriptionText is omitted from support', () => {
    const support = { ...CLEAN.support, location: 'South Africa' } as any
    delete support.descriptionText
    const d = checkWidening({ ...CLEAN, support })
    expect(d.allowed).toBe(false)
    expect(d.reason).toBe('description_missing_conflict')
  })

  it('the real MAT Cover row is refused on a description that does not corroborate', () => {
    // 8,814 chars, no South Africa / no remote / no eligibility phrase.
    const d = checkWidening({
      ...MAT_COVER,
      support: {
        ...MAT_COVER.support,
        descriptionText: 'FTC until the end of July 2027. About Greenpark. We are a digital agency.',
      },
    })
    expect(d.allowed).toBe(false)
    expect(d.reason).toBe('unresolved_source_conflict')
  })

  it('would allow only a description that actually corroborates the record', () => {
    const d = checkWidening({
      ...CLEAN,
      support: {
        ...CLEAN.support,
        location: 'South Africa',
        descriptionText: 'This role is based in South Africa and is open to applicants across the region.',
      },
      incomingEvidence: 'Open to applicants in South Africa.',
    })
    expect(d.allowed).toBe(true)
  })

  it('does not treat an unknown location as clearable either', () => {
    const d = checkWidening({ ...CLEAN, support: { ...CLEAN.support, location: '' } })
    // No African location named, so no location conflict applies; the other
    // checks still govern. This documents that '' is "no claim", not "clear".
    expect(d.reason).toBe('allowed')
  })
})
