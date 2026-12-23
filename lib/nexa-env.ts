/**
 * Cloudflare-native deployment environment resolution for NEXA.
 *
 * Replaces the Vercel-only `VERCEL_ENV` checks that previously gated preview
 * behaviour (`app/robots.ts`, `next.config.mjs`, `lib/research/truth-query.ts`).
 *
 * The web app is deployed as two isolated Cloudflare Workers:
 *
 *   nexa-web-staging     → Supabase project kvqldixbjdtrdfsxbdgz  (staging)
 *   nexa-web-production  → Supabase project ydjnobnddcevbwytdvyw  (production)
 *
 * `NEXA_DEPLOYMENT_ENV` is set as a plain Worker var in `cloudflare.config.ts`
 * for each Worker, so the value is a property of the deployment target and not
 * something a request can influence. When it is absent (local `next dev`,
 * vitest, one-off scripts) the environment is `development` unless the Supabase
 * URL itself names a known project.
 *
 * Fail-closed rule: any deployment that declares itself `staging` or `preview`
 * and is handed the production Supabase project (or a service key whose JWT
 * `ref` claim does not match the URL) throws at startup of the code path that
 * asks, so a mis-wired Worker cannot silently serve staging traffic against
 * production data.
 */

export type NexaDeploymentEnv = 'production' | 'staging' | 'preview' | 'development'

/** Supabase project refs for the two NEXA environments. */
export const SUPABASE_STAGING_REF = 'kvqldixbjdtrdfsxbdgz'
export const SUPABASE_PRODUCTION_REF = 'ydjnobnddcevbwytdvyw'

const KNOWN_REFS: Record<string, NexaDeploymentEnv> = {
  [SUPABASE_STAGING_REF]: 'staging',
  [SUPABASE_PRODUCTION_REF]: 'production',
}

/** Extract the project ref from `https://<ref>.supabase.co` (or `db.<ref>...`). */
export function supabaseRefFromUrl(url: string | undefined | null): string | null {
  if (!url) return null
  try {
    const host = new URL(url).hostname
    const m = /^(?:db\.)?([a-z0-9]{20})\.supabase\.(?:co|com|in|net)$/i.exec(host)
    return m ? m[1].toLowerCase() : null
  } catch {
    return null
  }
}

/**
 * Resolve the deployment environment for this process.
 *
 * Priority:
 *   1. `NEXA_DEPLOYMENT_ENV` (set per Worker in cloudflare.config.ts)
 *   2. Legacy `VERCEL_ENV` (kept only so old builds/tests keep working)
 *   3. Inference from the Supabase URL (staging/production refs)
 *   4. `development`
 */
export function getDeploymentEnv(): NexaDeploymentEnv {
  const explicit = (process.env.NEXA_DEPLOYMENT_ENV || '').trim().toLowerCase()
  if (explicit === 'production' || explicit === 'staging' || explicit === 'preview' || explicit === 'development') {
    return explicit
  }
  const legacy = (process.env.VERCEL_ENV || '').trim().toLowerCase()
  if (legacy === 'production' || legacy === 'preview' || legacy === 'development') {
    // Vercel "preview" is what this codebase historically treated as
    // non-production/isolated. Map it to our own `preview` bucket.
    return legacy
  }
  const ref = supabaseRefFromUrl(process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL)
  if (ref && KNOWN_REFS[ref]) return KNOWN_REFS[ref]
  return 'development'
}

/** True for staging and preview deployments — the "must never touch production data" bucket. */
export function isIsolatedDeployment(): boolean {
  const env = getDeploymentEnv()
  return env === 'staging' || env === 'preview'
}

/**
 * Read the `ref` claim out of a Supabase legacy JWT key (anon / service_role)
 * without verifying it. Returns null for opaque keys (`sb_secret_…`,
 * `sb_publishable_…`) and for malformed input.
 */
export function jwtRefClaim(key: string | undefined | null): { ref: string; role: string } | null {
  if (!key) return null
  const parts = key.split('.')
  if (parts.length !== 3) return null
  try {
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString())
    if (typeof claims?.ref === 'string' && typeof claims?.role === 'string') {
      return { ref: claims.ref.toLowerCase(), role: claims.role }
    }
  } catch {
    /* opaque or malformed — not a JWT */
  }
  return null
}

/** The Supabase project ref the current process is configured to talk to. */
export function configuredSupabaseRef(env: Record<string, string | undefined> = process.env): string | null {
  return supabaseRefFromUrl(env.NEXT_PUBLIC_SUPABASE_URL || env.SUPABASE_URL)
}

/**
 * Credential isolation check. Throws a descriptive Error when the configured
 * Supabase project conflicts with the declared deployment environment.
 *
 * Staging/preview MUST point at the staging project and MUST NOT carry a key
 * whose JWT `ref` names another project. Production MUST NOT point at the
 * staging project.
 */
export function assertEnvironmentIsolation(env: Record<string, string | undefined> = process.env): NexaDeploymentEnv {
  const deployment = getDeploymentEnvFor(env)
  const ref = configuredSupabaseRef(env)

  if (deployment === 'staging' || deployment === 'preview') {
    if (!ref) {
      throw new Error(`${deployment} deployment has no Supabase project URL configured`)
    }
    if (ref === SUPABASE_PRODUCTION_REF) {
      throw new Error(`${deployment} deployment is pointed at the PRODUCTION Supabase project (${ref}); refusing to start`)
    }
    if (ref !== SUPABASE_STAGING_REF) {
      throw new Error(`${deployment} deployment must use the staging Supabase project (${SUPABASE_STAGING_REF}), got ${ref}`)
    }
  }

  if (deployment === 'production' && ref && ref !== SUPABASE_PRODUCTION_REF) {
    throw new Error(`production deployment is pointed at non-production Supabase project (${ref})`)
  }

  // Any legacy JWT key that is present must agree with the URL's ref.
  for (const key of ['NEXT_PUBLIC_SUPABASE_ANON_KEY', 'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY']) {
    const claims = jwtRefClaim(env[key])
    if (claims && ref && claims.ref !== ref) {
      throw new Error(`${key} JWT ref (${claims.ref}) does not match configured Supabase project (${ref})`)
    }
  }

  return deployment
}

function getDeploymentEnvFor(env: Record<string, string | undefined>): NexaDeploymentEnv {
  const saved = process.env
  try {
    // Allow pure-function testing with an injected env bag.
    if (env !== saved) {
      process.env = env as NodeJS.ProcessEnv
    }
    return getDeploymentEnv()
  } finally {
    process.env = saved
  }
}
