import type { MetadataRoute } from 'next'
import { siteUrl } from '@/lib/site'
import { isIsolatedDeployment } from '@/lib/nexa-env'

export default function robots(): MetadataRoute.Robots {
  // Staging and preview Workers must never be indexed (Cloudflare replacement
  // for the old VERCEL_ENV==='preview' guard). See lib/nexa-env.ts.
  if(isIsolatedDeployment())return {rules:[{userAgent:'*',disallow:'/'}]}
  const base = siteUrl()
  return {
    rules: [
      {
        userAgent: '*',
        allow: '/',
        // Personal/auth surfaces and API endpoints are not crawl targets.
        disallow: ['/admin/', '/settings', '/workspace', '/saved', '/p/', '/profile', '/onboarding', '/api/', '/auth/'],
      },
    ],
    // [PHASE-3] Crawlers enter through the sitemap index (/sitemaps.xml),
    // which references the core sitemap and all job chunks.
    sitemap: [`${base}/sitemaps.xml`],
    host: base,
  }
}
