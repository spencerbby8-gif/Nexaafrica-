import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import {
  pipelinePreflight,
  serviceClientConfigured,
} from '@/lib/server/pipeline-config'
import { PROVIDER_ENV_KEYS } from '@/lib/ai/provider-env'
import { PROVIDERS } from '@/lib/ai/providers/types'

const KEYS = [
  'CRON_SECRET',
  'INGEST_TOKEN',
  'NEXT_PUBLIC_SUPABASE_URL',
  'SUPABASE_SERVICE_ROLE_KEY',
  ...PROVIDER_ENV_KEYS,
]

const saved: Record<string, string | undefined> = {}
for (const key of KEYS) saved[key] = process.env[key]

function clearAll() {
  for (const key of KEYS) delete process.env[key]
}

function setAll() {
  process.env.CRON_SECRET = 'cron-secret'
  process.env.INGEST_TOKEN = 'ingest-token'
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example.supabase.co'
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-key'
  for (const key of PROVIDER_ENV_KEYS) process.env[key] = 'configured'
}

beforeEach(clearAll)
afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
})

describe('pipeline preflight', () => {
  it('reports everything missing in an empty environment', () => {
    const p = pipelinePreflight()
    expect(p.ok).toBe(false)
    expect(p.configured.serviceClient).toBe(false)
    expect(p.configured.providerCount).toBe(0)
    expect(p.missing).toContain('CRON_SECRET')
    expect(p.missing).toContain('SUPABASE_SERVICE_ROLE_KEY')
    expect(p.missing.some((m) => m.startsWith('*'))).toBe(true)
  })

  it('reports ok when every dependency is present', () => {
    setAll()
    const p = pipelinePreflight()
    expect(p.ok).toBe(true)
    expect(p.missing).toEqual([])
    expect(p.configured.cronSecret).toBe(true)
    expect(p.configured.ingestToken).toBe(true)
    expect(p.configured.serviceClient).toBe(true)
    expect(p.configured.providerCount).toBe(PROVIDER_ENV_KEYS.length)
  })

  it('treats an empty-string credential as missing, not configured', () => {
    setAll()
    process.env.GEMINI_API_KEY = ''
    process.env.CRON_SECRET = '   '
    const p = pipelinePreflight()
    expect(p.configured.providerCount).toBe(PROVIDER_ENV_KEYS.length - 1)
    expect(p.configured.cronSecret).toBe(false)
    expect(p.ok).toBe(false)
  })

  it('separates the database precondition from the provider precondition', () => {
    setAll()
    delete process.env.SUPABASE_SERVICE_ROLE_KEY
    const p = pipelinePreflight()
    expect(p.configured.serviceClient).toBe(false)
    expect(p.configured.providerCount).toBe(PROVIDER_ENV_KEYS.length)
    expect(serviceClientConfigured()).toBe(false)
  })

  it('keeps the provider-env list in sync with the provider registry', () => {
    const registered = new Set(PROVIDERS.map((p) => p.envKey))
    for (const key of PROVIDER_ENV_KEYS) {
      expect(registered.has(key), `${key} has no provider entry`).toBe(true)
    }
    for (const key of registered) {
      expect(PROVIDER_ENV_KEYS.includes(key as (typeof PROVIDER_ENV_KEYS)[number]), `${key} is missing from PROVIDER_ENV_KEYS`).toBe(true)
    }
  })
})
