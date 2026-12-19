import { getPublicJobsPage } from '@/lib/jobs/public-feed'
import type { Metadata } from 'next'
import Link from 'next/link'
import { SiteShell } from '@/components/site-shell'
import { JobFeed } from '@/components/job-feed'
import { SaveSearch } from '@/components/workspace'
import { jobFilterParams } from '@/lib/jobs/filters'
import { JobSearchControls } from '@/components/job-search-controls'
import { EmptyState } from '@/components/empty-state'

import { IntentRail } from '@/components/intent-rail'
import { getCategories } from '@/lib/queries'
import type { EmploymentType } from '@/lib/types'

export const revalidate = 120

export const metadata: Metadata = {
  title: 'Remote jobs',
  description:
    'Reviewed remote roles open to African talent. Engineering, design, product, marketing, support and more.',
  alternates: { canonical: '/jobs' },
}

type SearchParams = {
  q?: string
  category?: string
  employment_type?: string
  remote?: string
  africa?: string
  usd?: string
  fresh?: string
  verified?: string
}

export default async function JobsPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>
}) {
  const sp = Object.fromEntries(Object.entries(await searchParams).filter(([,v]) => typeof v === 'string')) as SearchParams
  
  // Build filters object for both initial fetch and client-side pagination
  const filters = {
    freshDays: [1, 3, 7, 30].includes(Number(sp.fresh)) ? Number(sp.fresh) : undefined,
    q: sp.q?.trim().slice(0,120) || undefined,
    category: sp.category || undefined,
    employmentType: (sp.employment_type as EmploymentType) || undefined,
    remoteOnly: sp.remote === '1',
    openToAfrica: sp.africa === '1',
    usdOnly: sp.usd === '1',
    verifiedOnly: sp.verified === '1',
  }
  
  const [page, categories] = await Promise.all([
    getPublicJobsPage({...filters,limit:20}), getCategories(),
  ])
  const jobs=page.jobs
  const sortedJobs=jobs
  const initialCursor=page.nextCursor

  const query = jobFilterParams(filters).toString()
  const hasFilters = Boolean(query)

  return (
    <SiteShell>
      <div className="mx-auto max-w-6xl px-4 pt-8 sm:px-6 sm:pt-10">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">Remote jobs</h1>
          <Link href="/workspace" className="nx-link">My searches →</Link>
        </div>
        <p className="mt-2 text-sm text-muted-foreground">These listings show Africa hiring signals. Check your country and work authorization on each role.</p>
        <JobSearchControls key={JSON.stringify(sp)} categories={categories} />
        <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
          <p role="status" className="text-sm text-muted-foreground">{jobs.length}{page.hasMore ? '+' : ''} {jobs.length === 1 && !page.hasMore ? 'role' : 'roles'}{filters.q ? ` for “${filters.q}”` : ''}</p>
          {hasFilters && <SaveSearch query={query} />}
        </div>
        <div className="mt-4 pb-14">
          <JobFeed
            key={query}
            sortable
            initialJobs={sortedJobs}
            initialCursor={initialCursor}
            initialHasMore={page.hasMore}
            filters={filters}
            empty={
              <EmptyState
                title={
                  hasFilters
                    ? 'No roles match these filters right now.'
                    : 'No roles are live right now.'
                }
                body={
                  hasFilters
                    ? 'Try widening your search. New roles are added throughout the week.'
                    : 'New roles are added regularly. Check back soon, or browse a category below.'
                }
                suggestions={[
                  { label: 'All remote jobs', href: '/jobs' },
                  { label: 'Open to Africa', href: '/jobs?africa=1' },
                  {
                    label: 'Remote engineering',
                    href: '/jobs/engineering/worldwide',
                  },
                  { label: 'Remote design', href: '/jobs/design/worldwide' },
                ]}
              />
            }
          />
        </div>
        <div className="mb-10"><IntentRail /></div>
      </div>
    </SiteShell>
  )
}
