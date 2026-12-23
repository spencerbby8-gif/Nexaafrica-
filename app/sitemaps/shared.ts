import { createServiceClient } from '@/lib/supabase/service'
import { publication, olderPublication } from '@/lib/jobs/dates'
import { sourceRecord } from '@/lib/jobs/source-record'
import { indexable, contentDate } from '@/lib/jobs/indexing'
import { JOB_COLUMNS } from '@/lib/jobs/columns'
import type { Job } from '@/lib/types'
import type { MetadataRoute } from 'next'
import { companyToSlug } from '@/lib/companies'
import { COUNTRIES } from '@/lib/countries'
import { GUIDES } from '@/lib/guides'
import { INTENTS } from '@/lib/intents'
import { AI_DISQUALIFICATION_PREDICATE, isPublicJob } from '@/lib/jobs/public-policy'
import { JOBS_PER_SITEMAP_CHUNK } from '@/lib/sitemapPolicy'
import { siteUrl } from '@/lib/site'

/**
 * [PHASE-3] Shared machinery for the /sitemaps surface (route handlers).
 * Route handlers are the documented Next pattern for server-side sitemap
 * indexes (they give explicit revalidation/cache semantics), and they avoid
 * the reserved `sitemap.xml` metadata-file convention entirely.
 */

export const SITEMAP_REVALIDATE_SECONDS = 300

export function sitemapResponse(xml: string): Response {
  return new Response(xml, {
    headers: {
      'Content-Type': 'application/xml; charset=utf-8',
      // Material eligibility changes must reach crawlers within the
      // revalidation window — never gated on a deployment.
      'Cache-Control': `public, s-maxage=${SITEMAP_REVALIDATE_SECONDS}, max-age=0, must-revalidate`,
    },
  })
}

function xmlEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** Serialize MetadataRoute.Sitemap entries into a <urlset> document. */
export function urlsetXml(entries: MetadataRoute.Sitemap): string {
  const body = entries
    .map((e) => {
      const lastmod = e.lastModified
        ? `    <lastmod>${new Date(e.lastModified).toISOString()}</lastmod>\n`
        : ''
      const freq = e.changeFrequency ? `    <changefreq>${xmlEscape(String(e.changeFrequency))}</changefreq>\n` : ''
      const prio = typeof e.priority === 'number' ? `    <priority>${e.priority}</priority>\n` : ''
      return `  <url>\n    <loc>${xmlEscape(e.url)}</loc>\n${lastmod}${freq}${prio}  </url>`
    })
    .join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}\n</urlset>\n`
}

// Scan in bounded identifier windows. The same post-veto rows determine both
// chunk count and chunk membership. Do not cache an empty inventory on errors.
async function catalogue() {
  const db = createServiceClient()
  const now = Date.now()
  const cutoff = new Date(now - 7*86400000).toISOString()
  const urls = new Map<string, {slug:string; verified:boolean; company:string; category:string; location:string; published:string|null; expires:string|null; modified?:Date}>()
  let cursor = ''
  for (;;) {
    let query = db.from('jobs').select(JOB_COLUMNS).eq('is_active',true).eq('is_remote',true)
      .eq('is_open_to_africa',true).is('duplicate_of',null).gte('last_seen_at',cutoff).order('id').limit(100)
    if (cursor) query = query.gt('id',cursor)
    const {data,error} = await query
    if (error || !data) throw new Error('Job sitemap inventory unavailable')
    if (!data.length) break
    const rows = data as unknown as Job[]
    const ids = rows.map(j=>j.id)
    const [ai,queue,evidence] = await Promise.all([
      db.from('job_ai_intelligence').select('job_id').in('job_id',ids).or(AI_DISQUALIFICATION_PREDICATE),
      db.from('ai_processing_queue').select('job_id,status,error').in('job_id',ids),
      db.from('job_ai_intelligence').select('job_id,model_version,quality_score,overall_confidence,africa_eligibility,africa_confidence,africa_evidence').in('job_id',ids),
    ])
    if (ai.error || queue.error || evidence.error) throw new Error('Sitemap admission check unavailable')
    const byJob = new Map(evidence.data.map(row=>[row.job_id,row]))
    const veto = new Set(ai.data.map(r=>r.job_id))
    for (const r of queue.data) if (r.status === 'rejected' || /^Rejected:/i.test(r.error || '')) veto.add(r.job_id)
    for (const row of rows) {
      const j = sourceRecord(row)
      if (veto.has(j.id) || !isPublicJob(j,false,now) || !indexable(j,now)) continue
      urls.set(j.slug,{slug:j.slug,verified:isPublicJob({...j,aiIntelligence:byJob.get(j.id)},true,now),company:j.company,category:j.category,location:j.location || '',published:publication(j,now),expires:j.expires_at ?? null,modified:contentDate(j,now)})
    }
    cursor = rows[rows.length-1].id
    if (rows.length < 100) break
  }
  return Array.from(urls.values())
}
// Use the same deduplicated, post-veto inventory as the job and core sitemaps.
// These are eligible URLs, not a measurement of Google's index.
export async function sitemapDiagnostics() {
  const rows = await catalogue()
  const now = Date.now()
  const recent = (days: number) => rows.filter(r => r.published && Date.parse(r.published) >= now - days * 86400000).length
  return {
    count: rows.length,
    verified: rows.filter(row=>row.verified).length,
    countries: listedCountries(rows),
    companies: new Set(rows.map(r => companyToSlug(r.company)).filter(Boolean)).size,
    samples: rows.slice(0, 3).map(r => siteUrl(`/role/${r.slug}`)),
    freshness: {
      rolesLast7d: recent(7),
      rolesLast30d: recent(30),
      rolesPublicationUnknown: rows.filter(r => !r.published).length,
      rolesExpired: rows.filter(r => r.expires && Date.parse(r.expires) <= now).length,
      rolesOlderThan90d: rows.filter(r => olderPublication(r.published, now)).length,
    },
  }
}
export async function countIndexableJobs() { return (await catalogue()).length }
export async function jobChunkEntries(index: number): Promise<MetadataRoute.Sitemap | null> {
  const rows = await catalogue()
  const start = index * JOBS_PER_SITEMAP_CHUNK
  if (index > 0 && start >= rows.length) return null
  return rows.slice(start,start+JOBS_PER_SITEMAP_CHUNK).map(row=>({
    url:siteUrl(`/role/${row.slug}`), lastModified:row.modified,
  }))
}

const named = (location:string,name:string) => location.split(',').some(part => part.trim() === name)
function listedCountries(rows:{location:string}[]) {
  return COUNTRIES.filter(c=>rows.some(r=>c.slug==='worldwide'||named(r.location,c.name)))
}
export async function coreEntries(): Promise<MetadataRoute.Sitemap> {
  const base = siteUrl()
  const now = new Date()
  const rows = await catalogue()
  const companies = Array.from(new Set(rows.map(r=>companyToSlug(r.company)).filter(Boolean)))
  const categories = Array.from(new Set(rows.map(r=>r.category).filter(Boolean)))
  const safeDate = (value: string | null | undefined, fallback: Date): Date => {
    if (!value) return fallback
    const d = new Date(value)
    return Number.isNaN(d.getTime()) ? fallback : d
  }

  const staticUrls: MetadataRoute.Sitemap = [
    { url: `${base}/`, changeFrequency: 'daily', priority: 1 },
    { url: `${base}/jobs`, changeFrequency: 'hourly', priority: 0.9 },
    { url: `${base}/companies`, changeFrequency: 'daily', priority: 0.7 },
    { url: `${base}/guides`, changeFrequency: 'weekly', priority: 0.7 },
    { url: `${base}/about`, changeFrequency: 'monthly', priority: 0.6 },
    { url: `${base}/how-it-works`, changeFrequency: 'monthly', priority: 0.6 },
    { url: `${base}/trust-and-safety`, changeFrequency: 'monthly', priority: 0.6 },
    { url: `${base}/contact`, changeFrequency: 'monthly', priority: 0.5 },
    { url: `${base}/privacy`, changeFrequency: 'yearly', priority: 0.3 },
    { url: `${base}/terms`, changeFrequency: 'yearly', priority: 0.3 },
  ]

  const intentUrls: MetadataRoute.Sitemap = INTENTS.map((i) => ({
    url: `${base}/remote-jobs/search/${i.slug}`,
    lastModified: safeDate(i.updatedAt, now),
    changeFrequency: 'daily',
    priority: i.slug === 'open-to-africa' ? 0.9 : 0.75,
  }))

  const countryUrls: MetadataRoute.Sitemap = []
  const categoryCountryUrls: MetadataRoute.Sitemap = []
  for (const c of listedCountries(rows)) {
    countryUrls.push({url:`${base}/remote-jobs/${c.slug}`})
    for (const cat of categories) {
      if (rows.some(r=>r.category === cat && (c.slug === 'worldwide' || named(r.location,c.name)))) {
        categoryCountryUrls.push({url:`${base}/jobs/${cat}/${c.slug}`})
      }
    }
  }
  const companyUrls = companies.map(slug=>({url:`${base}/companies/${slug}`}))
  const guideUrls: MetadataRoute.Sitemap = GUIDES.map((g) => ({
    url: `${base}/guides/${g.slug}`,
    lastModified: safeDate(g.updatedAt ?? g.publishedAt, now),
    changeFrequency: 'monthly',
    priority: 0.7,
  }))

  return [...staticUrls, ...intentUrls, ...countryUrls, ...categoryCountryUrls, ...companyUrls, ...guideUrls]
}
