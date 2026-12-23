/**
 * Centralised, DETERMINISTIC site URL resolver.
 *
 * SEO correctness (canonical tags, sitemap <loc>, robots Host/Sitemap lines)
 * requires that every generated absolute URL uses ONE fixed host — the exact
 * host of the verified Google Search Console property. If the host varies by
 * which Vercel alias served the request, Google rejects the sitemap with
 * "Sitemap could not be read" (cross-host URLs) or "Couldn't fetch".
 *
 * Resolution order:
 *  1. NEXT_PUBLIC_SITE_URL  — explicit override. Set this (and nothing else
 *     needs to change in code) when migrating to a custom domain such as
 *     https://nexa.africa.
 *  2. CANONICAL_SITE_URL    — the hard-pinned production host. This is the
 *     verified Search Console property and the only host we advertise to
 *     crawlers.
 *
 * We intentionally DO NOT fall back to VERCEL_PROJECT_PRODUCTION_URL or
 * VERCEL_URL: those resolve to whichever alias served the request, which is
 * exactly what made the sitemap host non-deterministic. Preview deployments
 * therefore canonicalise to production, which is the desired SEO behaviour.
 *
 * Always returns a string with protocol and no trailing slash.
 */
export const CANONICAL_SITE_URL = 'https://v0-nexaafrica.vercel.app'

// Cloudflare Workers deployment origins. `cloudflare.config.ts` sets
// NEXT_PUBLIC_SITE_URL to the staging workers.dev origin for the staging
// Worker and to the intended production origin (https://nexajobsafrica.com)
// for the production Worker. CANONICAL_SITE_URL stays the historical Vercel
// host only as the last-resort fallback when no origin env var is present
// (e.g. an old Vercel deployment); every Cloudflare Worker supplies
// NEXT_PUBLIC_SITE_URL. These constants exist so the isolation is testable.
export const STAGING_SITE_URL = 'https://nexa-web-staging.coldtruthstechnologies.workers.dev'
export const PRODUCTION_SITE_URL = 'https://nexajobsafrica.com'

function resolveBase(): string {
  const raw = process.env.NEXT_PUBLIC_SITE_URL || process.env.NEXA_SITE_ORIGIN || CANONICAL_SITE_URL
  // Guard against a misconfigured env var (missing protocol / trailing slash).
  const withProtocol = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`
  return withProtocol.replace(/\/+$/, '')
}

export function siteUrl(path: string = ''): string {
  const base = resolveBase()
  if (!path) return base
  const suffix = path.startsWith('/') ? path : `/${path}`
  return `${base}${suffix}`
}

/**
 * Returns the bare hostname (no protocol) suitable for share-card
 * footers, OG image branding, and the robots.txt Host directive.
 */
export function siteHost(): string {
  try {
    return new URL(siteUrl()).host
  } catch {
    return new URL(CANONICAL_SITE_URL).host
  }
}
