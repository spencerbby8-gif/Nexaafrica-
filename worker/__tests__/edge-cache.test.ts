import { describe, it, expect, beforeEach } from 'vitest'
import {
  RULES,
  MemoryCache,
  classify,
  canonicalQuery,
  isFresh,
  isServable,
  isStorable,
  isStorableContentType,
  planRequest,
  replayableHeaders,
  resetSingleFlight,
  singleFlight,
  toResponse,
  type Entry,
} from '../edge-cache'
import {
  bumpGeneration,
  readEntry,
  readGeneration,
  resetGenerationMemo,
  writeEntry,
  type R2BucketLike,
  type R2ObjectLike,
} from '../r2-cache-store'

const BUILD = 'build-abc123'

function req(path: string, init: { headers?: Record<string, string>; method?: string } = {}): Request {
  return new Request(`https://nexajobsafrica.com${path}`, {
    method: init.method ?? 'GET',
    headers: init.headers,
  })
}

function entry(over: Partial<Entry> = {}): Entry {
  return {
    body: '<html>cached</html>',
    status: 200,
    contentType: 'text/html; charset=utf-8',
    headers: { 'content-security-policy': "default-src 'self'" },
    storedAt: Date.now(),
    generation: 1,
    url: 'https://nexajobsafrica.com/jobs',
    ...over,
  }
}

describe('route classification', () => {
  it('classifies every public route the cache is meant to serve', () => {
    expect(classify('/')?.cls).toBe('home')
    expect(classify('/jobs')?.cls).toBe('jobs')
    expect(classify('/role/senior-engineer-acme')?.cls).toBe('role')
    expect(classify('/companies')?.cls).toBe('companies')
    expect(classify('/companies/acme')?.cls).toBe('company')
    expect(classify('/sitemaps.xml')?.cls).toBe('sitemap')
    expect(classify('/sitemaps/core')?.cls).toBe('sitemap')
    expect(classify('/sitemaps/jobs/3')?.cls).toBe('sitemap')
    expect(classify('/how-it-works')?.cls).toBe('marketing')
    expect(classify('/api/jobs')?.cls).toBe('api-jobs')
    for (const shell of ['/sign-in', '/sign-up', '/forgot-password', '/reset-password']) {
      expect(classify(shell)?.cls, shell).toBe('auth')
    }
  })

  it('refuses every authenticated or personalised route', () => {
    for (const path of [
      '/api/profile/cv/versions',
      '/api/ai/process',
      '/saved',
      '/settings',
      '/profile',
      '/onboarding',
      '/admin/moderation',
      '/auth/callback',
      '/workspace',
      '/p/abc',
      '/nope-not-a-route',
    ]) {
      expect(classify(path), path).toBeNull()
    }
  })
})

describe('cache eligibility', () => {
  it('accepts an anonymous GET on a public route', () => {
    const plan = planRequest(req('/jobs'), BUILD)
    expect(plan).not.toBeNull()
    expect(plan!.cls).toBe('jobs')
    expect(plan!.key.startsWith(`edge/v1/${BUILD}/jobs/jobs`)).toBe(true)
  })

  it('caches the anonymous auth shells but never for a signed-in visitor', () => {
    const plan = planRequest(req('/sign-in'), BUILD)
    expect(plan?.cls).toBe('auth')
    expect(planRequest(req('/sign-in', { headers: { cookie: 'sb-ydjnobnddcevbwytdvyw-auth-token=abc' } }), BUILD)).toBeNull()
    expect(planRequest(req('/sign-up'), BUILD)?.cls).toBe('auth')
    // A signed-in visitor asking for sign-in must be answered live (redirect).
    expect(planRequest(req('/sign-up', { headers: { authorization: 'Bearer x' } }), BUILD)).toBeNull()
  })

  it('keeps the auth-shell cache key bounded by the next parameter', () => {
    expect(planRequest(req('/sign-in?next=/jobs'), BUILD)?.key).toContain('next=/jobs')
    // Junk, over-long and cross-origin values are not cached at all.
    expect(planRequest(req('/sign-in?next=' + 'a'.repeat(80)), BUILD)).toBeNull()
    expect(planRequest(req('/sign-in?next=https://evil.example'), BUILD)).toBeNull()
    expect(planRequest(req('/sign-in?utm_source=x'), BUILD)?.key).not.toContain('utm_source')
    // Markup in the value is never cached either.
    expect(planRequest(req('/sign-in?next=/"%3E%3Cscript%3E'), BUILD)).toBeNull()
  })

  it('refuses anything carrying a Supabase auth cookie', () => {
    for (const cookie of [
      'sb-ydjnobnddcevbwytdvyw-auth-token=abc',
      'other=1; sb-ydjnobnddcevbwytdvyw-auth-token.0=abc',
      'sb:token=abc',
      '__Host-sb-auth=xyz',
    ]) {
      expect(planRequest(req('/jobs', { headers: { cookie } }), BUILD), cookie).toBeNull()
    }
  })

  it('still accepts a request whose cookies are unrelated to auth (theme, consent)', () => {
    expect(planRequest(req('/jobs', { headers: { cookie: 'theme=dark; consent=1' } }), BUILD)).not.toBeNull()
  })

  it('refuses Authorization, non-GET and RSC fragment requests', () => {
    expect(planRequest(req('/jobs', { headers: { authorization: 'Bearer x' } }), BUILD)).toBeNull()
    expect(planRequest(req('/jobs', { method: 'POST' }), BUILD)).toBeNull()
    expect(planRequest(req('/jobs', { headers: { rsc: '1' } }), BUILD)).toBeNull()
    expect(planRequest(req('/jobs', { headers: { 'next-router-state-tree': '%5B%22%22%5D' } }), BUILD)).toBeNull()
    expect(planRequest(req('/jobs?_rsc=abc'), BUILD)).toBeNull()
  })

  it('never caches behind a session on a job page', () => {
    expect(planRequest(req('/role/x', { headers: { cookie: 'sb-ref-auth-token=t' } }), BUILD)).toBeNull()
  })
})

describe('cache keys', () => {
  it('is order-independent and drops tracking parameters', () => {
    const a = planRequest(req('/jobs?category=engineering&q=react'), BUILD)!
    const b = planRequest(req('/jobs?q=react&category=engineering&utm_source=x&fbclid=y'), BUILD)!
    expect(a.key).toBe(b.key)
  })

  it('separates genuinely different queries', () => {
    const a = planRequest(req('/jobs?q=react'), BUILD)!
    const b = planRequest(req('/jobs?q=python'), BUILD)!
    expect(a.key).not.toBe(b.key)
  })

  it('separates deployments so a new build never serves the old HTML', () => {
    expect(planRequest(req('/jobs'), 'build-1')!.key).not.toBe(planRequest(req('/jobs'), 'build-2')!.key)
  })

  it('refuses to cache unbounded query shapes', () => {
    const many = '/jobs?q=1&category=2&location=3&country=4&remote=5&eligibility=6&level=7'
    expect(planRequest(req(many), BUILD)).toBeNull()
    expect(planRequest(req(`/jobs?q=${'x'.repeat(80)}`), BUILD)).toBeNull()
  })

  it('ignores query strings on routes that take no parameters', () => {
    expect(canonicalQuery(new URL('https://x/companies?utm_source=a'), classify('/companies')!)).toBe('')
  })

  it('keys /api/jobs by its real filters', () => {
    expect(canonicalQuery(new URL('https://x/api/jobs?limit=20&q=go'), classify('/api/jobs')!)).toBe('limit=20&q=go')
  })
})

describe('freshness', () => {
  const plan = planRequest(req('/jobs'), BUILD)!
  const now = 1_000_000_000_000

  it('is fresh only within the window and on the current generation', () => {
    expect(isFresh(entry({ storedAt: now - 1000, generation: 5 }), plan, 5, now)).toBe(true)
    expect(isFresh(entry({ storedAt: now - plan.freshMs - 1, generation: 5 }), plan, 5, now)).toBe(false)
    expect(isFresh(entry({ storedAt: now - 1000, generation: 4 }), plan, 5, now)).toBe(false)
  })

  it('serves a stale entry while it refreshes, then stops', () => {
    expect(isServable(entry({ storedAt: now - plan.freshMs - 1 }), plan, now)).toBe(true)
    const tooOld = entry({ storedAt: now - plan.freshMs - plan.staleMs - 1 })
    expect(isServable(tooOld, plan, now)).toBe(false)
  })

  it('reports HIT vs STALE truthfully in the response header', () => {
    expect(toResponse(entry(), 'HIT').headers.get('x-nexa-cache')).toBe('hit')
    expect(toResponse(entry(), 'STALE').headers.get('x-nexa-cache')).toBe('stale')
    expect(toResponse(entry(), 'MISS').headers.get('x-nexa-cache')).toBe('miss')
  })

  it('keeps security headers but never replays per-connection or per-user ones', () => {
    const res = new Response('x', {
      headers: {
        'content-security-policy': "default-src 'self'",
        'set-cookie': 'sb-ref-auth-token=secret',
        'content-length': '99',
        'content-encoding': 'br',
        'cache-control': 'private, no-store',
      },
    })
    const replayed = replayableHeaders(res)
    expect(replayed['content-security-policy']).toBe("default-src 'self'")
    for (const gone of ['set-cookie', 'content-length', 'content-encoding', 'cache-control']) {
      expect(replayed[gone], gone).toBeUndefined()
    }
  })
})

describe('what may be stored', () => {
  it('refuses responses that set cookies, fail, or are not text', () => {
    const ok = new Response('x', { headers: { 'content-type': 'text/html' } })
    expect(isStorable(ok, 10)).toBe(true)
    expect(isStorable(new Response('x', { status: 503, headers: { 'content-type': 'text/html' } }), 10)).toBe(false)
    expect(isStorable(new Response('x', { headers: { 'content-type': 'text/html', 'set-cookie': 'a=b' } }), 10)).toBe(false)
    expect(isStorable(new Response('x', { headers: { 'content-type': 'image/png' } }), 10)).toBe(false)
    expect(isStorable(ok, 10 * 1024 * 1024)).toBe(false)
  })

  it('accepts the three content types the public pages actually emit', () => {
    for (const ct of ['text/html; charset=utf-8', 'application/json', 'application/xml', 'text/xml']) {
      expect(isStorableContentType(ct), ct).toBe(true)
    }
    for (const ct of ['image/avif', 'text/event-stream', '', null]) {
      expect(isStorableContentType(ct), String(ct)).toBe(false)
    }
  })
})

describe('memory cache', () => {
  it('is bounded and evicts the least recently used', () => {
    const m = new MemoryCache(3, 10_000)
    for (const k of ['a', 'b', 'c']) m.set(k, entry({ body: k }))
    m.get('a') // touch a
    m.set('d', entry({ body: 'd' }))
    expect(m.get('a')).toBeTruthy()
    expect(m.get('b')).toBeUndefined()
    expect(m.size).toBe(3)
  })

  it('refuses entries that could not fit without unbounded growth', () => {
    const m = new MemoryCache(10, 100)
    m.set('big', entry({ body: 'x'.repeat(101) }))
    expect(m.size).toBe(0)
  })
})

describe('single-flight', () => {
  beforeEach(() => resetSingleFlight())

  it('collapses concurrent work for one key into one execution', async () => {
    let runs = 0
    const work = async () => {
      runs++
      await new Promise((r) => setTimeout(r, 5))
      return 'done'
    }
    const results = await Promise.all([singleFlight('k', work), singleFlight('k', work), singleFlight('k', work)])
    expect(runs).toBe(1)
    expect(results).toEqual(['done', 'done', 'done'])
  })

  it('lets a later miss retry after the flight settles', async () => {
    let runs = 0
    await singleFlight('k', async () => { runs++ })
    await singleFlight('k', async () => { runs++ })
    expect(runs).toBe(2)
  })

  it('does not let a failing refresh poison the key', async () => {
    await expect(singleFlight('k', async () => { throw new Error('render failed') })).rejects.toThrow('render failed')
    await expect(singleFlight('k', async () => 'ok')).resolves.toBe('ok')
  })
})

describe('R2 store', () => {
  function fakeBucket(): R2BucketLike & { objects: Map<string, { body: string; customMetadata: Record<string, string> }> } {
    const objects = new Map<string, { body: string; customMetadata: Record<string, string> }>()
    return {
      objects,
      async get(key: string): Promise<R2ObjectLike | null> {
        const o = objects.get(key)
        return o ? { text: async () => o.body, customMetadata: o.customMetadata } : null
      },
      async put(key: string, value: string, options?: { customMetadata?: Record<string, string> }) {
        objects.set(key, { body: value, customMetadata: options?.customMetadata ?? {} })
      },
    }
  }

  beforeEach(() => resetGenerationMemo())

  it('round-trips an entry', async () => {
    const bucket = fakeBucket()
    const e = entry({ generation: 7 })
    await writeEntry(bucket, 'edge/v1/b/jobs/jobs', e)
    const back = await readEntry(bucket, 'edge/v1/b/jobs/jobs')
    expect(back).toEqual(e)
  })

  it('returns a miss (never throws) when the bucket is missing or broken', async () => {
    expect(await readEntry(undefined, 'k')).toBeNull()
    const broken: R2BucketLike = {
      async get() { throw new Error('R2 down') },
      async put() { throw new Error('R2 down') },
    }
    expect(await readEntry(broken, 'k')).toBeNull()
    await expect(writeEntry(broken, 'k', entry())).resolves.toBeUndefined()
    expect(await readGeneration(broken)).toBe(0)
  })

  it('bumps the generation monotonically and makes old entries stale-but-servable', async () => {
    const bucket = fakeBucket()
    const before = await readGeneration(bucket)
    const g1 = await bumpGeneration(bucket, 1_000_000)
    expect(g1).toBeGreaterThan(before)
    const g2 = await bumpGeneration(bucket, 1_000_001)
    expect(g2).toBeGreaterThan(g1)

    resetGenerationMemo()
    expect(await readGeneration(bucket)).toBe(g2)

    const plan = planRequest(req('/jobs'), BUILD)!
    const stored = entry({ generation: g1, storedAt: Date.now() })
    expect(isFresh(stored, plan, g2)).toBe(false) // will be refreshed…
    expect(isServable(stored, plan)).toBe(true)   // …but is still served, so no stampede
  })

  it('leaves the previous snapshot in place when nothing is published (failed refresh)', async () => {
    const bucket = fakeBucket()
    const g = await bumpGeneration(bucket, 5_000_000)
    const plan = planRequest(req('/jobs'), BUILD)!
    // A failed ingestion simply does not call bumpGeneration: the entry stays fresh.
    expect(isFresh(entry({ generation: g, storedAt: Date.now() }), plan, await readGeneration(bucket))).toBe(true)
  })
})

describe('rules sanity', () => {
  it('keeps stale windows bounded by a week so nothing is served forever', () => {
    for (const { rule } of RULES) {
      expect(rule.staleMs).toBeLessThanOrEqual(7 * 24 * 60 * 60 * 1000)
      expect(rule.freshMs).toBeLessThanOrEqual(rule.staleMs)
    }
  })
})
