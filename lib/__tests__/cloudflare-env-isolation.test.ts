import { describe, it, expect, afterEach } from 'vitest'
import {
  SUPABASE_STAGING_REF,
  SUPABASE_PRODUCTION_REF,
  getDeploymentEnv,
  isIsolatedDeployment,
  supabaseRefFromUrl,
  jwtRefClaim,
  configuredSupabaseRef,
  assertEnvironmentIsolation,
} from '@/lib/nexa-env'

/**
 * Strict environment isolation for the Cloudflare Workers deployment.
 *
 * The web app runs as two isolated Workers:
 *   nexa-web-staging    → Supabase kvqldixbjdtrdfsxbdgz
 *   nexa-web-production → Supabase ydjnobnddcevbwytdvyw
 *
 * A staging/preview deployment MUST fail closed if it is handed production
 * credentials or a URL that points at the production database.
 */

const ORIGINAL = { ...process.env }

afterEach(() => {
  for (const k of Object.keys(process.env)) {
    if (!(k in ORIGINAL)) delete process.env[k]
  }
  Object.assign(process.env, ORIGINAL)
})

const setEnv = (patch: Record<string, string | undefined>) => {
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
}

// Legacy JWTs shaped like Supabase's, with only the claims we inspect.
const jwt = (payload: Record<string, unknown>) =>
  ['hdr', Buffer.from(JSON.stringify(payload)).toString('base64url'), 'sig'].join('.')

const stagingAnon = jwt({ ref: SUPABASE_STAGING_REF, role: 'anon' })
const stagingService = jwt({ ref: SUPABASE_STAGING_REF, role: 'service_role' })
const prodAnon = jwt({ ref: SUPABASE_PRODUCTION_REF, role: 'anon' })
const prodService = jwt({ ref: SUPABASE_PRODUCTION_REF, role: 'service_role' })

describe('deployment environment resolution', () => {
  it('reads NEXA_DEPLOYMENT_ENV first', () => {
    setEnv({ NEXA_DEPLOYMENT_ENV: 'staging', VERCEL_ENV: 'production' })
    expect(getDeploymentEnv()).toBe('staging')
    expect(isIsolatedDeployment()).toBe(true)
  })

  it('falls back to VERCEL_ENV only as a legacy alias', () => {
    setEnv({ NEXA_DEPLOYMENT_ENV: undefined, VERCEL_ENV: 'production' })
    expect(getDeploymentEnv()).toBe('production')
    expect(isIsolatedDeployment()).toBe(false)
  })

  it('infers the environment from the Supabase URL project ref', () => {
    setEnv({ NEXA_DEPLOYMENT_ENV: undefined, VERCEL_ENV: undefined, NEXT_PUBLIC_SUPABASE_URL: `https://${SUPABASE_STAGING_REF}.supabase.co` })
    expect(getDeploymentEnv()).toBe('staging')
    setEnv({ NEXT_PUBLIC_SUPABASE_URL: `https://${SUPABASE_PRODUCTION_REF}.supabase.co` })
    expect(getDeploymentEnv()).toBe('production')
  })

  it('defaults to development locally', () => {
    setEnv({ NEXA_DEPLOYMENT_ENV: undefined, VERCEL_ENV: undefined, NEXT_PUBLIC_SUPABASE_URL: undefined, SUPABASE_URL: undefined })
    expect(getDeploymentEnv()).toBe('development')
    expect(isIsolatedDeployment()).toBe(false)
  })
})

describe('supabase URL/ref parsing', () => {
  it('extracts project refs from api and db hosts', () => {
    expect(supabaseRefFromUrl(`https://${SUPABASE_STAGING_REF}.supabase.co`)).toBe(SUPABASE_STAGING_REF)
    expect(supabaseRefFromUrl(`https://db.${SUPABASE_PRODUCTION_REF}.supabase.co`)).toBe(SUPABASE_PRODUCTION_REF)
    expect(supabaseRefFromUrl('https://example.com')).toBeNull()
    expect(supabaseRefFromUrl(undefined)).toBeNull()
  })

  it('reads JWT ref/role claims and ignores opaque keys', () => {
    expect(jwtRefClaim(stagingService)).toEqual({ ref: SUPABASE_STAGING_REF, role: 'service_role' })
    expect(jwtRefClaim('sb_secret_abc123')).toBeNull()
    expect(jwtRefClaim('sb_publishable_xyz')).toBeNull()
    expect(jwtRefClaim('')).toBeNull()
  })
})

describe('fail-closed credential isolation', () => {
  it('accepts a correctly wired staging deployment', () => {
    setEnv({
      NEXA_DEPLOYMENT_ENV: 'staging',
      NEXT_PUBLIC_SUPABASE_URL: `https://${SUPABASE_STAGING_REF}.supabase.co`,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: stagingAnon,
      SUPABASE_ANON_KEY: stagingAnon,
      SUPABASE_SERVICE_ROLE_KEY: stagingService,
    })
    expect(() => assertEnvironmentIsolation()).not.toThrow()
  })

  it('REFUSES a staging deployment pointed at the production project', () => {
    setEnv({
      NEXA_DEPLOYMENT_ENV: 'staging',
      NEXT_PUBLIC_SUPABASE_URL: `https://${SUPABASE_PRODUCTION_REF}.supabase.co`,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: prodAnon,
    })
    expect(() => assertEnvironmentIsolation()).toThrow(/PRODUCTION Supabase project/)
  })

  it('REFUSES a preview deployment pointed at the production project', () => {
    setEnv({
      NEXA_DEPLOYMENT_ENV: 'preview',
      NEXT_PUBLIC_SUPABASE_URL: `https://${SUPABASE_PRODUCTION_REF}.supabase.co`,
    })
    expect(() => assertEnvironmentIsolation()).toThrow(/PRODUCTION Supabase project/)
  })

  it('REFUSES a staging URL with production service credentials', () => {
    setEnv({
      NEXA_DEPLOYMENT_ENV: 'staging',
      NEXT_PUBLIC_SUPABASE_URL: `https://${SUPABASE_STAGING_REF}.supabase.co`,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: stagingAnon,
      SUPABASE_SERVICE_ROLE_KEY: prodService,
    })
    expect(() => assertEnvironmentIsolation()).toThrow(/does not match configured Supabase project/)
  })

  it('REFUSES a staging URL with a foreign project key', () => {
    setEnv({
      NEXA_DEPLOYMENT_ENV: 'staging',
      NEXT_PUBLIC_SUPABASE_URL: `https://${SUPABASE_STAGING_REF}.supabase.co`,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: jwt({ ref: 'aaaaaaaaaaaaaaaaaaaa', role: 'anon' }),
    })
    expect(() => assertEnvironmentIsolation()).toThrow(/does not match configured Supabase project/)
  })

  it('REFUSES a staging deployment with no Supabase URL at all', () => {
    setEnv({ NEXA_DEPLOYMENT_ENV: 'staging', NEXT_PUBLIC_SUPABASE_URL: undefined, SUPABASE_URL: undefined })
    expect(() => assertEnvironmentIsolation()).toThrow(/no Supabase project URL/)
  })

  it('REFUSES a staging deployment pointing at some other project', () => {
    setEnv({
      NEXA_DEPLOYMENT_ENV: 'staging',
      NEXT_PUBLIC_SUPABASE_URL: 'https://aaaaaaaaaaaaaaaaaaaa.supabase.co',
    })
    expect(() => assertEnvironmentIsolation()).toThrow(/must use the staging Supabase project/)
  })

  it('REFUSES a production deployment pointed at staging', () => {
    setEnv({
      NEXA_DEPLOYMENT_ENV: 'production',
      NEXT_PUBLIC_SUPABASE_URL: `https://${SUPABASE_STAGING_REF}.supabase.co`,
    })
    expect(() => assertEnvironmentIsolation()).toThrow(/production deployment is pointed at non-production/)
  })

  it('accepts a production deployment with production credentials', () => {
    setEnv({
      NEXA_DEPLOYMENT_ENV: 'production',
      NEXT_PUBLIC_SUPABASE_URL: `https://${SUPABASE_PRODUCTION_REF}.supabase.co`,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: prodAnon,
      SUPABASE_ANON_KEY: prodAnon,
      SUPABASE_SERVICE_ROLE_KEY: prodService,
    })
    expect(() => assertEnvironmentIsolation()).not.toThrow()
  })

  it('configuredSupabaseRef sees SUPABASE_URL when NEXT_PUBLIC is absent', () => {
    setEnv({ NEXT_PUBLIC_SUPABASE_URL: undefined, SUPABASE_URL: `https://${SUPABASE_STAGING_REF}.supabase.co` })
    expect(configuredSupabaseRef()).toBe(SUPABASE_STAGING_REF)
  })
})

describe('Cloudflare config declares the right per-environment values', () => {
  it('cloudflare.config.ts targets the staging project with workers.dev in staging mode and production project otherwise', async () => {
    // The config is a function of the cf CLI mode; evaluate it in both modes.
    // NOTE: computed specifier on purpose — a literal import would pull
    // cf/config's recursive `UnwrapConfig` generics into `tsc`, which stalls
    // the root typecheck. Runtime behaviour (vitest) is identical.
    const configSpecifier = ['..', '..', 'cloudflare.config'].join('/')
    const mod = (await import(/* @vite-ignore */ configSpecifier)) as { default: unknown }
    const resolve = mod.default as unknown as (ctx: { mode: string | undefined; isPreview: boolean }) => Promise<{ worker: { name: string; workersDev?: boolean; env: Record<string, unknown> } }>
    const stagingCfg = await resolve({ mode: 'staging', isPreview: false })
    expect(stagingCfg.worker.name).toBe('nexa-web-staging')
    expect(stagingCfg.worker.workersDev).toBe(true)

    // dev/test/undefined → staging Worker (never production)
    const devCfg = await resolve({ mode: 'development', isPreview: false })
    expect(devCfg.worker.name).toBe('nexa-web-staging')
    expect(devCfg.worker.workersDev).toBe(true)

    // explicit production mode → production Worker, and never the staging one
    const prodCfg = await resolve({ mode: 'production', isPreview: false })
    expect(prodCfg.worker.name).toBe('nexa-web-production')
    expect(prodCfg.worker.name).not.toBe(stagingCfg.worker.name)
    // NEXA_DEPLOYMENT_ENV=production during a *build* also selects production
    // (the deploy workflow relies on this) — and nothing else does.
    process.env.NEXA_DEPLOYMENT_ENV = 'production'
    try {
      const inferred = await resolve({ mode: undefined, isPreview: false })
      expect(inferred.worker.name).toBe('nexa-web-production')
    } finally {
      delete process.env.NEXA_DEPLOYMENT_ENV
    }
  })

  it('staging config declares the admin allowlist as a secret and never inlines the operator email', async () => {
    const configSpecifier = ['..', '..', 'cloudflare.config'].join('/')
    const mod = (await import(/* @vite-ignore */ configSpecifier)) as { default: unknown }
    const resolve = mod.default as unknown as (ctx: { mode: string | undefined; isPreview: boolean }) => Promise<{ worker: { env: Record<string, unknown> } }>
    const cfg = await resolve({ mode: 'staging', isPreview: false })
    // ADMIN_EMAILS is bound (a secret, not a plain-text var) …
    expect(Object.prototype.hasOwnProperty.call(cfg.worker.env, 'ADMIN_EMAILS')).toBe(true)
    // … and its value is not committed to source: the binding stays a secret
    // reference, so the serialised config must not contain an email address.
    const serialised = JSON.stringify(cfg.worker.env)
    expect(serialised).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/)
    // CLOUDFLARE_ACCOUNT_ID is public config and must resolve to the real id.
    expect(serialised).toContain('8e44f6301bfbbddd4070922ded95239b')
  })

  it('production config points at the production Supabase project and pairs its origin with real hosting', async () => {
    const configSpecifier = ['..', '..', 'cloudflare.config'].join('/')
    const mod = (await import(/* @vite-ignore */ configSpecifier)) as { default: unknown }
    type Resolved = { worker: { environ?: string; env: Record<string, unknown>; domains?: string[]; workersDev?: boolean } }
    const resolve = mod.default as unknown as (ctx: { mode: string | undefined; isPreview: boolean }) => Promise<Resolved>

    const prod = await resolve({ mode: 'production', isPreview: false })

    // The production Worker must never be wired to the staging database.
    for (const key of ['NEXT_PUBLIC_SUPABASE_URL', 'SUPABASE_URL']) {
      const value = JSON.stringify(prod.worker.env[key])
      expect(value).toContain(SUPABASE_PRODUCTION_REF)
      expect(value).not.toContain(SUPABASE_STAGING_REF)
    }

    // Origin must be a hostname this Worker can actually serve, and the
    // hosting declarations must agree with it. Two consistent states exist:
    //
    //   prepared (phase 1, no DNS yet)  apex origin  ⇒ domains attached, workersDev off
    //   ...but the apex cannot be attached while the zone is not in the account,
    //   so the live state is:
    //   serving  (phase 1, verified)    workers.dev origin ⇒ no custom domains, workersDev on
    //
    // A half-cutover (apex origin with no domain attached, or a workers.dev
    // origin with the apex still declared) fails here.
    const origin = (JSON.stringify(prod.worker.env.NEXT_PUBLIC_SITE_URL))
    const isApex = origin.includes('https://nexajobsafrica.com')
    const isWorkersDev = origin.includes('nexa-web-production')&&origin.includes('workers.dev')
    expect(isApex || isWorkersDev).toBe(true)
    expect(JSON.stringify(prod.worker.env.NEXA_SITE_ORIGIN)).toBe(
      JSON.stringify(prod.worker.env.NEXT_PUBLIC_SITE_URL),
    )
    if (isApex) {
      expect(prod.worker.domains).toEqual(['nexajobsafrica.com', 'www.nexajobsafrica.com'])
      expect(prod.worker.workersDev).toBe(false)
    } else {
      expect(prod.worker.domains).toBeUndefined()
      expect(prod.worker.workersDev).toBe(true)
    }

    const staging = await resolve({ mode: 'staging', isPreview: false })
    // Staging stays on its workers.dev origin and declares no custom domains.
    expect(JSON.stringify(staging.worker.env.NEXT_PUBLIC_SITE_URL)).toContain('workers.dev')
    expect(staging.worker.domains).toBeUndefined()
  })
})
