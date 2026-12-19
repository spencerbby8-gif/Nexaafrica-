import Link from 'next/link'
import { SiteShell } from '@/components/site-shell'
import { Hero } from '@/components/hero'
import { JobFeed } from '@/components/job-feed'
import { HowItWorks } from '@/components/how-it-works'
import { FAQ } from '@/components/faq'
import { PersonalizedFeed } from '@/components/personalized-feed'
import { getPublicJobsPage } from '@/lib/jobs/public-feed'
import { ShieldCheck } from 'lucide-react'
import {
  countVisibleJobs,
  getCategories,
  getFreshnessPulse,
  getVerifiedJobs,
} from '@/lib/queries'

// Personalized section reads the user's session — keep this page dynamic
// per-request rather than statically cached.
export const dynamic = 'force-dynamic'

export default async function HomePage() {
  const [verified, categories, total, pulse] = await Promise.all([
    getVerifiedJobs(8),
    getCategories(),
    countVisibleJobs(),
    getFreshnessPulse(),

  ])

  // Quiet, factual life signal. Hidden when the platform is empty so we
  // never invent activity that isn't there.
  const pulseLine =
    pulse.addedThisWeek > 0
      ? pulse.openToAfricaThisWeek > 0
        ? `${pulse.addedThisWeek} new role${pulse.addedThisWeek === 1 ? '' : 's'} this week · ${pulse.openToAfricaThisWeek} open to Africa`
        : `${pulse.addedThisWeek} new role${pulse.addedThisWeek === 1 ? '' : 's'} this week`
      : null

  return (
    <SiteShell>
      <Hero categories={categories} jobCount={total} />

      <div className="mb-7">
        <PersonalizedFeed />
      </div>

      {!verified.length && (
        <section className="mx-auto max-w-6xl px-4 pb-4 sm:px-6" aria-labelledby="latest-heading">
          <div className="mb-5 flex items-center justify-between gap-3">
            <h2 id="latest-heading" className="text-xl font-semibold tracking-tight">Latest remote roles</h2>
            <Link href="/jobs" className="text-sm font-medium text-accent">View all jobs →</Link>
          </div>
          <JobFeed jobs={(await getPublicJobsPage({ limit: 6 })).jobs} />
        </section>
      )}

      {/* ─── Freshly Verified (real AI intelligence) ───────── */}
      {verified.length > 0 && (
        <section className="mx-auto mt-8 max-w-6xl px-4 sm:px-6" aria-labelledby="verified-heading">
          <div className="flex items-end justify-between border-b border-border/60 pb-4">
            <div>
              <h2 id="verified-heading" className="flex items-center gap-2 text-lg font-semibold tracking-tight">
                <ShieldCheck className="h-4.5 w-4.5 text-green-400" aria-hidden />
                Nexa Intelligence
              </h2>
              <p className="mt-1 text-sm text-muted-foreground">
                Source evidence available. Confirm country restrictions before applying.
                {pulseLine && <span className="ml-1.5 font-medium text-accent">{pulseLine}</span>}
              </p>
            </div>
            <Link href="/jobs" className="text-sm text-muted-foreground transition-colors hover:text-foreground">
              View all
            </Link>
          </div>
          <div className="py-6">
            <JobFeed jobs={verified} showOpportunityIntelligence={true} />
          </div>
        </section>
      )}

      <div className="mt-10 sm:mt-14">
        <HowItWorks />
      </div>

      <section
        className="mx-auto mt-10 max-w-6xl px-4 sm:mt-14 sm:px-6"
        aria-labelledby="categories-heading"
      >
        <h2
          id="categories-heading"
          className="text-lg font-semibold tracking-tight"
        >
          Browse by category
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Roles grouped by what you do.
        </p>
        <ul className="mt-5 grid gap-2 sm:grid-cols-2 md:grid-cols-3">
          {categories.map((c) => (
            <li key={c.slug}>
              <Link
                href={`/jobs/${c.slug}/worldwide`}
                className="block rounded-lg border border-border/70 bg-card p-4 transition-colors hover:border-foreground/30"
              >
                <p className="text-sm font-medium text-foreground">{c.title}</p>
                {c.description && (
                  <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                    {c.description}
                  </p>
                )}
              </Link>
            </li>
          ))}
        </ul>
      </section>

      <div className="mt-10 sm:mt-14">
        <FAQ />
      </div>

      <div className="h-14" />
    </SiteShell>
  )
}
