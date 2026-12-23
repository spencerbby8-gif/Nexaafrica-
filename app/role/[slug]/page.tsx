import { indexable, jobPosting } from '@/lib/jobs/indexing'
import {CompanyResearchPanel} from '@/components/company-research-panel'
import {getCompanyInvestigation} from '@/lib/research/queries'
import { cache } from 'react'
import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import { SiteShell } from '@/components/site-shell'
import { JobDetailLayout } from '@/components/job-detail-layout'
import { getJobBySlug, getJobBySlugWithAI, getRelatedJobsWithAI, getRelatedJobs, getCompanyIntel, getSourceIntel } from '@/lib/queries'
import { CompanyIntelPanel } from '@/components/company-intel-panel'
import { isJobSaved } from '@/lib/saved-jobs'
import { createClient } from '@/lib/supabase/server'
import { createServiceClient } from '@/lib/supabase/service'
import { ogImage } from '@/lib/og'
import { siteUrl } from '@/lib/site'
import { cleanDescription, generateExcerpt } from '@/lib/cleanDescription'

// Per-user apply state needs request cookies, so this route renders dynamically.
// Job data is short-lived enough that this is fine for SEO; metadata stays cacheable.
export const dynamic = 'force-dynamic'

type Params = { slug: string }

/**
 * [404-INTEGRITY] One cached load shared by generateMetadata and the page.
 * Metadata must be able to notFound() BEFORE anything is flushed to the
 * stream — otherwise a restricted job's title/description is emitted into
 * the HTML head and RSC payload before the page-level notFound() fires.
 */
const loadRole = cache(async (slug: string) => getJobBySlugWithAI(slug))

function firstParagraph(md: string): string {
  // Use shared cleaned excerpt pipeline: remove HTML entities, raw HTML, raw markdown
  const excerpt = generateExcerpt(md, 120, 200)
  if (excerpt) return excerpt
  const cleaned = cleanDescription(md)
  const block = cleaned
    .split(/\n{2,}/)
    .map((b) => b.trim())
    .find((b) => b && !b.startsWith('#') && !b.startsWith('-'))
  return (block ?? '').replace(/\s+/g, ' ').trim().slice(0, 200)
}

export async function generateMetadata({
  params,
}: {
  params: Promise<Params>
}): Promise<Metadata> {
  const { slug } = await params
  const jobWithAI = await loadRole(slug)
  // [404-INTEGRITY] Missing or ineligible jobs must notFound() at metadata
  // time — before any head/flight bytes are flushed — so no restricted title,
  // description, or robots directive can leak into the response. The page
  // component re-runs the same check (defense in depth, same cached load).
  if (!jobWithAI) notFound()
  const job = jobWithAI
  const metaAiElig = (jobWithAI as { aiIntelligence?: { africa_eligibility?: string | null } | null }).aiIntelligence?.africa_eligibility
  if (job.eligibility === 'restricted' || metaAiElig === 'restricted') {
    notFound()
  }
  // Description: prepend a calm trust prefix that compounds CTR by giving the
  // SERP snippet a recognisable Nexa shape. Falls back to body text when the
  // description is rich enough to stand on its own (>140 chars of real prose).
  const body = firstParagraph(job.description_md)
  // Only the confident 'explicit' tier earns the definitive SERP claim. 'likely'
  // roles stay neutral so we never over-promise eligibility in search results.
  const description = `${job.title} at ${job.company}. ${body}`.slice(0, 195)
  const title = `${job.title} at ${job.company} · Remote`
  const canonical = siteUrl(`/role/${job.slug}`)
  const metaParts: string[] = []
  if (job.is_remote) metaParts.push('Remote')
  if (job.country) metaParts.push(job.country)
  if (job.salary_range) metaParts.push(job.salary_range)
  const ogUrl = ogImage({
    kind: 'role',
    title: `${job.title}`,
    subtitle: `at ${job.company}`,
    meta: metaParts.join(' \u00b7 ') || 'Remote',
    
  })
  return {
    title,
    description,
    alternates: { canonical },
    // Stale jobs: keep crawlable but excluded from index; Google still
    // follows outbound links to fresher inventory.
    ...(!indexable(job) ? { robots: { index: false, follow: true } } : {}),
    openGraph: {
      title,
      description,
      type: 'article',
      url: canonical,
      images: [{ url: ogUrl, width: 1200, height: 630, alt: title }],
    },
    twitter: {
      card: 'summary_large_image',
      title,
      description,
      images: [ogUrl],
    },
  }
}

export default async function RolePage({ params }: { params: Promise<Params> }) {
  const { slug } = await params
  const jobWithAI = await loadRole(slug)
  if (!jobWithAI) notFound()
  const job = jobWithAI
  const aiIntelligence = (jobWithAI as any).aiIntelligence || null
  // [STABILIZATION] Ineligible jobs never render anywhere in the UI —
  // deterministic OR AI-restricted verdict both 404 the page.
  if (job.eligibility === 'restricted' || (aiIntelligence as any)?.africa_eligibility === 'restricted') {
    notFound()
  }

  const related = await getRelatedJobsWithAI(job, 4)

  // Company hiring activity count
  let companyJobCount: number | null = null
  try {
    const svc = createServiceClient()
    const { count } = await svc.from('jobs')
      .select('id', { count: 'exact', head: true })
      .eq('company', job.company)
      .eq('is_active', true)
    companyJobCount = count ?? 0
  } catch {}
  const [companyIntel, sourceIntel, companyInvestigation] = await Promise.all([
    getCompanyIntel(job.company),
    getSourceIntel(job.source),
    getCompanyInvestigation(job.id,true),
  ])

  // Determine apply gate state.
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  let applyState: 'anon' | 'authed-incomplete' | 'authed-complete' = 'anon'
  if (user) {
    const { data: prof } = await supabase
      .from('profiles')
      .select('status')
      .eq('id', user.id)
      .maybeSingle()
    applyState = prof?.status === 'ready' ? 'authed-complete' : 'authed-incomplete'
  }

  const initialSaved = user ? await isJobSaved(job.id) : false

  const jsonLd = jobPosting(job)
  return (
    <SiteShell>
      {jsonLd && <script type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd).replace(/</g, '\\u003c') }} />}
      <JobDetailLayout
        job={job}
        related={related}
        applyState={applyState}
        isAuthed={Boolean(user)}
        initialSaved={initialSaved}
        aiIntelligence={aiIntelligence}
        companyJobCount={companyJobCount}
        companyIntel={companyIntel}
        sourceIntel={sourceIntel}
      />

      <div className="mx-auto mt-6 max-w-6xl px-4 sm:px-6">
        <CompanyResearchPanel investigation={companyInvestigation} />
      </div>
    </SiteShell>
  )
}
