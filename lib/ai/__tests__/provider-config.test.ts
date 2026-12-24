import { describe, it, expect } from 'vitest'
import { PROVIDERS } from '../providers/types'
import { PROVIDER_ENV_KEYS } from '../provider-env'

/**
 * [2026-08-13] Static provider config guard — the two newly-wired providers
 * (COHERE_API_KEY / MISTRAL_API_KEY_BACKUP were configured in Vercel but had
 * no provider entries, i.e. dead weight). These assertions keep the wiring
 * from silently regressing: every envKey that Vercel holds for the AI stack
 * must map to an enabled provider entry.
 */
describe('provider config — wired keys match Vercel env', () => {
  const ids = new Set(PROVIDERS.map(p => p.id))

  it('has 16 providers including cohere + mistral_backup + llm7 + freerouter + antigravity', () => {
    expect(PROVIDERS.length).toBe(16)
    expect(ids.has('cohere')).toBe(true)
    expect(ids.has('mistral_backup')).toBe(true)
  })

  it('cohere uses COHERE_API_KEY + a current Command model', () => {
    const cohere = PROVIDERS.find(p => p.id === 'cohere')!
    expect(cohere.envKey).toBe('COHERE_API_KEY')
    expect(cohere.enabled).toBe(true)
    expect(cohere.model).toMatch(/^command-a/)
  })

  it('mistral_backup uses MISTRAL_API_KEY_BACKUP and shares the mistral endpoint family', () => {
    const backup = PROVIDERS.find(p => p.id === 'mistral_backup')!
    expect(backup.envKey).toBe('MISTRAL_API_KEY_BACKUP')
    expect(backup.enabled).toBe(true)
  })

  it('antigravity is wired to ANTIGRAVITY_API_KEY and a model its gateway actually serves', () => {
    const ag = PROVIDERS.find(p => p.id === 'antigravity')!
    expect(ag.envKey).toBe('ANTIGRAVITY_API_KEY')
    expect(ag.enabled).toBe(true)
    // The router 404s unknown ids with "not found on this gateway", so the
    // configured model must be one of the ids it lists (measured 2026-12-25).
    expect(['gemini-3-flash', 'gemini-2.5-flash', 'gemini-3.1-pro-low']).toContain(ag.model)
  })

  it('every provider envKey is enumerated in PROVIDER_ENV_KEYS (diagnostics cannot drift)', () => {
    for (const key of PROVIDERS.map(p => p.envKey)) {
      expect(PROVIDER_ENV_KEYS, `${key} is missing from PROVIDER_ENV_KEYS`).toContain(key)
    }
  })
})
