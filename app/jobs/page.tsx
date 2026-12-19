import { getPublicJobsPage } from '@/lib/jobs/public-feed'
import type { Metadata } from 'next'
import Link from 'next/link'
import { SiteShell } from '@/components/site-shell'
import { JobFeed } from '@/components/job-feed'
import { SaveSearch } from '@/components/workspace'
import { jobFilterParams, parseSearch } from '@/lib/jobs/filters'
import { JobSearchControls } from '@/components/job-search-controls'
import { EmptyState } from '@/components/empty-state'

import { IntentRail } from '@/components/intent-rail'
import { getCategories } from '@/lib/queries'
import { searchTitle } from '@/lib/workspace'

export const revalidate = 120

export const metadata: Metadata = {
  title: 'Remote jobs',
  description:
    'Reviewed remote roles open to African talent. Engineering, design, product, marketing, support and more.',
  alternates: { canonical: '/jobs' },
}

export default async function JobsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const params = new URLSearchParams()
  for (const [key, v] of Object.entries(await searchParams))
    if (v) params.set(key, Array.isArray(v) ? v[0] : v)
  const filters = parseSearch(params)
  const [page, categories] = await Promise.all([
    getPublicJobsPage(filters),
    getCategories(),
  ])
  const { jobs } = page
  const pageNo = filters.page || 1
  const active = jobFilterParams(filters)
  const query = active.toString()
  const hasFilters = !!query
  const href = (n: number) => `/jobs?${query ? query + '&' : ''}page=${n}`
  return (
    <SiteShell>
      <div className="mx-auto max-w-6xl px-4 pt-8 sm:px-6 sm:pt-10">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">
            Remote jobs
          </h1>
          <Link href="/workspace" className="nx-link">
            My searches →
          </Link>
        </div>
        <p className="mt-2 text-sm text-muted-foreground">
          Remote roles with Africa hiring signals. A worldwide or Africa label
          does not confirm eligibility in your country.
        </p>
        <JobSearchControls key={params.toString()} categories={categories} />
        <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
          <p role="status" className="text-sm text-muted-foreground">
            {page.total ?? `${page.matched}+`}{' '}
            {page.total === 1 ? 'role' : 'roles'} · Page {pageNo}
          </p>
          {hasFilters && <SaveSearch query={query} />}
        </div>
        <div className="flex flex-wrap gap-2">
          {Array.from(active, ([key, v]) => {
            const rest = new URLSearchParams(active)
            rest.delete(key)
            return (
              <Link
                key={key}
                className="rounded-md border bg-secondary px-3 py-2 text-xs break-all"
                href={`/jobs?${rest}`}
              >
                {key === 'annual' ? 'Annual USD ≥ ' : ''}
                {searchTitle(new URLSearchParams([[key, v]]).toString())} ×
              </Link>
            )
          })}
        </div>
        <div className="mt-4 pb-14">
          <JobFeed
            key={query + ':' + pageNo}
            jobs={jobs}
            empty={
              <EmptyState
                title={
                  pageNo > 1
                    ? 'No more results on this page.'
                    : hasFilters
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
          <nav aria-label="Result pages" className="mt-6 flex justify-between">
            {pageNo > 1 && (
              <Link className="nx-link" href={href(pageNo - 1)}>
                ← Previous
              </Link>
            )}
            {page.hasMore && (
              <Link className="nx-link ml-auto" href={href(pageNo + 1)}>
                Next page →
              </Link>
            )}
          </nav>
        </div>
        <div className="mb-10">
          <IntentRail />
        </div>
      </div>
    </SiteShell>
  )
}
