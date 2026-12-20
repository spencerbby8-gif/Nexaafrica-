import { NextResponse } from 'next/server'
import { sitemapDiagnostics } from '@/app/sitemaps/shared'
import { COUNTRIES } from '@/lib/countries'
import { GUIDES } from '@/lib/guides'
import { INTENTS } from '@/lib/intents'
import { siteUrl } from '@/lib/site'

// Share the sitemap cache window. Inventory errors must not look like zero jobs.
export const revalidate = 300

export async function GET() {
  let inventory: Awaited<ReturnType<typeof sitemapDiagnostics>>
  try {
    inventory = await sitemapDiagnostics()
  } catch {
    return NextResponse.json({ error: 'Sitemap inventory unavailable' }, {
      status: 503, headers: { 'Cache-Control': 'no-store' },
    })
  }
  const base = siteUrl()
  const now = new Date().toISOString()
  return NextResponse.json(
    {
      generatedAt: now,
      siteUrl: base,
      sitemap: `${base}/sitemaps.xml`,
      robots: `${base}/robots.txt`,
      verification: {
        google: Boolean(process.env.GOOGLE_SITE_VERIFICATION),
        bing: Boolean(process.env.BING_SITE_VERIFICATION),
        yandex: Boolean(process.env.YANDEX_VERIFICATION),
      },
      scope: 'sitemap-eligible URLs; not Google index coverage',
      counts: {
        roles: inventory.count,
        rolesIndexable: inventory.count,
        rolesOpenToAfrica: inventory.count,
        companies: inventory.companies,
        countries: COUNTRIES.length,
        guides: GUIDES.length,
        intents: INTENTS.length,
      },
      freshness: inventory.freshness,
      sample: {
        // First few canonical URLs of each kind — useful for visually
        // confirming the sitemap is producing the URLs you expect.
        intents: INTENTS.slice(0, 3).map((i) => `${base}/remote-jobs/search/${i.slug}`),
        countries: COUNTRIES.slice(0, 3).map((c) => `${base}/remote-jobs/${c.slug}`),
        roles: inventory.samples,
      },
    },
    { headers: { 'Cache-Control': 'public, max-age=0, s-maxage=300, must-revalidate' } },
  )
}
